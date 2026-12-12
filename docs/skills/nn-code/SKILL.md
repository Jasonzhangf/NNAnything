---
name: nn-code
description: 唯一 SQLite 表驱动、64 维两层 MLP 模型多步调用 rg 与位点级 AST 核验的代码搜索、符号定义/引用、跨跳调用链、值流追踪、证据链回放与自进化飞轮 CLI。凡代码查询、引用盘点、调用关系与影响面核验优先使用 nn-code。
---

# `nn-code`（唯一表驱动 + 64 维模型多步调 `rg` + 自进化飞轮）

`nn-code` 是纯原生 Rust 编译的单二进制代码推理工具（`NNBIN001` `64 -> 64 -> 64 -> 1` ReLU MLP + 系统 `libsqlite3` WAL 唯一状态表）。无需手工指定 20+ 个分语言 `--model-package`：全局默认加载 `~/.nn-node/models/nn-code-policy.nnbin`，所有状态迁移、工具回执（`rg` / 切片 / 位点核验）、节点级事实与 64 维训练候选向量统一存储在 `~/.nn-node/nn_code_state.sqlite3`。

## 快速路由

| 目标 | 首选命令 |
| :--- | :--- |
| 核验符号声明与全部真实引用（自动过滤注释/字符串/局部遮蔽，自动追踪重导出） | `nn-code discover-verify --repo "$REPO" --scope "$SCOPE" --language <ts\|js\|rust\|python\|cpp\|swift> --symbol "$SYM"` |
| 只看声明与重导出定义点 | `nn-code symbols --repo "$REPO" --scope "$SCOPE" --language <lang> --symbol "$SYM" --declarations-only` |
| 追踪跨跳调用链（谁调了该符号） | `nn-code calls --repo "$REPO" --scope "$SCOPE" --language <lang> --symbol "$SYM" --max-depth 2` |
| 追踪值流写入源头（`origin`）或读取/调用汇点（`sink`） | `nn-code value-flow --repo "$REPO" --scope "$SCOPE" --language <lang> --symbol "$SYM" --direction <origin\|sink>` |
| 快速字面量精确全词发现（同步落唯一表回执） | `nn-code search --repo "$REPO" --scope "$SCOPE" --pattern "$SYM"` |
| 按 `runId` 审计完整多步推理路径与原始回执哈希 | `nn-code trace --run-id "$RUN_ID"` |
| 直查唯一 SQLite 状态表文件快照与已证实事实 | `nn-code table status` / `nn-code table query --repo "$REPO" [--file "$FILE"] [--symbol "$SYM"]` |
| 运行失败用例离线反事实 Oracle 自动打标与零回归自进化重训 | `nn-code flywheel status` -> `nn-code flywheel label` -> `nn-code flywheel train` |

## 准确性与退出码硬契约

每次输出均为单行结构化 JSON，所有 `verifiedMatches` 强制绑定不可变 `receiptId` 与当时源码快照的 `fileBlake3`：

- `0`（`status: "achieved"`）：目标授权范围内证据完全闭合；同文件无关位置的 Rust 宏记入 `unrelatedGaps`，不连坐阻断已证实的目标符号。
- `1`（`status: "not_found"`）：全授权范围已完成无截断 `rg` 发现，且所有词法命中均经核验排除（如仅出现在注释、字符串或局部同名参数遮蔽中）。
- `2`（`status: "incomplete"`）：目标位点自身处于未展开宏体或条件编译块（见 `gaps`），或步数触顶；绝不伪造 `achieved`。
- `4`（`status: "rejected"`）：参数非法、路径越界或符号链接逃逸。

## 自进化数据飞轮

1. 线上推理若出现模型企图未闭环早停（被出口硬门禁拦截记入 `gateRefusals`）或无阻塞缺口却退化为 `incomplete`，唯一表自动将该会话标记为 `flywheelQueued: true`。
2. `nn-code flywheel label`：先校验涉及源码的 `fileBlake3` 未发生改写漂移，再执行离线无步数上限的穷举 `rg` + 位点 AST 真值求解，反推每步最优动作集回填 `decision_steps.oracle_allowed`，并按 `(repo_id, symbol)` 哈希固定划入 `train / dev / verification`。
3. `nn-code flywheel train`：继承当前合格基线 `.nnbin` 权重，基于 `L_group(g) = logZ_all - logZ_allowed` 增量拟合输出隔离候选 `nn-code-policy.candidate.nnbin`（保持 `uncalibrated / not_applied`），仅在锚定课程集与留出验证集 **0 退化** 时标记 `READY_FOR_ADOPTION`。
