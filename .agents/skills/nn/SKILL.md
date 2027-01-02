---
name: nn
description: "统一神经符号 CLI 与 MCP 入口（`nn <domain> <op> '<json>'`）：按第一个参数路由 `code`、`browser`、`cua`/`computer` 与 `ai` 四域，统一返回信封与退出码。用于代码定位/调用链/值流/正则检索、独立档案浏览器搜索/提取/可见性核验、桌面 CUA/微信操作以及 Doubao/Gemini/Antigravity 会话编排。"
---

# `nn` 统一入口

`nn` is the single CLI and MCP router across NNAnything's domains. The first argument selects the domain; the second selects the operation; the third is a strict typed JSON object. Every command returns one uniform JSON envelope and one exit code table.

## 1. Command Syntax & Domain Routing

```sh
nn <domain> <op> ['<json>'] [--expected-epoch <n>] [--socket <path>]
nn call '{"domain":"<d>","op":"<op>","params":{...}}' [--socket <path>]
```

| First Arg (`domain`) | Backend (Current Slice) | Typical `<op>` | Reference (`L2`) |
| --- | --- | --- | --- |
| `code` | `nn-code` CLI facade | `symbols`, `discover_verify`, `calls`, `value_flow`, `search`, `git`, `diff-impact`, `struct`, `files`, `slice`, `ast`, `check`, `unused`, `locate-read`, `diagnose`, `batch`, `trace`, `table`, `flywheel` | [references/code.md](references/code.md) |
| `browser` | `nn-browser` CLI facade | `run`, `reach_text`, `extract_items`, `search`, `read`/`page_read`, `browse`/`feed_cruise`, `resume`, `chips`, `foundry`, `memory`, `behavior_report`, `doctor`, `trace`, `table`, `verify_features`, `flywheel` | [references/browser.md](references/browser.md) |
| `cua` / `computer` | `nn-daemon` Unix socket | `run_goal`, `observe_ir`, `teach_and_act`, `read_chat_messages`, `detect_mentions`, `state`, `watch`, `train` | [references/cua-ai.md](references/cua-ai.md) |
| `ai` | `nn-daemon` Unix socket (`ai.*`) | `new_topic`, `ask_turn`, `answer_choice`, `attach_folder`, `register_session`, `list_sessions`, `session_status`, `deliver`, `unregister_session`, `prune_sessions` | [references/cua-ai.md](references/cua-ai.md) |

Global cross-domain verbs:

| Command | Meaning |
| --- | --- |
| `nn reply <sessionId> "<msg>" [--wait-for-reply]` | Single-CLI callback into a registered Doubao/Gemini/Antigravity session (`delivered: true`) |
| `nn status [--socket <path>]` | Daemon health, permissions, monotonic `epoch`, watches, active model, 3-domain modular NNBIN v2 chip health (`code` 6 + `browser` 4 + `computer` slot), and 4-DB SQLite capacity watermarks |
| `nn state [cua\|code\|browser] [--socket <path>]` | O(1) cached world-state snapshot from `nn-daemon` (includes `modularChips` & `sqliteCapacity` on unfiltered snapshot) |
| `nn watch <add\|remove\|list> ['<json>'] [--socket <path>]` | Attach/detach event-driven watches on `nn-daemon` |
| `nn events [--since <seq>] [--domain <d>] [--socket <path>]` | Stream SSE events (`text/event-stream`) from `nn-daemon` |
| `nn train <cua\|code\|browser> ['<json>'] [--socket <path>]` | Run `cua` `/v2/train`, `code` `flywheel train`, or `browser` `flywheel tick` |
| `nn trace <code\|browser> '<json>'` | Replay run receipts and verified matches/items |
| `nn mcp [--socket <path>]` | Stdio JSON-RPC server exposing `nn_call`, `nn_reply`, `nn_status`, `nn_state`, `nn_watch` |

## 2. Cross-Agent Callback Protocol ("回头"机制)

CLI agents (such as HumanAgent) already expose CLI request and state-sensing interfaces. Doubao, Gemini Desktop, and Antigravity do not expose external callback CLIs, so `nn-daemon` bridges them with CUA session routing:

1. Register the originating session once (pass its `sessionTitle`, Antigravity `conversationId`, or `captureActive: true`):
   `nn ai register_session '{"app":"com.google.GeminiMacOS","captureActive":true,"oneShot":false,"ttlSec":86400}'`
   This persists routing metadata in `~/.nn-node/state.sqlite3` (`session_routes`) and returns `callbackCommand` (`nn reply <sessionId> '<MESSAGE>'`). Default TTL is 24h sliding (`ttlSec: 86400`; `0` disables expiry); `oneShot: true` auto-deletes the route only after verified `delivered: true` (failed attempts keep it for retry). Expired routes return exit `4` (`SESSION_EXPIRED`) and are lazily purged (or via `nn ai prune_sessions '{}'`).
2. Pass that single `callbackCommand` to the remote agent alongside your task prompt.
3. When the remote agent finishes, it runs ONLY that one CLI command. `nn-daemon` searches/focuses the registered session, checks turn state (waits if generating, fails closed if awaiting user or draft present), delivers the text, verifies delivery, and returns `delivered: true` with `focusMethod` and `verifiedBy`.

## 3. Quick Copy-Paste Examples

```sh
# Code: list top-level symbols or trace callers (omit dbPath in normal use)
nn code symbols '{"repo":".","scope":"scripts/native/daemon","list":true,"compact":true}'
nn code calls '{"repo":".","scope":"scripts/native/daemon","language":"rust","symbol":"unix_http_request","compact":true}'

# Browser: check visible text or extract items on isolated profileId
nn browser reach_text '{"profileId":"iso-search","url":"https://example.com","expectedValue":"Example"}'
nn browser extract_items '{"profileId":"iso-search","url":"https://github.com/search?q=rust&type=repositories","targetCount":20,"followNextPage":true}'

# Desktop CUA / Computer Use & AI apps (requires running nn-daemon)
nn status
nn computer state
nn ai new_topic '{"app":"com.google.GeminiMacOS"}'
nn ai ask_turn '{"app":"com.google.GeminiMacOS","prompt":"Reply with NN_OK only."}'

# Single-envelope dispatch (same schema as MCP tool `nn_call`)
nn call '{"domain":"code","op":"search","params":{"repo":".","scope":"lib","pattern":"readBit","compact":true}}'
nn reply sess_abc123 "Task done: PR merged"
```

## 4. Uniform Response Envelope

```json
{
  "ok": true,
  "domain": "code",
  "op": "symbols",
  "transport": "cli_facade",
  "exitCode": 0,
  "backendExitCode": 0,
  "httpStatus": null,
  "epoch": null,
  "data": {},
  "errorCode": null,
  "error": null
}
```

`transport` is `"cli_facade"` for `code`/`browser`, `"daemon_uds"` for `cua`/`computer`/`ai`/global daemon verbs, and `"router"` for local fail-closed validation errors.

## 5. Unified Exit Codes

| Code | Meaning & Next Step |
| --- | --- |
| `0` | Success (`ok: true`) |
| `1` | Operation error, spawn failure, `Unachievable`, or not found |
| `2` | `DAEMON_UNREACHABLE`, partial/truncated result (`code`), or feature/gate failure (`browser`) |
| `3` | `409 STALE_EPOCH` (re-read `nn state <domain>` and retry) or `PausedHuman` (hand off to human) |
| `4` | Invalid args, `UNKNOWN_DOMAIN`, `UNKNOWN_OP`, `UNKNOWN_PARAM`, `MISSING_PROFILE_ID`, `CONFLICTING_PARAMS`, or `400`/`403` policy rejection |

## 6. Universal Hard Red Lines

- Fail-closed validation: unknown JSON keys and conflicting flags return exit `4` instead of being ignored.
- Omit `dbPath` during normal `code` and `browser` calls so records accumulate in `~/.nn-node/`.
- Browser requires a non-empty isolated `profileId` (never `Default`/`Profile 1`/empty); stop immediately on login, captcha, payment, or risk control.
- AI sends (`ai.ask_turn`) on Doubao/Gemini run only in a verified blank session from `ai.new_topic`; never auto-click `needs_choice` / `needs_approval`.
- WeChat writes require `guard_text` restricted to File Transfer (`文件传输助手` / `File Transfer`).
- Never ad-hoc sign (`codesign -s -`) or spawn orphan daemons when `nn-daemon` is unreachable (`exit 2`).

## 7. On-Demand Domain References (`L2`)

Load only the reference matching the first argument:

| Domain | Reference |
| --- | --- |
| `code` | [references/code.md](references/code.md) — exact JSON keys, H1+H2 ops, `table`/`flywheel`, exit codes |
| `browser` | [references/browser.md](references/browser.md) — `reach_text`/`extract_items`/`run`, `profileId`, Ego recovery, risk control |
| `cua` / `computer` / `ai` | [references/cua-ai.md](references/cua-ai.md) — `nn-daemon` lifecycle, 7-state FSM, `ai.*`, WeChat guards, `NNBIN v2` flywheel |

Installed binary: `~/.local/bin/nn` (symlink to non-ad-hoc signed `~/.nn-node/bin/nn`, built via `node scripts/install-nn.mjs`). Legacy standalone docs (`nn-code`, `nn-browser`, `nn-daemon`) remain available as backend details.
