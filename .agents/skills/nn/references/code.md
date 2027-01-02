# `nn code` Reference

`nn code <op> '<json>'` translates structured JSON into exact `nn-code` flags and wraps the output in the unified `nn` envelope (`transport: "cli_facade"`). In normal and production calls, omit `dbPath` so runs persist to `~/.nn-node/nn_code_state.sqlite3` (pass `dbPath` only in isolated tests/CI).

## 1. Operations (`<op>`)

| `<op>` (alias) | Purpose |
| --- | --- |
| `symbols` | Locate declarations/references (with `symbol`), inline bodies (`includeBody`), or list top-level exports (`list: true`) |
| `discover_verify` (`discover-verify`) | Full-scope declaration + reference impact check |
| `calls` | Trace callers upward to `maxDepth` hops |
| `value_flow` (`value-flow`) | Trace variable writes (`direction: "origin"`) or reads/sinks (`direction: "sink"`) |
| `search` | Whole-word literal search or ripgrep regex (`regex: true`) |
| `trace` | Replay historical run receipts (`runId` required) |
| `table` | `action`: `status` (default), `query`, `episodes`, `forget` |
| `flywheel` | `action`: `status` (default), `history`, `tick`, `daemon`, `label`, `train`, `bootstrap` |

Global shortcuts: `nn trace code '{"runId":"..."}'` and `nn train code '{"promoteLocal":true}'`.

## 2. Copy-Paste Examples

```sh
# 1) Read declaration body directly (avoids a second read_file)
nn code symbols '{"repo":".","scope":"lib/core/conditions.ts","symbol":"readBit","declarationsOnly":true,"includeBody":true,"compact":true}'

# 2) List top-level symbols in a directory (deterministic scan, no model load)
nn code symbols '{"repo":".","scope":"lib/core","list":true,"compact":true}'

# 3) Trace cross-file callers
nn code calls '{"repo":".","scope":"lib","language":"ts","symbol":"readBit","maxDepth":2,"compact":true}'

# 4) Regex search with 1 line of context
nn code search '{"repo":".","scope":"lib","pattern":"read.{0,4}Bit","regex":true,"contextLines":1,"compact":true}'

# 5) Auto-language dispatch across mixed directory
nn code discover_verify '{"repo":".","scope":".","symbol":"readBit","compact":true}'

# 6) Value flow with auto-anchor (unique local binding resolved automatically)
nn code value_flow '{"repo":".","scope":"lib/core","symbol":"target","direction":"sink","autoAnchor":true,"compact":true}'

# 7) Table query, trace replay, and 2-hour flywheel inspection
nn code table '{"action":"query","repo":".","symbol":"readBit"}'
nn trace code '{"runId":"<run_id>"}'
nn code flywheel '{"action":"status"}'
nn code flywheel '{"action":"history","limit":20}'
```

## 3. Exact JSON Key Allowlists (Unknown Keys Rejected with Exit `4`)

Query ops (`symbols`, `discover_verify`, `calls`, `value_flow`, `search`):

| Key | Type | Notes |
| --- | --- | --- |
| `repo` | `string` | Repo root (default `.`) |
| `scope` | `string \| string[]` | Repo-relative path(s); arrays join with `,` |
| `symbol` | `string \| string[]` | Exact identifier(s); required except `symbols` with `list: true` |
| `language` | `string` | `ts`, `js`, `rust`, `python`, `cpp`, `swift` (auto-detected when omitted) |
| `pattern` | `string` | Required for `search` (commas are preserved literally) |
| `list` | `boolean` | List top-level symbols (`symbols` only) |
| `regex` | `boolean` | Enable ripgrep regex (`search` only; bounded timeout/bytes) |
| `compact` | `boolean` | Short keys `{ f, l, c, k, fn? }`; mutually exclusive with `full` |
| `full` | `boolean` | Include full candidate scores and receipts; mutually exclusive with `compact` |
| `declarationsOnly` | `boolean` | Keep declarations and re-export bindings only |
| `includeBody` | `boolean` | Inline declaration body (cap 120 lines per match) |
| `autoAnchor` | `boolean` | Resolve unique local binding in `value_flow` |
| `contextLines` | `integer` | `0..=40` surrounding lines (total cap 400 lines) |
| `maxResults` | `integer` | `list`: `1..1000`; `regex`: `1..500` |
| `maxDepth` | `integer` | Call/import hop depth (default `2`) |
| `maxSteps` | `integer` | Model-driven step limit (default `48`) |
| `direction` | `string` | `"origin"` (default) or `"sink"` |
| `resultMode` | `string` | `"all"` (default) or `"one"` |
| `anchorFile` | `string` | Repo-relative anchor file |
| `anchorLine` | `integer` | 1-based anchor line |
| `anchorColumn` | `integer` | 1-based declaration column for same-line TS/JS bindings |
| `dbPath` | `string` | Isolated tests/CI only — omit in normal use |
| `model` | `string` | Explicit `.nnbin` override (omit to use `~/.nn-node/models/nn-code-policy.nnbin`) |

Other ops:
- `trace`: `runId` (required), `dbPath?`
- `table`: `action?` (`status|query|episodes|forget`), `repo?`, `file?`, `symbol?`, `limit?`, `dbPath?`
- `flywheel`: `action?` (`status|history|tick|daemon|label|train|bootstrap`), `daemonAction?` (`status|start|stop`), `promoteLocal?` / `promote?`, `limit?`, `dbPath?`, `model?`

## 4. Interpreting Results & Backend Exit Codes

- `compact: true` returns short keys `{ f, l, c, k, fn? }`. Use `full: true` or `nn trace code` when auditing raw receipts.
- `symbols` with `list: true` and `search` with `regex: true` run deterministically without loading `.nnbin`, still writing receipts to `~/.nn-node/nn_code_state.sqlite3`.
- Fall back to `rg` / `read_file` only for multiline regex, unsupported languages, Git history/diffs, or build logs.
- Exit mapping: `0` ok, `1` not found, `2` partial/truncated (`gaps[]` / `candidateAnchors[]` / `RG_HIT_LIMIT`), `4` invalid args/regex/path (`ARGUMENTS_INVALID`, `INVALID_REGEX`, `UNKNOWN_PARAM`, `CONFLICTING_PARAMS`).

## 5. Workspace Relation Index & Boundary Audit (Direct `nn-code` Subcommands)

For long-lived workspace relation indexing or staged call-boundary audits, use `nn-code table index <build|status|query|stop> --repo "$REPO"` and `nn-code table audit --repo "$REPO" --rules .appsdk/call-boundaries.json --staged --strict` directly (see `~/.agents/skills/nn-code/repository-table.md`).
