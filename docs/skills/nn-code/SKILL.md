---
name: nn-code
description: "代码搜索、通用 AST 结构匹配、值流追踪、提交前自适应违规校验、确定性零消费者死代码核验与影响面核验。准备使用 grep、rg、ast-grep 列顶层符号、搜标识符、匹配语法树结构、核验符号是否零消费者可安全删除或在提交前校验变更违规时使用。查定义、引用、调用者、值流、零消费者证明，支持 TS、JS、Rust、Python、C/C++、Swift。"
---

# nn-code 源码查询

## 定位并读取相邻源码

`nn-code locate-read --repo . --scope lib --pattern readBit --context-lines 2`
返回命中、合并后的行窗和有界源码切片。`--symbol readBit` 改为调用真实
`symbols` 推理入口；不能与 `--pattern`、`--regex` 或 `--word` 混用。
字面量搜索可用 `--word`，正则搜索可用 `--regex`。

上下文默认 2 行，可设为 0–20。`--max-total-lines` 默认 400，上限 600。
重叠或相邻行窗先合并，再分批调用 `slice`。结果含父 `runId`、
`childRunIds` 和实际 DAG 执行日志；`nn-code trace --run-id <runId>`
可回放报告。退出码为 0（完整命中）、1（无命中）、2（不完整或截断）、
4（输入非法或执行失败）。`--compact` 保留相同 JSON 字段。

## 配置精确取值

`nn-code struct --repo . --file package.json --path scripts.build` 返回原类型的 `value`。数组用 `nodes.0.id` 或 RFC 6901 指针 `/nodes/0/id`。按扩展名推断格式，或用 `--format auto|json|toml|yaml`。限仓内 2 MiB 以内的 UTF-8 文件。不支持 jq 表达式。命中退出 0，路径不存在退出 1，非法输入或解析失败退出 4，失败看 `errorCode`。

## 通用 AST 结构搜索与提交前自适应违规巡检

`nn-code ast --repo . --scope src --language rust --pattern '$EXPR.unwrap()' [--selector <kind>] [--strictness <cst|smart|ast|relaxed|signature|template>] [--max-results 100]`
调用只读 Tree-Sitter `ast-grep`（`run --json=stream`），天然跳过注释与字符串字面量，提取单/多元变量至 `captures` 并返回 1-based 行列与 `fileBlake3` 快照。属于确定性扫描（`flywheel_queued = 0`），支持 `batch --stdin` 与 `trace --run-id` 回放。

`nn-code check --repo . [--staged | --rev <base[..head]> | --all-files] [--scope src] [--config .nncode/checks.toml] [--rule <id[,...]>] [--max-steps 128]`
执行 4 节点 SESE 自适应校验循环（`code-adaptive-check`）：默认加载跨语言通用编程守卫（`silent-swallow`、`panic-unwrap`、`allow-suppress`、`raw-git-exec`），并自动合并仓库 `<repo>/.nncode/checks.toml`（零硬编码规则）。采用 `O(1)` 内存流式 diff 头提取（跳过 `Cargo.lock`/`package-lock.json`/大快照正文行，超 `4 MiB` 纯头上限必 fail-closed 输出 `GIT_DIFF_TRUNCATED` 返回 `RC=2`），锁定变更行与新增未追踪文件后，由 `op-diagnose-rank.nnbin` FiLM 微芯片对候选复核动作打分，按中间回执动态组合 `ast-grep` → `slice` 词法测试域核验（自动豁免 `#[cfg(test)]`/`#[test]` 等测试代码且不扣减生产步数预算）→ `value-flow --direction sink`（含 Rust RFC 2795 `"{err}"` 格式串内联捕获核验）→ `calls --direction callers`（挂载上游调用链）。最终裁决严格由确定性符号回执给出（`verdictAuthority = "deterministic_symbolic_receipts"`）：零违规退出 `0`，确证违规优先退出 `1`，存在未闭合缺口/截断或预算耗尽退出 `2`，配置或参数错误退出 `4`。

`nn-code unused --repo . [--scope src] --symbol <name[,name2]> [--language <lang>] [--anchor-file <rel_path>] [--anchor-line <n>] [--ignore-tests] [--include-public-api] [--max-steps 64] [--compact]`
执行 4 节点 SESE 确定性零消费者消融核验（`code-unused-verify`）：`--scope` 仅收窄目标声明搜索范围，代码消费者、`export *` 桶重导出与 `.json`/`.toml`/`.yaml`/`.yml` 结构化配置绑定（严格校验配置后缀并排除声明自身文件）始终在全 `--repo` 范围核验，防止漏检跨子目录/跨 crate 真实消费者。由 `op-symbol-disambig.nnbin` FiLM 微芯片对候选引用文件按“最可能存在真实生产消费者”排序——核实第 1 处真实消费者立即 1 步早停（`earlyStoppedOnWitness: true`，返回 `RC=1` `in_use_code`）；自动排除声明体内部的自递归调用、跨文件同名 `module_shadow`/`local_shadow` 与（开启 `--ignore-tests` 时的）测试消费者；配置绑定命中返回 `RC=1` `in_use_config`。默认对库包对外公开导出（Cargo `lib.rs` 可达 `pub`/`#[no_mangle]`、非 `private` `package.json` 入口 `export`、Python 包 `__init__.py` 公开符号）输出 `PUBLIC_LIBRARY_API_EXPORT`（`RC=2` `incomplete_gap`、`unused: false`、`publicApiExport: true`，传 `--include-public-api` 才允许单仓内消融证伪）；符号不存在（`DECLARATION_NOT_FOUND`）、多声明缺锚点、不透明宏或 `export *` 无法静态证伪一律返回 `RC=2`；仅在全仓穷举证伪且零缺口时返回 `RC=0`（`unused: true, verdict: "proven_unused"`）。

## Git 与变更影响（候选入口）

`nn-code git status --repo "$PWD"` 使用硬化只读 Git 请求。子命令仅 `status|diff|log|show|blame`；修订用 `--rev`，路径用 `--path`，日志条数用 `--max-entries`。不能提交、切分支或写配置。实际 Git 拒绝返回 4；输出截断返回 2。Seatbelt 固定黑盒入口尚未定义，隔离验收仍为 unknown，不能据此声称已通过。

`nn-code diff-impact --repo "$PWD" --rev HEAD --scope src --db-path /absolute/fixture.db --caller replay-fixture` 复用单个 CodeSession 和 SQLite 连接执行 Git 差异与子查询。`--db-path` 仅供隔离测试/CI，日常调用省略；调用方可用 `--caller` 标识。`runId` 与 `childRunIds` 均可用 `nn-code trace --run-id ID --db-path /absolute/fixture.db` 在新进程回读。GitDiffRanges 回执把原差异文本存为 JSON 的 `stdout` 字段；历史坏 JSON 回放明确返回 `TRACE_RESULT_INVALID`，不替换为空结果。

影响分析有界，顶层声明范围与宏上下文不完整时保留 `gaps`、`coverageComplete=false` 和退出 2。不得将 `incomplete` 当作完整影响面。此候选还依赖 schema 合流：唯一 `EPISODE_QUERY_KINDS` 须同时包含 `git`、`diff-impact` 与 S8 的 `locate-read`；schema 7 不能跳过 CHECK 检测。

## 1. 从目标开始

在仓库根目录执行。先选一个问题，将示例中的范围和符号换成实际目标。已有当前版本的查询证据时直接复用。

```sh
# 在 NNAnything 中一次定位两个声明
"$HOME/.local/bin/nn-code" symbols --repo "$PWD" --scope lib/core/conditions.ts --symbol readBit,branch --declarations-only

# 查谁直接调用 readBit
"$HOME/.local/bin/nn-code" calls --repo "$PWD" --scope lib/core/conditions.ts --symbol readBit --max-depth 1
```

原来要做 `grep -n` 再 `sed` 时，先读返回的文件、行号和可用片段。若还需上下文，按命中行只读附近源码。例如命中第 42 行后执行 `sed -n '37,50p' lib/core/conditions.ts`。无需重搜同一个词。

模型查询自动加载模型和状态库，不传 `--model-package`。若 PATH 缺少该命令，按上例使用完整路径。

## 2. 按要证明的关系选命令

下表命令在仓库根目录运行。模型查询可按后缀推断语言。目录级查询要限定单一语言时传 `--language`。

| 目标 | 命令 |
|---|---|
| 不知道符号名，先列顶层声明 | `nn-code symbols --repo "$PWD" --scope lib/core --list --compact` |
| 按正则找文本，含 `readBit` | `nn-code search --repo "$PWD" --scope lib --pattern 'read.{0,4}Bit' --regex --compact --context-lines 1` |
| 混合目录按语言核验 | `nn-code discover-verify --repo "$PWD" --scope . --symbol readBit` |
| 改接口前找声明和引用，检查旧名还有谁用 | `nn-code discover-verify --repo "$PWD" --scope lib --language ts --symbol readBit` |
| 只需确认存在一处 | 上一条加 `--result-mode one`，不能据此判断影响面 |
| 批量找声明，替代按名字逐个 grep | `nn-code symbols --repo "$PWD" --scope lib --language ts --symbol readBit,branch --declarations-only` |
| 沿调用者向上查两层 | `nn-code calls --repo "$PWD" --scope lib --language ts --symbol readBit --max-depth 2` |
| 追查变量写入来源或读取位置 | `nn-code value-flow --repo "$PWD" --scope src --language js --symbol amount --direction origin`，读取用 `sink` |
| 按固定全词找文本，包括字符串或注释 | `nn-code search --repo "$PWD" --scope lib/core/conditions.ts --pattern readBit --word` |
| 复用已记录的位点或回放历史 | `nn-code table query --repo "$PWD" --symbol readBit` 或 `nn-code trace --run-id "$RUN_ID"`。详见[索引与审计](repository-table.md) |

同一目标、同一范围的多个符号用逗号分隔，逐项检查结果。判断旧接口无消费者前，要覆盖调用方和测试目录，并核对引用角色与缺口。仅查声明或只查定义文件无法证明这一点。

跨行文本和未支持语言可直接读文件或用 `rg` 查文本，不能当成语义核验。Git 历史、差异和构建日志过滤仍用相应工具。

查局部变量时，默认须传声明锚点。缺锚点时，即使只有一个绑定也返回 RC=2、空 `verifiedMatches[]`，`terminalReason` 为 `BLOCKING_SITE_GAP_PRESENT`，`VALUE_FLOW_LOCAL_ANCHOR_REQUIRED` 在 `gaps[]` 中。下例查询第 12 行声明的 `amount`。

```sh
nn-code value-flow --repo "$PWD" --scope src/entry.mjs --language js --symbol amount --direction sink --auto-anchor
nn-code value-flow --repo "$PWD" --scope src/entry.mjs --language js --symbol amount --direction sink --anchor-file src/entry.mjs --anchor-line 12
```

查 TS 与 `.mjs` 之间的反向直接调用时，传入声明文件、声明行号和调用方所在范围。结果为 `incomplete` 时，保留 `verifiedMatches[]`，同时检查 `terminalReason`。`MODEL_ABSTAINED_ACHIEVED_AVAILABLE` 表示已有确证位点但模型未选择完成。`TSJS_MODULE_BINDING_UNRESOLVED` 表示该处模块身份仍需核验。NodeNext 中 `.mjs` 通过 `.js` 路径导入 `.ts` 源码可能返回此缺口。

```sh
nn-code calls --repo "$PWD" --scope src/leaf.mjs --scope src/entry.ts \
  --language ts --symbol perform --anchor-file src/leaf.mjs --anchor-line 1 --max-depth 1
```

查同一 C++ 翻译单元内的直接调用时，使用单个源文件和 `--max-depth 1`。macOS 上会按模型选中的调用位点使用 Clang 核验声明身份。目录、跨翻译单元或更深调用无法核实时，结果保留已确认的调用和具体缺口。

```sh
nn-code calls --repo "$PWD" --scope src/engine.cc --language cpp --symbol perform --max-depth 1
```

## 3. 参数精确契约（严禁臆造参数）

所有路径参数（`--scope`、`--anchor-file`、`table query --file`）必须是相对于 `--repo` 根目录的相对路径，且禁止越界或穿越符号链接。

| 参数 | 适用子命令 | 是否必填 | 默认值与精确语义 |
| :--- | :--- | :--- | :--- |
| `--repo <dir>` | 全部代码查询、`table query/forget` | 推荐显式传 | 默认 `.`，必须为真实存在的目录 |
| `--scope <rel[,rel2]>` | `discover-verify`, `symbols`, `calls`, `value-flow`, `search` | 推荐显式传 | 默认 `.`，支持逗号分隔或重复传多个子目录/单文件 |
| `--language <lang>` | `discover-verify`, `symbols`, `calls`, `value-flow`, `search` | 可选 | `ts`, `js`, `rust`, `python`, `cpp`, `swift` 及其别名。`symbols --list` 与 `search` 还支持 `ets` / `arkts`（HarmonyOS）和 `dart` / `flutter`。目录搜索按扩展名分开，不交叉扫描 TS 与 JS。 |
| `--symbol <name[,name2]>` | `discover-verify`, `symbols`, `calls`, `value-flow` | 除 `symbols --list` 外必填 | 目标符号精确标识符（兼容别名 `--entry-symbol`, `--anchor-symbol`） |
| `--list` | `symbols` | 可选 | 列顶层符号，不传此项且缺符号时返回 RC=4 `MISSING_SYMBOL` |
| `--pattern <text>` | `search` | 必填 | 默认字面量子串（`rg -F`，兼容 `--symbol`）；保留尾空格，不拆分逗号 |
| `--word` | `search` | 可选 | 字面量全词（`rg -F -w`），与 `--regex` 互斥；不改变 `symbols`、`calls`、`value-flow` 的全词检索 |
| `--regex` | `search` | 可选 | 使用 `rg` 正则；`.{1,4}` 至少匹配一个字符，允许零个用 `.{0,4}` |
| `--files-only` / `--count` | `search` | 可选 | 分别对应 `rg -l` / `rg -c`，`matches` 每文件一行 `{file}` / `{file,count}`，`matchCount` 计返回文件数。两者互斥，均不能带正数 `--context-lines` |
| `--multiline` | `search` | 可选 | 对应 `rg -U`，可与文件汇总组合；如 `--regex --multiline --pattern 'foo\nbar'`，默认仍为字面量 |
| `--max-results <n>` | `symbols --list`, `search --regex` 或以上任一扩展开关 | 可选 | 清单默认 200（1–1000），流式搜索默认 100（1–500） |
| `--auto-anchor` | `value-flow` | 可选 | 仅在声明绑定唯一时自动选择锚点 |
| `--declarations-only` | `discover-verify`, `symbols` | 可选 | 仅保留 `kind` 为 `declaration` 或 `reexport_binding` 的结果 |
| `--direction <origin\|sink>` | `value-flow` | 可选 | 默认 `origin`（写入源头）；传 `sink` 查读取/传参汇点 |
| `--result-mode <all\|one>` | 模型查询子命令 | 可选 | 默认 `all`（全范围穷举闭合）；`one` 为核实首个命中即停止 |
| `--max-depth <n>` | `calls`, `discover-verify` | 可选 | 默认 `2`（跨跳调用或重导出追踪深度） |
| `--max-steps <n>` | 模型查询子命令 | 可选 | 默认 `48`（模型调用原子工具的最大步数） |
| `--anchor-file <rel>` / `--anchor-line <n>` | 模型查询子命令 | 可选 | 限定已知锚点文件与 1-based 行号 |
| `--full` | 模型查询子命令 | 可选 | 在单次响应内附带完整候选打分与 `receipts` 原始回执 |

## 4. 已废弃 v1 旧命令与旧参数禁用对照表

遇到旧文档或旧记忆中的以下写法，严禁照抄执行（v2 采取显式失败原则，未知参数一律返回退出码 `4` `ARGUMENTS_INVALID`）：

| 已废弃写法（禁止使用） | v2 正确写法 |
| :--- | :--- |
| `nn-code table ensure --repo "$REPO"` | `nn-code table status`（唯一 SQLite 库自动建表，无需手工初始化） |
| `nn-code table query --repo "$REPO" --file "$F" --current` | `nn-code table query --repo "$REPO" --file "$F"`（去掉 `--current`） |
| `nn-code symbols --repo "$REPO" --language ts --scope src`（未传 `--symbol`） | 核验目标传 `--symbol "$SYM"`；浏览顶层符号传 `--list` |
| `nn-code calls --entry-file "$F" --entry-symbol "$S"` | `nn-code calls --repo "$REPO" --scope "$SCOPE" --language <lang> --symbol "$S" --anchor-file "$F"` |
| `nn-code audit --repo "$REPO" --staged ...` | 已声明的调用边界用 `nn-code table audit --repo "$REPO" --rules "$RULES" --staged --strict`，架构表检查用 `table_tool.py audit --live --check-code` |
| `--model-package` / `--edge-model-package` / `--call-model-package` | 全部删除不传；默认使用 `~/.nn-node/models/nn-code-policy.nnbin` |

## 5. 判断证据是否足够

探索扫描、正则匹配、目录分派和锚点解算都是确定性操作，只读源码，不计模型成绩。不得跟随符号链接。

`symbols --list` 和 `search --regex` 不加载模型，也不进入训练飞轮（`flywheel_queued = 0`）。两者仍将查询记录和回执分别写入默认状态库或指定库（`--db-path` 或 `NN_CODE_DB_PATH`）的 `episodes` 和 `receipts` 表，按 `run_id` 关联。

- `symbols --list` 不加载 `.nnbin`。`nnanything.nn-code.symbol-list.v1` 的 `mode` 为 `deterministic_scan`。读 `symbols[]` 的 `file, line, col, kind, name, exported` 与 `symbolCount`。检查 `truncated`、`skippedFiles[]` 和可能的 `partialLanguages[]`，不能据此认定 C++ 自由函数已全覆盖。
- `search --regex` 零命中不返回 `looseMatches`。条数或字节超限、超时分别返回 RC=2 `RG_HIT_LIMIT`、`RG_TIMEOUT`，`matchTruncated: true` 表示结果不全。正则解析失败返回 RC=4 `INVALID_REGEX`；I/O 或权限错误返回 RC=4 `SEARCH_RG_FAILED`。
- 目录模型查询未传 `--language` 和 `--anchor-file` 时自动分派。无支持文件返回 RC=4 `NO_SUPPORTED_LANGUAGE_FILES`；一种语言或显式指定语言或锚点文件时沿用单语言回执。多种语言读 `nnanything.nn-code.multi-lang-batch.v1` 的 `resultsByLanguage[]`、`skippedExtensions[]` 与按 `(file, line, col)` 去重的 `totalVerified`。`.ts/.tsx` 归 TS，`.js/.jsx/.mjs/.cjs` 归 JS，不双扫。某语言未完成时，不能因其他语言未找到就判零命中。
- `value-flow --auto-anchor` 唯一绑定时核对 `resolvedAnchor` 的 `file, line, col, autoResolved: true`。多个同名绑定返回 RC=2，按 `candidateAnchors[]` 的 `file, line, col, snippet` 核对声明，再传显式锚点复查。
- 模型查询读 `verifiedMatches[]` 的位置、角色和 `receiptId`，保留 `runId`。批量查询逐项读 `results[]` 内的状态和回执。
- `search` 的 `achieved`、`not_found`、`incomplete` 内联 `executionTrace`。核对 `backend`、`mode`（`literal_substring` / `literal_word` / `regex`）、`args`、`resolvedScopes`、`languageGlobs`、`filesOnly`（仅文件名）、`count`（按文件计数）、`multiline`（多行匹配）、`respectsGitignore`、`hiddenIncluded` 和 `rgExitCode`。多次执行时逐项查看 `invocations`。进程没有退出码时为 `null`。
- 神经查询 `not_found` 检查 `executionTrace.steps` 中的 `op`、`scope`、`rgExitCode` 及 `declarationsOnly`、`astVerifiedSites`；非 rg 步骤不推断退出码。
- 文本 `search` 读 `matches[]` 的 `file`、`line`、`col`、`snippet`，保留 `runId`。文本命中不能证明调用关系，不要求逐条 `receiptId`。
- 值流读写位点不能证明跨变量传播。核验 TS/JS 同名成员时用声明锚点，并核对未绑定的接收者。

| 退出码 | 下一步 |
|---|---|
| 0 | 核对范围和查询模式。单项模式只证明存在一处。 |
| 1 | 当前范围内未找到。先确认目标范围和语言是否正确。 |
| 2 | 保留已核实的结果，按 `gaps[]` 或 `unverifiedCandidates[]` 补读源码。明确报告仍未覆盖的部分。 |
| 4 | 按 `reasonCode` 和 `message` 修正参数或路径。请求被拒不能当成零命中。 |

## 6. 2 小时周期自进化飞轮与训练进度观测

- 默认策略权重：`~/.nn-node/models/nn-code-policy.nnbin`（`NNBIN001` `64 -> 64 -> 64 -> 1` ReLU MLP，自动加载，无需传任何 `--model-package`）。
- 唯一状态表：`~/.nn-node/nn_code_state.sqlite3`（SQLite WAL，统一存储 `file_blobs`、`episodes`、`receipts`、`site_facts`、`decision_steps`、`flywheel_cycles`）。
- 首次调用可能自动启动守护进程。默认每 7200 秒检查队列。按实际回执 `flywheelQueued` 判断是否入队。证据缺失、截断或范围变化须先补证，其他可回放项可继续处理。


同一核验器产生的反事实标签只作训练提案。当前尚未接入独立评估，候选保持 `not_applied`。检查 `adoptionBlockers`。即使指定 `--promote-local`，训练分数也不能单独触发替换。

常用观测与运维命令：
- 查看样本池分桶、当前生效模型及 2 小时守护进程状态：`nn-code flywheel status`
- 查看历次 2 小时自动巡检与重训指标明细：`nn-code flywheel history --limit 20`
- 经授权手动执行一轮巡检用 `nn-code flywheel tick`。普通查询和状态检查无需触发。
- 管理 2 小时周期守护进程生命周期：`nn-code flywheel daemon <status|start|stop> [--interval-sec 7200]`（每 7200s 周期与 `flywheel tick` 默认自动将分歧/多步轨迹与不可变 `blobs/<git_blob_sha40>` 收割至 `/Volumes/Intel/nn-code-foundry` 并热同步新签发的五道门禁 `.blessed.nnbin`；外置盘未挂载时优雅降级为 `skipped_unmounted`，传 `--no-foundry-harvest` 可显式跳过）。
- 模块化微芯片（`NNBIN v2` `16 + 64` FiLM，默认按需加载自 `~/.nn-node/models/chips/op-*.nnbin`，亦可用 `--chips-dir` 覆盖）：
  - 查看已安装算子微芯片状态：`nn-code flywheel chips-status [--chips-dir <dir>]`
  - 从外部工坊原子校验并同步已通过五道门禁封版的微芯片：`nn-code flywheel sync-chips --foundry-dir /Volumes/Intel/nn-code-foundry`
  - 手动触发工坊日增量分片收割：`nn-code flywheel harvest-foundry --foundry-dir /Volumes/Intel/nn-code-foundry [--run-id <id>] [--limit 100]`
