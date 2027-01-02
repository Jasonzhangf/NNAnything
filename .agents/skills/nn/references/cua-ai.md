# `nn cua` / `nn computer` / `nn ai` Reference

`nn cua`, `nn computer` (alias for `cua`), and `nn ai` connect directly to the resident `Single-Writer` daemon `nn-daemon` over Unix Domain Socket (`~/.nn-node/nn-daemon.sock`, `chmod 0600`; override via `--socket <path>` or `NN_DAEMON_SOCKET`). Stopped clients fail fast with exit `2` (`DAEMON_UNREACHABLE`) and never spawn orphan daemons.

## 1. Hard Red Lines

- Blank session only for AI sends: on Doubao (`com.work.pc.doubao`) and Gemini (`com.google.GeminiMacOS`), send `ai ask_turn` only inside a verified blank session from `ai new_topic`. Never overwrite an unsent draft (`COMPOSER_NOT_EMPTY`, exit `4`).
- Never auto-click choices or approvals: `needs_choice`, `needs_input`, and `needs_approval` return early for caller decision via `nn ai answer_choice`.
- File Transfer only for WeChat sends: guard every WeChat write sequence with `guard_text` matching `["文件传输助手", "File Transfer"]`; read/mention scans stay read-only.
- Never ad-hoc sign: install `nn` and `nn-daemon` via `node scripts/install-nn.mjs` (valid Keychain `Authority=` required; never `codesign -s -`).
- Selective WAL only: `~/.nn-node/state.sqlite3` stores only executed `episodes`, `decision_steps`, `flywheel_cycles`, and sanitized `event_receipts` (no passive text).

## 2. Lifecycle & Daemon Control

```sh
# Start daemon foreground (optional loopback-only HTTP/SSE)
nn-daemon serve --data-dir ~/.nn-node --socket ~/.nn-node/nn-daemon.sock --http 127.0.0.1:17895

# Inspect health, monotonic epoch, watches, active model, and cached state (<1ms)
nn status
nn state cua
nn computer state

# Register event-driven AXObserver watches (unlocks AXManualAccessibility on Doubao/Antigravity)
nn watch add '{"domain":"cua","bundleId":"com.work.pc.doubao"}'
nn watch add '{"domain":"cua","bundleId":"com.google.GeminiMacOS"}'
nn watch add '{"domain":"cua","bundleId":"com.google.antigravity"}'
nn watch list '{}'

# Stream SSE events (replay + live push, 15s keepalive)
nn events --since 0 --domain cua

# Install macOS LaunchAgent (requires non-ad-hoc signed nn-daemon)
node scripts/install-nn-daemon.mjs --binary ~/.nn-node/bin/nn-daemon --http 127.0.0.1:17895 --load
```

## 3. Unified `nn ai <op> '<json>'` Workflows

`nn ai <op>` automatically prefixes `ai.` (`new_topic` -> `ai.new_topic`). Pass `--expected-epoch <n>` to fence against stale UI snapshots (`409 STALE_EPOCH` -> exit `3`).

```sh
# Antigravity: uses native ConversationService when ANTIGRAVITY_LS_ADDRESS / ANTIGRAVITY_CSRF_TOKEN are set
nn ai new_topic '{"app":"com.google.antigravity","title":"Smoke","prompt":"Reply with exact token NN_OK only."}'
nn ai new_topic '{"app":"com.google.antigravity","project":"<projectId>","title":"Task","model":"flash"}'

# Gemini: brand-new blank session -> Task/Folders NSOpenPanel + Allow sheet -> ask turn
nn ai new_topic '{"app":"com.google.GeminiMacOS"}'
nn ai attach_folder '{"app":"com.google.GeminiMacOS","folderPath":"/abs/path/to/folder"}'
nn ai ask_turn '{"app":"com.google.GeminiMacOS","prompt":"Reply with exact token NN_OK only.","timeoutMs":90000}'

# Doubao: brand-new blank session (新工作任务 ⌘ N / Cmd+N) -> ask turn
nn ai new_topic '{"app":"com.work.pc.doubao"}'
nn ai ask_turn '{"app":"com.work.pc.doubao","prompt":"请只回复固定字符串 NN_OK","timeoutMs":90000}'

# Explicit response to needs_choice / needs_input / needs_approval
nn ai answer_choice '{"app":"com.google.antigravity","optionId":"opt_1"}' --expected-epoch 42
```

### Capability Table Summary

| App | Bundle ID | `needs_manual_ax` | Native Topic API | Folder Attach |
| --- | --- | --- | --- | --- |
| 豆包工作 | `com.work.pc.doubao` | `true` | CUA | unsupported (`501`) |
| Gemini | `com.google.GeminiMacOS` | `false` | CUA | `Task -> Folders -> Add new folder… -> NSOpenPanel -> Allow` |
| Antigravity | `com.google.antigravity` | `true` | `ConversationService` (CUA fallback) | `open_panel` |

### Seven-State AI Turn FSM & SSE Events

`idle` (`cua.ai.state_changed`), `generating` (`cua.ai.state_changed`), `completed` (`cua.ai.completed`: `!has_stop && quiet_ticks >= 2 && reply_changed`), `needs_choice` (`cua.ai.needs_choice`), `needs_input` (`cua.ai.needs_input`), `needs_approval` (`cua.ai.needs_approval`), `error` (`cua.ai.error`).

## 4. Cross-Agent Session Registration & Callback Delivery (`nn reply`)

Because Doubao, Gemini Desktop, and Antigravity do not expose external callback CLIs (unlike CLI agents such as HumanAgent), `nn-daemon` stores persistent routing metadata in SQLite table `session_routes` (zero message body persisted) and executes sidebar search/focus, state sensing, safe delivery, and post-send verification on behalf of the caller.

```sh
# 1) Register originating session (3 options):
#    a. Live active capture (Gemini captures both title & sidebarElementId; reusable 24h sliding TTL)
nn ai register_session '{"app":"com.google.GeminiMacOS","captureActive":true}'
#    b. One-shot callback (auto-deleted ONLY after verified delivered: true; retries kept on failure)
nn ai register_session '{"app":"com.google.GeminiMacOS","captureActive":true,"oneShot":true,"ttlSec":14400}'
#    c. Explicit title (Doubao / Gemini / Antigravity) or no-expiry (ttlSec: 0)
nn ai register_session '{"app":"com.work.pc.doubao","sessionTitle":"架构评审","searchQuery":"架构评审","matchMode":"contains","ttlSec":86400}'
#    d. Antigravity native ConversationService lookup (uses ANTIGRAVITY_CONVERSATION_ID or explicit conversationId)
nn ai register_session '{"app":"com.google.antigravity","conversationId":"<uuid>","project":"NNAnything"}'

# 2) Inspect / manage / prune registered routes
nn ai list_sessions '{}'
nn ai session_status '{"to":"<sessionId>","focus":false}'
nn ai unregister_session '{"id":"<sessionId>"}'
nn ai prune_sessions '{}'

# 3) Remote agent callback — ONE CLI command (also MCP tool `nn_reply`)
nn reply <sessionId> "Build passed on commit abc1234"
nn reply <sessionId> "Please review PR #42" --wait-idle-ms 30000 --wait-for-reply --timeout-ms 90000
# Equivalent JSON form:
nn ai deliver '{"to":"<sessionId>","message":"Build passed","waitIdleMs":30000,"waitForReply":false}'
```

Success receipt returns `ok: true`, `delivered: true`, `deliveryId`, `to`, `app`, `sessionTitle`, `focusMethod` (`already_active` | `sidebar_click` | `sidebar_search`), `verifiedBy` (`message_echo` | `state_generating` | `ax_delta`), `sessionStateAfter`, `oneShot`, `consumed`, and `expiresAtMs` (for reusable routes with `ttlSec > 0`). It also emits SSE event `cua.ai.delivered` with metadata only (zero raw message text).

Lifecycle defaults: `oneShot` defaults to `false` (multi-turn callbacks allowed; `true` deletes the route only after verified `delivered: true`). `ttlSec` defaults to `86400` (24h sliding window refreshed on each verified delivery; `0` disables expiry). Expired routes are lazily purged on `register_session`, `list_sessions`, `session_status`, `deliver`, or explicitly via `ai.prune_sessions`.

## 5. Desktop CUA & WeChat Operations (`nn cua` / `nn computer`)

```sh
# Read-only WeChat @mention scan and active chat read
nn cua detect_mentions '{"app":"WeChat","scope":"both","includeOcr":true}'
nn cua read_chat_messages '{"app":"WeChat","limit":30,"includeOcr":true}'

# Guarded multi-step WeChat File Transfer send (popup + queryText + guard_text)
nn cua run_goal '{"app":"WeChat","steps":[{"kind":"nn_goal","intent":"select_card_action","preferPopupWindow":true,"queryText":"File Transfer"},{"kind":"guard_text","mustMatchAny":["文件传输助手","File Transfer"]},{"kind":"nn_goal","intent":"type_and_send","text":"ping"}]}'

# Teacher demo (records sample only when AxStateDelta progresses) & 5-gate train
nn cua teach_and_act '{"app":"WeChat","goldElementId":"el_1","sourceFamily":"demo","splitBucket":"train","intent":"select_card_action"}'
nn train cua '{"promote":true,"epochs":400,"lr":0.015,"min_dev_groups":20}'
```

Key ops: `observe_ir`, `run_goal`, `teach_and_act`, `read_chat_messages`, `detect_mentions`, `open_panel_select_folder`.

## 6. `NNBIN v2` Five-Gate Flywheel

`nn train cua` posts to `/v2/train`. Promotion (`promote: true`) requires all 5 gates:
1. `non_empty_competitive_verification` (`verif_total >= 1` competitive groups)
2. `zero_anchor_regression` (`anchor_regressions == 0`)
3. `strict_verification_gain` (strict Top-1 / recovery / cost improvement; loss-only ties rejected)
4. `calibrated_ece_recorded` (1D `Temperature Scaling`, `argmax_preserved=true`, `dev_competitive_groups >= min_dev_groups`, ECE cap)
5. `reload_parity_and_cas` (`.nnbin` reload parity `<= 1e-12` and `prior_digest` CAS match)

Candidates failing any gate remain `uncalibrated / not_applied`.

## 7. Error Codes & Troubleshooting

- Exit `2` (`DAEMON_UNREACHABLE`): start `nn-daemon serve` with the matching `--socket`.
- Exit `3` (`409 STALE_EPOCH`, `TARGET_BUSY_GENERATING`, `TARGET_AWAITING_USER`): target epoch moved, session still generating after `waitIdleMs`, or session waiting on `needs_choice` / `needs_input` / `needs_approval`. Re-read `nn ai session_status '{"to":"<id>"}'` and retry/escalate.
- Exit `4` (`SESSION_NOT_REGISTERED`, `SESSION_EXPIRED`, `SESSION_AMBIGUOUS`, `COMPOSER_NOT_EMPTY`, `GUARD_TEXT_MISMATCH`): policy or route error; expired routes are deleted lazily—re-register or check `nn ai list_sessions '{}'`, or refine `sessionTitle` / `matchMode: "exact"`.
- `SESSION_NOT_FOUND` / `SESSION_FOCUS_UNVERIFIED`: CUA could not locate or confirm the registered session in sidebar/search; never types into an unverified session.
- `DELIVERY_UNVERIFIED`: submitted text did not clear composer with positive echo/generating/delta signal within `verifyTimeoutMs`.
- `BLANK_SESSION_NOT_CONFIRMED`: `ai.new_topic` could not verify a blank session; abort before calling `ai.ask_turn`.
- `COMPOSER_PASTE_NO_EFFECT`: prompt failed to land in composer after retry and `set_value` fallback; aborted before Return.

Full wire schemas and daemon internals live in `~/.agents/skills/nn-daemon/references/api-and-examples.md`.
