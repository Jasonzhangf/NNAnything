# Browser / `nn-browser` 详细实现与评估方案

状态：实施蓝图（纯设计文档，尚未改代码或权重）。关联总纲：[unified-reasoning-roadmap-and-contract.md](../unified-reasoning-roadmap-and-contract.md)｜优化目标卡：[objectives/browser.md](../objectives/browser.md)｜共享底座：[shared-core-nnbin-v2-and-flywheel.md](shared-core-nnbin-v2-and-flywheel.md)。

## §1 实现范围与目标文件

- 触及范围：`application/browser-runner/install-global.mjs`、`application/browser-runner/driver.mjs`、`scripts/native/nn_browser.rs`、`scripts/native/browser_chips.rs`、`scripts/native/browser_tables.rs`、`scripts/native/browser_flywheel.rs`，以及本地 DOM 多候选竞争夹具与离线评估入口。
- 禁止触碰：不再向 `application/browser-runner/search-routes.mjs` 新增站点 CSS 选择器；禁止重启或恢复旧 `B-R` 分类器重训；禁止触碰用户默认档案做写操作或绕过风控/验证码。
- 闭集算子：保持既有 12 个 `nn-browser` 原子算子不变。

## §2 分步实现路线（4 个工程切片）

### 切片 B1：安装漂移与观测不足四分型止血

1. 修改 `application/browser-runner/install-global.mjs`：将 `driver.mjs`、`search-routes.mjs` 与 `nn-infer` 等运行时文件统一改为 symlink（对齐 `nn-code`），并在 `nn-browser doctor` 增加 `dist/bin/*` 与安装态 `sha256` 一致性断言（不匹配即拒绝运行并打印重建指引）。
2. 修改 `application/browser-runner/driver.mjs` 与 `scripts/native/nn_browser.rs`：将笼统的 `OBSERVATION_INCOMPLETE` 显式细分为 4 个枚举值并写入 `episodes.obs_incomplete_reason`：
   - `driver_error`（CDP / Ego 桥接或协议失败）
   - `empty_viewport`（页面已返回但前景候选集为空）
   - `stale_frame`（动作前后 `frameId` 或 `docEpoch` 变更导致帧失效）
   - `partial_coverage`（超时、截断或滚动/等待未获完整覆盖证据）
3. 修复 `scripts/native/browser_flywheel.rs:1473`：移除「准确率持平仅凭 loss 下降放行」分支，接入 `flywheel_core` 五道放行门禁。

### 切片 B2：DOM 统一 IR 投影与 16 维置换不变邻域

1. 在前景视口预处理后（继续剔除完全遮挡与屏外节点），将每个 DOM 候选投影为共享 `CandidateIR`：
   - `role_bits`：语义角色（`input`、`password_input`、`search_input`、`button`、`link`、`result_item`、`card_container`）。
   - `attr_vec` 与 `missing_mask`：聚焦态、已有值/为空、禁用态、标签关联、前景文本可见线索（缺测显式置 `missing_mask = 1`，不补 `false`）。
   - `norm_box`：相对于 `viewport` 或最近语义容器的 `[rx, ry, rw, rh]`。
   - 16 维邻域聚合：采用共享底座 §3.2 规格，计算左/右/上/下邻居计数、平均面积比、归一化中心距，剔除任何固定像素阈值。
2. 定义 `GoalCond.goal_vec[16]` 编码当前结构化目标意图（例如：填账号、填密码、点击提交、按锚点点目标卡按钮、写入搜索词、确认新结果归属）。

### 切片 B3：S1-A 多候选竞争与反事实配对数据构建

按独立 DOM 布局实现家族构建 3 类核心竞争场景（每类至少 3 套独立 HTML/CSS 布局实现，严格按布局家族整组切分 `train / dev / verification`，禁止同模板换词跨区）：

1. 同几何表单竞争：账号框与密码框 `x/w/h` 完全相等（含单列堆叠、网格双列、无 placeholder 标签侧置变体），生成「几何相同、Goal 在账号/密码/提交间翻转」的反事实配对组。
2. 多卡片同名按钮竞争：2–4 张卡片各带同名按钮（如「打开 / 预览 / 详情」），目标仅通过前景锚点状态或容器归属区分。
3. 普通文本搜索自主绑定（`B-A1`）：含搜索框、页头干扰框、提交钮与旧/新结果区，以及触底加载中（反例 6A）vs 真正有明确终点来源（反例 6B）状态。

### 切片 B4：`NNBIN v2`（FiLM）训练、回载与静态规则基线对照

1. 使用 `NNBIN v2`（FiLM 共享主干 + 16 维置换不变邻域 + `L_group`）拟合 B3 的 `train` 分区，在 `dev` 分区选超参并拟合单参数 `Temperature Scaling`。
2. 导出权重后在新进程独立回载，跑全量 `verification` 分区评估。
3. 在完全相同的 `CandidateIR` 输入上编写等价确定性静态规则基线（如基于角色+位置排序），分栏对比模型与规则各自对错，确认哪些场景规则已足够、哪些竞争场景确实需要 FiLM 推理。

## §3 详细评估方案（3 层验证）

| 评估层级 | 测试输入与隔离口径 | 必报指标与具名分母 | 通过标准 |
| --- | --- | --- | --- |
| L1 S1-A 结构证伪测试 | `verification` 布局家族的同几何异 Goal 配对 + 100 次候选池随机重排 + 静态规则对照 | Goal 翻转通过率、随机置换一致率、模型 vs 规则逐例差异表 | Goal 翻转两态均命中；置换一致率 = 100%；无几何捷径学习，规则全对项如实标注不虚记学习收益 |
| L2 离线留出与拒识校准 | 独立布局家族 + `frameId + docEpoch` 隔离的竞争集、6A/6B 终点集与风控/登录墙负例集 | 竞争组 Top-1、假达成率、6A/6B 准确区分率、`PAUSE_NEEDS_HUMAN` 命中率、10-bin `ECE`、全量分母 Risk-Coverage | 假达成 = 0；风控漏停 = 0；6A 未证终点不报真达成/真无结果；弃权全量入分母 |
| L3 隔离真实浏览器黑盒 | 独立非默认浏览器 profile（禁个人默认档案写操作）实跑本地多布局夹具 + 已授权只读搜索页；复跑 `tests/nn-browser-single-table.test.mjs` 与 `tests/nn-browser-chips.test.mjs` | 逐条回放动作回执与后验帧、`OBSERVATION_INCOMPLETE` 四分型覆盖率、`doctor` 二进制 `sha256` 一致性 | 零回归；`OBSERVATION_INCOMPLETE` 100% 具名分型；安装态零漂移 |

交付回执必须附带：原始 JSON 轨迹、逐例 `fixed / regressed / retained / unresolved / unassessed` 表、Risk-Coverage 曲线数据点与 `calibrated / not_applied` 显式状态。
