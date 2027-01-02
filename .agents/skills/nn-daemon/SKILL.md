---
name: nn-daemon
description: "常驻单写者（Single-Writer）本地节点守护进程 `nn-daemon` 操作入口：覆盖 Unix Socket (`0600`) / Loopback HTTP+SSE / stdio MCP 契约、`AXManualAccessibility` 与事件驱动 `AXObserver` 监听、Doubao/Gemini/Antigravity 七状态 FSM 与 `ai.*` 统一算子、桌面 CUA/微信命令及 `NNBIN v2` 五门飞轮训练。凡启动、调用、监听、编排桌面 AI 应用或触发 `nn-daemon` 离线训练时使用。"
---

# `nn-daemon`

> 统一入口提示：优先使用统一路由入口 `nn`（[~/.agents/skills/nn/SKILL.md](../nn/SKILL.md)），例如 `nn status` / `nn computer state` / `nn ai ask_turn '{...}'`；下文保留底层 `nn-daemon` 直调细则。

`nn-daemon` is the standalone `Single-Writer` local node daemon under `~/.nn-node/`. It owns macOS Accessibility (`AX`), event-driven `AXObserver` + `NSWorkspace` watches, on-demand `Vision.framework` OCR, monotonic `epoch` fencing (`Fencing Token`), per-domain `ActionLease` serialization, `EventBus` SSE push, selective SQLite WAL persistence, and in-process `NNBIN v2` (FiLM) inference with 5-gate `Automated Blessing Gate` hot-swap.

## 1. Hard Red Lines (Fail-Closed)

- Blank session only for AI sends: on Doubao (`com.work.pc.doubao`) and Gemini (`com.google.GeminiMacOS`), send `ai.ask_turn` only inside a verified brand-new blank session from `ai.new_topic`. Never overwrite an existing user draft (`COMPOSER_NOT_EMPTY`).
- Never auto-click choices or approvals: `needs_choice`, `needs_input`, and `needs_approval` return early for caller confirmation via `ai.answer_choice`.
- File Transfer only for WeChat sends: guard every WeChat write sequence with `guard_text` matching `["文件传输助手", "File Transfer"]`; read/mention scans stay read-only.
- Never ad-hoc sign: `scripts/install-nn-daemon.mjs` refuses `Signature=adhoc` (`codesign -s -`). Install only a binary carrying a stable non-ad-hoc `Authority=` certificate.
- Loopback & owner-only IPC: Unix socket `~/.nn-node/nn-daemon.sock` is `chmod 0600`; `--http` accepts only `127.0.0.1` or `[::1]`.
- Zero passive text archival & zero orphan spawns: SQLite WAL (`~/.nn-node/state.sqlite3`) stores only action `episodes`, `decision_steps`, `flywheel_cycles`, and sanitized `event_receipts`. Stopped clients exit `2` without spawning background daemons.

## 2. Paths, Lifecycle & LaunchAgent

- Binary (release): `/Volumes/extension/playground/nnanything/nn-daemon-slice1-20261226/scripts/native/target/release/nn-daemon` (override socket via `--socket <path>` or `NN_DAEMON_SOCKET`).
- Default layout: `~/.nn-node/nn-daemon.sock` (`0600`), `~/.nn-node/state.sqlite3` (WAL), `~/.nn-node/models/automa-rpa-v2.nnbin`.

```bash
# Start foreground daemon (optional loopback HTTP/SSE)
nn-daemon serve --data-dir ~/.nn-node --socket ~/.nn-node/nn-daemon.sock --http 127.0.0.1:17895

# Verify running state & cached <1ms world-state
nn-daemon status
nn-daemon state cua

# Render/install macOS LaunchAgent (com.nnanything.daemon.plist; requires non-ad-hoc codesign)
node scripts/install-nn-daemon.mjs --binary /path/to/signed/nn-daemon --http 127.0.0.1:17895 --load
```

## 3. Core CLI, IPC, SSE & MCP Routing

| Subcommand | Equivalent IPC Endpoint | Notes |
| --- | --- | --- |
| `nn-daemon status` | `GET /health` | Permissions, `epoch`, `watchCount`, model metadata, `modularChips` (6 `code` + 4 `browser` + `computer` slot), `sqliteCapacity` (4 DBs + watermarks), `dbCounts` |
| `nn-daemon state [cua\|code\|browser]` | `GET /v1/state[/<domain>]` | O(1) cached ring snapshot (`cap=64`), `<1ms` read (includes `modularChips` & `sqliteCapacity` when unfiltered) |
| `nn-daemon watch <add\|remove\|list> '<json>'` | `POST /v1/watch` | Dynamic `AXObserver` attach/detach (zero 24/7 polling) |
| `nn-daemon events [--since <seq>] [--domain <d>]` | `GET /v1/events` | `text/event-stream` SSE replay + live push (15s keepalive) |
| `nn-daemon act <op> '<json>' [--expected-epoch <n>]` | `POST /v1/act` | Single-actor `ActionLease` + fail-closed `409 STALE_EPOCH` |
| `nn-daemon ai <op> '<json>'` | `POST /v1/act` (`ai.<op>`) | `new_topic`, `ask_turn`, `answer_choice`, `attach_folder`, `register_session`, `list_sessions`, `session_status`, `deliver`, `unregister_session`, `prune_sessions` |
| `nn-daemon train '<json>'` | `POST /v2/train` | In-process `NNBIN v2` training + 5-gate hot-swap |
| `nn-daemon mcp [--socket <path>]` | Unix socket shim | Stdio JSON-RPC: `nn_state`, `nn_watch`, `nn_act`, `nn_ai_turn`, `nn_train` |

## 4. Copy-Pasteable `ai.*` Workflows

```bash
# Watch AI apps (event-driven AXObserver; unlocks AXManualAccessibility on Doubao/Antigravity)
nn-daemon watch add '{"domain":"cua","bundleId":"com.work.pc.doubao"}'
nn-daemon watch add '{"domain":"cua","bundleId":"com.google.GeminiMacOS"}'
nn-daemon watch add '{"domain":"cua","bundleId":"com.google.antigravity"}'

# Antigravity: inherits ANTIGRAVITY_LS_ADDRESS / ANTIGRAVITY_CSRF_TOKEN / ANTIGRAVITY_PROJECT_ID (IPv4-first)
# Returns data.conversationId and data.runState via native ConversationService when env is set
nn-daemon ai new_topic '{"app":"com.google.antigravity","title":"Smoke","prompt":"Reply with exact token NN_DAEMON_AGY_OK only"}'
nn-daemon ai new_topic '{"app":"com.google.antigravity","project":"<projectId>","title":"Task","model":"flash"}'

# Gemini: brand-new blank session (blankConfirmed: true) -> Task/Folders NSOpenPanel+Allow -> ask turn
nn-daemon ai new_topic '{"app":"com.google.GeminiMacOS"}'
nn-daemon ai attach_folder '{"app":"com.google.GeminiMacOS","folderPath":"/abs/path/to/dir"}'
nn-daemon ai ask_turn '{"app":"com.google.GeminiMacOS","prompt":"Reply with exact token NN_DAEMON_GEMINI_OK only.","timeoutMs":90000}'

# Doubao: brand-new blank session (新工作任务 ⌘ N / Cmd+N, ignores built-in placeholders) -> ask turn
nn-daemon ai new_topic '{"app":"com.work.pc.doubao"}'
nn-daemon ai ask_turn '{"app":"com.work.pc.doubao","prompt":"请只回复固定字符串 NN_DAEMON_DOUBAO_OK","timeoutMs":90000}'

# Respond explicitly to needs_choice / needs_input / needs_approval
nn-daemon ai answer_choice '{"app":"com.google.antigravity","optionId":"opt_1"}'

# Cross-agent callback registration & delivery (preferred single CLI: `nn reply <id> '<msg>'`)
nn-daemon ai register_session '{"app":"com.google.GeminiMacOS","captureActive":true,"oneShot":false,"ttlSec":86400}'
nn-daemon ai list_sessions '{}'
nn-daemon ai session_status '{"to":"<sessionId>","focus":false}'
nn-daemon ai deliver '{"to":"<sessionId>","message":"Task completed"}'
nn-daemon ai unregister_session '{"id":"<sessionId>"}'
nn-daemon ai prune_sessions '{}'
```

## 5. Desktop CUA, WeChat & `NNBIN v2` Quick Commands

```bash
# Read-only WeChat mention scan & active chat read
nn-daemon act detect_mentions '{"app":"WeChat","scope":"both","includeOcr":true}'
nn-daemon act read_chat_messages '{"app":"WeChat","limit":30,"includeOcr":true}'

# Guarded multi-step WeChat File Transfer send (preferPopupWindow + queryText + guard_text)
nn-daemon act run_goal '{"app":"WeChat","steps":[{"kind":"nn_goal","intent":"select_card_action","preferPopupWindow":true,"queryText":"File Transfer"},{"kind":"guard_text","mustMatchAny":["文件传输助手","File Transfer"]},{"kind":"nn_goal","intent":"type_and_send","text":"ping"}]}'

# Teacher demonstration (records /v2/sample only when AxStateDelta progresses) & 5-gate train
nn-daemon act teach_and_act '{"app":"WeChat","goldElementId":"el_1","sourceFamily":"demo","splitBucket":"train","intent":"select_card_action"}'
nn-daemon train '{"promote":true,"epochs":400,"lr":0.015,"min_dev_groups":20}'
```

## 6. Exit Codes & Error Contracts

| Code / Error | Meaning & Action |
| --- | --- |
| `0` | HTTP `2xx` success |
| `1` | HTTP `4xx/5xx` (except `409`), bad CLI args, or invalid JSON |
| `2` | Daemon unreachable / socket missing (fail-fast; start `nn-daemon serve`) |
| `3` / HTTP `409 STALE_EPOCH` | `expectedEpoch` mismatch against world `epoch`; re-read `state` and retry |
| `COMPOSER_NOT_EMPTY` (`403`) | Unsent draft detected in composer; stop or pass `"allowOverwriteDraft":true` only when authorized |
| `BLANK_SESSION_NOT_CONFIRMED` | `ai.new_topic` failed to verify a blank session (`composerEmpty`, `!hasStop`, `!hasCopy`, `!hasRegenerate`, main pane cleared); abort before sending |
| `COMPOSER_PASTE_NO_EFFECT` | Prompt did not land in composer after click+paste retry and `set_value` fallback; aborted before Return |
| `GUARD_TEXT_MISMATCH` (`403`) | Target chat header failed `guard_text`; remaining steps aborted fail-closed |

## 7. On-Demand References (`L2`)

| File | Contents |
| --- | --- |
| [references/api-and-examples.md](references/api-and-examples.md) | Full HTTP/UDS/SSE/MCP schemas, 7-state `AiTurnState` FSM & event table, `AI_APP_CAPABILITY_TABLE`, CUA/WeChat parameters, `NNBIN v2` 5-gate criteria, LaunchAgent & troubleshooting |
