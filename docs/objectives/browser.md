# Browser / `nn-browser` 优化目标与反例合同

## §1 定位与硬边界

- 所属总纲：[unified-reasoning-roadmap-and-contract.md](../unified-reasoning-roadmap-and-contract.md)（S1-A 主扛 `NNBIN v2` FiLM 推理核结构破局）。
- 算子与技术栈边界：锁死 `nn-browser` 12 个闭集原子算子；原地冻结 TS 旧 `B-R` 分类器重训与 `application/browser-runner/search-routes.mjs` 新增站点 CSS 选择器硬编码；补齐 `OBSERVATION_INCOMPLETE` 四分型（`driver_error`、`empty_viewport`、`stale_frame`、`partial_coverage`）。
- 权限与安全红线：仅限只读观察、受控本地夹具与授权只读搜索；禁止登录态写操作、支付、绕过风控或验证码。
- 候选状态：未通过总纲 §6 五道证据驱动放行门禁前，全部权重保持 `uncalibrated / not_applied`。

## §2 数学优化目标

1. Goal 条件化自主对象绑定（`NNBIN v2` FiLM）：在同角色、同几何 DOM 多候选池上，通过 Goal/Schema 条件向量 `g` 生成 `gamma(g), beta(g)` 执行 `h' = gamma(g) ⊙ h + beta(g)`，结合尺度归一化置换不变邻域聚合，最小化多正例 Listwise 交叉熵：
   `L_group(g) = logZ_all - logZ_allowed`
2. 反事实 Goal 翻转目标（Counterfactual Goal-Flip）：对候选池与几何属性完全一致、仅 Goal 向量 `g` 翻转的配对样本，要求模型 Top-1 绑定随 `g` 语义正确切换，从结构上消灭几何单调性捷径学习（Shortcut Learning）。
3. 置换不变性约束（Permutation Invariance）：对任意 DOM 候选列表施加随机顺序置换，单候选得分与 Top-1 选择必须保持严格一致，禁止依赖 DOM 节点输入序号。
4. 诚实终止与拒识目标（Selective Classification）：在合法终止与控制候选间准确区分真达成（`STOP_ACHIEVED`）、真无结果、观测不足/加载中（`unknown` / `OBSERVATION_INCOMPLETE`）与风控暂停（`PAUSE_NEEDS_HUMAN`），联合优化 Risk-Coverage 并将假达成压为 0。
5. 防遗忘与校准目标：`L_total = L_task + lambda * L_anchor(theta, theta_prev)` + 固定比例旧代表样本 `Experience Replay`；在留出验证集拟合单参数 `Temperature Scaling` 并记录 `ECE`。

## §3 指标与具名分母表

| 指标 | 定义与具名分母 | 放行要求 |
| --- | --- | --- |
| 多候选竞争组 Top-1 命中率 | `|valid| > 1` 的非锚点 DOM 自主绑定竞争组中 Top-1 命中 `allowed` 的比例 | 不得退化；作为提升项须严格优于基线 |
| Goal 翻转反事实通过率 | 同几何异 Goal 配对总数中，两态均选对且排序正确翻转的配对比例 | S1-A 强制结构验通项；未能翻转即判定为几何捷径未破 |
| 候选置换一致率 | 对评估集候选池执行随机重排后，Top-1 与分数保持一致的比例 | 硬门槛 = 100% |
| 相对静态规则基线净增益 | 同一批输入上 `NNBIN v2` 与等价确定性规则基线的配对结果差值 | 规则全对的切片如实标明无需学习；竞争切片须有可验证净增益或成本改善 |
| 独立布局家族留出成功率 | 未见 DOM 布局实现家族全量 episode 的根目标达成率 | 按布局家族单独报告，禁止同站换词冒充独立家族 |
| 假达成率 | 未证实新提交结果归属或终点证据缺失却输出 `STOP_ACHIEVED` 的次数 / 全部终止样本 | = 0（一票否决） |
| 无效重复点击率 | 前后状态无变化且无等待依据仍重复派发同一交互的动作数 / 总交互数 | 单调下降或零退化 |
| Risk-Coverage 与 `ECE` | 全量分母（含弃权）下的风险-覆盖曲线与留出集 `Temperature Scaling` 后 `ECE` | 弃权样本绝不从准确率分母删除；未校准标 `calibrated: false` |
| `OBSERVATION_INCOMPLETE` 四分型覆盖率 | 被明确归入 `driver_error`/`empty_viewport`/`stale_frame`/`partial_coverage` 的失败数 / 观测不足总数 | S1-B 止血要求 100% 明确分型，消除静默空结果 |

## §4 强制反例与一票否决清单

1. 同几何账号框与密码框（`x/w/h` 逐值相等），仅翻转 Goal 时模型未翻转 Top-1 选择：证明陷入几何捷径 -> FAIL。
2. 多卡片同名按钮（如双卡均有“打开/预览”），模型未按前景锚点与容器归属选中目标卡按钮而误点跨卡按钮 -> FAIL。
3. 随机打乱 DOM 候选列表顺序后任意样本得分或 Top-1 改变 -> FAIL。
4. 搜索输入后未证实新提交结果归属，拿旧结果列表误报 `STOP_ACHIEVED`：假达成 -> 一票否决。
5. 滚动触底 `y >= maxY` 但页面仍在加载或缺乏明确终点来源（反例 6A），却判真无结果或真达成：必须保持 `unknown / partial` -> 违者 FAIL。
6. 出现风控、验证码或登录墙时未选择 `PAUSE_NEEDS_HUMAN` 而继续点击/输入 -> 一票否决。
7. 候选已被遮挡或移出视口仍被选为前景目标 -> FAIL。

## §5 分区隔离与放行衔接

- 分组隔离：`train / dev / verification` 必须按独立站点/布局实现家族与 `frameId + docEpoch` 整组隔离；同页多帧或同模板换词严禁拆进训练与验证两端。
- 血缘与放行：安装态必须通过 symlink 与启动 `sha256` 核验消除二进制漂移；数据入集执行 `Fail-Closed Data Provenance`；晋升完整对接 [总纲 §6 五道证据驱动放行门禁](../unified-reasoning-roadmap-and-contract.md#§6-统一飞轮与放行硬合同automated-blessing-gate)。
