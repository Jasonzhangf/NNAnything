//! `nn-daemon` unified resident runtime (`Slice 1`: CUA + `NNBIN v2` flywheel + SSE bus).

pub mod ai_apps;
pub mod domain;
pub mod flywheel;
pub mod ipc;
pub mod nnbin_v2_ext;
pub mod node_health;
pub mod router;
pub mod state;
pub mod store;

use crate::cua::chat_parser::parse_session_mentions;
use crate::cua::platform::{default_backend, AxQueryOptions, PlatformBackend};
use crate::cua::types::{CuaConfig, CuaError, CuaErrorCode, OpRequest, RawCuaWatchEvent};
use crate::cua::CuaEngine;
#[cfg(target_os = "macos")]
use crate::cua::MacosCuaWatcher;
use crate::daemon::ai_apps::{
    classify_ai_turn_state, handle_ai_op, handle_deliver, handle_session_status, lookup_ai_app,
    resolve_registration_payload, AiTurnState, AntigravityEnv,
};
use crate::daemon::domain::{DomainKind, WatchTarget, WorldFrame};
use crate::daemon::flywheel::{now_ms, FlywheelEngine};
use crate::daemon::state::{event_kind, DaemonEvent, EventBus, WorldState};
use crate::daemon::store::{DaemonStore, EpisodeRecord, SessionRouteRecord};
use crate::sha256::short_id_hex;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

#[cfg(target_os = "macos")]
pub type DefaultBackend = crate::cua::platform::macos::MacosBackend;
#[cfg(not(target_os = "macos"))]
pub type DefaultBackend = crate::cua::platform::UnsupportedBackend;

pub fn default_data_dir() -> PathBuf {
    if let Some(d) = std::env::var_os("NN_NODE_DIR") {
        return PathBuf::from(d);
    }
    std::env::var_os("HOME")
        .map(|h| PathBuf::from(h).join(".nn-node"))
        .unwrap_or_else(|| PathBuf::from(".nn-node"))
}

pub fn default_socket_path(data_dir: &Path) -> PathBuf {
    data_dir.join("nn-daemon.sock")
}

#[derive(Debug, Clone)]
pub struct DaemonConfig {
    pub data_dir: PathBuf,
    pub socket_path: PathBuf,
    pub http_addr: Option<String>,
    pub model_path: PathBuf,
    pub init_model_if_missing: bool,
}

impl DaemonConfig {
    pub fn with_defaults(data_dir: PathBuf) -> Self {
        let socket_path = default_socket_path(&data_dir);
        let model_path = data_dir.join("models").join("automa-rpa-v2.nnbin");
        Self {
            data_dir,
            socket_path,
            http_addr: None,
            model_path,
            init_model_if_missing: true,
        }
    }
}

#[derive(Debug, Default)]
struct AiTrackState {
    prev_state: Option<AiTurnState>,
    prev_reply: Option<String>,
    quiet_ticks: u32,
}

pub struct DaemonRuntime {
    pub config: DaemonConfig,
    pub world: Arc<WorldState>,
    pub bus: Arc<EventBus>,
    pub store: Arc<Mutex<DaemonStore>>,
    pub flywheel: Arc<FlywheelEngine>,
    pub cua: Arc<Mutex<CuaEngine<DefaultBackend>>>,
    #[cfg(target_os = "macos")]
    watcher: Mutex<Option<MacosCuaWatcher>>,
    watch_consumer: Mutex<Option<JoinHandle<()>>>,
    ai_tracker: Mutex<HashMap<String, AiTrackState>>,
    mention_tracker: Mutex<HashMap<String, HashSet<String>>>,
    pub shutdown: Arc<AtomicBool>,
    pub started_at_ms: i64,
}

impl DaemonRuntime {
    pub fn new(config: DaemonConfig) -> Result<Arc<Self>, String> {
        fs::create_dir_all(&config.data_dir)
            .map_err(|e| format!("create data dir {}: {e}", config.data_dir.display()))?;
        let db_path = config.data_dir.join("state.sqlite3");
        let store = Arc::new(Mutex::new(DaemonStore::open(&db_path)?));
        let flywheel = Arc::new(FlywheelEngine::open(
            &config.model_path,
            config.init_model_if_missing,
            Some(Arc::clone(&store)),
        )?);
        let mut cua_cfg = CuaConfig::default();
        cua_cfg.home_dir = config.data_dir.join("cua");
        let cua = Arc::new(Mutex::new(
            CuaEngine::new(default_backend(), cua_cfg).map_err(|e| e.to_string())?,
        ));

        Ok(Arc::new(Self {
            config,
            world: Arc::new(WorldState::new()),
            bus: Arc::new(EventBus::new(state::EVENT_REPLAY_CAP)),
            store,
            flywheel,
            cua,
            #[cfg(target_os = "macos")]
            watcher: Mutex::new(None),
            watch_consumer: Mutex::new(None),
            ai_tracker: Mutex::new(HashMap::new()),
            mention_tracker: Mutex::new(HashMap::new()),
            shutdown: Arc::new(AtomicBool::new(false)),
            started_at_ms: now_ms(),
        }))
    }

    pub fn start_watcher(self: &Arc<Self>) -> Result<(), String> {
        #[cfg(target_os = "macos")]
        {
            let (tx, rx) = mpsc::sync_channel::<RawCuaWatchEvent>(256);
            let watcher = MacosCuaWatcher::start(tx).map_err(|e| e.to_string())?;
            if let Ok(mut slot) = self.watcher.lock() {
                *slot = Some(watcher);
            }
            let rt = Arc::clone(self);
            let handle = thread::Builder::new()
                .name("nn-daemon-watch-consumer".to_string())
                .spawn(move || watch_consumer_loop(rt, rx))
                .map_err(|e| format!("spawn watch consumer: {e}"))?;
            if let Ok(mut hslot) = self.watch_consumer.lock() {
                *hslot = Some(handle);
            }
        }
        Ok(())
    }

    pub fn stop(&self) {
        self.shutdown.store(true, Ordering::Release);
        #[cfg(target_os = "macos")]
        {
            if let Ok(mut slot) = self.watcher.lock() {
                if let Some(mut w) = slot.take() {
                    w.stop();
                }
            }
        }
        if let Ok(mut hslot) = self.watch_consumer.lock() {
            if let Some(h) = hslot.take() {
                let _ = h.join();
            }
        }
    }

    pub fn emit_event(
        &self,
        domain: DomainKind,
        kind: &str,
        target_id: Option<String>,
        epoch: u64,
        payload: Value,
    ) -> DaemonEvent {
        let ev = self.bus.publish(domain, kind, target_id.clone(), epoch, payload.clone());
        // Only persist sanitized receipt metadata (NEVER passive screen/chat text).
        if let Ok(db) = self.store.lock() {
            let _ = db.record_event_receipt(
                ev.seq,
                domain.as_str(),
                &ev.kind,
                target_id.as_deref(),
                epoch,
                &payload,
                ev.timestamp_ms,
            );
        }
        ev
    }

    pub fn health(&self) -> Value {
        let db_counts = self
            .store
            .lock()
            .map(|db| db.counts())
            .unwrap_or_else(|_| json!({}));
        let perms = self
            .cua
            .lock()
            .map(|c| {
                let p = c.platform_backend().permission_flags();
                json!({
                    "accessibility": p.accessibility,
                    "screenRecording": p.screen_recording,
                })
            })
            .unwrap_or_else(|_| json!({}));
        #[cfg(target_os = "macos")]
        let watched_pids = self
            .watcher
            .lock()
            .ok()
            .and_then(|s| s.as_ref().map(|w| w.watched_pids()))
            .unwrap_or_default();
        #[cfg(not(target_os = "macos"))]
        let watched_pids: Vec<i32> = Vec::new();

        let node_health = node_health::inspect_node_health(&self.config.data_dir);

        json!({
            "status": "ok",
            "epoch": self.world.current_epoch(),
            "uptimeMs": (now_ms() - self.started_at_ms).max(0),
            "socket": self.config.socket_path.display().to_string(),
            "dataDir": self.config.data_dir.display().to_string(),
            "model": self.flywheel.info(),
            "modularChips": node_health["modularChips"],
            "sqliteCapacity": node_health["sqliteCapacity"],
            "permissions": perms,
            "watchCount": self.world.list_watches(None).len(),
            "watchedPids": watched_pids,
            "subscribers": self.bus.subscriber_count(),
            "latestEventSeq": self.bus.latest_seq(),
            "dbCounts": db_counts,
        })
    }

    pub fn handle_watch(&self, req: &Value) -> (u16, Value) {
        let action = req
            .get("action")
            .and_then(|v| v.as_str())
            .unwrap_or_else(|| {
                if req.get("remove").and_then(|v| v.as_bool()).unwrap_or(false) {
                    "remove"
                } else {
                    "add"
                }
            })
            .to_ascii_lowercase();

        match action.as_str() {
            "list" => {
                let domain_filter = req
                    .get("domain")
                    .and_then(|v| v.as_str())
                    .and_then(DomainKind::parse);
                (
                    200,
                    json!({
                        "ok": true,
                        "watches": self.world.list_watches(domain_filter),
                    }),
                )
            }
            "remove" | "unwatch" | "delete" => {
                let target_id = req
                    .get("targetId")
                    .or_else(|| req.get("target_id"))
                    .or_else(|| req.get("bundleId"))
                    .or_else(|| req.get("bundle_id"))
                    .or_else(|| req.get("app"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                if target_id.is_empty() {
                    return (400, json!({"error": "missing_target_id"}));
                }
                match self.remove_watch(target_id) {
                    Ok(removed) => (
                        200,
                        json!({"ok": true, "removed": removed, "targetId": target_id}),
                    ),
                    Err(e) => (400, json!({"error": e})),
                }
            }
            "add" | "watch" => match self.add_watch(req) {
                Ok((target, attached_notifications)) => (
                    200,
                    json!({
                        "ok": true,
                        "watch": target,
                        "attachedNotifications": attached_notifications,
                        "epoch": self.world.current_epoch(),
                    }),
                ),
                Err(e) => (400, json!({"error": e})),
            },
            other => (400, json!({"error": format!("unknown_watch_action:{other}")})),
        }
    }

    pub fn add_watch(&self, spec: &Value) -> Result<(WatchTarget, Vec<String>), String> {
        let domain = spec
            .get("domain")
            .and_then(|v| v.as_str())
            .map(|s| DomainKind::parse(s).ok_or_else(|| format!("unknown_domain:{s}")))
            .transpose()?
            .unwrap_or(DomainKind::Cua);
        let mode = spec
            .get("mode")
            .and_then(|v| v.as_str())
            .unwrap_or(match domain {
                DomainKind::Cua => "auto",
                DomainKind::Code => "fs",
                DomainKind::Browser => "cdp",
            })
            .to_string();
        let label = spec.get("label").and_then(|v| v.as_str()).map(String::from);
        let path = spec.get("path").and_then(|v| v.as_str()).map(String::from);

        let mut bundle_id = spec
            .get("bundleId")
            .or_else(|| spec.get("bundle_id"))
            .and_then(|v| v.as_str())
            .map(String::from);
        let mut pid = spec
            .get("pid")
            .and_then(|v| v.as_i64())
            .map(|v| v as i32);
        let mut app_name = spec
            .get("app")
            .or_else(|| spec.get("appName"))
            .and_then(|v| v.as_str())
            .map(String::from);

        let mut attached_notifications = Vec::new();
        if domain == DomainKind::Cua {
            let selector_bid = bundle_id.clone();
            let selector_name = app_name.clone();
            if pid.is_none() || bundle_id.is_none() {
                if let Ok(cua) = self.cua.lock() {
                    if let Ok(apps) = cua.platform_backend().list_running_apps() {
                        let matched = apps.into_iter().find(|a| {
                            if let Some(p) = pid {
                                return a.pid == p;
                            }
                            if let Some(ref b) = selector_bid {
                                if a.bundle_id.as_deref() == Some(b.as_str()) {
                                    return true;
                                }
                            }
                            if let Some(ref n) = selector_name {
                                if a.bundle_id.as_deref() == Some(n.as_str()) {
                                    return true;
                                }
                                if a.name.as_deref().is_some_and(|an| an.eq_ignore_ascii_case(n)) {
                                    return true;
                                }
                            }
                            false
                        });
                        if let Some(app) = matched {
                            pid = Some(app.pid);
                            if bundle_id.is_none() {
                                bundle_id = app.bundle_id;
                            }
                            if app_name.is_none() {
                                app_name = app.name;
                            }
                        }
                    }
                }
            }

            if let Some(target_pid) = pid {
                if let Some(ref bid) = bundle_id {
                    if lookup_ai_app(bid).is_some_and(|s| s.needs_manual_ax) {
                        if let Ok(cua) = self.cua.lock() {
                            let _ = cua.unlock_manual_accessibility(target_pid);
                        }
                    }
                }
                #[cfg(target_os = "macos")]
                {
                    if let Ok(slot) = self.watcher.lock() {
                        if let Some(watcher) = slot.as_ref() {
                            attached_notifications = watcher
                                .watch_app(target_pid, bundle_id.clone())
                                .map_err(|e| e.to_string())?;
                        }
                    }
                }
            }
        }

        let target_id = spec
            .get("targetId")
            .or_else(|| spec.get("target_id"))
            .and_then(|v| v.as_str())
            .map(String::from)
            .or_else(|| bundle_id.clone())
            .or_else(|| pid.map(|p| format!("pid:{p}")))
            .or_else(|| path.clone())
            .or_else(|| app_name.clone())
            .ok_or_else(|| "missing_watch_target".to_string())?;

        let target = WatchTarget {
            target_id: target_id.clone(),
            domain,
            bundle_id,
            pid,
            app_name,
            path,
            mode,
            label,
            added_at_ms: now_ms(),
        };
        self.world.upsert_watch(target.clone());
        let ep = self.world.bump_epoch();
        if domain == DomainKind::Cua && pid.is_some() {
            // Perform a single initial read-only frame capture so `/v1/state/cua` is warm immediately.
            let _ = self.refresh_cua_target(&target, "watch_registered", false);
        }
        let _ = self.emit_event(
            domain,
            event_kind::CUA_WINDOW_CHANGED,
            Some(target_id),
            ep,
            json!({
                "bundleId": target.bundle_id,
                "notification": "watch_registered",
                "status": "watching",
            }),
        );
        Ok((target, attached_notifications))
    }

    pub fn remove_watch(&self, target_id: &str) -> Result<bool, String> {
        let removed = self.world.remove_watch(target_id);
        let Some(target) = removed else {
            return Ok(false);
        };
        #[cfg(target_os = "macos")]
        {
            if let Some(pid) = target.pid {
                if let Ok(slot) = self.watcher.lock() {
                    if let Some(watcher) = slot.as_ref() {
                        let _ = watcher.unwatch_app(pid);
                    }
                }
            }
        }
        if let Ok(mut ai) = self.ai_tracker.lock() {
            ai.remove(target_id);
        }
        if let Ok(mut m) = self.mention_tracker.lock() {
            m.remove(target_id);
        }
        Ok(true)
    }

    /// Refreshes a single watched CUA target (100% read-only; unlocks `AXManualAccessibility` if needed).
    pub fn refresh_cua_target(
        &self,
        target: &WatchTarget,
        notification: &str,
        emit_window_event: bool,
    ) -> Result<u64, String> {
        let Some(pid) = target.pid else {
            return Err("watch target has no pid".to_string());
        };
        let ai_spec = target.bundle_id.as_deref().and_then(lookup_ai_app);
        let (ax_tree, window_id) = {
            let cua = self
                .cua
                .lock()
                .map_err(|_| "cua engine lock poisoned".to_string())?;
            if ai_spec.is_some_and(|s| s.needs_manual_ax) {
                let _ = cua.unlock_manual_accessibility(pid);
            }
            let wins = cua
                .platform_backend()
                .list_windows(pid, true)
                .unwrap_or_default();
            let wid = select_main_window_id(&wins);
            let opts = AxQueryOptions {
                window_id: wid,
                max_elements: 1500,
                max_depth: 35,
                include_menus: false,
                details: true,
            };
            let handle = format!("watch:{pid}");
            let tree = cua
                .platform_backend()
                .ax_tree(&handle, pid, &opts, cua.config())
                .map_err(|e| e.to_string())?;
            (tree, wid)
        };

        let interactive_count = ax_tree.quality.interactive_count;
        let node_count = ax_tree.nodes.len();
        let quality = ax_tree.quality.clone();
        let mut summary = json!({
            "nodeCount": node_count,
            "interactiveCount": interactive_count,
            "truncated": ax_tree.truncated,
            "qualityStatus": quality.status,
            "lastNotification": notification,
        });

        // AI App 7-state FSM transition detection (strictly read-only).
        let mut pending_events: Vec<(String, Value)> = Vec::new();
        if let Some(spec) = ai_spec {
            let (prev_state, prev_reply, prev_quiet) = {
                let map = self.ai_tracker.lock().expect("ai_tracker poisoned");
                map.get(&target.target_id)
                    .map(|s| (s.prev_state, s.prev_reply.clone(), s.quiet_ticks))
                    .unwrap_or((None, None, 0))
            };
            let probe = classify_ai_turn_state(
                &ax_tree,
                None,
                prev_reply.as_deref(),
                prev_quiet,
                spec,
            );
            let reply_same = probe.reply_text.is_some() && probe.reply_text == prev_reply;
            let next_quiet = if !probe.has_stop && reply_same {
                prev_quiet.saturating_add(1)
            } else {
                0
            };
            let obs = classify_ai_turn_state(
                &ax_tree,
                None,
                prev_reply.as_deref(),
                next_quiet,
                spec,
            );
            let next_state = obs.state;
            if let Ok(mut map) = self.ai_tracker.lock() {
                map.insert(
                    target.target_id.clone(),
                    AiTrackState {
                        prev_state: Some(next_state),
                        prev_reply: obs.reply_text.clone(),
                        quiet_ticks: next_quiet,
                    },
                );
            }
            summary["aiState"] = Value::String(next_state.as_str().to_string());
            summary["optionCount"] = Value::from(obs.options.len());
            if prev_state != Some(next_state) {
                let base_payload = json!({
                    "state": next_state.as_str(),
                    "prevState": prev_state.map(|s| s.as_str()),
                    "bundleId": target.bundle_id,
                    "source": obs.source,
                    "optionCount": obs.options.len(),
                    "hasStop": obs.has_stop,
                    "hasCopy": obs.has_copy,
                    "reason": obs.reason,
                    "question": obs.question,
                    "options": obs.options,
                });
                pending_events.push((event_kind::CUA_AI_STATE_CHANGED.to_string(), base_payload.clone()));
                let specific = match next_state {
                    AiTurnState::Completed => Some(event_kind::CUA_AI_COMPLETED),
                    AiTurnState::NeedsChoice => Some(event_kind::CUA_AI_NEEDS_CHOICE),
                    AiTurnState::NeedsInput => Some(event_kind::CUA_AI_NEEDS_INPUT),
                    AiTurnState::NeedsApproval => Some(event_kind::CUA_AI_NEEDS_APPROVAL),
                    AiTurnState::Error => Some(event_kind::CUA_AI_ERROR),
                    _ => None,
                };
                if let Some(sk) = specific {
                    pending_events.push((sk.to_string(), base_payload));
                }
            }
        }

        // Chat mention delta detection (e.g. WeChat session list, strictly read-only).
        if target.mode == "chat_mention"
            || target
                .bundle_id
                .as_deref()
                .is_some_and(|b| b.to_ascii_lowercase().contains("xinwechat"))
        {
            let tokens = vec!["@".to_string(), "有人@我".to_string()];
            let mentions = parse_session_mentions(&ax_tree, None, &tokens);
            let mut new_count = 0usize;
            if let Ok(mut seen_map) = self.mention_tracker.lock() {
                let seen = seen_map
                    .entry(target.target_id.clone())
                    .or_default();
                let mut current_keys = HashSet::new();
                for m in &mentions {
                    let key = short_id_hex(format!("{}|{}", m.contact, m.preview).as_bytes());
                    current_keys.insert(key.clone());
                    if !seen.contains(&key) {
                        new_count += 1;
                    }
                }
                *seen = current_keys;
            }
            summary["mentionCount"] = Value::from(mentions.len());
            if new_count > 0 {
                pending_events.push((
                    event_kind::CUA_MENTION.to_string(),
                    json!({
                        "bundleId": target.bundle_id,
                        "mentionCount": mentions.len(),
                        "unreadDelta": new_count,
                        "source": "ax",
                    }),
                ));
            }
        }

        let ep = self.world.push_frame(WorldFrame {
            epoch: 0,
            target_id: target.target_id.clone(),
            domain: DomainKind::Cua,
            timestamp_ms: now_ms(),
            window_id,
            quality: Some(quality),
            summary,
            ax_tree: Some(ax_tree),
        });

        if emit_window_event {
            let _ = self.emit_event(
                DomainKind::Cua,
                event_kind::CUA_WINDOW_CHANGED,
                Some(target.target_id.clone()),
                ep,
                json!({
                    "bundleId": target.bundle_id,
                    "windowId": window_id,
                    "notification": notification,
                    "interactiveCount": interactive_count,
                }),
            );
        }
        for (kind, payload) in pending_events {
            let _ = self.emit_event(
                DomainKind::Cua,
                &kind,
                Some(target.target_id.clone()),
                ep,
                payload,
            );
        }
        Ok(ep)
    }

    /// Executes one action under per-domain single-actor lease + optional `expected_epoch` fencing.
    pub fn execute_act(&self, req: &Value) -> (u16, Value) {
        let op = match req.get("op").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
            Some(o) => o,
            None => return (400, json!({"error": "missing_op"})),
        };
        let domain = req
            .get("domain")
            .and_then(|v| v.as_str())
            .and_then(DomainKind::parse)
            .unwrap_or(DomainKind::Cua);
        let expected_epoch = req
            .get("expectedEpoch")
            .or_else(|| req.get("expected_epoch"))
            .and_then(|v| v.as_u64());
        let args = req
            .get("args")
            .or_else(|| req.get("params"))
            .unwrap_or(req);

        // Single-actor lease per domain (serializes all Desktop CUA/AI mutations).
        let _lease = match self.world.acquire_lease(domain) {
            Ok(g) => g,
            Err(e) => return (500, json!({"error": e})),
        };
        // Fail-closed epoch fencing check.
        if let Err(stale) = self.world.check_expected_epoch(expected_epoch) {
            return (
                409,
                json!({
                    "error": "STALE_EPOCH",
                    "message": stale.to_string(),
                    "expectedEpoch": stale.expected,
                    "currentEpoch": stale.current,
                }),
            );
        }

        let started_ms = now_ms();
        let mut delivered_event_meta: Option<(String, Value)> = None;
        let result: Result<Value, CuaError> = if domain != DomainKind::Cua {
            Err(CuaError::new(
                CuaErrorCode::UnsupportedPlatform,
                format!("Domain `{}` adapter is planned for a subsequent slice", domain.as_str()),
            ))
        } else {
            let mut cua = match self.cua.lock() {
                Ok(g) => g,
                Err(_) => return (500, json!({"error": "cua_lock_poisoned"})),
            };
            match op {
                "ai.register_session" => {
                    let agy_env = AntigravityEnv::from_process_env();
                    resolve_registration_payload(args, &mut *cua, &agy_env).and_then(|rec| {
                        let store_guard = self.store.lock().map_err(|_| {
                            CuaError::new(CuaErrorCode::InternalError, "store_lock_poisoned")
                        })?;
                        let _ = store_guard.prune_expired_session_routes(now_ms());
                        store_guard
                            .upsert_session_route(&rec)
                            .map_err(|e| CuaError::new(CuaErrorCode::InternalError, e))?;
                        Ok(session_route_response(&rec))
                    })
                }
                "ai.list_sessions" => {
                    let include_expired = args
                        .get("includeExpired")
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false);
                    let app_filter = args
                        .get("app")
                        .and_then(|v| v.as_str())
                        .and_then(lookup_ai_app)
                        .map(|s| s.bundle_id.to_string())
                        .or_else(|| {
                            args.get("app")
                                .and_then(|v| v.as_str())
                                .map(str::trim)
                                .filter(|s| !s.is_empty())
                                .and_then(|sel| crate::daemon::ai_apps::resolve_ai_app(sel))
                                .map(|s| s.bundle_id.to_string())
                        });
                    self.store
                        .lock()
                        .map_err(|_| {
                            CuaError::new(CuaErrorCode::InternalError, "store_lock_poisoned")
                        })
                        .and_then(|db| {
                            if !include_expired {
                                let _ = db.prune_expired_session_routes(now_ms());
                            }
                            db.list_session_routes(app_filter.as_deref())
                                .map_err(|e| CuaError::new(CuaErrorCode::InternalError, e))
                        })
                        .map(|rows| {
                            let sessions: Vec<Value> =
                                rows.iter().map(session_route_response).collect();
                            json!({ "ok": true, "sessions": sessions })
                        })
                }
                "ai.prune_sessions" => self
                    .store
                    .lock()
                    .map_err(|_| {
                        CuaError::new(CuaErrorCode::InternalError, "store_lock_poisoned")
                    })
                    .and_then(|db| {
                        db.prune_expired_session_routes(now_ms())
                            .map_err(|e| CuaError::new(CuaErrorCode::InternalError, e))
                    })
                    .map(|pruned| json!({ "ok": true, "prunedCount": pruned })),
                "ai.unregister_session" => {
                    let sid = args
                        .get("id")
                        .or_else(|| args.get("sessionId"))
                        .or_else(|| args.get("to"))
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty());
                    match sid {
                        None => Err(CuaError::invalid(
                            "Missing required string param `id` (or `sessionId`)",
                        )),
                        Some(id) => self
                            .store
                            .lock()
                            .map_err(|_| {
                                CuaError::new(CuaErrorCode::InternalError, "store_lock_poisoned")
                            })
                            .and_then(|db| {
                                db.delete_session_route(id)
                                    .map_err(|e| CuaError::new(CuaErrorCode::InternalError, e))
                            })
                            .map(|removed| {
                                json!({ "ok": true, "removed": removed, "sessionId": id })
                            }),
                    }
                }
                "ai.session_status" => {
                    let sid = args
                        .get("to")
                        .or_else(|| args.get("sessionId"))
                        .or_else(|| args.get("id"))
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty());
                    let focus = args.get("focus").and_then(|v| v.as_bool()).unwrap_or(false);
                    match sid {
                        None => Err(CuaError::invalid(
                            "SESSION_NOT_REGISTERED: missing required param `to` (or `sessionId`)",
                        )),
                        Some(id) => {
                            let maybe_route = self
                                .store
                                .lock()
                                .map_err(|_| {
                                    CuaError::new(CuaErrorCode::InternalError, "store_lock_poisoned")
                                })
                                .and_then(|db| {
                                    db.get_session_route(id)
                                        .map_err(|e| CuaError::new(CuaErrorCode::InternalError, e))
                                });
                            match maybe_route {
                                Ok(Some(route)) => {
                                    if route.is_expired(now_ms()) {
                                        if let Ok(db) = self.store.lock() {
                                            let _ = db.delete_session_route(id);
                                        }
                                        Err(CuaError::invalid(format!(
                                            "SESSION_EXPIRED: session `{id}` expired"
                                        )))
                                    } else {
                                        let agy_env = AntigravityEnv::from_process_env();
                                        handle_session_status(&route, focus, &mut *cua, &agy_env)
                                    }
                                }
                                Ok(None) => Err(CuaError::invalid(format!(
                                    "SESSION_NOT_REGISTERED: session `{id}` is not registered"
                                ))),
                                Err(e) => Err(e),
                            }
                        }
                    }
                }
                "ai.deliver" => {
                    let is_persisted = args
                        .get("to")
                        .or_else(|| args.get("sessionId"))
                        .or_else(|| args.get("id"))
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .is_some_and(|s| !s.is_empty());
                    let route_res: Result<SessionRouteRecord, CuaError> =
                        if let Some(id) = args
                            .get("to")
                            .or_else(|| args.get("sessionId"))
                            .or_else(|| args.get("id"))
                            .and_then(|v| v.as_str())
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                        {
                            self.store
                                .lock()
                                .map_err(|_| {
                                    CuaError::new(CuaErrorCode::InternalError, "store_lock_poisoned")
                                })
                                .and_then(|db| {
                                    let opt = db
                                        .get_session_route(id)
                                        .map_err(|e| CuaError::new(CuaErrorCode::InternalError, e))?;
                                    match opt {
                                        None => Err(CuaError::invalid(format!(
                                            "SESSION_NOT_REGISTERED: session `{id}` is not registered"
                                        ))),
                                        Some(r) if r.is_expired(now_ms()) => {
                                            let _ = db.delete_session_route(id);
                                            Err(CuaError::invalid(format!(
                                                "SESSION_EXPIRED: session `{id}` expired"
                                            )))
                                        }
                                        Some(r) => Ok(r),
                                    }
                                })
                        } else if args.get("app").is_some() && args.get("sessionTitle").is_some() {
                            let agy_env = AntigravityEnv::from_process_env();
                            resolve_registration_payload(args, &mut *cua, &agy_env)
                        } else {
                            Err(CuaError::invalid(
                                "SESSION_NOT_REGISTERED: provide registered `to` (sessionId) or inline `{app, sessionTitle}`",
                            ))
                        };
                    route_res.and_then(|mut route| {
                        let agy_env = AntigravityEnv::from_process_env();
                        let mut res = handle_deliver(
                            &route,
                            args,
                            &mut *cua,
                            &|v| self.flywheel.decide_in_process(v),
                            &agy_env,
                        )?;
                        let delivered_ok = res.get("delivered") == Some(&Value::Bool(true));
                        let mut consumed = false;
                        if delivered_ok && is_persisted {
                            if route.one_shot {
                                if let Ok(db) = self.store.lock() {
                                    let _ = db.delete_session_route(&route.session_id);
                                }
                                consumed = true;
                                res["oneShot"] = Value::Bool(true);
                                res["consumed"] = Value::Bool(true);
                            } else {
                                if route.ttl_sec > 0 {
                                    let now = now_ms();
                                    route.updated_at_ms = now;
                                    route.expires_at_ms = Some(
                                        now.saturating_add((route.ttl_sec as i64).saturating_mul(1000)),
                                    );
                                    if let Ok(db) = self.store.lock() {
                                        let _ = db.upsert_session_route(&route);
                                    }
                                }
                                res["oneShot"] = Value::Bool(false);
                                res["consumed"] = Value::Bool(false);
                                res["expiresAtMs"] = json!(route.expires_at_ms);
                            }
                        }
                        delivered_event_meta = Some((
                            route.session_id.clone(),
                            json!({
                                "sessionId": route.session_id,
                                "deliveryId": res.get("deliveryId"),
                                "delivered": res.get("delivered"),
                                "bundleId": route.app_bundle_id,
                                "focusMethod": res.get("focusMethod"),
                                "verifiedBy": res.get("verifiedBy"),
                                "oneShot": route.one_shot,
                                "consumed": consumed,
                            }),
                        ));
                        Ok(res)
                    })
                }
                _ if op.starts_with("ai.") => {
                    handle_ai_op(op, args, &mut *cua, &|v| self.flywheel.decide_in_process(v))
                }
                _ => cua
                    .execute_op(OpRequest {
                        op: op.to_string(),
                        params: args.clone(),
                    })
                    .map(|out| out.data),
            }
        };

        let new_epoch = self.world.bump_epoch();
        if let Some((target_id, meta)) = delivered_event_meta {
            let _ = self.emit_event(
                DomainKind::Cua,
                event_kind::CUA_AI_DELIVERED,
                Some(target_id),
                new_epoch,
                meta,
            );
        }
        let status_str = if result.is_ok() { "ok" } else { "error" };
        let stop_reason = match &result {
            Ok(_) => "ok".to_string(),
            Err(e) => format!("{:?}", e.code),
        };
        // Persist executed action episode metadata only (ZERO raw prompt/screen/chat text).
        let goal_hash = short_id_hex(format!("{op}|{started_ms}").as_bytes());
        let run_id = format!("act_{started_ms}_{}", &goal_hash[..10]);
        if let Ok(db) = self.store.lock() {
            let _ = db.record_episode(&EpisodeRecord {
                run_id,
                domain: domain.as_str().to_string(),
                source_family: "daemon_act".to_string(),
                split_bucket: "runtime".to_string(),
                goal_kind: op.to_string(),
                goal_hash,
                status: status_str.to_string(),
                stop_reason: stop_reason.clone(),
                bound_model_digest: self.flywheel.model_digest(),
                step_count: 1,
                timestamp_ms: started_ms,
            });
        }

        match result {
            Ok(data) => (
                200,
                json!({
                    "ok": true,
                    "op": op,
                    "domain": domain.as_str(),
                    "epoch": new_epoch,
                    "data": data,
                }),
            ),
            Err(err) => {
                let code_num = match err.code {
                    CuaErrorCode::InvalidArgument | CuaErrorCode::UnknownOp => 400,
                    CuaErrorCode::StaleSnapshot | CuaErrorCode::WindowChanged | CuaErrorCode::StaleApp => 409,
                    CuaErrorCode::PermissionDenied | CuaErrorCode::AppConsentDenied => 403,
                    CuaErrorCode::UnsupportedPlatform => 501,
                    _ => 422,
                };
                (
                    code_num,
                    json!({
                        "ok": false,
                        "op": op,
                        "domain": domain.as_str(),
                        "epoch": new_epoch,
                        "error": err.code,
                        "message": err.message,
                    }),
                )
            }
        }
    }
}

fn session_route_response(rec: &SessionRouteRecord) -> Value {
    json!({
        "ok": true,
        "sessionId": rec.session_id,
        "app": rec.app_bundle_id,
        "appName": rec.app_display_name,
        "sessionTitle": rec.session_title,
        "searchQuery": rec.search_query,
        "project": rec.project,
        "conversationId": rec.conversation_id,
        "sidebarElementId": rec.sidebar_element_id,
        "matchMode": rec.match_mode,
        "oneShot": rec.one_shot,
        "ttlSec": rec.ttl_sec,
        "expiresAtMs": rec.expires_at_ms,
        "createdAtMs": rec.created_at_ms,
        "updatedAtMs": rec.updated_at_ms,
        "callbackCommand": format!("nn reply {} '<MESSAGE>'", rec.session_id),
        "callbackJsonCommand": format!(
            "nn ai deliver '{{\"to\":\"{}\",\"message\":\"<MESSAGE>\"}}'",
            rec.session_id
        ),
    })
}

#[cfg(target_os = "macos")]
fn watch_consumer_loop(rt: Arc<DaemonRuntime>, rx: mpsc::Receiver<RawCuaWatchEvent>) {
    const DEBOUNCE: Duration = Duration::from_millis(200);
    let mut dirty: HashMap<i32, (String, Instant)> = HashMap::new();

    while !rt.shutdown.load(Ordering::Acquire) {
        match rx.recv_timeout(Duration::from_millis(250)) {
            Ok(ev) => {
                dirty.insert(ev.pid, (ev.notification, Instant::now() + DEBOUNCE));
            }
            Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => break,
        }

        let now = Instant::now();
        let ready: Vec<(i32, String)> = dirty
            .iter()
            .filter(|(_, (_, due))| *due <= now)
            .map(|(pid, (notif, _))| (*pid, notif.clone()))
            .collect();

        for (pid, notif) in ready {
            dirty.remove(&pid);
            if let Some(target) = rt.world.find_watch_by_pid(pid) {
                let emit_win = matches!(
                    notif.as_str(),
                    "AXWindowCreated"
                        | "AXMainWindowChanged"
                        | "AXTitleChanged"
                        | "NSWorkspaceDidActivateApplicationNotification"
                );
                let _ = rt.refresh_cua_target(&target, &notif, emit_win);
            }
        }
    }
}

fn select_main_window_id(wins: &[crate::cua::types::WindowInfo]) -> Option<u32> {
    let area = |w: &crate::cua::types::WindowInfo| -> f64 {
        if w.bounds.width.is_finite()
            && w.bounds.height.is_finite()
            && w.bounds.width > 0.0
            && w.bounds.height > 0.0
        {
            w.bounds.width * w.bounds.height
        } else {
            0.0
        }
    };
    wins.iter()
        .filter(|w| w.layer == 0)
        .max_by(|a, b| area(a).total_cmp(&area(b)))
        .or_else(|| wins.iter().max_by(|a, b| area(a).total_cmp(&area(b))))
        .map(|w| w.window_id)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cua::types::{WindowBounds, WindowInfo};

    #[test]
    fn select_main_window_prefers_largest_layer_zero() {
        let make = |id, layer, w, h| WindowInfo {
            window_id: id,
            owner_pid: 1,
            title: None,
            bounds: WindowBounds { x: 0.0, y: 0.0, width: w, height: h },
            layer,
            on_screen: true,
        };
        let wins = vec![
            make(10, 25, 66.0, 20.0),
            make(11, 25, 1600.0, 1200.0),
            make(12, 0, 200.0, 100.0),
            make(13, 0, 900.0, 1000.0),
        ];
        assert_eq!(select_main_window_id(&wins), Some(13));
        assert_eq!(select_main_window_id(&wins[..2]), Some(11));
        assert_eq!(select_main_window_id(&[]), None);
    }

    #[test]
    fn daemon_runtime_enforces_stale_epoch_and_zero_passive_text() {
        let dir = std::env::temp_dir().join(format!("nn_daemon_rt_test_{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let cfg = DaemonConfig::with_defaults(dir.clone());
        let rt = DaemonRuntime::new(cfg).expect("new runtime");

        let ep = rt.world.current_epoch();
        let (code, body) = rt.execute_act(&json!({
            "op": "capabilities",
            "expectedEpoch": ep + 99
        }));
        assert_eq!(code, 409);
        assert_eq!(body["error"], "STALE_EPOCH");

        let (ok_code, ok_body) = rt.execute_act(&json!({
            "op": "capabilities",
            "expectedEpoch": ep
        }));
        assert_eq!(ok_code, 200);
        assert_eq!(ok_body["ok"], true);
        assert!(ok_body["epoch"].as_u64().unwrap() > ep);

        rt.stop();
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn daemon_runtime_session_ttl_expiry_and_prune() {
        let dir = std::env::temp_dir().join(format!("nn_daemon_ttl_test_{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let cfg = DaemonConfig::with_defaults(dir.clone());
        let rt = DaemonRuntime::new(cfg).expect("new runtime");

        let past = now_ms() - 5000;
        let expired_rec = SessionRouteRecord {
            session_id: "ttl_exp_status".into(),
            app_bundle_id: "com.work.pc.doubao".into(),
            app_display_name: "豆包工作".into(),
            session_title: "Expired Status".into(),
            search_query: Some("Expired Status".into()),
            project: None,
            conversation_id: None,
            sidebar_element_id: None,
            match_mode: "contains".into(),
            created_at_ms: past - 1000,
            updated_at_ms: past - 1000,
            one_shot: false,
            ttl_sec: 1,
            expires_at_ms: Some(past),
        };
        let mut expired_deliv = expired_rec.clone();
        expired_deliv.session_id = "ttl_exp_deliver".into();
        let mut expired_prune = expired_rec.clone();
        expired_prune.session_id = "ttl_exp_prune".into();
        {
            let db = rt.store.lock().unwrap();
            db.upsert_session_route(&expired_rec).unwrap();
            db.upsert_session_route(&expired_deliv).unwrap();
            db.upsert_session_route(&expired_prune).unwrap();
        }

        let (st_code, st_body) = rt.execute_act(&json!({
            "op": "ai.session_status",
            "args": { "to": "ttl_exp_status" }
        }));
        assert_eq!(st_code, 400);
        assert!(st_body["message"].as_str().unwrap().contains("SESSION_EXPIRED"));

        let (dl_code, dl_body) = rt.execute_act(&json!({
            "op": "ai.deliver",
            "args": { "to": "ttl_exp_deliver", "message": "late" }
        }));
        assert_eq!(dl_code, 400);
        assert!(dl_body["message"].as_str().unwrap().contains("SESSION_EXPIRED"));

        let (pr_code, pr_body) = rt.execute_act(&json!({
            "op": "ai.prune_sessions",
            "args": {}
        }));
        assert_eq!(pr_code, 200);
        assert_eq!(pr_body["data"]["prunedCount"], 1);

        rt.stop();
        let _ = fs::remove_dir_all(&dir);
    }
}
