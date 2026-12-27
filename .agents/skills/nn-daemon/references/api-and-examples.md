# `nn-daemon` API, FSM, CUA & `NNBIN v2` Reference

This document holds full wire contracts, declarative capability tables, multi-step CUA/WeChat JSON payloads, and `NNBIN v2` 5-gate training criteria for `nn-daemon`.

## 1. Runtime Layout & Startup Options

Default data directory: `~/.nn-node/` (overridable via `NN_NODE_DIR` or `--data-dir`).

| Artifact | Default Path | Purpose |
| --- | --- | --- |
| Unix domain socket | `~/.nn-node/nn-daemon.sock` (`0600`) | Primary owner-only IPC (`NN_DAEMON_SOCKET` or `--socket`) |
| SQLite WAL store | `~/.nn-node/state.sqlite3` (`-wal`, `-shm`) | Selective persistence: `episodes`, `decision_steps`, `flywheel_cycles`, sanitized `event_receipts` |
| Active model | `~/.nn-node/models/automa-rpa-v2.nnbin` | In-process `RwLock<Model>` (`NNBIN v2` FiLM), atomic write-rename promotion |
| CUA grant state | `~/.nn-node/cua/grants.json` | Per-app allow/deny consent grants |

### `nn-daemon serve` Flags

- `--socket <path>` — Unix socket path (default `<data-dir>/nn-daemon.sock`).
- `--http <addr>` — Optional loopback-only HTTP/1.1 + SSE listener (`127.0.0.1:<port>` or `[::1]:<port>`). Non-loopback binds (`0.0.0.0`, LAN IPs) are rejected at startup.
- `--data-dir <dir>` — Override `~/.nn-node`.
- `--model <path>` — Override `<data-dir>/models/automa-rpa-v2.nnbin`.

### LaunchAgent Installation (`scripts/install-nn-daemon.mjs`)

```bash
# Preview generated plist without writing/loading
node scripts/install-nn-daemon.mjs --binary /abs/path/to/signed/nn-daemon --http 127.0.0.1:17895 --print-only

# Install and load gui/<uid>/com.nnanything.daemon
node scripts/install-nn-daemon.mjs --binary /abs/path/to/signed/nn-daemon --data-dir ~/.nn-node --http 127.0.0.1:17895 --load
```

Pre-install gate checks `codesign -dv --verbose=2` and `codesign --verify --strict`. It rejects `Signature=adhoc` or missing `Authority=` lines so macOS Accessibility / Screen Recording TCC grants persist across rebuilds.

## 2. HTTP / Unix Socket / SSE Endpoints

| Method | Path | Request Body / Query | Response |
| --- | --- | --- | --- |
| `GET` | `/health` | — | `{ status, epoch, uptimeMs, socket, dataDir, model, permissions, watchCount, watchedPids, subscribers, latestEventSeq, dbCounts }` |
| `GET` | `/v1/state` | — | `{ epoch, ringBufferCap: 64, domains: { cua, code, browser } }` |
| `GET` | `/v1/state/<domain>` | `domain ∈ { cua, code, browser }` | `{ domain, epoch, quality, watchCount, targets }` (`<1ms` cached read) |
| `GET` | `/v1/watches` | — | `{ ok: true, watches: WatchTarget[] }` |
| `POST` | `/v1/watch` | `{ action: "add"\|"remove"\|"list", domain?, bundleId?, app?, pid?, mode?, targetId?, path?, label? }` | `add` attaches `AXObserver` + warms initial frame; `remove` detaches cleanly |
| `GET` | `/v1/events` | `?since=<seq>&domain=<domain>` | `text/event-stream` SSE (`id: <seq>`, `event: <kind>`, `data: <DaemonEvent JSON>`), 15s keepalive |
| `POST` | `/v1/act` | `{ op, domain?, expectedEpoch?, args? }` | `{ ok, op, domain, epoch, data }` or `409 STALE_EPOCH` |
| `POST` | `/v2/decide` | `{ model?, goal_vec[16], threshold?, allow_uncalibrated_eval?, candidates[] }` | `{ decision, reason, chosen_cand_id, chosen_idx, calibrated, temperature, confidence, candidates[], model_digest }` |
| `POST` | `/v2/sample` | `{ source_family, split_bucket, is_anchor?, evidence_anchor?, goal_vec[16], candidates[], gold_idx }` | `{ ok, decision_id, competitive }` |
| `POST` | `/v2/train` | `{ promote?, epochs?, target_loss?, lr?, lambda_anchor?, replay_ratio?, min_dev_groups? }` | Full gate verdict, calibration metrics, digests, and `outcome` |

### Thin MCP Stdio Shim (`nn-daemon mcp`)

Forwards JSON-RPC `2024-11-05` calls directly over the Unix socket (never spawns a daemon):

| MCP Tool | Upstream Endpoint | Required Args |
| --- | --- | --- |
| `nn_state` | `GET /v1/state[/<domain>]` | — |
| `nn_watch` | `POST /v1/watch` | `action` (`add` / `remove` / `list`) |
| `nn_act` | `POST /v1/act` | `op` |
| `nn_ai_turn` | `POST /v1/act` | `op` (default `ai.ask_turn`), `app`, `prompt` / `args` |
| `nn_train` | `POST /v2/train` | — |

## 3. AI Desktop App Capability Table (`AI_APP_CAPABILITY_TABLE`)

| App | Bundle ID | Aliases | `needs_manual_ax` | `native_topic_api` | `supports_attach_folder` | `folder_method` |
| --- | --- | --- | --- | --- | --- | --- |
| 豆包工作 | `com.work.pc.doubao` | `doubao`, `豆包`, `豆包工作`, `pc.doubao` | `true` | `cua` | `false` | `open_panel` |
| Gemini | `com.google.GeminiMacOS` | `gemini`, `geminimacos`, `google gemini` | `false` | `cua` | `true` | `open_panel` (prompt fallback `client:connect_folders`) |
| Antigravity | `com.google.antigravity` | `antigravity`, `agy`, `google antigravity` | `true` | `antigravity_conversation_service` (fallback `cua`) | `true` | `open_panel` |

## 4. Seven-State AI Perception FSM & SSE Events

| `AiTurnState` (wire) | SSE Event | `needs_user_action` | `is_turn_end` | Trigger Summary |
| --- | --- | --- | --- | --- |
| `idle` | `cua.ai.state_changed` | `false` | `false` | No active stop, reply unchanged, idle composer |
| `generating` | `cua.ai.state_changed` | `false` | `false` | Active `Stop` control, growing reply, or streaming status |
| `completed` | `cua.ai.completed` | `false` | `true` | 3-signal gate: `!has_stop` + `quiet_ticks >= 2` + `reply_changed` (`Copy`/`Regenerate` boosts confidence) |
| `needs_choice` | `cua.ai.needs_choice` | `true` | `true` | Radio/numbered options or OCR choice card detected; returns `{ question, options[], source }` |
| `needs_input` | `cua.ai.needs_input` | `true` | `true` | Follow-up text input prompt detected (no auto-submit) |
| `needs_approval` | `cua.ai.needs_approval` | `true` | `true` | `Proceed`/`Allow`/`Approve`/`Deny` prompt detected (no auto-click) |
| `error` | `cua.ai.error` | `false` | `true` | Error banner in AX or OCR fallback |

Other SSE event kinds: `cua.ai.delivered` (callback metadata only, zero message text), `cua.window.changed`, `cua.mention`, `code.changed`, `browser.settled`.

## 5. Unified `ai.*` Payloads

### `ai.new_topic`

```json
{
  "app": "com.google.antigravity",
  "project": "<optional projectId or project name>",
  "title": "<optional title>",
  "model": "<optional model>",
  "tags": ["<optional>"],
  "prompt": "<optional initial prompt for Antigravity native HTTP>"
}
```

- Antigravity uses loopback `POST http://$ANTIGRAVITY_LS_ADDRESS/product.v1.ConversationService/CreateConversation` (sorted IPv4-first for `localhost:<port>`) with `Connect-Protocol-Version: 1` and `x-antigravity-csrf-token: $ANTIGRAVITY_CSRF_TOKEN` when both env vars are present; returns top-level `conversationId` and `runState` (falls back to CUA + `NNBIN v2`/AX when unset).
- Doubao and Gemini activate the app frontmost, click New Chat (`新工作任务 ⌘ N` on Doubao) with `click(useSystemInput: true)` / `Cmd+N` fallback, ignore Doubao's built-in empty placeholders (`"发消息或创建任务... / 使用技能 @ 添加资料"`, `"把任务交给豆包工作，/ 使用技能或 @ 添加资料"`), exclude sidebar nodes left of composer, skip `tab_stop` / `zero_state_suggestion*` button false positives, and fail closed with `BLANK_SESSION_NOT_CONFIRMED` unless `blankConfirmed: true`.

### `ai.ask_turn`

```json
{
  "app": "com.google.GeminiMacOS",
  "prompt": "Your prompt",
  "timeoutMs": 90000,
  "pollMs": 800,
  "allowOverwriteDraft": false,
  "preferCopyExtract": true,
  "waitForCompletion": true,
  "useOcrFallback": true
}
```

- Fails closed with `COMPOSER_NOT_EMPTY` (`403`) if draft text exists and `allowOverwriteDraft` is `false`.
- Activates frontmost, verifies composer text landed after `click(useSystemInput: true)` + `paste` (120ms/150ms settle) with one retry + `set_value` fallback, and fails fast with `COMPOSER_PASTE_NO_EFFECT` instead of hitting Return into an unfocused composer.
- Returns early on `needs_choice`, `needs_input`, `needs_approval`, or `error` without auto-clicking.
- Extraction order on `completed`: `copy_button` (RAII clipboard save/restore) -> `ax_delta` -> `ocr_fallback` (also polls Vision OCR when AX is sparse/blind).

### `ai.answer_choice`

```json
{
  "app": "com.google.antigravity",
  "optionId": "opt_1",
  "optionLabel": "optional substring match",
  "text": "optional follow-up input text"
}
```

Requires at least one of `optionId`, `optionLabel`, or `text`. Pass `--expected-epoch <n>` (or `expectedEpoch` on `POST /v1/act`) to fence against stale UI snapshots.

### `ai.attach_folder`

```json
{
  "app": "com.google.GeminiMacOS",
  "folderPath": "/absolute/path/to/folder",
  "method": "auto"
}
```

`method` accepts `"auto"`, `"open_panel"`, or `"prompt_tool"`. On Gemini, `open_panel` mode auto-switches from `Chat` to `Task` mode (`chat-input-mode-assign`) when `Folders` is not visible, opens the `Folders` menu (`Attach -> Files` is files-only and not used), invokes an exact matching recent-folder item directly or `Add new folder…` to launch the directory-enabled `NSOpenPanel` (`open-panel`, `Select Folder` / `OKButton`), confirms Gemini's post-selection `Allow` confirmation `AXSheet` (`action-button-1`), and verifies the folder badge in AX or OCR (`verified: true`, `verifiedBy`, `folderBadge`). On timeout, cancels cleanly via `CancelButton` + `Escape`. Doubao returns `UnsupportedPlatform` (`501`) because `supports_attach_folder` is `false`.

### Cross-Agent Session Registration & Delivery (`ai.register_session` / `ai.deliver`)

- `session_routes` table in `~/.nn-node/state.sqlite3` stores routing metadata only (`session_id`, `app_bundle_id`, `app_display_name`, `session_title`, `search_query`, `project`, `conversation_id`, `sidebar_element_id`, `match_mode`, `one_shot`, `ttl_sec`, `expires_at_ms`, timestamps). Zero message body is persisted. Legacy 11-column tables auto-migrate via `ALTER TABLE`.
- `ai.register_session`: `{ app, id?, sessionTitle?, searchQuery?, project?, conversationId?, sidebarElementId?, captureActive?, matchMode?, oneShot?, ttlSec? }` (`oneShot` default `false`; `ttlSec` default `86400`, `0` = no expiry) -> returns `callbackCommand` (`nn reply <sessionId> '<MESSAGE>'`).
- `ai.list_sessions`: `{ app?, includeExpired? }` -> lazily prunes expired routes (unless `includeExpired: true`) and lists active routes with `callbackCommand`.
- `ai.prune_sessions`: `{}` -> deletes all expired routes (`expires_at_ms <= now`) and returns `{ ok: true, prunedCount }`.
- `ai.unregister_session`: `{ id }` -> deletes a route.
- `ai.session_status`: `{ to, focus? }` -> checks expiry (`SESSION_EXPIRED`), `activeSessionMatched`, 7-state FSM `state`, `composerEmpty`, `hasStop`, and Antigravity `nativeRunState`.
- `ai.deliver`: `{ to, message, waitIdleMs?, pollMs?, verifyTimeoutMs?, waitForReply?, timeoutMs?, allowOverwriteDraft? }` -> checks expiry (`SESSION_EXPIRED`), locates/focuses target (`already_active` | `sidebar_click` | `sidebar_search`), enforces state/draft gates, submits, verifies delivery (`message_echo` | `state_generating` | `ax_delta`), consumes `oneShot` route only on verified `delivered: true` (or slides `expires_at_ms` for reusable routes), emits metadata-only `cua.ai.delivered`.
- Fail-closed error codes: `SESSION_NOT_REGISTERED`, `SESSION_EXPIRED`, `SESSION_NOT_FOUND`, `SESSION_AMBIGUOUS`, `SESSION_FOCUS_UNVERIFIED`, `TARGET_BUSY_GENERATING`, `TARGET_AWAITING_USER`, `COMPOSER_NOT_EMPTY`, `DELIVERY_UNVERIFIED`.

## 6. Desktop CUA & WeChat Operations

| Op | Key Parameters | Purpose |
| --- | --- | --- |
| `observe_ir` | `appHandle`, `windowId?`, `preferPopupWindow?`, `queryText?`, `includeOcrFallback?`, `forceOcr?`, `allowDestructive?` | Read AX (+ optional OCR), compute `ObservationQuality`, project 64-dim `CandidateIr[]` |
| `run_goal` | `app`/`appHandle`, `intent?`, `op?`, `goalVec?`, `text?`, `preferPopupWindow?`, `queryText?`, `steps?[]` | One-shot or multi-step loop (`nn_goal`, `select_target`, `press_key`, `guard_text`, `verify_list_contains`, `wait`) |
| `teach_and_act` | `app`/`appHandle`, `goldCandId` or `goldElementId`, `sourceFamily`, `splitBucket`, `isAnchor?`, `allowNoEffect?` | Execute Teacher action, verify `AxStateDelta`, record `/v2/sample` only on progress |
| `read_chat_messages` | `app`/`appHandle`, `listIdentifier?`, `includeOcr?`, `mentionTokens?`, `selfNames?`, `limit?` | Read active chat header, messages, and `@mentions` |
| `detect_mentions` | `app`/`appHandle`, `scope` (`sessions`\|`current_chat`\|`both`), `includeOcr?`, `mentionTokens?` | Read-only `@mention` scan without clicking any session |
| `open_panel_select_folder` | `appHandle`, `folderPath` | Drive active macOS `AXSheet`/`AXDialog` open panel and verify dismissal |

`guard_text` step fields: `{ "kind": "guard_text", "mustMatchAny": ["文件传输助手", "File Transfer"], "matchMode": "exact", "identifier?": "...", "includeOcrFallback?": true }`. Aborts remaining steps fail-closed with `GUARD_TEXT_MISMATCH` (`403`).

## 7. `NNBIN v2` Five-Gate Flywheel Promotion

Every `POST /v2/train` runs inherited FiLM training with MAP anchoring (`lambda_anchor`), experience replay (`replay_ratio`), and 1D `Temperature Scaling` on `dev`. Promotion (`promote: true`) requires all 5 gates to pass:

1. `non_empty_competitive_verification` — `verif_total >= 1` competitive groups.
2. `zero_anchor_regression` — `anchor_regressions == 0` and `cand_anchor_acc >= prior_anchor_acc`.
3. `strict_verification_gain` — strict Top-1 accuracy / correct-count gain (or verified recovery / cost reduction at equal accuracy); loss-only tied-accuracy promotion is rejected.
4. `calibrated_ece_recorded` — `calibrated=true`, finite `temperature > 0`, `argmax_preserved=true`, `dev_competitive_groups >= min_dev_groups`, `ece_after <= MAX_CALIBRATED_ECE`, and no ECE regression beyond tolerance.
5. `reload_parity_and_cas` — serialized `.nnbin` reload parity (`<= 1e-12` logit diff) and write-lock CAS match on `prior_digest`.

Candidates failing any gate remain `uncalibrated / not_applied`.

## 8. Troubleshooting

- Exit `2` (`nn-daemon is not running`): start `nn-daemon serve` explicitly with the matching `--socket`.
- HTTP `409 STALE_EPOCH` (CLI exit `3`): another watcher event or action bumped `epoch`; call `nn-daemon state cua` to fetch the latest `epoch`.
- Empty DOM on Chromium/Electron apps: register via `nn-daemon watch add` or call `ai.*` so `AXManualAccessibility = true` runs with `max_elements: 1500, max_depth: 35`.
- `codesign` refusal in `install-nn-daemon.mjs`: sign with a stable Developer ID or local keychain certificate (`Authority=` required); never use `codesign -s -`.
