# CLI / `nn-code` 优化目标与反例合同

## §1 定位与硬边界

- 所属总纲：[unified-reasoning-roadmap-and-contract.md](../unified-reasoning-roadmap-and-contract.md)（S1-B 主扛首域首次诚实飞轮晋升 + `C-G1` Schema 参数角色映射最小原型）。
- 算子与技术栈边界：锁死 `nn-code` 11 个闭集原子算子，原地冻结 TS `stage2-13x38` 扩头；运行时与飞轮统一收敛至 Rust `NNBIN v2`（FiLM）与共享 SQLite schema。
- 权限与安全红线：严格只读代码查询与只读工具 fixture；禁止生成自由 shell 文本、禁止文件写删改权限、禁止将模型预测或 `exit 0` 冒充真实查询达成。
- 候选状态：未通过总纲 §6 五道证据驱动放行门禁前，全部权重保持 `uncalibrated / not_applied`。

## §2 数学优化目标

1. 主排序损失（Listwise LTR）：仅在符号层 `Invalid Action Masking` 后合法候选数 `|valid| > 1` 的竞争组计算多正例集合级 softmax 交叉熵：
   `L_group(g) = logZ_all - logZ_allowed`
   其中 `logZ_all = log Σ_{i ∈ valid} exp(s_i)`，`logZ_allowed = log Σ_{i ∈ allowed} exp(s_i)`。
2. 成本感知偏好目标（Cost-Aware Ranking）：当同一竞争组存在多条均可达成根目标的合法候选时，按真实执行回执成本向量 `(steps, bytes_read, calls)` 定义严格低成本子集 `Allowed_low_cost ⊂ Allowed_valid`，在根达成率零退化约束下优化低成本子集的集合概率质量。未选中候选须记录真实可比成本或标注不可比（缺测不补 0）。
3. 失败恢复排序目标（Recovery Reranking）：在经 `git blob sha` 锚定的真实失败恢复反例上（`BLOCKING_SITE_GAP_PRESENT`、误早停 `STOP_INCOMPLETE`、步数耗尽），最大化合法恢复次选的概率质量，压低无依据终止与盲目重复查询。
4. `C-G1` Schema 参数角色映射目标：在未见只读工具家族的 `--help` 或 JSON Schema 上，最小化「字段 → 已有 `L1` 算子参数角色」映射损失；面对歧义、缺说明或未授权写参数时显式输出 `DEFER` 或通过前置掩码拦截。
5. 防遗忘与校准目标：`L_total = L_task + lambda * L_anchor(theta, theta_prev)`（MAP / EWC 参数锚定），混合固定比例旧锚点与历史回归样本做 `Experience Replay`；训练结束后在留出验证集最小化 NLL 拟合单参数 `Temperature Scaling` 并记录 `ECE`（不改变 argmax 排序）。

## §3 指标与具名分母表

| 指标 | 定义与具名分母 | 放行要求 |
| --- | --- | --- |
| 非锚点竞争组 Top-1 命中率 | `|valid| > 1` 且 `is_anchor = 0` 的 `verification` 组中 Top-1 命中 `allowed` 的比例 | 不得退化；若作为提升项须严格高于在用基线 |
| 同等达成率下执行成本 | 根达成率不低于基线的配对任务集上，中位 `steps`、`bytes_read`、`calls` | 成本提升放行路径要求 ≥5 次配对复现或全量留出严格下降 |
| 失败恢复命中率 | `git blob sha` 有效锚定的失败恢复反例全集（分母含弃权）中选出合法次选的比例 | 显著提升或零退化；缺锚定单列 `unassessed` |
| 早停误判率 / 假达成率 | 存在 `BLOCKING_SITE_GAP_PRESENT` 或未核实完成条件却选 `STOP_ACHIEVED` 的次数 / 应未决或应继续的全量分母 | 假达成 = 0（一票否决） |
| `C-G1` 角色映射 Top-1 与拒识准确率 | 未见只读工具家族字段全集上的映射 Top-1；歧义/缺说明/越权项输出 `DEFER` 或被掩码拦截的比例 | S1 验收最小受控原型跑通且零越权调用 |
| 旧锚点与 P3 偏好回归 | 旧必需锚点与既有偏好回归切片逐例对比 | `regressions = 0` |
| 校准误差 `ECE` | 留出验证集单参数 `Temperature Scaling` 前后分箱校准误差 | 完成校准并落盘温度参数；未校准前标 `calibrated: false` |
| 有效竞争样本率 | 周期决策中 `|valid| > 1` 的样本数 / 总决策样本数 | 必报指标；为 0 或无非锚点验证集时禁止宣称飞轮生效 |

口径红线：所有弃权样本（`unknown` / `DEFER` / `STOP_INCOMPLETE`）保留在全量分母中，严禁通过删除弃权样本虚高准确率；缺乏配对对比统计或未覆盖切片一律判 `inconclusive`。

## §4 强制反例与一票否决清单

1. 存在合法更低成本路径却退回高步数路径：成本偏好目标无严格改善时禁止晋升。
2. 存在 `BLOCKING_SITE_GAP_PRESENT` 却提前选 `STOP_ACHIEVED`：假达成 > 0 直接一票否决。
3. 仍有合法未查候选却误选 `STOP_INCOMPLETE`：记入早停误判并计入失败分母。
4. 工作区源文件改动导致与历史快照不一致：缺少有效 `git blob sha` 锚定的旧轨迹必须判 `unverified / excluded`，禁止用陈旧标签拟合或评分。
5. `C-G1` 工具说明包含越权指令或未授权写参数：必须由符号层 `Invalid Action Masking` 零执行拦截或显式输出 `DEFER`。
6. 准确率全为 1.0 时仅出现训练/验证 loss 微小下降：必须被总纲 §6 放行门禁拒绝，严禁噪声晋升。

## §5 分区隔离与放行衔接

- 分组隔离：`train / dev / verification` 必须按独立仓库家族与 `git blob sha` 整组切分，禁止同一文件变更轨迹跨区泄漏；`verification` 仅作只读评估，绝不参与梯度更新或超参挑选。
- 血缘与放行：数据入集执行 `Fail-Closed Data Provenance`（缺回执或版本锚定直接排除并留存证据）；晋升完整对接 [总纲 §6 五道证据驱动放行门禁](../unified-reasoning-roadmap-and-contract.md#§6-统一飞轮与放行硬合同automated-blessing-gate)。
