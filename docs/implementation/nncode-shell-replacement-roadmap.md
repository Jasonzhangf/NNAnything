# nn-code 替代只读 Shell 可行性评估与分阶段功能规划

- 日期：2026-12-28
- 状态：已获用户批准，待拆单实施
- 目标仓库：`NNAnything`（`origin/main @ df1cd67`）与 `HumanAgent`（`origin/main @ 2aa2f20ae`）
- 关联方案：
  - [agent-hands-usability-upgrade.md](agent-hands-usability-upgrade.md)（H1–H6 蓝图与 §9 台账）
  - [self-contained-release-and-telemetry.md](self-contained-release-and-telemetry.md)（自包含单文件封装、`rg` 路径收敛与本机统一 Telemetry）

本文只定义边界、表驱动架构契约、四阶段切片与验收门禁。未获授权前不改生产源码、不建单、不派单。

## §0 架构三问（Ontology / Table / DAG）

对齐 `table-driven-architecture`，本规划全部新增能力在实现前须满足以下三项约束。

### 0.1 Ontology（边界对象与状态）

| 对象 | 关键字段与约束 | 语义边界 |
| --- | --- | --- |
| `RepoScope` | `repoRoot`（canonical 绝对路径）、`scopes[]`（repo 相对路径，禁 `..` 与越界软链）、`maxResults` | 所有只读命令共用的唯一路径边界对象，复用现有 `verify_confined_rel_path` |
| `ReadOnlySlice` | `file`（相对路径）、`startLine`（1-based）、`endLine`（含边界）、`sha256`、`totalLines`、`truncated` | 有界源码行段快照；拒绝非 UTF-8 二进制与超预算读取 |
| `GitReadonlyRequest` | `subcmd`（闭集 `status`/`diff`/`log`/`show`/`blame`）、`revs[]`、`paths[]`、`maxEntries` | 硬化只读 Git 请求；禁止一切可写子命令与外部 diff/textconv 驱动 |
| `StructPathQuery` | `file`（相对路径）、`format`（`json`/`toml`/`yaml`）、`pointer`（精确路径或 RFC 6901 JSON Pointer） | 确定性结构化取值；拒绝图灵完备脚本与表达式求值 |
| `BatchRequest` | `requests[]`（闭集只读子命令数组，默认上限 32 条）、`continueOnError` | 单进程单 SQLite 连接顺序执行，单条失败隔离不阻断整批 |
| `DiffImpactReport` | `changedFiles[]`、`changedRanges[]`、`affectedSymbols[]`、`callers[]`、`gaps[]` | L2 只读影响面报告；推理步引用 `runId` 可回放 |
| `LocateReadReport` | `hits[]`、`mergedWindows[]`、`slices[]`、`truncated` | L2 检索 + 合并重叠行窗 + 有界切片单跳报告 |

### 0.2 Table（Policy-as-Data）

- `@table:protocols`：统一声明新增子命令（`files`、`slice`、`batch`、`git`、`struct`、`diff-impact`、`locate-read`）、允许参数集、版本兼容声明（保持 `2.0.0-single-table`）及 `flywheel_queued` 默认策略（确定性 L1 固定为 `0`）。
- `@table:decisions`：统一裁决输入越界、未知参数、非法路径/指针、超限截断与 Fail-Closed 退出码映射（`0` / `1` / `2` / `4`）。
- 硬化只读 Git 白名单表：与 HumanAgent `crates/ha-operators/src/tool_ops/readonly_plan.rs` 对齐，强制注入 `-c core.fsmonitor=false --no-pager -c diff.external= --no-optional-locks`，`diff`/`show` 强制追加 `--no-ext-diff --no-textconv`，环境变量强制锁定 `LC_ALL=C`、`PAGER=cat`、`GIT_PAGER=cat`、`GIT_CONFIG_NOSYSTEM=1`、`GIT_ATTR_NOSYSTEM=1`、`GIT_OPTIONAL_LOCKS=0`、`GIT_CONFIG_GLOBAL=/dev/null`、`GIT_TERMINAL_PROMPT=0`。
- `search` 扩展参数表：透传上游 `rg` 原生 `--files-with-matches`、`--count`、`--multiline`；禁用 `--pre`、`--pre-glob`、`--hostname-bin`。

### 0.3 Acyclic SESE DAG

- 所有确定性 L1 命令（`files`、`search` 扩展、`slice`、`git`、`struct`）均为单步无环执行：`ParseBoundary -> ValidateTable -> ExecuteUpstreamOrNative -> PersistEpisodeTelemetry -> EmitEnvelope`。
- 两个 L2 组合算子沉淀为独立 DAG 图文件并受 `dagpipe graph validate` 校验：
  - `workflows/code-diff-impact.graph.json`：`GitDiffRanges -> LocateChangedDeclarations -> BatchCallersAndFlow -> MergeImpactReport`（4N4E4W，SESE）。
  - `workflows/code-locate-read.graph.json`：`LocateHits -> MergeLineWindows -> BoundedSlice -> MergeLocateReadReport`（4N4E4W，SESE）。

## §1 可行性结论与 9 项已对齐决策共识

### 1.1 可行性判断

- 高 ROI 且可做到 100% 确定性正确的区间（约占日常工程 Agent shell 调用的 60%–75%）：只读仓库探索（`find`/`fd`/`ls`/`tree`/`wc -l`）、剩余文本检索（`rg -l/-c/-U`）、多文件批量行切片（`sed -n`/`head`/`tail`/`cat`）、硬化只读 Git（`status`/`diff`/`log`/`show`/`blame`）、结构化配置文件精确路径取值（JSON/TOML/YAML），以及两类高频 L2 多跳组合查询。上述能力全部复用上游成熟引擎（`rg`、`git`）或 Rust 原生解析库，保持 Fail-Closed 且完全符合 HumanAgent PR #358 的 macOS Seatbelt 只读隔离红线。
- 不可行或不划算的区间：构建测试运行时、推测性 AST 重命名/写入、图灵完备过滤脚本（`awk`/`jq` 表达式）、`sqlite3` 任意 SQL、流式日志与运维网络命令。强行收编会引入假阴性或误改风险，破坏只读沙箱且维护成本失控。

### 1.2 9 项已确认共识

1. 正确性底线：只做 100% 能做对、可对照上游做逐字节或语义等价验证的能力，超限或异常一律 Fail-Closed。
2. 沙箱红线：严守只读边界，不突破 HumanAgent PR #358 的 macOS Seatbelt 写入隔离（仅放行 `~/.nn-node` 状态库写入）。
3. 单一归属：仓库级只读组合算子归 `nn-code`（HumanAgent、Codex、Antigravity 共享同一二进制与 Telemetry）；单文件读写与批量编辑留给 HumanAgent `fs.*`（`read_file`/`write_file`/`edit_file`/`fs.multi_edit`）。
4. ROI 目标：优先砍掉高频只读 shell 轮次与输出 token（1 次结构化调用替代 3–5 次 `find`/`rg`/`sed`/`git` 组合），同时为 L3 飞轮攒真实多步决策样本。
5. 能力范围：纳入 `files`/`tree`/`stat`、`search` 补全（`-l`/`-c`/`-U`）、`slice` 批量切片、`git` 只读子集与 `struct` 精确路径取值。
6. 组合策略：落地 L1 原子子命令，并同步规划 2 个最高 ROI 的 L2 DAG 组合（`diff-impact` 与 `locate-read`）。
7. 版本与低延迟协议：保持 `EXPECTED_NN_CODE_VERSION = "2.0.0-single-table"` 向后兼容（HumanAgent `crates/ha-operators/src/code_intel/nncode.rs` 强校验），新增 `nn-code batch`（stdin JSON 数组，单进程单 SQLite 连接执行多条查询），暂不引入常驻 socket daemon。
8. 神经符号分层：新增 L1 算子（`files`/`search` 扩展/`slice`/`git`/`struct`）为纯确定性路径，写入 `episodes` 与 Telemetry，`flywheel_queued=0`，不扩充 64 维 MLP 动作头、无需重训权重；仅 L2 组合内部触发 `symbols`/`calls`/`value-flow` 时产生的推理步继续进入 L3 飞轮。
9. 切换节奏：HumanAgent 先扩充 `code.op` 与批处理 -> 提示词软引导 -> 72h 真实日志实证零假阴性与回退率 -> 仅对 100% 覆盖项启用 `safety_guard` 硬拦截转向 `code.op`。

## §2 永久负面清单（永不纳入 `nn-code`）

以下能力永久留在 `exec_command` 或 `fs.*`，严禁借替代 shell 之名塞入 `nn-code`：

- 构建、测试、包管理与任意脚本运行时：`cargo`、`rustc`、`npm`/`pnpm`/`yarn`、`node`、`tsc`、`python`/`pytest`、`swift`/`swiftc`/`xcodebuild`、`make`/`cmake`、`go`。
- 一切工作区写操作与推测性 AST 重构：单/多文件修改留给 `fs.*`；跨文件 AST rename 因 Rust 宏展开与动态语言反射无法做到 100% 正确且破坏 Seatbelt 只读边界，明确禁止纳入。
- 图灵完备文本与数据脚本：`awk`、复杂 `sed` 替换脚本、`jq` 过滤/聚合/管道表达式。
- 数据库、流式跟踪与运维网络命令：`sqlite3` 任意 SQL、`tail -f`、超预算大文件与非 UTF-8 二进制、`ps`/`lsof`/`kill`/`curl`/`ssh`/`zterm`。

## §3 Phase 1：高频探索、检索补全、批量切片与 WAL 修复

本阶段成本最低、砍 shell 轮次收益最大，且顺手修复已知 P2 遗留。

### 3.1 S1：`nn-code files`（替代 `find`/`fd`/`ls`/`tree`/`wc -l`）

- 语法：`nn-code files --repo <dir> --scope <rel_path[,...]> [--glob <pat>] [--ext <ext[,...]>] [--depth <1..20>] [--tree] [--stat] [--hidden] [--max-results <1..5000>] [--compact]`
- 实现真源：调用上游 `resolve_rg_bin()` 执行 `rg --files --no-config`（默认 100% 遵循 `.gitignore`；显式 `--hidden` 时透传 `--hidden`）；`--stat` 通过 Rust `fs::metadata` 与流式字节换行计数补 `bytes`/`lines`（非 UTF-8 或超单文件上限标记 `binary: true` / `statSkippedReason`，不报错中断）。
- 输出关键字段：`schema: "nnanything.nn-code.files.v1"`、`status`（`achieved`/`not_found`/`incomplete`）、`files[]`（相对路径、可选 `size`/`lines`/`kind`）、`tree`（`--tree` 时）、`fileCount`、`truncated`、`executionTrace`（含 `rg` 参数与退出码）、`telemetry`。
- 预算与退出码：默认 `--max-results 500`、硬上限 `5000`；截断时 `status="incomplete"`、`truncated=true`、`gaps=[{"code":"FILES_LIMIT"}]`；退出码 `0` 命中、`1` 零命中、`2` 截断、`4` 参数/越界/缺 `rg`。
- 上游等价测试：与原生 `rg --files` 输出集合逐项一致；验证 `.gitignore` 尊重、`..` 越界拒绝、软链逃逸拒绝、`--stat` 与 `wc -l` 一致、Seatbelt 只读通过。

### 3.2 S2：`nn-code search` 补全（替代 `rg -l`/`rg -c`/`rg -U`/`grep`）

- 新增参数：`--files-only`（对应 `-l`）、`--count`（对应 `-c`）、`--multiline`（对应 `-U`）。
- 互斥规则：`--files-only` 与 `--count` 互斥；二者与 `--context-lines > 0` 互斥（违例返回 `RC=4 ARGUMENTS_INVALID`）。
- 实现真源：复用现有 `rg_exec.rs` 与 `regex_search.rs`，保留 `RG_EXACT` / `RG_REGEX` 与 `rg-literal-receipt` / `rg-regex-receipt` 入库语义，新增 `--files-only`/`--count`/`--multiline` 标志记录于 `executionTrace`。
- 预算与退出码：维持流式超时与字节上限；截断返 `RC=2`，非法正则返 `RC=4 INVALID_REGEX`。
- 上游等价测试：三项开关逐项对照原生 `rg -l` / `rg -c` / `rg -U`，覆盖跨行匹配、零命中、非法正则与互斥拒绝。

### 3.3 S3：`nn-code slice`（替代多次 `sed -n`/`head`/`tail`/`cat`）

- 语法：`nn-code slice --repo <dir> --range <rel_path:start-end> [--range <...>] [--max-total-lines <1..1000>] [--compact]`
- 输入约束：单次最多 20 个 `--range`；`start >= 1` 且 `end >= start`；总行预算默认 `400`、硬上限 `1000`；单文件大小上限默认 `2 MB`；拒绝二进制/含 NUL 字节文件与路径越界。
- 输出关键字段：`schema: "nnanything.nn-code.slice.v1"`、`status`（`achieved`/`incomplete`/`rejected`）、`slices[]`（`file`、`startLine`、`endLine`、`totalLines`、`sha256`、`lines[]` 或 `text`、`truncated`、`errorCode`）、`totalLinesReturned`、`truncated`、`telemetry`。
- 退出码：`0` 全部成功、`2` 部分失败或触发预算截断、`4` 全部参数非法或越界。
- 上游等价测试：逐字节对照 `sed -n` 输出与 `shasum -a 256`；验证单条失败隔离、总行预算截断、二进制拒收、越界拒收与 `flywheel_queued=0`。

### 3.4 顺带 P2 修复：`scripts/native/telemetry.rs:113` macOS WAL 只读打开

- 现状：`telemetry.rs:113` 仍调用 `Db::open_readonly`，当 macOS WAL 数据库无 `-shm` sidecar 时先调用 `nn-code telemetry summary` 会报 `unable to open database file`。
- 修复：对齐 `scripts/native/browser_telemetry.rs`（提交 `1073947`），先以 `query_only` 打开（不建库、不写行），失败再回退 `open_readonly`。
- 测试：删除 `-shm` 后执行 `nn-code telemetry summary --since-hours 24`，验证退出 `0` 且不改变数据库内容。

## §4 Phase 2：单进程批处理与硬化只读 Git

### 4.1 S4：`nn-code batch --stdin`（零常驻 daemon 降开销）

- 语法：`nn-code batch --stdin [--repo <dir>] [--max-requests <1..32>] [--continue-on-error]`
- 输入：stdin 传入 JSON 数组，每项形如 `{"id":"q1","cmd":"files|search|slice|git|struct|symbols|calls|value-flow","args":{...}}`；默认上限 32 条、stdin 体积上限 256 KB。
- 执行语义：单进程打开一次 SQLite WAL 连接与一次策略权重（按需），按数组顺序执行（允许只读并发时以串行确定性顺序落库）；单条失败仅写入对应 `results[i]` 的 `ok:false`/`errorCode`，启用 `--continue-on-error` 时不中断其余请求。
- 版本兼容：保持 `nn-code --version` 输出 `2.0.0-single-table`，不破坏 HumanAgent 现有 `EXPECTED_NN_CODE_VERSION` 校验。
- 输出关键字段：`schema: "nnanything.nn-code.batch.v1"`、`count`、`okCount`、`failedCount`、`durationMs`、`results[]`、`telemetry`。
- 测试：验证混批（`files` + `search` + `slice` + `symbols`）与单条错误隔离；验证总耗时低于等量串行子进程调用（≥5 次交替 A/B 实测，缺统计判 `inconclusive`）。

### 4.2 S5：`nn-code git`（硬化只读子集）

- 语法：`nn-code git <status|diff|log|show|blame> --repo <dir> [--rev <spec>] [--path <rel_path[,...]>] [--max-entries <1..200>] [--compact]`
- 硬化规则：直接对齐 §0.2 的 `readonly_plan.rs` 参数与环境钉死表；`rev` 禁止以 `-` 开头且拒绝 NUL/控制字符；`path` 经 `verify_confined_rel_path` 校验并在命令尾强制加 `--`；拒绝 `status --untracked-files=all` 以外的未知旗标，绝对禁止 `commit`/`push`/`checkout`/`reset`/`stash`/`clean`/`config`。
- 输出关键字段：`schema: "nnanything.nn-code.git.v1"`、`subcmd`、`status`、`entries[]` / `files[]` / `hunks[]` / `lines[]`、`truncated`、`executionTrace`（记录硬化 argv）、`telemetry`。
- 预算与退出码：默认输出字节上限 `64 KB`、`log` 默认 `20` 条（上限 `200`）；超限标记 `truncated=true` 与 `RC=2`；非 git 仓库或非法 rev 返回 `RC=4`。
- 上游等价测试：校验输出与原生硬化 `git` 一致；构造带恶意 `.gitattributes` / `diff.external` / `textconv` 的夹具仓库，证实不会被执行；验证 Seatbelt 只读隔离通过。

## §5 Phase 3：结构化配置取值与 2 个 L2 组合 DAG

### 5.1 S6：`nn-code struct`（替代 `jq .a.b`/`python3 -c` 读配置）

- 语法：`nn-code struct --repo <dir> --file <rel_path> --path <json_pointer_or_dotted_path> [--format <auto|json|toml|yaml>]`
- 实现真源：Rust 原生解析（`serde_json` + `toml` + `serde_yaml`），按后缀自动推断格式；只接受精确键/数组下标路径或 RFC 6901 JSON Pointer（如 `/dependencies/serde`）。
- 硬边界：拒绝任何过滤/映射/管道/脚本语法（含 `[]`、`..`、`|`、`select(`）；文件上限 `2 MB`；解析失败或路径缺失 Fail-Closed 返回明确 `errorCode`（`PARSE_ERROR` / `PATH_NOT_FOUND` / `UNSUPPORTED_QUERY`）。
- 退出码：`0` 命中、`1` 路径不存在、`4` 参数/语法/格式/越界/解析失败。
- 测试：覆盖 `package.json`、`Cargo.toml`、`workflows/*.graph.json` 正常取值、类型保留（bool/num/array/object）、缺失路径 `RC=1`、畸形文件与 `jq` 表达式 `RC=4`。

### 5.2 S7：L2 `diff-impact`（`workflows/code-diff-impact.graph.json`）

- 语法：`nn-code diff-impact --repo <dir> [--rev <range>] [--scope <rel_path[,...]>] [--max-depth <1..3>] [--compact]`
- DAG 拓扑（4N4E4W，SESE）：
  1. `GitDiffRanges`：复用 S5 `git diff` 提取变更文件与新文件行段（有界）。
  2. `LocateChangedDeclarations`：复用现有 `ast_verify` / `symbol_list` 定位与变更行段相交的函数/类型/常量声明。
  3. `BatchCallersAndFlow`：对受影响声明批量执行现有 `calls --direction callers`（及可选 `value-flow`），该步产生的推理轨迹正常入库并允许进入 L3 飞轮。
  4. `MergeImpactReport`：汇总变更范围、受影响声明、调用方边、宏上下文缺口与关联 `childRunIds[]`。
- 预算与诚实原则：声明数与单声明步数均有硬帽；未覆盖或宏上下文缺口显式写入 `gaps[]`、`coverageComplete: false`，不伪造“无影响”。
- 测试：`dagpipe graph validate` 通过；在合成多文件仓库修改被调用函数体/签名，验证准确命中直接与间接调用方且 `childRunIds[]` 可经 `nn-code trace` 回放。

### 5.3 S8：L2 `locate-read`（`workflows/code-locate-read.graph.json`）

- 语法：`nn-code locate-read --repo <dir> --scope <rel_path[,...]> (--pattern <text> [--regex|--word] | --symbol <name>) [--context-lines <0..20>] [--max-total-lines <1..600>] [--compact]`
- DAG 拓扑（4N4E4W，SESE）：
  1. `LocateHits`：复用 S2 `search` 或现有 `symbols` 定位命中位置；`symbols` 路径产生的推理步正常保留给 L3 飞轮。
  2. `MergeLineWindows`：按文件排序并合并重叠/相邻的 `[line - ctx, line + ctx]` 行窗（纯确定性）。
  3. `BoundedSlice`：复用 S3 `slice` 在总行预算内一次性读取合并后行窗并附 `sha256`。
  4. `MergeLocateReadReport`：输出命中摘要、合并窗口与切片正文，截断时明确标记 `truncated: true`。
- 测试：`dagpipe graph validate` 通过；验证多命中同文件窗口合并去重、总行预算封顶、零命中返回 `RC=1`、无重复 `sed -n` 往返。

### 5.4 S9：`not_found` 完整执行过程内联、`--with-trace` 与 `trace --last` 回放

- 目标：让调用方在未命中时无需盲目重跑 `rg`，也支持在保持简洁输出的同时显式查看当次或上一次的调用流程与结果。
- `not_found` 增强内联（强制覆盖 `search`/`symbols`/`calls`/`value-flow`/`discover-verify`）：
  - 即使传 `--compact`，遇 `not_found`/`incomplete`/`rejected` 均强制返回可读 `executionTrace`，含单行 `commandSummary`（实际模式 `literal_substring`/`literal_word`/`regex`、生效 `resolvedScopes`、`languageGlobs`、`rgExitCode`、`skippedExtensions`）。
  - 神经查询 `steps[]` 附带实际执行参数与范围，不再只保留 `{ op, rgExitCode, scope }`。
  - 当 `status == "not_found"` 时，即使在 `--compact` 下也保留有界 `looseMatches`（上限 5 条）及确定性 `diagnosticHint`（例如字面模式含 `|`/`.*` 提示改用 `--regex`，或 `symbols` 收到含空格代码片段提示改传标识符或 `search`）。
- 显式流程开关 `--with-trace`：可与 `--compact` 组合（`--compact --with-trace`），在保持简洁短键答案的同时强制内联 `executionTrace` 与 `provenanceCommand`（即便 `status == "achieved"`），不膨胀为 `--full`。
- 上一次调用流程回放：`nn-code trace --last [--repo <dir>] [--caller <app>] [--compact]`，按 `episodes` 最近记录（`ORDER BY started_at_ms DESC, rowid DESC LIMIT 1`，可按规范化 `--repo` 与 `--caller` 过滤）返回上一次调用的完整执行流程与结果（带 `--compact` 时输出精简结果 + `executionTrace`）。
- Skill 同步契约：实现并安装至 `~/.nn-node/bin/nn-code` 后，同步更新 `docs/skills/nn-code/SKILL.md`、全局 `~/.agents/skills/nn-code/SKILL.md` 与 `~/.agents/skills/nn/references/code.md`，在顶部明示三档用法：默认简洁答案（`--compact`，`not_found` 自动贴过程）、单次带流程（`--compact --with-trace`）、查看上次调用流程与结果（`nn-code trace --last` / `--run-id`）。

## §6 Phase 4：HumanAgent 接入与渐进收紧

目标仓库：`HumanAgent`（`crates/ha-config/src/op_contract_table.rs`、`crates/ha-operators/src/code_intel/nncode.rs`、`crates/ha-operators/src/tool_ops/safety_guard.rs` 与角色提示词）。

1. Step 4A（契约与适配器扩充）：
   - 立即 P1 修复：`crates/ha-operators/src/code_intel/nncode.rs:25-40` 的 `COPIED_ENVELOPE_KEYS` 必须补齐 `executionTrace`、`pattern`、`looseMatches`、`looseCount`、`skippedExtensions`，杜绝 `code.op(action="search")` 与单语言 `symbols`/`calls`/`value-flow` 在 `not_found` 时丢弃执行过程。
   - 在 `op_contract_table.rs` 的 `code.op` `action` 枚举新增 `files`、`slice`、`git`、`struct`、`batch`、`diff_impact`、`locate_read`、`trace`（支持 `last: true` / `runId`），并预留 `withTrace: bool`（保持现有 `query`/`search`/`symbols`/`calls`/`value_flow` 兼容）。
   - 在 `code_intel/nncode.rs` 补齐参数映射、路径边界校验与归一化（维持 `EXPECTED_NN_CODE_VERSION = "2.0.0-single-table"` 与 Seatbelt 只读写入隔离，不放宽任何写入路径）。
   - 顺带清理 HumanAgent 既有 2 项 P2 遗留：`nncode::normalize` 前置 `status == "rejected" | "error"` 检查优先于 `normalize_multi_lang`，补齐 `code.op` 全 `action` 黑盒测试。
2. Step 4B（提示词软引导 + 72h 实证门禁）：
   - 在角色提示词引导探索/检索/切片/只读 Git/配置取值优先走 `code.op`，暂不拦截 `exec_command`。
   - 连续运行 72 小时，结合 `nn-code telemetry summary --caller humanagent` 与 HumanAgent `exec_command` 审计统计：只读 shell 占比下降幅度、假阴性率（抽检磁盘 `rg -F` / 原生命令）、`incomplete`/`rejected` 率及 Seatbelt 拦截误报。
3. Step 4C（硬拦截收口）：
   - 仅当 Step 4B 实证达标（目标类别零假阴性、零沙箱逃逸）后，在 `safety_guard.rs` 对 100% 覆盖的只读 shell 命令（`find`/`fd`/`ls`/`tree`/`rg`/`grep`/`sed -n`/`head`/`tail`/`cat`/白名单只读 `git`）启用硬拦截，并返回可执行的 `code.op` 替代调用提示。
   - 永久负面清单命令（§2）始终放行至 `exec_command` / `fs.*`。

## §7 依赖 DAG、验收门禁与风险控制

```mermaid
flowchart LR
  S1["S1: files"] --> S4["S4: batch --stdin"]
  S2["S2: search -l/-c/-U"] --> S4
  S3["S3: slice"] --> S4
  T1["P2: telemetry.rs WAL"] --> S4
  S4 --> S5["S5: git readonly"]
  S5 --> S7["S7: L2 diff-impact"]
  S2 --> S8["S8: L2 locate-read"]
  S3 --> S8
  S6["S6: struct"] --> P4["Phase 4: HumanAgent 接入与渐进收紧"]
  S5 --> P4
  S7 --> P4
  S8 --> P4
```

### 7.1 统一验收门禁

- 上游等价与 Fail-Closed：每切片必须附双路红绿测试（上游对照 `rg --files` / `rg` / `sed -n` / 硬化 `git` / 原生解析器；负例覆盖越界、二进制、非法语法、超预算截断与外部驱动注入）。
- 治理与静态门禁：所有提交通过 `.githooks/pre-commit`（`chip-netlist`、`table_tool.py audit`、`chip-change-gate` 绑 Bug 回执），严禁 `--no-verify`；L2 图通过 `dagpipe graph validate`。
- 飞轮分层核验：查询 `~/.nn-node/nn_code_state.sqlite3`，确认 S1–S6 全部写入 `episodes` 且 `flywheel_queued=0`、Telemetry 归因字段完整；S7/S8 内部调用推理子命令产生的推理步正常关联并可 `trace` 回放。
- Seatbelt 黑盒：在 HumanAgent macOS Seatbelt 写隔离下跑通全部新增 `code.op` 动作。
- 性能口径：宣称 `batch` 或 L2 组合降低延迟/轮次时，必须附 ≥5 次交替 A/B 区间与输出字节对照，缺统计一律判 `inconclusive`。

### 7.2 主要风险与对策

| 风险 | 对策 |
| --- | --- |
| 仓库超大导致 `files`/`search`/`slice` 撑爆上下文 | 默认上限 + 硬上限 + 诚实 `truncated=true` / `RC=2`，绝不静默丢数据 |
| `git` 仓库自带恶意 hooks/filter/diff 驱动 | 完全对齐 `readonly_plan.rs` 参数与环境钉死表，构造恶意夹具仓库黑盒实证 |
| `nn-code` 二进制更新后 `driver`/契约漂移 | 保持 `2.0.0-single-table` 向后兼容，新增字段只增不删，原子替换 `~/.nn-node/bin/nn-code` |
| 激进硬拦截卡死边缘合法 shell | 严格执行 Phase 4 软引导 -> 72h 实证 -> 硬拦截三步门禁，负面清单永久豁免 |

## §8 待拆单实施台账

| 切片 | 阶段 | 范围 | 依赖 | 状态 |
| --- | --- | --- | --- | --- |
| S1 | Phase 1 | `nn-code files`（基于 `rg --files` + metadata） | 无 | 已合入并上线（PR #40 `5a809f3` / `f13b4ff`，`FEAT-proj-cb4a27fd-0001`） |
| S2 | Phase 1 | `nn-code search` 补全 `--files-only`/`--count`/`--multiline` | 无 | 已合入并上线（PR #40 `5a809f3` / `f13b4ff`，`FEAT-proj-cb4a27fd-0002`） |
| S3 | Phase 1 | `nn-code slice` 批量多文件行段切片 + `sha256` | 无 | 已合入并上线（PR #40 `5a809f3` / `f13b4ff`，`FEAT-proj-cb4a27fd-0003`） |
| T1 | Phase 1 | `scripts/native/telemetry.rs:113` macOS WAL `query_only` 修复 | 无 | `BUG-proj-cb4a27fd-0026`（`open`，严格只读缺 `-shm` 限制已记录） |
| S4 | Phase 2 | `nn-code batch --stdin` 单进程批处理 | S1、S2、S3、T1 | 已合入并上线（PR #43 `f13b4ff`，`FEAT-proj-cb4a27fd-0005`） |
| S5 | Phase 2 | `nn-code git` 硬化只读子集（`status`/`diff`/`log`/`show`/`blame`） | S4 | 已合入并上线（PR #43 `f13b4ff`，`FEAT-proj-cb4a27fd-0007`；Seatbelt 黑盒待 P4-A 实证） |
| S6 | Phase 3 | `nn-code struct` 原生 JSON/TOML/YAML 精确路径取值 | 无 | 已合入并上线（PR #40 `5a809f3` / `f13b4ff`，`FEAT-proj-cb4a27fd-0004`） |
| S7 | Phase 3 | L2 `diff-impact` SESE DAG（`workflows/code-diff-impact.graph.json`） | S5 | 已合入并上线（PR #43 `f13b4ff`，`FEAT-proj-cb4a27fd-0008`） |
| S8 | Phase 3 | L2 `locate-read` SESE DAG（`workflows/code-locate-read.graph.json`） | S2、S3 | 已合入并上线（PR #43 `f13b4ff`，`FEAT-proj-cb4a27fd-0006`） |
| S9 | Phase 3 | `not_found` 执行过程增强内联、`--with-trace` 与 `trace --last` 回放 | 无（独立纳入 S1–S8 放行批次） | 已合入并上线（PR #43 `f13b4ff`，`FEAT-proj-cb4a27fd-0009`） |
| P4 | Phase 4 | HumanAgent `code.op` 扩充（含 `executionTrace` 与 `diagnosticHint` 透传） -> 72h 软引导 -> 硬拦截 | S5、S6、S7、S8、S9（已于 `f13b4ff`/`87cac54` 全部上线） | `BUG-proj-787818a8-0199`（已 `closed`，PR #417）；`BUG-proj-787818a8-0213`（PR #447 `cf540d0f` 已合入，tracker 自动重开）；`P4-0`: `BUG-proj-787818a8-0192`（PR #367 + PR #449 `4635cb80` 均已合入，tracker 自动重开）；`P4-A`: `FEAT-proj-787818a8-0008`（8 路任务活跃执行 Feature 门禁兼容与追踪验收中）；`P4-B`: `FEAT-proj-787818a8-0009`；`P4-C`: `FEAT-proj-787818a8-0010` |

### 派发回执（2026-12-28）

- NNAnything（`proj-cb4a27fd`，Phase 1–3 共 9 切片）：`task-456e2f08`（`requestId: intake-de693d901a5843c9b123d64dc07ebf73`，`nn-code 只读替代九单交付`）
- HumanAgent（`proj-787818a8`，Phase 4：P4-0/P4-A/P4-B/P4-C）：`task-93be9433`（`requestId: intake-58e2d7d957c640e09a03ea8e12dfb9a9`，`拆分 nn-code 四阶段工单并启动 P4-0`）
