# `nn browser` Reference

`nn browser <op> '<json>'` builds or validates `BrowserGoalSpec` payloads, invokes `nn-browser` without overwriting caller `NN_BROWSER_BACKEND` / `NN_BROWSER_EGO_PROFILES` env vars, and wraps the output in the unified `nn` envelope (`transport: "cli_facade"`). In normal calls, omit `dbPath` so records accumulate in `~/.nn-node/nn_browser_state.sqlite3`.

## 1. Hard Red Lines

- Isolated `profileId` required: empty values fail closed in the router (`exit 4 MISSING_PROFILE_ID`). `Default`, `Profile 1`, `personal`, `system`, and `user` are rejected by `nn-browser`.
- Regular checks use `NN_BROWSER_BACKEND=ego-browser NN_BROWSER_EGO_PROFILES='{"iso-search":"nn-browser"}'`. Only explicitly authorized read-only Weibo/Xiaohongshu searches may bind `Default` (never auto-switch).
- Stop immediately on login, captcha, payment, or risk control (`PausedHuman` -> exit `3`); never retry or switch profiles.
- Treat only `Achieved` with satisfied required conditions as foreground visibility evidence.

## 2. Operations (`<op>`) & Exact JSON Allowlists

| `<op>` (alias) | Allowed Keys | Notes |
| --- | --- | --- |
| `doctor` | `profileId` (req) | Check isolated Ego profile binding without opening pages |
| `reach_text` (`reach-text`) | `profileId` (req), `url` (req), `expectedValue` (req), `maxSteps?` (default `3`), `dbPath?`, `modelPath?`, `driverPath?` | Single-condition foreground text check |
| `extract_items` (`extract-items`) | `profileId` (req), `url` (req), `targetCount?` (default `20`), `maxSteps?` (default `48`), `followNextPage?`, `dbPath?`, `modelPath?`, `driverPath?` | Pure-viewport batch extraction + scroll |
| `run` | `goal` (nested object) OR flat `BrowserGoalSpec` keys (`profileId`, `url`, `sourceFamily`, `maxSteps`, `stopBeforePay`, `allowNavBack`, `submitOnEnter`, `followNextPage`, `containerFilter`, `conditions`), plus `runId?`, `dbPath?`, `modelPath?`, `driverPath?` | Full multi-condition goal execution |
| `trace` | `runId` (req), `items?`, `dbPath?` | Replay goal ledger, operator steps, receipts, extracted items |
| `table` | `action?` (`status\|properties\|relations`, default `status`), `dbPath?`, `modelPath?` | Inspect SQLite state and table definitions |
| `verify_features` (`verify-features`) | `noSeed?`, `dbPath?`, `modelPath?` | Verify 64-dim pure-viewport feature hash zero-collision |
| `flywheel` | `action?` (`status\|history\|conflicts\|bootstrap\|label\|tick`, default `status`), `promoteLocal?`/`promote?`, `dbPath?`, `modelPath?` | Observe or trigger 2-hour flywheel |

Global shortcuts: `nn trace browser '{"runId":"...","items":true}'` and `nn train browser '{"promoteLocal":true}'`.

## 3. Copy-Paste Examples

```sh
export NN_BROWSER_BACKEND=ego-browser
export NN_BROWSER_EGO_PROFILES='{"iso-search":"nn-browser"}'

# 1) Verify isolated profile binding
nn browser doctor '{"profileId":"iso-search"}'

# 2) Verify foreground visible text on a page
nn browser reach_text '{"profileId":"iso-search","url":"https://example.com","expectedValue":"Example Domain"}'

# 3) Extract structured search items with next-page following
nn browser extract_items '{"profileId":"iso-search","url":"https://github.com/search?q=rust&type=repositories","targetCount":20,"followNextPage":true}'

# 4) Full multi-condition BrowserGoalSpec
nn browser run '{"profileId":"iso-search","url":"https://example.com/pricing","maxSteps":24,"stopBeforePay":true,"conditions":[{"id":"fill_q","kind":"fill_slot","slotName":"query","expectedValue":"annual","required":true},{"id":"verify_banner","kind":"reach_text","expectedValue":"Pro Tier","required":true}]}'

# 5) Replay, table status, feature check, and flywheel history
nn trace browser '{"runId":"<run_id>","items":true}'
nn browser table '{"action":"status"}'
nn browser verify_features '{}'
nn browser flywheel '{"action":"history"}'
```

## 4. `conditions[].kind` & 12 Atomic Operators

Five condition kinds: `fill_slot`, `click_target`, `extract_items`, `dismiss_modal`, `reach_text`.
Layer 1 clips strictly to `[0, vw] x [0, vh]` (`>= 4px`, `effectiveOpacity > 0.05`) with 5-point `elementsFromPoint` foreground witness and `WeakRef` `(docEpoch, frameRev)` staleness checks (`TARGET_STALE_AT_ACTUATION`).
Layer 2 executes 12 pure-human operators: `OBSERVE_VIEWPORT`, `EXTRACT_VIEWPORT_BATCH`, `MOUSE_CLICK_AT`, `MOUSE_HOVER_AT`, `KEY_TYPE_TEXT`, `KEY_PRESS_COMBO`, `WHEEL_SCROLL`, `BROWSER_NAV_OP`, `WAIT_VISUAL_SETTLE`, `STOP_ACHIEVED`, `PAUSE_NEEDS_HUMAN`, `STOP_UNACHIEVABLE`.

## 5. Unified Exit Mapping & Troubleshooting

- Exit `0`: `Achieved`
- Exit `1`: `Unachievable` or spawn failure
- Exit `2`: feature collision or flywheel gate failed
- Exit `3`: `PausedHuman` (login/captcha/payment/risk control)
- Exit `4`: invalid JSON/params (`UNKNOWN_PARAM`, `MISSING_PROFILE_ID`), backend exit `1`, or `Rejected` (disallowed profile)

| Error | Fix |
| --- | --- |
| `DRIVER_SPAWN_ERROR` / `DRIVER_IO_ERROR` | Check `~/.local/bin/nn-browser` and `~/.nn-node/share/nn-browser/driver.mjs`; pass `driverPath` only for diagnostics |
| `listen EPERM` (`/tmp/nn-ego-.../driver`) | Host blocks local socket listen; report env restriction, do not switch to personal profile |
| `EGO_PROFILE_IS_DEFAULT` / `INVALID_EGO_PROFILE` / `EGO_PROFILE_NOT_FOUND` | Re-run `nn browser doctor '{"profileId":"iso-search"}'` and verify `~/.nn-node/nn-browser-ego.json` |
| `EMPTY_VIEWPORT` | Save `runId` and `trace`; treat as insufficient observation, not missing target |

For LLM-assisted search preview (`collect.mjs`), site route tables, and authorized Weibo/Xiaohongshu read-only searches, consult `~/.agents/skills/nn-browser/references/search-and-collection.md`.
