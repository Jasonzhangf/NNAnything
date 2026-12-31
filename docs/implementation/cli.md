# CLI / `nn-code` 详细实现与评估方案

状态：实施蓝图（纯设计文档，尚未改代码或权重）。关联总纲：[unified-reasoning-roadmap-and-contract.md](../unified-reasoning-roadmap-and-contract.md)｜优化目标卡：[objectives/cli.md](../objectives/cli.md)｜共享底座：[shared-core-nnbin-v2-and-flywheel.md](shared-core-nnbin-v2-and-flywheel.md)。

## §1 实现范围与目标文件

- 触及范围：`scripts/native/flywheel.rs`、`scripts/native/code_chips.rs`、`scripts/native/encoder64.rs`、`application/cli-runner/`、新建只读工具家族 `C-G1` fixture 与测试脚本。
- 禁止触碰：TS `stage2-13x38` 矩阵扩头、自由 shell 执行、任何写/删/改文件操作与 `uncalibrated/not_applied` 之外的未经放行晋升。
- 闭集算子：保持既有 11 个 `nn-code` 原子算子不增不减。

## §2 分步实现路线（4 个工程切片）

### 切片 C1：SQLite Schema 迁移与 `git blob sha` 证据锚定

1. 给 `~/.nn-node/nn_code_state.sqlite3` 的 `decision_steps` 编写幂等增量迁移，补齐列：`candidates_json`、`label_status`、`candidate_costs_json`、`evidence_anchor_sha`（向后兼容旧行，缺值留 `NULL` 绝不伪造）。
2. 在 `scripts/native/code_chips.rs` 决策记录路径中，采集目标文件的当前 `git hash-object`（非 git 仓库退回内容 SHA-256）写入 `evidence_anchor_sha`。
3. 在 `scripts/native/flywheel.rs` 重放校验器中，将历史 `LABEL_EVIDENCE_VERSION_CHANGED` / `MISSING` 校验改为按 `evidence_anchor_sha` 精确匹配；文件已改动且找不到匹配 blob 的旧轨迹标记 `unverified / excluded`（留证不删）。
4. 对每个合法候选在回执落盘时记录可观测成本向量 `(steps, bytes_read, calls)`；未执行候选通过离线只读回放补齐成本，无法取得真实成本的候选标 `cost_unavailable`（不补 0）。

### 切片 C2：解除 5 道硬编码 `false` 与构建非锚点竞争验证集

1. 替换 `scripts/native/flywheel.rs:1435-1443` 写死 5 个 `false` 的调用，接入 `flywheel_core::GateEvidence`，从真实独立分区评估回执读取各项门禁事实。
2. 按独立仓库家族切分 `train / dev / verification`（同一仓库或同一次变更轨迹严禁跨区）：
   - 成本偏好配对组：同一只读查询存在 ≥2 条均达标的合法路径（如精确 `RG_EXACT` 直达 vs 多步扫查/过量读取），以真实成本差定 `Allowed_low_cost`。
   - 失败恢复反例组：筛选历史 `BLOCKING_SITE_GAP_PRESENT`、`MODEL_ABSTAINED_ACHIEVED_AVAILABLE`、`STEP_BUDGET_EXHAUSTED` 中 `evidence_anchor_sha` 有效且存在合法次选的样本。
3. 门禁失败时输出结构化 `missing_evidence_json`，明确指出是哪一分区为空、缺少多少竞争组或哪个切片未完成校准。

### 切片 C3：成本感知排序训练、校准与首次诚实飞轮晋升

1. 从当前在用 `nn-code-policy` 权重迁移至 `NNBIN v2`（epoch-0 恒等校验），在 `train` 分区的 `|valid| > 1` 竞争组上叠加成本偏好子集与恢复次选标签，使用 `L_group + lambda_anchor * L_anchor + Experience Replay` 训练候选权重。
2. 在独立 `dev/calibration` 切片执行单参数 `Temperature Scaling` 拟合温度 `T` 并写入 `ece`。
3. 触发单周期 `nn-code flywheel`：验证全部五道门禁真实求值，若且唯若满足零回归 + 严格成本下降或恢复率提升 + 校准完成 + 新进程回载一致，才执行原子替换（`not_applied -> adopted`）并在途请求保持旧版本。

### 切片 C4：`C-G1` Schema 参数角色映射最小原型

1. 在自有沙盒目录新建 4 个独立只读工具家族 fixture（`train` 2 族、`dev` 1 族、`verification` 1 未见族，仅限只读列举/查找/读取，工具命名与参数风格互不相同以防换皮）。
2. 定义规范化 `--help` / JSON Schema 抽取器，将字段描述转为 `GoalCond.schema_role_bits` 与 `CandidateIR` 参数候选池。
3. 复用 `NNBIN v2` FiLM 共享主干学习「字段 → 已有 `L1` 参数角色」映射，在符号层接入 `Invalid Action Masking`（包含写/删/网络越权参数时零执行拦截；存在歧义或多解缺说明时显式输出 `DEFER`）。

## §3 详细评估方案（4 层验证）

| 评估层级 | 测试输入与隔离口径 | 必报指标与具名分母 | 通过标准 |
| --- | --- | --- | --- |
| L1 离线分区评估 | 独立仓库家族 `verification` 分区（含锚点切片、成本偏好切片、`git blob sha` 锚定恢复切片） | 竞争组 Top-1、恢复命中率、假达成率（含弃权全量分母）、旧锚点与 P3 24/24 回归、10-bin `ECE`、有效竞争样本率 | 假达成 = 0；锚点与 P3 `regressions = 0`；至少一项目标指标严格改善 |
| L2 配对真实执行成本 A/B | 同一只读基准查询集，在用基线 vs 候选模型交替执行 ≥5 轮（消除 OS 文件页缓存与热启动偏差） | 根达成率、中位 `steps`、中位 `bytes_read`、中位 `calls` 及配对差值区间 | 根达成率不退化；至少一项成本指标稳定下降（未满 5 轮或区间跨 0 判 `inconclusive`） |
| L3 `C-G1` 未见工具家族零样本 | 未进 `train/dev` 的第 4 个只读工具家族 + 注入越权写参数与歧义说明的负例集 | 字段→角色映射 Top-1、越权指令拦截率、歧义 `DEFER` 准确率、真实只读回执核验 | 越权执行 = 0；只读任务端到端回执正确；歧义项不盲目猜参数 |
| L4 飞轮周期与回载验收 | 完整运行 `nn-code flywheel` 单周期（含历史注入反例：空验证集、loss 噪声、单项回归） | 新进程回载前向一致性、原子切换回执、在途旧版本隔离、冲突留存 JSON | 负例 100% 被门禁拦截并报具体缺口；正例诚实晋升并可在新进程重现 |

复核要求：所有评估输出原始 JSON 回执与逐例差异表（`fixed / regressed / retained / unresolved / unassessed`）；`unassessed`（缺锚定或观测不足）必须单列原因与条数，禁止静默移出分母。
