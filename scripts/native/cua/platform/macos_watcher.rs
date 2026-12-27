//! Event-driven macOS `AXObserver` + `NSWorkspace` watcher for explicitly watched apps.
//! Zero 24/7 polling and zero background screenshots.

use crate::cua::types::{CuaError, CuaErrorCode, RawCuaWatchEvent};
use core_foundation_sys::base::{kCFAllocatorDefault, CFIndex, CFRelease, CFTypeRef};
use core_foundation_sys::runloop::{
    kCFRunLoopDefaultMode, CFRunLoopAddSource, CFRunLoopGetCurrent, CFRunLoopRef,
    CFRunLoopRemoveSource, CFRunLoopRun, CFRunLoopSourceContext, CFRunLoopSourceCreate,
    CFRunLoopSourceRef, CFRunLoopSourceSignal, CFRunLoopStop, CFRunLoopWakeUp,
};
use core_foundation_sys::string::{kCFStringEncodingUTF8, CFStringCreateWithCString, CFStringRef};
use std::collections::{HashMap, HashSet, VecDeque};
use std::ffi::{c_char, c_void, CStr, CString};
use std::ptr;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc::{self, SyncSender};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

type AXUIElementRef = *const c_void;
type AXObserverRef = *mut c_void;
type AXObserverCallback = extern "C" fn(
    observer: AXObserverRef,
    element: AXUIElementRef,
    notification: CFStringRef,
    refcon: *mut c_void,
);

type WorkspaceCallback = extern "C" fn(
    pid: i32,
    bundle_id: *const c_char,
    notification: *const c_char,
    timestamp_ms: u64,
    ctx: *mut c_void,
);

const WATCHED_AX_NOTIFICATIONS: &[&str] = &[
    "AXFocusedUIElementChanged",
    "AXValueChanged",
    "AXTitleChanged",
    "AXWindowCreated",
    "AXMainWindowChanged",
    "AXUIElementDestroyed",
];

const K_AX_ERROR_SUCCESS: i32 = 0;
const K_AX_ERROR_CANNOT_COMPLETE: i32 = -25204;
const K_AX_ERROR_ATTRIBUTE_UNSUPPORTED: i32 = -25205;
const K_AX_ERROR_NOTIFICATION_UNSUPPORTED: i32 = -25208;
const K_AX_ERROR_NOTIFICATION_ALREADY_REGISTERED: i32 = -25209;
const K_AX_ERROR_NO_VALUE: i32 = -25212;

extern "C" {
    fn AXUIElementCreateApplication(pid: i32) -> AXUIElementRef;
    fn AXObserverCreate(
        application: i32,
        callback: AXObserverCallback,
        out_observer: *mut AXObserverRef,
    ) -> i32;
    fn AXObserverAddNotification(
        observer: AXObserverRef,
        element: AXUIElementRef,
        notification: CFStringRef,
        refcon: *mut c_void,
    ) -> i32;
    fn AXObserverRemoveNotification(
        observer: AXObserverRef,
        element: AXUIElementRef,
        notification: CFStringRef,
    ) -> i32;
    fn AXObserverGetRunLoopSource(observer: AXObserverRef) -> CFRunLoopSourceRef;

    fn ha_cua_workspace_watch_start(cb: WorkspaceCallback, ctx: *mut c_void) -> *mut c_void;
    fn ha_cua_workspace_watch_stop(handle: *mut c_void);
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn make_cf_string(s: &str) -> Result<CFStringRef, CuaError> {
    let cs = CString::new(s).map_err(|_| CuaError::invalid("notification contains NUL byte"))?;
    let ptr = unsafe { CFStringCreateWithCString(kCFAllocatorDefault, cs.as_ptr(), kCFStringEncodingUTF8) };
    if ptr.is_null() {
        Err(CuaError::new(
            CuaErrorCode::InternalError,
            format!("CFString allocation failed for `{s}`"),
        ))
    } else {
        Ok(ptr)
    }
}

fn cf_string_to_rust(s: CFStringRef) -> Option<String> {
    super::macos::cf_to_string(s as *const c_void)
}

enum WatchCommand {
    Add {
        pid: i32,
        bundle_id: Option<String>,
        reply: mpsc::SyncSender<Result<Vec<String>, CuaError>>,
    },
    Remove {
        pid: i32,
        reply: mpsc::SyncSender<Result<bool, CuaError>>,
    },
    Stop,
}

#[derive(Default)]
struct WatchFilter {
    pids: HashMap<i32, Option<String>>,
    bundle_ids: HashSet<String>,
}

struct WorkspaceCtx {
    tx: SyncSender<RawCuaWatchEvent>,
    filter: Arc<Mutex<WatchFilter>>,
}

struct ObserverRefcon {
    pid: i32,
    bundle_id: Option<String>,
    tx: SyncSender<RawCuaWatchEvent>,
}

struct WatchedApp {
    observer: AXObserverRef,
    app_el: AXUIElementRef,
    registered: Vec<String>,
    _refcon: Box<ObserverRefcon>,
}

// Safety: `WatchedApp` is created, mutated, and dropped exclusively on the watcher CFRunLoop thread.
unsafe impl Send for WatchedApp {}

impl Drop for WatchedApp {
    fn drop(&mut self) {
        unsafe {
            for notif in &self.registered {
                if let Ok(cf_notif) = make_cf_string(notif) {
                    let _ = AXObserverRemoveNotification(self.observer, self.app_el, cf_notif);
                    CFRelease(cf_notif as CFTypeRef);
                }
            }
            let src = AXObserverGetRunLoopSource(self.observer);
            if !src.is_null() {
                CFRunLoopRemoveSource(CFRunLoopGetCurrent(), src, kCFRunLoopDefaultMode);
            }
            CFRelease(self.app_el);
            CFRelease(self.observer as CFTypeRef);
        }
    }
}

struct RunLoopState {
    commands: Mutex<VecDeque<WatchCommand>>,
    run_loop: AtomicUsize,
    wake_source: AtomicUsize,
    tx: SyncSender<RawCuaWatchEvent>,
    filter: Arc<Mutex<WatchFilter>>,
    watched: Mutex<HashMap<i32, WatchedApp>>,
}

extern "C" fn ax_observer_cb(
    _observer: AXObserverRef,
    _element: AXUIElementRef,
    notification: CFStringRef,
    refcon: *mut c_void,
) {
    if refcon.is_null() {
        return;
    }
    let Some(notif) = cf_string_to_rust(notification) else {
        return;
    };
    let entry = unsafe { &*(refcon as *const ObserverRefcon) };
    let ev = RawCuaWatchEvent {
        pid: entry.pid,
        bundle_id: entry.bundle_id.clone(),
        notification: notif,
        timestamp_ms: now_ms(),
    };
    let _ = entry.tx.try_send(ev);
}

extern "C" fn workspace_notify_cb(
    pid: i32,
    bundle_id: *const c_char,
    notification: *const c_char,
    timestamp_ms: u64,
    ctx: *mut c_void,
) {
    if ctx.is_null() || notification.is_null() {
        return;
    }
    let wctx = unsafe { &*(ctx as *const WorkspaceCtx) };
    let incoming_bundle = if bundle_id.is_null() {
        None
    } else {
        Some(unsafe { CStr::from_ptr(bundle_id) }.to_string_lossy().into_owned())
    };
    let matched_bundle = match wctx.filter.lock() {
        Ok(guard) => {
            if let Some(tracked_bid) = guard.pids.get(&pid) {
                Some(tracked_bid.clone().or(incoming_bundle))
            } else if let Some(ref bid) = incoming_bundle {
                if guard.bundle_ids.contains(bid) {
                    Some(Some(bid.clone()))
                } else {
                    None
                }
            } else {
                None
            }
        }
        Err(_) => None,
    };
    let Some(resolved_bundle) = matched_bundle else {
        return;
    };
    let notif = unsafe { CStr::from_ptr(notification) }.to_string_lossy().into_owned();
    let ev = RawCuaWatchEvent {
        pid,
        bundle_id: resolved_bundle,
        notification: notif,
        timestamp_ms,
    };
    let _ = wctx.tx.try_send(ev);
}

extern "C" fn runloop_source_perform(info: *const c_void) {
    if info.is_null() {
        return;
    }
    let state = unsafe { &*(info as *const RunLoopState) };
    let drained: Vec<WatchCommand> = match state.commands.lock() {
        Ok(mut q) => q.drain(..).collect(),
        Err(_) => return,
    };

    for cmd in drained {
        match cmd {
            WatchCommand::Add { pid, bundle_id, reply } => {
                let res = attach_pid(state, pid, bundle_id);
                let _ = reply.try_send(res);
            }
            WatchCommand::Remove { pid, reply } => {
                let res = detach_pid(state, pid);
                let _ = reply.try_send(res);
            }
            WatchCommand::Stop => {
                if let Ok(mut map) = state.watched.lock() {
                    map.clear();
                };
                if let Ok(mut f) = state.filter.lock() {
                    f.pids.clear();
                    f.bundle_ids.clear();
                }
                let rl = state.run_loop.load(Ordering::Acquire) as CFRunLoopRef;
                if !rl.is_null() {
                    unsafe {
                        CFRunLoopStop(rl);
                    }
                }
                return;
            }
        }
    }
}

fn attach_pid(
    state: &RunLoopState,
    pid: i32,
    bundle_id: Option<String>,
) -> Result<Vec<String>, CuaError> {
    if pid <= 0 {
        return Err(CuaError::invalid(format!("Invalid watch pid: {pid}")));
    }
    // Re-register cleanly if already watched.
    let _ = detach_pid(state, pid);

    let mut observer: AXObserverRef = ptr::null_mut();
    let create_rc = unsafe { AXObserverCreate(pid, ax_observer_cb, &mut observer) };
    if create_rc != K_AX_ERROR_SUCCESS || observer.is_null() {
        return Err(CuaError::new(
            CuaErrorCode::ElementUnavailable,
            format!("AXObserverCreate failed for pid {pid} with AXError {create_rc}"),
        ));
    }

    let app_el = unsafe { AXUIElementCreateApplication(pid) };
    if app_el.is_null() {
        unsafe {
            CFRelease(observer as CFTypeRef);
        }
        return Err(CuaError::new(
            CuaErrorCode::ElementUnavailable,
            format!("AXUIElementCreateApplication returned null for pid {pid}"),
        ));
    }

    let mut refcon = Box::new(ObserverRefcon {
        pid,
        bundle_id: bundle_id.clone(),
        tx: state.tx.clone(),
    });
    let refcon_ptr: *mut c_void = (&mut *refcon as *mut ObserverRefcon).cast();

    let mut registered = Vec::new();
    let mut fatal_err: Option<i32> = None;
    for notif in WATCHED_AX_NOTIFICATIONS {
        let cf_notif = match make_cf_string(notif) {
            Ok(s) => s,
            Err(err) => {
                drop(WatchedApp {
                    observer,
                    app_el,
                    registered,
                    _refcon: refcon,
                });
                return Err(err);
            }
        };
        let rc = unsafe { AXObserverAddNotification(observer, app_el, cf_notif, refcon_ptr) };
        unsafe {
            CFRelease(cf_notif as CFTypeRef);
        }
        match rc {
            K_AX_ERROR_SUCCESS | K_AX_ERROR_NOTIFICATION_ALREADY_REGISTERED => {
                registered.push((*notif).to_string());
            }
            K_AX_ERROR_NOTIFICATION_UNSUPPORTED
            | K_AX_ERROR_ATTRIBUTE_UNSUPPORTED
            | K_AX_ERROR_NO_VALUE
            | K_AX_ERROR_CANNOT_COMPLETE => {
                // Skip individual unsupported notifications gracefully.
            }
            other => {
                if fatal_err.is_none() {
                    fatal_err = Some(other);
                }
            }
        }
    }

    if registered.is_empty() {
        drop(WatchedApp {
            observer,
            app_el,
            registered,
            _refcon: refcon,
        });
        let code = fatal_err.unwrap_or(K_AX_ERROR_NOTIFICATION_UNSUPPORTED);
        return Err(CuaError::new(
            CuaErrorCode::ElementUnavailable,
            format!("AXObserver attached 0 notifications for pid {pid} (AXError {code})"),
        ));
    }

    let src = unsafe { AXObserverGetRunLoopSource(observer) };
    if src.is_null() {
        drop(WatchedApp {
            observer,
            app_el,
            registered,
            _refcon: refcon,
        });
        return Err(CuaError::new(
            CuaErrorCode::InternalError,
            format!("AXObserverGetRunLoopSource returned null for pid {pid}"),
        ));
    }
    unsafe {
        CFRunLoopAddSource(CFRunLoopGetCurrent(), src, kCFRunLoopDefaultMode);
    }

    let out = registered.clone();
    if let Ok(mut map) = state.watched.lock() {
        map.insert(
            pid,
            WatchedApp {
                observer,
                app_el,
                registered,
                _refcon: refcon,
            },
        );
    }
    if let Ok(mut f) = state.filter.lock() {
        if let Some(ref bid) = bundle_id {
            if !bid.trim().is_empty() {
                f.bundle_ids.insert(bid.clone());
            }
        }
        f.pids.insert(pid, bundle_id);
    }
    Ok(out)
}

fn detach_pid(state: &RunLoopState, pid: i32) -> Result<bool, CuaError> {
    let removed = state
        .watched
        .lock()
        .map_err(|_| CuaError::new(CuaErrorCode::InternalError, "watcher map poisoned"))?
        .remove(&pid);
    if let Ok(mut f) = state.filter.lock() {
        let old_bid = f.pids.remove(&pid).flatten();
        if let Some(bid) = old_bid {
            let still_used = f.pids.values().any(|v| v.as_deref() == Some(bid.as_str()));
            if !still_used {
                f.bundle_ids.remove(&bid);
            }
        }
    }
    Ok(removed.is_some())
}

pub struct MacosCuaWatcher {
    state: Arc<RunLoopState>,
    workspace_handle: usize,
    workspace_ctx: usize,
    thread: Option<JoinHandle<()>>,
}

impl MacosCuaWatcher {
    pub fn start(tx: SyncSender<RawCuaWatchEvent>) -> Result<Self, CuaError> {
        let filter = Arc::new(Mutex::new(WatchFilter::default()));
        let (ready_tx, ready_rx) = mpsc::sync_channel::<Result<(usize, usize, Arc<RunLoopState>), CuaError>>(1);
        let thread_tx = tx.clone();
        let thread_filter = Arc::clone(&filter);

        let handle = thread::Builder::new()
            .name("nn-cua-ax-watcher".to_string())
            .spawn(move || {
                let state = Arc::new(RunLoopState {
                    commands: Mutex::new(VecDeque::new()),
                    run_loop: AtomicUsize::new(0),
                    wake_source: AtomicUsize::new(0),
                    tx: thread_tx,
                    filter: thread_filter,
                    watched: Mutex::new(HashMap::new()),
                });

                let rl = unsafe { CFRunLoopGetCurrent() };
                if rl.is_null() {
                    let _ = ready_tx.try_send(Err(CuaError::new(
                        CuaErrorCode::InternalError,
                        "CFRunLoopGetCurrent returned null",
                    )));
                    return;
                }

                let mut ctx = CFRunLoopSourceContext {
                    version: 0 as CFIndex,
                    info: Arc::as_ptr(&state) as *mut c_void,
                    retain: None,
                    release: None,
                    copyDescription: None,
                    equal: None,
                    hash: None,
                    schedule: None,
                    cancel: None,
                    perform: runloop_source_perform,
                };
                let wake_src = unsafe { CFRunLoopSourceCreate(kCFAllocatorDefault, 0, &mut ctx) };
                if wake_src.is_null() {
                    let _ = ready_tx.try_send(Err(CuaError::new(
                        CuaErrorCode::InternalError,
                        "CFRunLoopSourceCreate failed",
                    )));
                    return;
                }
                unsafe {
                    CFRunLoopAddSource(rl, wake_src, kCFRunLoopDefaultMode);
                }

                state.run_loop.store(rl as usize, Ordering::Release);
                state.wake_source.store(wake_src as usize, Ordering::Release);

                let _ = ready_tx.try_send(Ok((rl as usize, wake_src as usize, Arc::clone(&state))));

                unsafe {
                    CFRunLoopRun();
                    CFRunLoopRemoveSource(rl, wake_src, kCFRunLoopDefaultMode);
                    CFRelease(wake_src as CFTypeRef);
                }

                if let Ok(mut map) = state.watched.lock() {
                    map.clear();
                };
            })
            .map_err(|err| {
                CuaError::new(
                    CuaErrorCode::InternalError,
                    format!("Failed to spawn AXObserver watcher thread: {err}"),
                )
            })?;

        let (_rl, _wake, state) = ready_rx
            .recv_timeout(Duration::from_secs(3))
            .map_err(|_| CuaError::new(CuaErrorCode::InternalError, "AXObserver watcher failed to start"))??;

        let ws_ctx_box = Box::new(WorkspaceCtx { tx, filter });
        let ws_ctx_ptr = Box::into_raw(ws_ctx_box);
        let ws_handle = unsafe { ha_cua_workspace_watch_start(workspace_notify_cb, ws_ctx_ptr.cast()) };
        if ws_handle.is_null() {
            unsafe {
                drop(Box::from_raw(ws_ctx_ptr));
            }
            let mut watcher = Self {
                state,
                workspace_handle: 0,
                workspace_ctx: 0,
                thread: Some(handle),
            };
            watcher.stop();
            return Err(CuaError::new(
                CuaErrorCode::InternalError,
                "Failed to register NSWorkspace observer",
            ));
        }

        Ok(Self {
            state,
            workspace_handle: ws_handle as usize,
            workspace_ctx: ws_ctx_ptr as usize,
            thread: Some(handle),
        })
    }

    fn signal(&self) {
        let rl = self.state.run_loop.load(Ordering::Acquire) as CFRunLoopRef;
        let src = self.state.wake_source.load(Ordering::Acquire) as CFRunLoopSourceRef;
        if !rl.is_null() && !src.is_null() {
            unsafe {
                CFRunLoopSourceSignal(src);
                CFRunLoopWakeUp(rl);
            }
        }
    }

    pub fn watch_app(&self, pid: i32, bundle_id: Option<String>) -> Result<Vec<String>, CuaError> {
        let (reply_tx, reply_rx) = mpsc::sync_channel(1);
        {
            let mut q = self
                .state
                .commands
                .lock()
                .map_err(|_| CuaError::new(CuaErrorCode::InternalError, "watcher queue poisoned"))?;
            q.push_back(WatchCommand::Add {
                pid,
                bundle_id,
                reply: reply_tx,
            });
        }
        self.signal();
        reply_rx
            .recv_timeout(Duration::from_secs(3))
            .map_err(|_| CuaError::new(CuaErrorCode::InternalError, "Timed out attaching AXObserver"))?
    }

    pub fn unwatch_app(&self, pid: i32) -> Result<bool, CuaError> {
        let (reply_tx, reply_rx) = mpsc::sync_channel(1);
        {
            let mut q = self
                .state
                .commands
                .lock()
                .map_err(|_| CuaError::new(CuaErrorCode::InternalError, "watcher queue poisoned"))?;
            q.push_back(WatchCommand::Remove {
                pid,
                reply: reply_tx,
            });
        }
        self.signal();
        reply_rx
            .recv_timeout(Duration::from_secs(3))
            .map_err(|_| CuaError::new(CuaErrorCode::InternalError, "Timed out detaching AXObserver"))?
    }

    pub fn watched_pids(&self) -> Vec<i32> {
        self.state
            .filter
            .lock()
            .map(|f| {
                let mut pids: Vec<i32> = f.pids.keys().copied().collect();
                pids.sort_unstable();
                pids
            })
            .unwrap_or_default()
    }

    pub fn watched_notifications() -> &'static [&'static str] {
        WATCHED_AX_NOTIFICATIONS
    }

    pub fn stop(&mut self) {
        if self.workspace_handle != 0 {
            let ws_handle = self.workspace_handle as *mut c_void;
            self.workspace_handle = 0;
            unsafe {
                ha_cua_workspace_watch_stop(ws_handle);
            }
        }
        if self.workspace_ctx != 0 {
            let ws_ctx_ptr = self.workspace_ctx as *mut WorkspaceCtx;
            self.workspace_ctx = 0;
            unsafe {
                drop(Box::from_raw(ws_ctx_ptr));
            }
        }
        if let Some(join) = self.thread.take() {
            if let Ok(mut q) = self.state.commands.lock() {
                q.push_back(WatchCommand::Stop);
            }
            self.signal();
            let _ = join.join();
        }
    }
}

impl Drop for MacosCuaWatcher {
    fn drop(&mut self) {
        self.stop();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn watcher_starts_and_stops_cleanly_without_polling() {
        let (tx, _rx) = mpsc::sync_channel::<RawCuaWatchEvent>(16);
        let mut watcher = MacosCuaWatcher::start(tx).expect("watcher starts");
        assert!(watcher.watched_pids().is_empty());
        assert_eq!(MacosCuaWatcher::watched_notifications().len(), 6);
        assert!(watcher.watch_app(-1, None).is_err());
        watcher.stop();
        assert!(watcher.watched_pids().is_empty());
    }
}
