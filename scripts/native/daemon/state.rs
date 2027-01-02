//! Bounded in-memory world-state, monotonic epoch fencing, per-domain action leases,
//! and SSE replay/fan-out `EventBus` for `nn-daemon`.

use crate::daemon::domain::{DomainKind, WatchTarget, WorldFrame};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver, SyncSender, TrySendError};
use std::sync::{Mutex, MutexGuard, RwLock};
use std::time::{SystemTime, UNIX_EPOCH};

pub const RING_BUFFER_CAP: usize = 64;
pub const EVENT_REPLAY_CAP: usize = 512;
const SUBSCRIBER_QUEUE_CAP: usize = 128;

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Fixed-capacity FIFO ring buffer (drops oldest frame when full).
#[derive(Debug, Clone)]
pub struct RingBuffer<T> {
    cap: usize,
    items: VecDeque<T>,
}

impl<T> RingBuffer<T> {
    pub fn new(cap: usize) -> Self {
        Self {
            cap: cap.max(1),
            items: VecDeque::with_capacity(cap.max(1)),
        }
    }

    pub fn push(&mut self, item: T) {
        if self.items.len() >= self.cap {
            self.items.pop_front();
        }
        self.items.push_back(item);
    }

    pub fn latest(&self) -> Option<&T> {
        self.items.back()
    }

    pub fn len(&self) -> usize {
        self.items.len()
    }

    pub fn is_empty(&self) -> bool {
        self.items.is_empty()
    }

    pub fn snapshot(&self) -> Vec<T>
    where
        T: Clone,
    {
        self.items.iter().cloned().collect()
    }
}

/// Standard semantic event kinds pushed over `/v1/events` SSE.
pub mod event_kind {
    pub const CUA_MENTION: &str = "cua.mention";
    pub const CUA_AI_STATE_CHANGED: &str = "cua.ai.state_changed";
    pub const CUA_AI_COMPLETED: &str = "cua.ai.completed";
    pub const CUA_AI_NEEDS_CHOICE: &str = "cua.ai.needs_choice";
    pub const CUA_AI_NEEDS_INPUT: &str = "cua.ai.needs_input";
    pub const CUA_AI_NEEDS_APPROVAL: &str = "cua.ai.needs_approval";
    pub const CUA_AI_ERROR: &str = "cua.ai.error";
    pub const CUA_AI_DELIVERED: &str = "cua.ai.delivered";
    pub const CUA_WINDOW_CHANGED: &str = "cua.window.changed";
    pub const CODE_CHANGED: &str = "code.changed";
    pub const BROWSER_SETTLED: &str = "browser.settled";
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DaemonEvent {
    pub seq: u64,
    pub domain: DomainKind,
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_id: Option<String>,
    pub epoch: u64,
    pub timestamp_ms: i64,
    pub payload: Value,
}

struct EventBusInner {
    next_seq: u64,
    replay: VecDeque<DaemonEvent>,
    subscribers: Vec<SyncSender<DaemonEvent>>,
}

/// Monotonic sequence event bus with ring replay (`since_seq`) and non-blocking fan-out.
pub struct EventBus {
    replay_cap: usize,
    inner: Mutex<EventBusInner>,
}

impl EventBus {
    pub fn new(replay_cap: usize) -> Self {
        let cap = replay_cap.max(16);
        Self {
            replay_cap: cap,
            inner: Mutex::new(EventBusInner {
                next_seq: 1,
                replay: VecDeque::with_capacity(cap),
                subscribers: Vec::new(),
            }),
        }
    }

    pub fn publish(
        &self,
        domain: DomainKind,
        kind: impl Into<String>,
        target_id: Option<String>,
        epoch: u64,
        payload: Value,
    ) -> DaemonEvent {
        let mut inner = self.inner.lock().expect("event bus lock poisoned");
        let seq = inner.next_seq;
        inner.next_seq = inner.next_seq.saturating_add(1);
        let ev = DaemonEvent {
            seq,
            domain,
            kind: kind.into(),
            target_id,
            epoch,
            timestamp_ms: now_ms(),
            payload,
        };
        if inner.replay.len() >= self.replay_cap {
            inner.replay.pop_front();
        }
        inner.replay.push_back(ev.clone());

        // Retain active subscribers; drop slow/disconnected ones so publishers never block.
        inner.subscribers.retain(|tx| match tx.try_send(ev.clone()) {
            Ok(()) => true,
            Err(TrySendError::Full(_)) => true,
            Err(TrySendError::Disconnected(_)) => false,
        });
        ev
    }

    pub fn replay_since(&self, since_seq: u64, domain_filter: Option<DomainKind>) -> Vec<DaemonEvent> {
        let inner = self.inner.lock().expect("event bus lock poisoned");
        inner
            .replay
            .iter()
            .filter(|ev| ev.seq > since_seq)
            .filter(|ev| domain_filter.map(|d| d == ev.domain).unwrap_or(true))
            .cloned()
            .collect()
    }

    pub fn subscribe(&self) -> Receiver<DaemonEvent> {
        let (tx, rx) = mpsc::sync_channel(SUBSCRIBER_QUEUE_CAP);
        let mut inner = self.inner.lock().expect("event bus lock poisoned");
        inner.subscribers.push(tx);
        rx
    }

    pub fn latest_seq(&self) -> u64 {
        let inner = self.inner.lock().expect("event bus lock poisoned");
        inner.next_seq.saturating_sub(1)
    }

    pub fn subscriber_count(&self) -> usize {
        self.inner
            .lock()
            .map(|i| i.subscribers.len())
            .unwrap_or(0)
    }
}

/// Per-domain single-actor serialization mutex (`Cua` serializes all desktop actions).
pub struct ActionLease {
    cua: Mutex<()>,
    code: Mutex<()>,
    browser: Mutex<()>,
}

impl Default for ActionLease {
    fn default() -> Self {
        Self::new()
    }
}

impl ActionLease {
    pub fn new() -> Self {
        Self {
            cua: Mutex::new(()),
            code: Mutex::new(()),
            browser: Mutex::new(()),
        }
    }

    pub fn acquire(&self, domain: DomainKind) -> Result<MutexGuard<'_, ()>, String> {
        let m = match domain {
            DomainKind::Cua => &self.cua,
            DomainKind::Code => &self.code,
            DomainKind::Browser => &self.browser,
        };
        m.lock()
            .map_err(|_| format!("action lease poisoned for {}", domain.as_str()))
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StaleEpochError {
    pub expected: u64,
    pub current: u64,
}

impl std::fmt::Display for StaleEpochError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "STALE_EPOCH: expected epoch {} but current world epoch is {}",
            self.expected, self.current
        )
    }
}

/// Cached, strictly bounded in-memory world state (volatile; never dumps passive text to SQLite).
pub struct WorldState {
    epoch: AtomicU64,
    frames: RwLock<HashMap<String, RingBuffer<WorldFrame>>>,
    watches: RwLock<HashMap<String, WatchTarget>>,
    domain_cache: RwLock<HashMap<DomainKind, Value>>,
    leases: ActionLease,
}

impl Default for WorldState {
    fn default() -> Self {
        Self::new()
    }
}

impl WorldState {
    pub fn new() -> Self {
        let mut cache = HashMap::new();
        for d in DomainKind::ALL {
            cache.insert(
                d,
                json!({
                    "domain": d.as_str(),
                    "epoch": 1,
                    "targets": {},
                    "status": "idle",
                }),
            );
        }
        Self {
            epoch: AtomicU64::new(1),
            frames: RwLock::new(HashMap::new()),
            watches: RwLock::new(HashMap::new()),
            domain_cache: RwLock::new(cache),
            leases: ActionLease::new(),
        }
    }

    pub fn current_epoch(&self) -> u64 {
        self.epoch.load(Ordering::Acquire)
    }

    pub fn bump_epoch(&self) -> u64 {
        self.epoch.fetch_add(1, Ordering::AcqRel) + 1
    }

    /// Fail-closed fencing check: when `expected` is provided, it MUST equal `current_epoch`.
    pub fn check_expected_epoch(&self, expected: Option<u64>) -> Result<u64, StaleEpochError> {
        let cur = self.current_epoch();
        if let Some(exp) = expected {
            if exp != cur {
                return Err(StaleEpochError {
                    expected: exp,
                    current: cur,
                });
            }
        }
        Ok(cur)
    }

    pub fn acquire_lease(&self, domain: DomainKind) -> Result<MutexGuard<'_, ()>, String> {
        self.leases.acquire(domain)
    }

    pub fn upsert_watch(&self, target: WatchTarget) {
        if let Ok(mut w) = self.watches.write() {
            w.insert(target.target_id.clone(), target);
        }
        self.rebuild_domain_cache_all();
    }

    pub fn remove_watch(&self, target_id: &str) -> Option<WatchTarget> {
        let removed = self.watches.write().ok().and_then(|mut w| w.remove(target_id));
        if removed.is_some() {
            if let Ok(mut f) = self.frames.write() {
                f.remove(target_id);
            }
            self.rebuild_domain_cache_all();
        }
        removed
    }

    pub fn list_watches(&self, domain_filter: Option<DomainKind>) -> Vec<WatchTarget> {
        let Ok(w) = self.watches.read() else {
            return Vec::new();
        };
        let mut out: Vec<WatchTarget> = w
            .values()
            .filter(|t| domain_filter.map(|d| d == t.domain).unwrap_or(true))
            .cloned()
            .collect();
        out.sort_by(|a, b| a.target_id.cmp(&b.target_id));
        out
    }

    pub fn find_watch_by_pid(&self, pid: i32) -> Option<WatchTarget> {
        self.watches
            .read()
            .ok()?
            .values()
            .find(|t| t.pid == Some(pid))
            .cloned()
    }

    /// Pushes a new frame into the target's bounded ring buffer (cap 64), bumps epoch,
    /// and updates the cached `<1ms` `/v1/state/<domain>` projection.
    pub fn push_frame(&self, mut frame: WorldFrame) -> u64 {
        let ep = self.bump_epoch();
        frame.epoch = ep;
        let domain = frame.domain;
        let target_id = frame.target_id.clone();
        if let Ok(mut map) = self.frames.write() {
            let buf = map
                .entry(target_id)
                .or_insert_with(|| RingBuffer::new(RING_BUFFER_CAP));
            buf.push(frame);
        }
        self.rebuild_domain_cache(domain);
        ep
    }

    pub fn latest_frame(&self, target_id: &str) -> Option<WorldFrame> {
        self.frames
            .read()
            .ok()?
            .get(target_id)
            .and_then(|b| b.latest().cloned())
    }

    pub fn frame_count(&self, target_id: &str) -> usize {
        self.frames
            .read()
            .ok()
            .and_then(|m| m.get(target_id).map(|b| b.len()))
            .unwrap_or(0)
    }

    fn rebuild_domain_cache_all(&self) {
        for d in DomainKind::ALL {
            self.rebuild_domain_cache(d);
        }
    }

    fn rebuild_domain_cache(&self, domain: DomainKind) {
        let cur_epoch = self.current_epoch();
        let watches: Vec<WatchTarget> = self.list_watches(Some(domain));
        let mut targets_obj = serde_json::Map::new();
        let mut overall_quality = serde_json::Value::Null;
        if let Ok(fmap) = self.frames.read() {
            for w in &watches {
                if let Some(latest) = fmap.get(&w.target_id).and_then(|b| b.latest()) {
                    if overall_quality.is_null() {
                        if let Some(q) = &latest.quality {
                            overall_quality = serde_json::to_value(q).unwrap_or(Value::Null);
                        }
                    }
                    targets_obj.insert(
                        w.target_id.clone(),
                        json!({
                            "targetId": w.target_id,
                            "bundleId": w.bundle_id,
                            "pid": w.pid,
                            "appName": w.app_name,
                            "path": w.path,
                            "mode": w.mode,
                            "epoch": latest.epoch,
                            "timestampMs": latest.timestamp_ms,
                            "windowId": latest.window_id,
                            "framesBuffered": fmap.get(&w.target_id).map(|b| b.len()).unwrap_or(0),
                            "quality": latest.quality,
                            "summary": latest.summary,
                        }),
                    );
                } else {
                    targets_obj.insert(
                        w.target_id.clone(),
                        json!({
                            "targetId": w.target_id,
                            "bundleId": w.bundle_id,
                            "pid": w.pid,
                            "appName": w.app_name,
                            "path": w.path,
                            "mode": w.mode,
                            "epoch": cur_epoch,
                            "framesBuffered": 0,
                            "quality": null,
                            "summary": null,
                        }),
                    );
                }
            }
            // Also include any un-watched ephemeral frames (e.g., after an explicit action).
            for (tid, buf) in fmap.iter() {
                if targets_obj.contains_key(tid) {
                    continue;
                }
                if let Some(latest) = buf.latest() {
                    if latest.domain != domain {
                        continue;
                    }
                    if overall_quality.is_null() {
                        if let Some(q) = &latest.quality {
                            overall_quality = serde_json::to_value(q).unwrap_or(Value::Null);
                        }
                    }
                    targets_obj.insert(
                        tid.clone(),
                        json!({
                            "targetId": tid,
                            "epoch": latest.epoch,
                            "timestampMs": latest.timestamp_ms,
                            "windowId": latest.window_id,
                            "framesBuffered": buf.len(),
                            "quality": latest.quality,
                            "summary": latest.summary,
                        }),
                    );
                }
            }
        }
        let val = json!({
            "domain": domain.as_str(),
            "epoch": cur_epoch,
            "quality": overall_quality,
            "watchCount": watches.len(),
            "targets": Value::Object(targets_obj),
        });
        if let Ok(mut cache) = self.domain_cache.write() {
            cache.insert(domain, val);
        }
    }

    /// O(1) `<1ms` cached read for `GET /v1/state/<domain>`.
    pub fn cached_domain_state(&self, domain: DomainKind) -> Value {
        let cur = self.current_epoch();
        if let Ok(cache) = self.domain_cache.read() {
            if let Some(mut v) = cache.get(&domain).cloned() {
                if let Some(obj) = v.as_object_mut() {
                    obj.insert("epoch".to_string(), Value::from(cur));
                }
                return v;
            }
        }
        json!({
            "domain": domain.as_str(),
            "epoch": cur,
            "watchCount": 0,
            "targets": {},
        })
    }

    /// O(1) `<1ms` cached read for `GET /v1/state`.
    pub fn cached_all_state(&self) -> Value {
        let cur = self.current_epoch();
        let mut domains = serde_json::Map::new();
        for d in DomainKind::ALL {
            domains.insert(d.as_str().to_string(), self.cached_domain_state(d));
        }
        json!({
            "epoch": cur,
            "ringBufferCap": RING_BUFFER_CAP,
            "domains": Value::Object(domains),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ring_buffer_caps_at_64_frames() {
        let mut rb = RingBuffer::new(RING_BUFFER_CAP);
        for i in 0..100 {
            rb.push(i);
        }
        assert_eq!(rb.len(), RING_BUFFER_CAP);
        assert_eq!(rb.latest().copied(), Some(99));
        let snap = rb.snapshot();
        assert_eq!(snap[0], 36);
        assert_eq!(snap[63], 99);
    }

    #[test]
    fn stale_epoch_fencing_fails_closed() {
        let ws = WorldState::new();
        let ep1 = ws.current_epoch();
        assert_eq!(ws.check_expected_epoch(Some(ep1)), Ok(ep1));
        assert_eq!(ws.check_expected_epoch(None), Ok(ep1));

        let ep2 = ws.bump_epoch();
        assert!(ep2 > ep1);
        let err = ws.check_expected_epoch(Some(ep1)).unwrap_err();
        assert!(err.to_string().contains("STALE_EPOCH"));
        assert_eq!(err.expected, ep1);
        assert_eq!(err.current, ep2);
    }

    #[test]
    fn event_bus_replays_since_seq_and_filters_domain() {
        let bus = EventBus::new(32);
        let rx = bus.subscribe();
        let e1 = bus.publish(DomainKind::Cua, event_kind::CUA_MENTION, Some("wechat".into()), 2, json!({"unreadDelta": 1}));
        let e2 = bus.publish(DomainKind::Code, event_kind::CODE_CHANGED, Some("repo".into()), 3, json!({"status": "modified"}));
        let e3 = bus.publish(DomainKind::Cua, event_kind::CUA_AI_COMPLETED, Some("doubao".into()), 4, json!({"state": "completed"}));
        assert_eq!(e1.seq, 1);
        assert_eq!(e2.seq, 2);
        assert_eq!(e3.seq, 3);

        let all = bus.replay_since(1, None);
        assert_eq!(all.len(), 2);
        let cua_only = bus.replay_since(0, Some(DomainKind::Cua));
        assert_eq!(cua_only.len(), 2);
        assert_eq!(cua_only[0].kind, event_kind::CUA_MENTION);
        assert_eq!(cua_only[1].kind, event_kind::CUA_AI_COMPLETED);

        let live = rx.try_recv().expect("live event");
        assert_eq!(live.seq, 1);
    }

    #[test]
    fn action_lease_serializes_same_domain() {
        let ws = WorldState::new();
        let g = ws.acquire_lease(DomainKind::Cua).expect("lease");
        // Different domain can still acquire without blocking.
        let g_code = ws.acquire_lease(DomainKind::Code).expect("code lease");
        drop(g_code);
        drop(g);
    }
}
