---
name: nn-code
description: 唯一 SQLite 表驱动、64 维两层 MLP 模型多步调用 rg 与位点级 AST 核验的代码搜索、符号声明/引用盘点、反向调用链、值流源汇追踪、证据回放与 2 小时周期自进化飞轮 CLI。凡 TS、JS、Rust、Python、C/C++、Swift 代码查询、影响面核验与调用追踪必须优先使用 nn-code。
---

# `nn-code`（v2.0.0-single-table 零猜测操作手册）

## 1. 全局固定入口与真源路径（无需传模型路径参数）

- 可执行文件：`/Users/fanzhang/.local/bin/nn-code`（若子进程 `PATH` 未包含 `~/.local/bin`，直接写绝对路径 `/Users/fanzhang/.local/bin/nn-code`）。
- 默认策略权重：`~/.nn-node/models/nn-code-policy.nnbin`（`NNBIN001` `64 -> 64 -> 64 -> 1` ReLU MLP，自动加载，无需传任何 `--model-package`）。
- 唯一状态表：`~/.nn-node/nn_code_state.sqlite3`（SQLite WAL，统一存储 `file_blobs`、`episodes`、`receipts`、`site_facts`、`decision_steps`、`flywheel_cycles`）。
- 周期自进化守护进程：后台单例常驻，每 `7200` 秒（2 小时）自动巡检失败队列执行离线反事实打标与零回归增量训练；首次调用 `nn-code` 时若守护进程未运行会自动拉起。

## 2. 适用边界与选型表（不猜、不硬套）

支持模型核验的 `--language` 固定为 6 类（目录级 `--scope` 必传；单文件 `--scope` 或传了 `--anchor-file` 时可按后缀自动识别）：
- `ts`（别名：`typescript`, `tsx`）
- `js`（别名：`javascript`, `jsx`, `mjs`, `cjs`）
- `rust`（别名：`rs`）
- `python`（别名：`py`）
- `cpp`（别名：`c`, `cc`, `cxx`, `hpp`, `h`）
- `swift`

| 任务场景 | 固定调用命令（直接复制替换变量） |
| :--- | :--- |
| 已知符号名，核验声明 + 全部真实引用（自动过滤注释/字符串/局部同名遮蔽，自动追踪 ESM `.js -> .ts`、`use`、`from ... import`、`#include` 重导出） | `nn-code discover-verify --repo "$REPO" --scope "$SCOPE" --language <ts\|js\|rust\|python\|cpp\|swift> --symbol "$SYM"` |
| 已知符号名，只看声明与重导出定义位点 | `nn-code symbols --repo "$REPO" --scope "$SCOPE" --language <lang> --symbol "$SYM" --declarations-only` |
| 一次批量核验多个已知符号 | `nn-code symbols --repo "$REPO" --scope "$SCOPE" --language <lang> --symbol "$SYM1,$SYM2"` |
| 只需确认符号在范围内至少存在一处真实命中（最快闭环） | `nn-code discover-verify --repo "$REPO" --scope "$SCOPE" --language <lang> --symbol "$SYM" --result-mode one` |
| 查反向调用链（谁调用了 `$CALLEE`，含多跳） | `nn-code calls --repo "$REPO" --scope "$SCOPE" --language <lang> --symbol "$CALLEE" --max-depth 2` |
| 查变量/字段写入赋值源头（`origin`）或读取消费汇点（`sink`） | `nn-code value-flow --repo "$REPO" --scope "$SCOPE" --language <lang> --symbol "$VAR" --direction <origin\|sink>` |
| 固定字面量全词快速发现并同步落唯一表回执（不限语言） | `nn-code search --repo "$REPO" --scope "$SCOPE" --pattern "$LITERAL"` |
| 直查唯一表已记录的文件快照哈希与历史已证实事实 | `nn-code table query --repo "$REPO" [--file "$REL_FILE"] [--symbol "$SYM"]` |
| 按 `runId` 完整回放每步模型打分与原始工具回执 | `nn-code trace --run-id "$RUN_ID"` |

直接改用 `rg` 或直接读文件（不要调 `nn-code` 模型子命令试错）的 3 类场景：
1. 尚不知道目标符号名，需要先浏览目录或列出某文件的全部未知标识符。
2. 需要复杂正则表达式或跨行文本匹配。
3. 目标语言不在上述 6 类内（如 Kotlin、Java、Go、SQL、YAML、Markdown；若传给 `--language` 会显式返回退出码 `4` `UNSUPPORTED_LANGUAGE`）。

## 3. 参数精确契约（严禁臆造参数）

所有路径参数（`--scope`、`--anchor-file`、`table query --file`）必须是相对于 `--repo` 根目录的相对路径，且禁止越界或穿越符号链接。

| 参数 | 适用子命令 | 是否必填 | 默认值与精确语义 |
| :--- | :--- | :--- | :--- |
| `--repo <dir>` | 全部代码查询、`table query/forget` | 推荐显式传 | 默认 `.`，必须为真实存在的目录 |
| `--scope <rel[,rel2]>` | `discover-verify`, `symbols`, `calls`, `value-flow`, `search` | 推荐显式传 | 默认 `.`，支持逗号分隔或重复传多个子目录/单文件 |
| `--language <lang>` | `discover-verify`, `symbols`, `calls`, `value-flow` | 目录级 `--scope` 必填 | 仅限 `ts`, `js`, `rust`, `python`, `cpp`, `swift` 及其别名 |
| `--symbol <name[,name2]>` | `discover-verify`, `symbols`, `calls`, `value-flow` | 必填 | 目标符号精确标识符（兼容别名 `--entry-symbol`, `--anchor-symbol`） |
| `--pattern <literal>` | `search` | 必填 | 固定字面量全词匹配串（兼容 `--symbol`） |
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
| `nn-code symbols --repo "$REPO" --language ts --scope src`（未传 `--symbol`） | `nn-code` 面向目标符号核验，必传 `--symbol "$SYM"`；浏览未知符号直接读文件或用 `rg` |
| `nn-code calls --entry-file "$F" --entry-symbol "$S"` | `nn-code calls --repo "$REPO" --scope "$SCOPE" --language <lang> --symbol "$S" --anchor-file "$F"` |
| `nn-code audit --repo "$REPO" --staged ...` | 架构绕表审计用 `table-driven-architecture` 的 `table_tool.py audit --live --check-code` |
| `--model-package` / `--edge-model-package` / `--call-model-package` | 全部删除不传；默认使用 `~/.nn-node/models/nn-code-policy.nnbin` |

## 5. 输出 JSON 结构与退出码处理规程

单符号查询返回 `schema: "nnanything.nn-code.single-table.v1"`（多符号逗号查询返回 `nnanything.nn-code.single-table-batch.v1`，内含 `results[]`）：
- `runId`：唯一会话 ID，可直接用于 `nn-code trace --run-id <runId>`。
- `status` 与进程退出码严格一一对应：
  - 退出码 `0`（`status: "achieved"`）：目标范围内证据 100% 闭合。读取 `verifiedMatches[]`，每项包含 `{file, line, col, endLine, endCol, kind, caller, receiptId, fileBlake3}`。同文件无关位置的 Rust 宏记入 `unrelatedGaps[]`，不影响当前已闭合结论。
  - 退出码 `1`（`status: "not_found"`）：全授权范围已完成无截断 `rg` 扫描，且所有词法命中均已核验排除（如仅存在于注释、字符串或局部同名参数遮蔽）。无需再用 `rg` 重复搜同一符号。
  - 退出码 `2`（`status: "incomplete"`）：目标位点自身落在未展开宏或条件编译块内（见 `gaps[]`），或超出 `--max-steps`。必须保留 `verifiedMatches[]` 中已核实结果，再按 `gaps[]` 或 `unverifiedCandidates[]` 给出的文件行号直接读源码补齐，严禁把 `incomplete` 当作全量无遗漏。
  - 退出码 `4`（`status: "rejected"`）：看 `reasonCode` 与 `message` 修正参数（如缺 `--language`、缺 `--symbol`、路径越界）后重调。

## 6. 2 小时周期自进化飞轮与训练进度观测

`nn-code` 内置每 2 小时（`7200s`）周期自进化守护进程：线上任何一次推理若触发完备性门禁拒止（`gateRefusals` 非空）或异常未闭合，自动入列 `flywheelQueued: true`；守护进程每 2 小时唤醒执行 `flywheel tick`（无新失败单时 `<1ms` 记 `NOOP_QUEUE_EMPTY`；有新失败单时自动执行 SHA-256 快照防漂移校验 -> 反事实穷举 Oracle 打标 -> `L_group` 继承式增量训练 -> 360 组基准课程 + `dev` + `verification` 零回归门禁核验，全部 0 回归且 `newTrainAccuracy >= 0.999`、`finalLoss <= 0.01` 时原子晋升默认模型）。

常用观测与运维命令：
- 查看样本池分桶、当前生效模型及 2 小时守护进程状态：`nn-code flywheel status`
- 查看历次 2 小时自动巡检与重训指标明细：`nn-code flywheel history --limit 20`
- 立即手动触发一次非阻塞巡检与自进化：`nn-code flywheel tick --promote-local`
- 管理 2 小时周期守护进程生命周期：`nn-code flywheel daemon <status|start|stop> [--interval-sec 7200]`
