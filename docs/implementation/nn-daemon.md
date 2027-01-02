# `nn-daemon` Implementation Blueprint

Status: Slice 1 design and implementation contract (`scripts/native/cua/`, `scripts/native/daemon/`, `scripts/native/nn_daemon.rs`).
Owner: NNAnything unified local reasoning & desktop node runtime.

## 1. Purpose and Scope

`nn-daemon` is the standalone, single-writer local node daemon under `~/.nn-node/` that closes the full perception-to-verification loop across NNAnything's three bounded domains:

- Slice 1 (`cua`): native macOS Accessibility (`AX`) + `AXObserver` / `NSWorkspace` + on-demand `Vision.framework` OCR + `NNBIN v2` (FiLM) decision + bounded act + post-verify + AI desktop app orchestration (`Doubao`, `Gemini`, `Antigravity`).
- Slice 2 (`code`): `FSEvents`-driven repository symbol/AST index watcher + `nn-code` adapter.
- Slice 3 (`browser`): CDP-driven tab/DOM watcher + `nn-browser` adapter.

Every domain plugs into the same `DomainAdapter` trait, `WorldState` ring buffer, monotonic `epoch` fencing, `ActionLease` serializer, `EventBus` SSE fan-out, selective SQLite WAL store, and `NNBIN v2` flywheel engine.

## 2. Architecture Overview

```mermaid
flowchart TD
    Clients["CLI / Thin MCP Shim / Local Apps"] -->|"Unix socket ~/.nn-node/nn-daemon.sock (0600)\nor loopback 127.0.0.1 HTTP/SSE"| IPC["ipc.rs (HTTP/1.1 + SSE)"]
    IPC --> Core["daemon::mod (Coordinator)"]
    Core --> Lease["Per-Domain ActionLease + expected_epoch Fencing"]
    Lease --> CUA["cua::CuaEngine (Single-Writer)"]
    Lease --> AI["daemon::ai_apps (7-State FSM + ai.* Ops)"]
    Lease --> Code["Slice 2: Code Adapter (FSEvents)"]
    Lease --> Browser["Slice 3: Browser Adapter (CDP)"]

    Watch["Event-Driven Scoped Watchlist\n(AXObserver + NSWorkspace / FSEvents / CDP)"] --> Core
    CUA --> AX["macOS AX + AXManualAccessibility=true\n+ NSOpenPanel Helper"]
    CUA --> OCR["On-Demand Vision.framework OCR"]
    Core --> State["state.rs: Bounded RingBuffer (cap 64)\nMonotonic epoch + ObservationQuality"]
    State --> Bus["EventBus (since_seq replay + SSE push)"]
    Bus --> IPC

    Core --> Fly["flywheel.rs: In-Process NNBIN v2 FiLM\n(RwLock Model + 5-Gate Hot-Swap)"]
    Fly --> Store["store.rs: Selective SQLite WAL\n(Episodes, Steps, Samples, Flywheel, Receipts)"]
```

## 3. Settled Decisions (Q1–Q10)

### Q1. Independent `nn-daemon` under `~/.nn-node/`
- Default data directory: `~/.nn-node/` (overridable via `--data-dir`).
- Runtime layout:
  - `~/.nn-node/nn-daemon.sock` — Unix domain socket (`0600`).
  - `~/.nn-node/state.sqlite3` — selective SQLite WAL database (`-wal`, `-shm`).
  - `~/.nn-node/models/` — versioned `NNBIN v2` model binaries with atomic promotion.
- `nn-daemon` is a dedicated binary (`scripts/native/nn_daemon.rs`) separate from CLI tools (`nn-code`, `nn-infer`, `nn-browser`, `nn-gui`), sharing `nn_native::{nnbin, cua}` in-process without breaking any existing binary.

### Q2. Closed Execution Loop + SSE Push
Every guarded operation follows a single acyclic DAG:
1. **Perceive**: read AX tree (after `AXManualAccessibility = true` unlock for Chromium/Electron apps) with on-demand `Vision.framework` OCR only when AX reports blind spot / partial bounds or caller requests OCR.
2. **World-State**: update the target's bounded in-memory snapshot, compute `ObservationQuality`, bump monotonic `epoch`, and emit typed transitions to `EventBus`.
3. **Decide (`NNBIN v2`)**: project `CandidateIR` and run in-process FiLM `NNBIN v2` inference (with `supportedGoals` OOD check and `Temperature Scaling` confidence gate).
4. **Bounded Act**: acquire per-domain `ActionLease`, verify `expected_epoch`, execute native AX/HID/OpenPanel action with LIFO held-input cleanup.
5. **Post-Verify**: compute `AxStateDelta` (and post-send / post-dismiss verification), persist action episode/receipt to SQLite WAL, and push SSE events to subscribers.

### Q3. Event-Driven Scoped Watchlist (Zero 24/7 Polling)
- Only explicitly registered targets (`POST /v1/watch`) are monitored.
- Platform watchers:
  - `cua`: macOS `AXObserverCreate` subscribing to `AXFocusedUIElementChanged`, `AXValueChanged`, `AXTitleChanged`, `AXWindowCreated`, `AXMainWindowChanged`, `AXUIElementDestroyed`, plus `NSWorkspaceDidActivateApplicationNotification` filtered strictly to watched PIDs/bundle IDs.
  - `code` (Slice 2): `FSEvents`.
  - `browser` (Slice 3): CDP events.
- Callbacks emit typed `RawCuaWatchEvent { pid, bundle_id, notification, timestamp_ms }` over a bounded `std::sync::mpsc::SyncSender` (`try_send`, never blocking the `CFRunLoop`).
- No background 24/7 polling loops and no background periodic screenshots. Vision OCR is strictly on-demand.

### Q4. Consolidated In-Process CUA `Single-Writer`
- Verified `ha-cua` runtime is consolidated into `scripts/native/cua/` (`types`, `tables`, `geometry`, `grants`, `engine`, `candidate_ir`, `ax_diff`, `chat_parser`, `nn_client`, `platform/{mod,macos,macos_watcher,macos_objc_shim.m}`).
- Compiled via `scripts/native/build.rs` with clang flags `-ObjC -fobjc-arc -O2 -Wall -Wextra -Werror -mmacosx-version-min=14.0`, linking `Foundation`, `AppKit`, `ApplicationServices`, `CoreGraphics`, `CoreFoundation`, `ImageIO`, `ScreenCaptureKit`, `UniformTypeIdentifiers`, and `Vision`.
- Key macOS L0 upgrades:
  1. `AXManualAccessibility = true` unlock before walking `ax_tree` (exposes hidden `AXWebArea` DOM inputs, buttons, and replies in Chromium/Electron apps such as Doubao and Antigravity; ignores `kAXErrorAttributeUnsupported` cleanly).
  2. Event-driven `MacosCuaWatcher` (`AXObserver` + `NSWorkspace`) with clean `start` / `watch_app` / `unwatch_app` / `stop` lifecycle and `Drop` cleanup.
  3. `open_panel_select_folder(pid, path)` helper driving active `AXSheet`/`AXDialog` open panels via `Cmd+Shift+G` -> paste path (with clipboard save/restore) -> `Return` (Go) -> settle -> `Return` (Open) -> verify sheet dismissed.

### Q5. IPC Transport: Unix Socket (`0600`) + Loopback HTTP/SSE + Thin MCP Shim
- Primary IPC: Unix domain socket `~/.nn-node/nn-daemon.sock` with strict `0600` file permissions.
- Optional loopback HTTP/1.1 + SSE listener on `127.0.0.1:<port>` (hard-rejecting any non-loopback bind address or Host).
- Core endpoints:
  - `GET /health`
  - `GET /v1/state` and `GET /v1/state/<domain>` (`<1ms` cached world-state + `epoch` + `ObservationQuality`)
  - `POST /v1/watch` (register/unregister watched apps/targets)
  - `GET /v1/events?since=<seq>&domain=<domain>` (`text/event-stream` SSE with replay from ring buffer)
  - `POST /v1/act` (single-actor lease + `expected_epoch` fencing, dispatches CUA ops and `ai.*` ops)
  - `POST /v2/decide`, `POST /v2/sample`, `POST /v2/train` (compatible with `nn-infer` v2 contract)
- `nn-daemon mcp` runs a thin stdio MCP shim forwarding `nn_state`, `nn_watch`, `nn_act`, `nn_ai_turn`, and `nn_train` over the Unix socket to the running daemon.

### Q6. Per-Domain `ActionLease` + `expected_epoch` Fencing
- Each domain owns a dedicated `ActionLease` mutex; `cua` enforces strict single-actor desktop serialization so concurrent clients never interleave mouse/keyboard/clipboard actions.
- State snapshots carry a monotonic `epoch: u64`.
- Mutating requests passing `expected_epoch` are checked under the lease before acting; stale callers fail closed with `STALE_EPOCH` and zero side effects.

### Q7. Bounded In-Memory Ring Buffer vs Selective SQLite WAL Persistence
- In-memory state (`state.rs`): bounded `RingBuffer` per watched target (`cap = 64` frames). Holds transient `AxTreeResult`, `ObservationQuality`, and derived deltas for `<1ms` reads and SSE replay.
- Persistent storage (`store.rs`, SQLite WAL): stores ONLY:
  - Executed action `episodes`
  - `decision_steps`
  - Teacher-labeled competitive `samples`
  - `flywheel_cycles` audit records
  - Subscribed semantic event receipts (IDs/types/timestamps/metadata)
- Hard privacy invariant: passive screen snapshots, raw chat transcripts, and non-acted desktop text are NEVER archived to SQLite.

### Q8. Offline / Idle 5-Gate `NNBIN v2` Hot-Swap
- In-process `RwLock<nnbin::Model>` serves `decide` with zero external sidecar hops.
- Incremental training (`POST /v2/train` or idle schedule) applies:
  1. Weight Anchoring (`MAP` anchor loss) + Experience Replay to prevent catastrophic forgetting.
  2. Single-parameter `Temperature Scaling` calibration (`dev_groups >= min_dev_groups`).
  3. `supportedGoals` OOD gate.
  4. Five-gate `Automated Blessing Gate` (strict improvement in Top-1 / recovery / cost, zero anchor regressions, calibration gate, collision check, reload parity).
  5. Atomic write-rename on disk + atomic `RwLock` swap in memory.
- Candidates that do not pass all gates remain `uncalibrated/not_applied`.

### Q9. LaunchAgent + Stable Signed macOS Identity
- Installed via `scripts/install-nn-daemon.mjs`, generating `com.nnanything.daemon.plist` pointing to a fixed signed executable path so TCC Accessibility & Screen Recording grants persist across rebuilds/updates.
- Pre-install gate verifies a real non-ad-hoc `codesign -dv` signature; ad-hoc signing (`codesign -s -`) is strictly forbidden.

### Q10. Fail-Fast Client Discovery, 7-State AI App FSM, and Unified `ai.*` Ops
- Fail-fast client discovery: CLI subcommands (`status`, `state`, `watch`, `events`, `act`, `train`, `ai`) and `nn-daemon mcp` connect directly to `~/.nn-node/nn-daemon.sock` (or `--socket`). If the socket is missing or stopped, they exit non-zero immediately with explicit start instructions and NEVER spawn orphan daemons.
- 7-State AI App Perception FSM (`AiTurnState`):

```mermaid
stateDiagram-v2
    [*] --> Idle
    Idle --> Generating: prompt submitted / Stop visible
    Generating --> NeedsChoice: choice options detected
    Generating --> NeedsInput: follow-up input requested
    Generating --> NeedsApproval: Allow/Approve/Proceed/Deny detected
    Generating --> Completed: 3-signal gate (no Stop + quiet >= 2 ticks + changed from baseline)
    Generating --> Error: error banner / timeout / app crash
    NeedsChoice --> Generating: ai.answer_choice
    NeedsInput --> Generating: ai.answer_choice (text)
    NeedsApproval --> Generating: explicit user/caller approval
    Completed --> Idle: ai.new_topic
    Error --> Idle: ai.new_topic / recover
```

- Pure classifier `classify_ai_turn_state` extracts structured `{ question, options: [{ option_id, label, recommended, element_id, bounds }], source }` and NEVER auto-clicks choices or approvals.
- 4 Unified Single-Request `ai.*` Operations (routed by declarative `AI_APP_CAPABILITY_TABLE` via `appsdk_table_engine`, zero hardcoded `if bundle_id == ...` policy branches):
  - `ai.new_topic`: native local HTTP `ConversationService/CreateConversation` for Antigravity when LS address + CSRF token are present; otherwise `AXManualAccessibility` + trained `NNBIN v2` (`intent: "new_topic"`) verifying empty composer + active project header.
  - `ai.ask_turn`: fail-closed `COMPOSER_NOT_EMPTY` draft guard -> `NNBIN v2` composer resolution -> paste & submit -> poll 7-state FSM -> early return on `NeedsChoice` / `NeedsInput` / `NeedsApproval` -> 3-tier lossless extraction (`Copy` + clipboard restore -> AX delta -> Vision OCR fallback).
  - `ai.answer_choice`: executes caller's explicit option or follow-up text via `NNBIN v2` / AX with optional `expected_epoch` fencing and returns post-action `AxStateDelta`.
  - `ai.attach_folder`: opens attach-folder control via trained CUA -> drives macOS `open_panel_select_folder` (`NSOpenPanel`) -> verifies folder badge in AX (with optional prompt-tool fallback).

| App | Bundle ID | `needs_manual_ax` | `native_topic_api` | `supports_attach_folder` | `folder_method` |
| --- | --- | --- | --- | --- | --- |
| Doubao Work | `com.work.pc.doubao` | `true` | `Cua` | `false` / capability-gated | `OpenPanel` |
| Gemini | `com.google.GeminiMacOS` | `false` | `Cua` | `true` | `OpenPanel` / `PromptTool` |
| Antigravity | `com.google.antigravity` | `true` | `AntigravityConversationService` (fallback `Cua`) | `true` | `OpenPanel` |

## 4. Module Ownership and File Layout

| Path | Responsibility |
| --- | --- |
| `scripts/native/build.rs` | Compiles `cua/platform/macos_objc_shim.m` with `-Werror` and links macOS frameworks |
| `scripts/native/cua/` | Consolidated single-writer CUA runtime, `CandidateIR`, `chat_parser`, `AXManualAccessibility`, `MacosCuaWatcher`, `open_panel_select_folder` |
| `scripts/native/daemon/domain.rs` | `DomainKind` (`Cua`, `Code`, `Browser`) and `DomainAdapter` trait |
| `scripts/native/daemon/state.rs` | Bounded `RingBuffer`, monotonic `epoch`, `ActionLease`, `expected_epoch` fencing, `EventBus` |
| `scripts/native/daemon/store.rs` | Selective SQLite WAL persistence (`episodes`, `decision_steps`, samples, `flywheel_cycles`, receipts) |
| `scripts/native/daemon/flywheel.rs` | In-process `NNBIN v2` FiLM inference, training, calibration, 5-gate hot-swap |
| `scripts/native/daemon/ai_apps.rs` | `AI_APP_CAPABILITY_TABLE`, 7-state FSM classifier, `ai.*` unified operations |
| `scripts/native/daemon/ipc.rs` | Pure `std` HTTP/1.1 + SSE server on Unix socket (`0600`) and loopback `127.0.0.1` |
| `scripts/native/daemon/mod.rs` | Watch event debouncing -> World-State -> `chat_parser` mention delta -> `ai_apps` transition -> `EventBus` |
| `scripts/native/nn_daemon.rs` | CLI entrypoint (`serve`, `status`, `state`, `watch`, `events`, `act`, `train`, `ai`, `mcp`) |
| `scripts/install-nn-daemon.mjs` | LaunchAgent installer enforcing stable non-ad-hoc macOS code signature |

## 5. Safety Invariants

1. Single-writer desktop control via `ActionLease` mutex; stale `expected_epoch` always fails closed.
2. Zero passive screen or chat text persisted to SQLite WAL.
3. Zero 24/7 polling loops and zero background screenshots.
4. Zero auto-clicking of choices, inputs, or approvals (`NeedsChoice` / `NeedsInput` / `NeedsApproval`).
5. Zero ad-hoc signing (`codesign -s -`) in daemon installation.
6. Zero orphan daemon spawning from CLI or MCP shim clients.
7. Non-loopback HTTP binds/hosts are rejected at startup.
8. Existing binaries (`nn-code`, `nn-infer`, `nn-browser`, `nn-gui`) remain intact with zero regressions.
