# Self-Contained Release & Local Telemetry Contract

Status: Approved design baseline (2026-12-27)
Scope: `nn-code` and `nn-browser` release binaries (`scripts/native/`)
Consumer: HumanAgent (`proj-787818a8`) self-evolution integration and local CLI/Agent callers

## 1. Goals & Non-Goals

Goals:
- Package the in-process inference engine and adopted baseline policy weights inside each released binary (`nn-code` and `nn-browser`).
- Embed `driver.mjs` inside `nn-browser` and extract it atomically by content SHA256 to eliminate stale driver drift.
- Keep standard `rg` (ripgrep) as the sole search backend and remove inconsistent hard-coded `Command::new("rg")` paths.
- Keep 100% of local invocation telemetry visible in the single SQLite WAL authority store on the host (`~/.nn-node/nn_code_state.sqlite3` and `~/.nn-node/nn_browser_state.sqlite3`).
- Preserve the 2-hour local self-evolution flywheel hot-override without recompiling binaries.

Non-Goals:
- Do NOT write or maintain a custom search engine to replace `rg`.
- Do NOT embed `uncalibrated/not_applied` candidate weights into default release binaries.
- Do NOT create a second parallel telemetry log store or upload telemetry to any remote service.
- Do NOT require ad-hoc code signing (`codesign -s -`).

## 2. Standard `rg` Policy (No Custom Search Engine)

- Keep `rg` (ripgrep) as the only text/file search backend.
- Fix `scripts/native/regex_search.rs:118` (`Command::new("rg")`) to reuse `resolve_rg_bin()` from `scripts/native/rg_exec.rs:46-53`.
- Standardize `resolve_rg_bin()` lookup order in a single table:
  1. `NN_RG_BIN` environment variable (fail-closed if explicitly set to a missing or non-executable path).
  2. Sibling `rg` next to the current executable (`<exe_dir>/rg`, allowing a host package to ship upstream unmodified `rg`).
  3. `/opt/homebrew/bin/rg`
  4. `/usr/local/bin/rg`
  5. `/usr/bin/rg`
  6. `"rg"` from `PATH`
- When `rg` cannot be found or spawned, fail closed with structured error code `RG_BINARY_NOT_FOUND` and a concise install hint (e.g. `brew install ripgrep` / distro package manager).

## 3. Self-Contained Binary Packaging

Current baseline (verified via `otool -L`):
- Both `nn-code` and `nn-browser` already embed the 64-dim 2-layer MLP and `NNBIN v1/v2` inference engine in-process (`scripts/native/nnbin.rs`).
- Both link only macOS system `/usr/lib/libsqlite3.dylib` and `/usr/lib/libSystem.B.dylib`.

Compile-time embedding (`scripts/native/build.rs` + `include_bytes!` / `include_str!`):
- `nn-code`: embed the current `local_default` baseline `/Users/fanzhang/.nn-node/models/nn-code-policy.nnbin` (~66 KB, `sha256: e1ced698832662bfdfea9e1943dce2b20e7c39cac247a19e4eebb29652eca32d`, `adoption: "local_default"`, `NNBIN001` v1 8,385 floats). Override source path at build time via `NN_CODE_EMBED_MODEL`.
- `nn-browser`: embed the current `applied` baseline `/Users/fanzhang/.nn-node/models/nn-browser-policy.nnbin` (~66 KB, `sha256: 6eb3be643754917d4ab808e577c55acde404d73d51dd3377237e7f5f749b56aa`, `adoption: "applied"`, `NNBIN001` v1 8,385 floats; override via `NN_BROWSER_EMBED_MODEL`) AND embed `driver.mjs` (`include_str!`, ~100 KB).
- Note on adoption check: `status: "uncalibrated"` with `adoption: "local_default"` or `"applied"` is the approved baseline to embed; only `adoption: "not_applied"` experimental candidates must be rejected.
- Build-time checks in `build.rs` must fail compilation if:
  - Magic header is not `NNBIN001`.
  - Float count or tensor dimensions do not match `NNBIN v1` or `v2` contract.
  - Expected SHA256 does not match the approved baseline digest manifest (or when explicitly tagged as `adoption: "not_applied"`).
- Compile `BUILD_GIT_SHA` (short commit SHA or `"unknown"`) into `binary_version` metadata.

Embedded `driver.mjs` extraction (`nn-browser` only):
- If `--driver` or `NN_BROWSER_DRIVER` is explicitly supplied, use it directly (fail-closed if missing).
- Otherwise, compute the 12-char SHA256 prefix of the embedded `driver.mjs` and materialize atomically (write temp file with `0600` mode, then rename) to `<nn_node_home>/cache/driver-<hash12>.mjs`.
- Skip rewrite if `<nn_node_home>/cache/driver-<hash12>.mjs` already exists with matching content SHA256.
- Emit `driverSource` (`"explicit_file"` | `"embedded_cached"`) in `--version` and run traces.

## 4. Three-Tier Model Resolution Table (`@table:decisions`)

Both binaries use one table-driven resolver with zero hand-written policy branches:

| Priority | Source Condition | `modelSource` | Missing / Corrupt Behavior |
| --- | --- | --- | --- |
| 1 | Explicit `--model` flag or `NN_CODE_MODEL` / `NN_BROWSER_MODEL_PATH` | `explicit_file` | Fail-closed with non-zero exit; never silently fall back |
| 2 | Local flywheel-promoted file `<nn_node_home>/models/nn-{code,browser}-policy.nnbin` exists | `local_flywheel` | Verify magic/dims/checksum; if valid use it so 2h flywheel hot-updates without recompiling; if corrupt return explicit error |
| 3 | Fallback when no explicit flag and no local flywheel file exist | `embedded` | Load compiled-in `include_bytes!` baseline; works in an empty `HOME` sandbox |

Output contract:
- `--version` and every query/run receipt must emit `modelSource`, `modelDigest` (SHA256 hex), and `binaryVersion` (including build SHA).

## 5. Unified Local Telemetry Contract

Single authority store:
- `nn-code`: `<nn_node_home>/nn_code_state.sqlite3` (SQLite WAL)
- `nn-browser`: `<nn_node_home>/nn_browser_state.sqlite3` (SQLite WAL)
- Resolve `<nn_node_home>` in order: `NN_NODE_HOME` env -> `<HOME>/.nn-node`.
- Production and daily callers must omit `--db-path` (reserved for isolated CI/unit tests).

Idempotent backward-compatible schema migration:
- Add 5 columns to `episodes` in both databases via idempotent `PRAGMA table_info(episodes)` + `ALTER TABLE episodes ADD COLUMN ...` without dropping or modifying existing rows:
  - `caller_app TEXT NOT NULL DEFAULT 'unknown'` (from `--caller` flag or `NN_CALLER` env)
  - `caller_task_id TEXT` (nullable; from `NN_TASK_ID`, falling back to `HA_TASK_ID`)
  - `binary_version TEXT NOT NULL DEFAULT 'unknown'` (version + build SHA)
  - `model_source TEXT NOT NULL DEFAULT 'unknown'` (`explicit_file` | `local_flywheel` | `embedded`)
  - `error_code TEXT` (nullable; structured failure/truncation code such as `RG_BINARY_NOT_FOUND`, `RG_HIT_LIMIT`, `RG_TIMEOUT`, `OBSERVATION_INCOMPLETE`, `POLICY_MODEL_INVALID`)

Honest write-failure reporting:
- Include a compact `telemetry` object in JSON responses:
  `{ "status": "persisted" | "write_failed", "dbPath": "<path>", "callerApp": "<app>", "modelSource": "<src>", "error": "<msg when failed>" }`
- If a read-only sandbox blocks SQLite writes, do NOT block the primary query result, but NEVER swallow the write failure silently.

Unified read-only inspection CLI:
- `nn-code telemetry summary [--since-hours 24] [--caller <app>]`
- `nn-browser telemetry summary [--since-hours 24] [--caller <app>]`
- Aggregate directly from the single SQLite DB and output JSON:
  - `totalRuns`
  - `byCallerApp`
  - `byBinaryVersion`
  - `byModelSource`
  - `byStatus` (counts and ratios)
  - `topErrorCodes` / `topBlockingGaps`
  - `latencyMs`: `p50` and `p95`
  - `flywheelPool`: total/queued/ready counts (when available)

## 6. HumanAgent Integration Contract

When HumanAgent (`proj-787818a8`) bundles or invokes `nn-code` / `nn-browser`:
1. Allow read/write access to `~/.nn-node/` (or pass `NN_NODE_HOME=$REAL_HOME/.nn-node` if the sandbox rewrites `HOME`).
2. Never pass `--db-path /tmp/...` in production invocations.
3. Inject `NN_CALLER=humanagent` (or `humanagent-code-intel`) and `NN_TASK_ID=<task_id>` on every subprocess call.
4. Keep standard `rg` installed (or place an unmodified upstream `rg` beside the bundled `nn-code` binary).
5. Expect `modelSource: "embedded"` on fresh hosts and `"local_flywheel"` on hosts with a local flywheel-promoted `.nnbin`.

## 7. Queueing & Delivery Order

- Track A (`nn-code`, strictly serial on `scripts/native/`):
  `BUG-proj-cb4a27fd-0020` -> `BUG-proj-cb4a27fd-0021` -> Bug A (this spec for `nn-code`) -> `0017` -> `0018` -> `0019` -> Rollout Gate C
- Track B (`nn-browser`, strictly serial on browser files, zero overlap with Track A):
  `BUG-proj-cb4a27fd-0014` (H5) -> `BUG-proj-cb4a27fd-0015` (H6) -> Bug B (this spec for `nn-browser`) -> Rollout Gate B

## 8. Acceptance & Dual-Red/Green Verification

1. Empty `HOME` sandbox blackbox test (`HOME=$(mktemp -d)` with no `~/.nn-node/models/` and no `~/.nn-node/share/`):
   - `nn-code` loads `modelSource: "embedded"`, executes `search` and `symbols --declarations-only --include-body --compact`, and persists telemetry with `caller_app` and `caller_task_id` into `$NN_NODE_HOME/nn_code_state.sqlite3`.
   - `nn-browser` loads `modelSource: "embedded"`, extracts embedded `driver.mjs` to `$NN_NODE_HOME/cache/driver-<hash12>.mjs`, runs a loopback fixture check, and persists telemetry into `$NN_NODE_HOME/nn_browser_state.sqlite3`.
2. Override precedence test:
   - Placing a valid `.nnbin` at `$NN_NODE_HOME/models/nn-{code,browser}-policy.nnbin` switches `modelSource` to `"local_flywheel"`.
   - Passing an explicit invalid `--model /tmp/does-not-exist.nnbin` exits non-zero (fail-closed, never falls back to `embedded`).
3. Legacy DB migration & summary test:
   - Opening a pre-migration SQLite fixture (without the 5 new columns) migrates cleanly with zero row loss, and `telemetry summary --since-hours 24` returns valid JSON matching expected counts.
4. Missing `rg` test (`PATH="" NN_RG_BIN="/nonexistent/rg"`):
   - Fails closed with `RG_BINARY_NOT_FOUND` and records `error_code`.
5. Zero-regression gate:
   - Existing `nn-code` H1/H2/batch/flywheel tests and `nn-browser` H3/H4/H5/H6 tests continue to pass.
