---
name: nn-code
description: "代码搜索、Debug、重构和影响面核验。准备使用 grep、rg、git grep 搜已知标识符或固定全词时使用。查定义、引用、调用者、值流，批量定位多个符号，核对旧接口是否还有消费者。支持 TS、JS、Rust、Python、C/C++、Swift。"
---

# nn-code 源码查询

## 1. 从目标开始

在仓库根目录执行。先选一个问题，将示例中的范围和符号换成实际目标。已有当前版本的查询证据时直接复用。

```sh
# 在 NNAnything 中一次定位两个声明
"$HOME/.local/bin/nn-code" symbols --repo "$PWD" --scope lib/core/conditions.ts --symbol readBit,branch --declarations-only

# 查谁直接调用 readBit
"$HOME/.local/bin/nn-code" calls --repo "$PWD" --scope lib/core/conditions.ts --symbol readBit --max-depth 1
```

原来要做 `grep -n` 再 `sed` 时，先读返回的文件、行号和可用片段。若还需上下文，按命中行只读附近源码。例如命中第 42 行后执行 `sed -n '37,50p' lib/core/conditions.ts`。无需重搜同一个词。

模型和状态库自动加载，不传 `--model-package`。若 PATH 缺少该命令，按上例使用完整路径。

## 2. 按要证明的关系选命令

下表命令在仓库根目录运行。目录级模型查询显式传语言。单文件通常可按后缀推断。

| 目标 | 命令 |
|---|---|
| 改接口前找声明和引用，检查旧名还有谁用 | `nn-code discover-verify --repo "$PWD" --scope lib --language ts --symbol readBit` |
| 只需确认存在一处 | 上一条加 `--result-mode one`，不能据此判断影响面 |
| 批量找声明，替代按名字逐个 grep | `nn-code symbols --repo "$PWD" --scope lib --language ts --symbol readBit,branch --declarations-only` |
| 沿调用者向上查两层 | `nn-code calls --repo "$PWD" --scope lib --language ts --symbol readBit --max-depth 2` |
| 追查变量写入来源或读取位置 | `nn-code value-flow --repo "$PWD" --scope src --language js --symbol amount --direction origin`，读取用 `sink` |
| 按固定全词找文本，包括字符串或注释 | `nn-code search --repo "$PWD" --scope lib/core/conditions.ts --pattern readBit` |
| 复用已记录的位点或回放历史 | `nn-code table query --repo "$PWD" --symbol readBit` 或 `nn-code trace --run-id "$RUN_ID"`。详见[索引与审计](repository-table.md) |

同一目标、同一范围的多个符号用逗号分隔，逐项检查结果。判断旧接口无消费者前，要覆盖调用方和测试目录，并核对引用角色与缺口。仅查声明或只查定义文件无法证明这一点。

未知标识符浏览、复杂正则、跨行文本和未支持语言的语义查询可直接读文件或用 `rg`。Git 历史、差异和构建日志过滤仍用相应工具。

查函数内的局部变量时，传声明所在的文件和行号。若返回 `VALUE_FLOW_LOCAL_ANCHOR_REQUIRED`，按 `gaps[]` 核对相应声明，再传锚点复查。多个同名绑定需要分别核验。下例查询第 12 行声明的 `amount`。

```sh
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
| `nn-code audit --repo "$REPO" --staged ...` | 已声明的调用边界用 `nn-code table audit --repo "$REPO" --rules "$RULES" --staged --strict`，架构表检查用 `table_tool.py audit --live --check-code` |
| `--model-package` / `--edge-model-package` / `--call-model-package` | 全部删除不传；默认使用 `~/.nn-node/models/nn-code-policy.nnbin` |

## 5. 判断证据是否足够

- 模型查询读 `verifiedMatches[]` 的位置、角色和 `receiptId`，保留 `runId`。批量查询逐项读 `results[]` 内的状态和回执。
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
- 管理 2 小时周期守护进程生命周期：`nn-code flywheel daemon <status|start|stop> [--interval-sec 7200]`
