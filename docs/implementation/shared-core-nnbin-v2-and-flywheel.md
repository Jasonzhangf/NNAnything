# 共享底座详细实现与评估方案：`NNBIN v2`（FiLM）、统一 IR 与飞轮内核

状态：实施蓝图（纯设计文档，尚未改代码或权重）。隶属总纲：[unified-reasoning-roadmap-and-contract.md](../unified-reasoning-roadmap-and-contract.md)。

## §1 模块落点与唯一 Owner

| 模块路径 | 现状 | 本方案职责 |
| --- | --- | --- |
| `scripts/native/nnbin.rs` | 现为 `NNBIN001 v1`（64->64->64->1，8,385 参数） | 升级为兼容 v1 只读的 `NNBIN v2`（FiLM）编解码、前向/解析反向传播、MAP/EWC 锚定正则、单参数 `Temperature Scaling` 校准与 `ECE` 计算 |
| `scripts/native/policy.rs` | 共享候选排序与同分保序 | 维持合法候选掩码排序与非有限分数拒绝；补齐全量分母 Risk-Coverage 统计结构 |
| `scripts/native/chip_registry.rs` | 注册 L0/L2 原生芯片并校验端口字节上限 | 作为三域唯一 `L0/L1/L3/L4` 端口登记表，保持 `assert_port_size` 静态约束；新工具仅走 `L4` 注册行 |
| `scripts/native/flywheel_core.rs`（规划新建） | 尚未抽取（当前 `flywheel.rs` 与 `browser_flywheel.rs` 各自实现约 3,600 行） | 抽取共享 trait（`CandidateSource`、`CostFn`、`LabelFn`、`GateFn`）、统一 SQLite 四表读写与五道放行门禁裁决 |

## §2 `NNBIN v2`（FiLM）二进制布局与数学实现

### 2.1 二进制头部与元数据

- 保持魔数 `MAGIC = b"NNBIN001"` 不变，`FORMAT_VERSION` 支持 `1`（只读兼容）与 `2`（FiLM）。
- `decode_nnbin` 按版本号分派：
  - `version == 1`：沿用现有 28 字节头部与 8,385 个 `f64` 参数，FiLM 段视为恒等（`gamma = 1, beta = 0`）。
  - `version == 2`：头部扩展 3 个 `u32` 小端字段（总头部 40 字节）：
    - `cond_dim: u32`（默认 `16`，表示 Goal / Schema 条件向量 `g` 维度）
    - `head_kind: u32`（`0=policy, 1=R, 2=D, 3=E, 4=A`）
    - `film_flags: u32`（`bit0 = L1 FiLM`, `bit1 = L2 FiLM`）
- Metadata JSON 新增可选/必填字段：
  - `calibrated: bool`（未校准一律 `false`）
  - `temperature: f64`（默认 `1.0`）
  - `ece: f64 | null`（留出集校准后写入）
  - `parentDigest: string | null`（记录继承的父权重摘要，支撑持续学习血缘审计）

### 2.2 参数布局与恒等迁移

- 主干参数（同 v1）：`w1[64×64]`, `b1[64]`, `w2[64×64]`, `b2[64]`, `wout[64]`, `bout[1]`，合计 `8,385` 个 `f64`。
- FiLM 线性发生器（以 `cond_dim = C = 16` 且 L1/L2 全开启为例）：
  - Layer 1：`W_g1[C×64]`, `b_g1[64]`, `W_b1[C×64]`, `b_b1[64]`，合计 `2,176` 个 `f64`。
  - Layer 2：`W_g2[C×64]`, `b_g2[64]`, `W_b2[C×64]`, `b_b2[64]`，合计 `2,176` 个 `f64`。
  - 总参数：`8,385 + 4,352 = 12,737` 个 `f64`（载荷约 `102 KB`）。
- 恒等初始化保等价：所有 FiLM 权重与偏置在从 v1 迁移时初始化为 `0.0`，前向定义：
  - `z1 = w1 · x + b1`
  - `gamma1 = 1.0 + W_g1 · g + b_g1`
  - `beta1 = W_b1 · g + b_b1`
  - `h1 = ReLU(gamma1 ⊙ z1 + beta1)`
  - Layer 2 同构得到 `h2`，输出原始 logit `s = wout · h2 + bout`。
  - 校准概率仅在 `calibrated == true` 时使用 `sigmoid/softmax(s / temperature)`。
- 优势：v1 迁移到 v2 在 epoch 0 与原模型前向结果逐位等价（数值误差 `<= 1e-12`），可做严格回归对照。

### 2.3 解析反向传播、防遗忘与校准

- 排序主损失：仅在 `Invalid Action Masking` 后 `|valid| > 1` 的竞争组计算 `L_group(g) = logZ_all - logZ_allowed`。
- 防遗忘正则：在 FiLM 共享主干上，增量后训练目标为：
  `L_total = L_group + lambda_anchor * Σ_k F_k * (theta_k - theta_prev_k)^2`
  （首版 `F_k = 1.0` 为 L2/MAP 锚定，后续按需升级为 Fisher 对角加权 EWC），并按固定比例混入旧锚点与历史代表组执行 `Experience Replay`。
- 温度校准：冻结全部网络参数，在独立 `dev/calibration` 切片上用一维网格 + Newton 法求解 `T > 0` 最小化 NLL；计算 10-bin `ECE`，断言校准前后任意组的 argmax 完全不变。

## §3 统一推理 IR 与尺度归一化置换不变编码

### 3.1 统一 IR 结构体（供三域薄适配器共用）

- `CandidateIR`：`cand_id`、`role_bits`（域角色编码）、`attr_vec`（连续/二值属性）、`missing_mask`（显式缺测位，禁止补 `false`）、`norm_box`（相对容器/窗口的 `[rx, ry, rw, rh]`）、`container_id`、`legal_ops`（符号层 `Invalid Action Masking` 后允许操作）。
- `GoalCond`：`goal_vec[16]`（结构化目标意图与参数角色描述符）、`schema_role_bits`（`C-G1` 等工具参数角色编码）。

### 3.2 16 维置换不变邻域聚合槽位

废除一切固定像素阈值区间（如 `28..=150` 宽、`16..=42` 高）：

- 槽位 `0..4`：语义/容器参考位（对话框、模态窗、标题栏/侧栏/内容区归属、当前焦点/激活状态）。
- 槽位 `5..8`：左 / 右 / 上 / 下四方向邻居数量归一化（`min(count, 8) / 8.0`）。
- 槽位 `9..12`：四方向平均面积比（`clip(mean(area_j / area_i), 0, 2) / 2.0`）。
- 槽位 `13..15`：前三主方向（或左/右/垂直）相对容器对角线归一化的平均中心距（`clip(dist / diag, 0, 1)`）。

上述聚合完全基于集合计数与均值，满足候选顺序任意打乱后的严格置换不变性。

## §4 统一 SQLite Schema 与五道放行门禁实现

### 4.1 统一四表核心字段

- `episodes`：`episode_id`、`domain`（`cli`/`browser`/`computer`）、`goal_json`、`source_family`、`status`、`created_ms`、`binary_sha256`、`obs_incomplete_reason`（Browser 四分型：`driver_error`/`empty_viewport`/`stale_frame`/`partial_coverage`）。
- `decision_steps`：`step_id`、`episode_id`、`candidates_json`、`chosen_idx`、`gold_idx`、`label_status`、`split_bucket`（`train`/`dev`/`verification`）、`source_family`、`is_anchor`、`candidate_costs_json`、`evidence_anchor_sha`（CLI 为 `git blob sha`，Browser 为 `frameId+docEpoch`，CU 为 `windowId+axEpoch`）。
- `flywheel_cycles`：`cycle_id`、`prior_digest`、`candidate_digest`、`competitive_ratio`、`anchor_reg`、`verif_reg`、`gain_metric`、`gain_delta`、`ece_before`、`ece_after`、`outcome`、`missing_evidence_json`。
- `conflict_records`：`conflict_id`、`cycle_id`、`step_id`、`prior_choice`、`cand_choice`、`gold_ref`、`reason`、`disposition`。

### 4.2 已知门禁缺陷定点修复清单

- `scripts/native/flywheel.rs:1435-1443`：移除 5 个写死为 `false` 的采用事实数组，改为注入并真实求值 `flywheel_core::GateEvidence`；缺某项证据时写入 `missing_evidence_json`（明确具体分区与缺口条数）。
- `scripts/native/browser_flywheel.rs:1473`：删除 `(cand.accuracy + 1e-9 >= prior.accuracy && cand.loss + 1e-5 < prior.loss)` 噪声放行分支，替换为「竞争组 Top-1 严格提升 / 失败恢复率严格提升 / 同等正确率下真实执行成本显著下降」。

## §5 共享底座评估方案（单元测试与门禁验证）

| 测试项 | 验证方法 | 通过硬门槛 |
| --- | --- | --- |
| v1 -> v2 恒等迁移 | 用现有 v1 权重迁移生成 FiLM 全 0 的 v2 模型，在 100 组随机 `(x, g)` 上比对原始 logit | 最大绝对误差 `<= 1e-12` |
| 解析梯度正确性 | 对 `w1`/`w2`/`wout`/`W_g`/`b_g`/`W_b`/`b_b` 做中心有限差分数值梯度检验（`eps = 1e-6`） | 最大相对误差 `< 1e-6` |
| FiLM Goal 翻转与置换不变 | 合成同几何双候选 + 相反 Goal 配对训练；对每组候选做 100 次随机打乱 | Goal 翻转通过率 100%；置换一致率 100% |
| Temperature Scaling 校准 | 在过自信合成验证集拟合 `T > 0` 并核验 argmax 与 `ECE` | argmax 100% 不变；`ECE` 严格下降 |
| 五道门禁注入测试 | 分别注入：空验证集、单项锚点回归、全 1.0 仅 loss 下降、未校准、真实成本下降且零回归 | 前 4 项必须拒绝并产出精准 `missing_evidence_json`，第 5 项必须放行 |
