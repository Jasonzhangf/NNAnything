# NNAnything 统一推理路线、规格与合同总纲

## §0 权威性与生效边界

- 生效时间与地位：2026-12-24 用户裁定生效。本文是 CLI（`nn-code` / shell）、Browser（`nn-browser`）与 Computer Use（`nn-computer` AX/CUA）三个方向的唯一长期规划、短期训练目标、架构规格与放行合同真源。
- 替代关系：本文取代此前分散在 [autonomous-capability-roadmap.md](autonomous-capability-roadmap.md)、[cli-next-longhorizon.md](cli-next-longhorizon.md)、[browser-next-longhorizon.md](browser-next-longhorizon.md) 与 [computer-use-foundation-plan.md](computer-use-foundation-plan.md) 中的并行执行口径。上述四份旧文档保留历史设计、审计与执行证据，不再作为新增扩头、扩站或纯 GUI 训练依据。
- 候选状态：本文只确定路线与合同，不代表新结构已实现或已训练。所有未通过第 §6 节放行门禁的候选权重继续保持 `uncalibrated / not_applied`。

## §1 长期终局目标（North Star）

- 终局形态：交付「一套统一神经符号推理核（`NNBIN v2` FiLM 共享主干）+ 三只受控执行手（Code/CLI、Browser、Desktop AX/CUA）+ 真实可运转的零回归自进化飞轮 + 五层封顶扩展律」。
- 用户可验收结果：给定结构化 Goal、阈值 `satisfactionThreshold` 与授权范围，系统在三个方向内自主完成对象绑定、多候选竞争排序、成本偏好优化与有依据失败恢复；模型预测绝不充当真实后验，动作后必须经确定性观察与校验核实。
- 扩展终局：新增工具、页面或桌面应用只通过 Schema/参数角色映射与配置注册实现，不再扩张模型输出头矩阵，也不再向运行时硬编码站点 CSS 选择器。

## §2 技术栈收口与原地冻结清单

### 2.1 唯一运行时与演进栈

- 推理运行时：统一收敛到 Rust 原生 `NNBIN v2` 推理引擎（`dist/bin/nn-infer`）。
- 经验与状态存储：三域统一使用同构 SQLite schema（`episodes` / `decision_steps` / `flywheel_cycles` / `conflict_records`）。
- 飞轮与门禁：抽取唯一共享 Rust 飞轮内核（`CandidateSource` / `CostFn` / `LabelFn` / `GateFn`），三域共用同一套五道放行门禁与校准流程。
- 能力组织与训练入口：全局统一注册进 `scripts/native/chip_registry.rs`；训练统一走已验收的离线固定入口，运行时只加载经放行的只读权重。

### 2.2 原地冻结清单（停止新增投入，保留历史证据与回归）

| 资产或路线 | 处置状态 | 保留边界 |
| --- | --- | --- |
| `playground/computer-use/` Stage 1 纯 GUI 像素识图管线、26 个视觉 `.nnbin`、P0-Y 补采、豆包纯视觉识别修复、ViT 缓存键重训 | `frozen/archived` | 保留历史代码、文档与实验证据；不删档、不搬仓、禁止恢复补采或重训 |
| TS `cli.command-policy.v1` 的 `stage2-13x38` 头×特征矩阵扩头 | `frozen/baseline` | 停止 Stage 3–5 扩行与新命令矩阵迁移；现有文件与回归仅作历史基线对照 |
| TS 旧 `B-R` DOM 基础分类器重训 | `frozen/baseline` | 停止继续拟合；仅作历史对照与回归留档 |
| `application/browser-runner/search-routes.mjs` 新增站点选择器硬编码 | `frozen/no-new-sites` | 仅维护现有已验站点修复；禁止再靠增加 CSS 选择器矩阵扩展新站点 |

## §3 五层能力扩展律与全局 Chip Registry 合同

| 层级 | 职责与载体 | 增长约束 | 新增准入条件 |
| --- | --- | --- | --- |
| `L0` 观测适配器 | 域 adapter 将原生工具输出转换为统一结构化观测（Code `rg`/AST、Browser CDP/DOM、Desktop AX/CUA） | 封顶 3 域；外部视觉/视频服务（如 `nn-vision`）仅经 `L0` 预留插槽按需接入 | 新感知源按统一观测契约接入；不在推理主仓自训像素识图 |
| `L1` 原子算子 | 各域闭集原子操作（Code 11、Browser 12、Desktop AX 16） | 闭集封顶，禁止无界新增 | 默认驳回；确有端口缺口须走 [model-evolution.md](model-evolution.md) §2.1 结构修订准入 |
| `L2` 组合与配置 | Goal 到子条件的 DAG（`workflows/*.graph.json`）与 `chip_registry.rs` 配置行 | 按配置增长，控制器代码不变 | 端口签名不变，显式声明 `owner`、`effect` 与 `sealed_ref` |
| `L3` 推理策略核 | 唯一 `NNBIN v2` FiLM 共享主干推理核 | 唯一架构，只演进权重，不扩张头行矩阵 | 仅在通过 §6 放行门禁后切换在用版本 |
| `L4` 技能与工具适配 | `C-G1` Schema-Conditioned 参数角色映射 | 按工具族增长，是新增 CLI/工具能力的唯一合法入口 | 说明或 Schema 映射为已有 `L1` 算子的 typed 参数角色，不生成自由 shell 文本 |

扩展判决硬规则：

- 任何新需求若要求新增 `L1` 原子算子或新增 `L3` 输出头行，默认驳回。
- 端口类型变化属于结构修订，必须走 [model-evolution.md](model-evolution.md) §2.1 准入并完成受影响回归，不得暗改运行时契约。
- `chip_registry.rs` 作为唯一能力登记表，确保语法（端口类型）固定、语义（配置/映射）可扩展。

## §4 统一推理中间表示（IR）与 NNBIN v2（FiLM）硬规格

### 4.1 统一推理中间表示（IR）五要素

| 要素 | 规格要求 | 硬禁止 |
| --- | --- | --- |
| 对象候选池 | 无固有顺序的结构化候选集合，含类型角色、属性快照与显式 `missing` 掩码 | 禁止把缺失观测补为 `false`；禁止把对象序号当作语义特征 |
| 关系与邻域编码 | 尺度归一化的置换不变邻域分桶聚合（数量/面积比/归一化中心距）与对象对关系槽位 | 禁止像素绝对阈值（如固定 `28..=150` 像素窗口）；所有距离与尺寸必须相对容器或窗口归一化 |
| Goal / Schema 条件向量 `g` | 结构化目标意图、参数角色要求或工具 Schema 描述符 | 禁止将 `g` 加法平铺拼接到每个候选特征中（在排序中常数项相消、判别力恒为零） |
| 合法动作候选集 | 经符号层前置 `Invalid Action Masking` 与权限求交后的候选集，含显式 `unknown` / `DEFER` / `NOOP` | 禁止用负奖励代替非法动作掩码；禁止模型输出越权或不存在的引用 |
| 后验观测回执 | 执行动作后由确定性工具读取的真实 `New State` 与独立校验结果 | 禁止以模型预测、打分或机械执行 exit 0 冒充目标已达成 |

### 4.2 NNBIN v2（FiLM 共享主干）最小硬规格

- 模型骨架：保留超轻量两层 64-hidden ReLU MLP 共享主干与固定 Rust 前向/训练引擎。
- 二进制头与兼容：新增格式版本 `v2`，头信息显式声明 `head_kind ∈ {R, D, E, A, policy}`、条件向量维度与 FiLM 调制参数段；保留对旧 `NNBIN001 v1` 权重的只读向后兼容加载。
- FiLM 条件调制：由 Goal / Schema 条件向量 `g` 生成隐藏层逐通道仿射参数 `gamma(g)` 与 `beta(g)`，对共享主干隐藏表示执行 `h' = gamma(g) ⊙ h + beta(g)`。同一候选集合在不同 Goal 下产生差异化表征与排序。
- 排序损失与输出校准：列表排序统一沿 `Listwise LTR`（集合级多正例 softmax 交叉熵 `L_group = logZ_all - logZ_allowed`），输出经单参数 `Temperature Scaling` 校准后方可声明概率意义。
- 共享主干持续学习硬约束：由于 FiLM 跨 Goal 共享主干参数，所有增量后训练必须从已验收权重继承，采用 `Weight Anchoring`（MAP / EWC）与旧任务代表性 `Experience Replay`，严禁每批从零重训。
- 参数与可解释性约束：候选权重仍按域独立绑定词表与权重文件；模型内部不混入站点选择器、文件绝对路径或自然语言解析。

## §5 短期训练里程碑（S1 = S1-A + S1-B）与三域错峰合同

短期里程碑 S1 由两段串联闭环组成，两项全部通过验收才算 S1 完成。

### 5.1 S1-A：推理核结构破局（Browser 主扛，CU 跨端对照）

- 目标：在干净 DOM/AX 多候选竞争场景（同几何账号/密码框、多卡片同名按钮、搜索对象自主绑定）完成 `NNBIN v2`（FiLM + 尺度归一化置换不变邻域聚合）真实拟合、保存与新进程回载。
- 三条强制证伪验收：
  1. Goal 翻转反事实测试：候选几何与属性完全不变，仅翻转 Goal 条件向量 `g`，Top-1 排序必须按预期翻转。
  2. 置换不变性测试：随机打乱候选池输入顺序，同候选得分与关系输出一致率必须为 100%。
  3. 静态规则基线对照：同一批场景同步运行等价确定性规则；规则全对的任务如实标明无需学习，竞争场景必须证明模型学到语义推理且不存在几何捷径学习（Shortcut Learning）。

### 5.2 S1-B：工程止血与 `nn-code` 首域首次诚实飞轮晋升

5 项工程止血：

1. 解除 `scripts/native/flywheel.rs` 中 5 个写死为 `false` 的采用门禁事实，改为可注入的证据源接口；缺证据时输出具体缺口而非恒定笼统字符串。
2. 将 `application/browser-runner/install-global.mjs` 的 `copyFile` 改为与 `nn-code` 一致的 symlink，并增加启动期二进制 `sha256` 一致性校验，消除安装态漂移。
3. 将 `nn-browser` 的 `OBSERVATION_INCOMPLETE` 细分为 `driver_error`、`empty_viewport`、`stale_frame`、`partial_coverage` 四类明确状态进入 episode。
4. 修复 `nn-computer` 的 Swift `operations.json` 加载错误，接入统一 IR 观测投影与共享 SQLite 状态库。
5. 完成本文档真源收口，确保规则、合同与四份旧路线横幅口径一致。

`nn-code` 首域飞轮晋升动作：

- 迁移对齐统一 SQLite schema（补齐 `candidates_json`、`label_status` 与未选候选成本字段）。
- 将代码恢复监督锚定到 `git blob sha`，消除因工作区文件后续修改导致的 `LABEL_EVIDENCE_VERSION_CHANGED`。
- 填充非锚点竞争 `verification` 验证切片，完成至少 1 次「真实增量后训练 + `Temperature Scaling` 校准 + 五道门禁零回归放行」的诚实晋升（打破 84 周期 0 采用僵局）。
- 交付 `C-G1` Schema 参数角色映射的最小受控原型（仅限只读本地工具 fixture）。

### 5.3 三域 S1 合同边界表

| 域 | S1 短期目标 | 核心训练信号 | 明确不做红线 | 硬验收门槛 |
| --- | --- | --- | --- | --- |
| CLI / `nn-code` | 主扛 S1-B 首次诚实飞轮晋升 + `C-G1` 最小原型 | 成本偏好（多合法候选真实成本差）+ `git blob sha` 锚定的失败恢复反例 | 不做自由 shell 生成、不扩写删改权限、不再扩展 `stage2-13x38` 矩阵 | 5 项门禁证据驱动非恒假；产生 ≥ 1 次非噪声零回归放行；`C-G1` 原型跑通只读 fixture |
| Browser / `nn-browser` | 主扛 S1-A `NNBIN v2` 多候选自主推理 + `OBSERVATION_INCOMPLETE` 分型 | DOM 多候选竞争绑定、Goal 翻转反事实配对、多卡同名按钮关系对照 | 不做登录态写操作/支付/绕过风控、不再向 `search-routes.mjs` 硬编码新站点 | Goal 翻转反事实通过、置换一致率 100%、强于或清晰区分静态规则基线；install symlink 且无漂移 |
| Computer Use / `nn-computer` | 修好 Swift AX 入口 + 接入统一 IR 与状态库 + 2–3 个原生 macOS 标准应用/自建夹具做 S1-A 跨端对照 | 标准 AX 树多候选竞争绑定；AX 盲区显式返回 `capability_gap` / `unknown` | 不做像素识图、暂不接 `nn-vision`、不做自绘界面/跨空间/破坏性动作、不抢 S1 飞轮首域 | `nn-computer` 入口可调用零 JSON 报错；统一 IR 与共享状态库落盘；AX 跨端对照完成且盲区显式报缺口 |

## §6 统一飞轮与放行硬合同（Automated Blessing Gate）

### 6.1 共享 schema 与内核接口

- SQLite 统一表：`episodes`、`decision_steps`（必须含 `candidates_json`、`chosen_idx`、`gold_idx`、`label_status`、`split_bucket`、`source_family`、`is_anchor` 与未选候选成本）、`flywheel_cycles`、`conflict_records`。
- Rust 共享飞轮 trait：`CandidateSource`、`CostFn`、`LabelFn`、`GateFn`；各域不得另写第二套平行晋升循环。

### 6.2 五道证据驱动放行门禁（全部通过方可 `not_applied -> adopted`）

| 门禁 | 判定条件 | 失败处理 |
| --- | --- | --- |
| 1. 独立非锚点竞争验证覆盖 | `verification` 分区非空且含足够非锚点竞争组（合法候选数 > 1）；严格按来源家族、`git blob sha` 或 `frameId + docEpoch` 分组隔离 | 保持 `not_applied`，输出具体缺口分区与缺失条数 |
| 2. 旧能力零回归 | 所有必需旧能力切片与锚点切片 `regressions = 0` | 禁止晋升，保留冲突记录交大模型诊断 |
| 3. 严格真实提升 | 在预声明目标切片至少一项严格改善：竞争组 Top-1 命中率提升、失败恢复率提升、或同等正确率下真实执行成本（步数/字节/调用）显著下降 | 明令禁止准确率持平时仅凭 loss 下降或噪声晋升 |
| 4. 置信度校准 | 在留出验证集完成单参数 `Temperature Scaling` 校准并记录 `ECE`（不改变 argmax 排序） | 未校准前保持 `calibrated: false`，禁止接入概率阈值或贝叶斯似然更新 |
| 5. 兼容与零未决冲突 | 合同版本、图拓扑与真实公开入口新进程回载兼容，且零未决冲突或血缘异常 | 保持当前在用版本不变，保留原失败证据 |

数据血缘与分母红线：

- 所有训练/验证数据入集执行 `Fail-Closed Data Provenance`，缺少采集回执、来源标识或含隐式变换的样本直接排除（`RED`），证据保留不删除。
- 评估 `Selective Classification` 时必须输出 Risk-Coverage 曲线，弃权样本（`unknown` / `DEFER` / `bounded_unknown`）保留在全量分母中，严禁通过删除弃权样本虚高准确率。
- 飞轮周期必报有效竞争样本率（合法候选数 > 1 的决策点占比）；无竞争样本时禁止宣称闭环生效。

## §7 分阶段演进总表（S0 -> S3）

| 阶段 | 状态 | 核心交付与退出门槛 |
| --- | --- | --- |
| `S0` 历史基线 | 已冻结/保留证据 | 旧 TS `stage2-13x38`、旧 `B-R`、26 个纯 GUI `.nnbin` 及历史审计报告原地保留 |
| `S1` 当前短期闭环 | 当前待执行 | 完成 S1-A（`NNBIN v2` FiLM 推理核在 Browser/CU 竞争集验通）与 S1-B（5 项工程止血 + `nn-code` 首域首次诚实零回归晋升 + `C-G1` 原型） |
| `S2` 三域推广与工具扩展 | 依赖 S1 通过 | 将 `NNBIN v2` 与统一 Rust 飞轮内核横推到 Browser 与 Computer Use；推广 `C-G1` Schema 参数角色映射覆盖更多只读工具族；旧 `search-routes.mjs` 转为受管配置 |
| `S3` 开放组合与外部视觉插槽 | 依赖 S2 稳定 | 支持受控多步开放目标组合；按需通过 `L0` 预留观测插槽接入独立外部视觉/视频感知服务（`nn-vision` / `video-serving`），补齐 AX 盲区 |

## §8 公共与三方向优化目标总览

### 8.1 共享底层优化公式（`NNBIN v2` FiLM 核）

- 排序主损失：仅在符号层 `Invalid Action Masking` 后合法候选数 `|valid| > 1` 的竞争组计算多正例 Listwise 交叉熵 `L_group(g) = logZ_all - logZ_allowed`。
- 防遗忘约束：`L_total = L_task + lambda * L_anchor(theta, theta_prev)`（MAP / EWC 参数锚定）配合固定比例旧任务 `Experience Replay`，保护 FiLM 共享主干不被增量更新冲垮。
- 校准与拒识：留出验证集通过最小化 NLL 拟合单参数 `Temperature Scaling` 并记录 `ECE`（不改变 argmax）；联合跟踪 Risk-Coverage，全部弃权样本（`unknown` / `DEFER` / `NOOP`）保留在全量分母，假达成率硬约束为 0。

### 8.2 三方向优化目标汇总与合同卡路由

| 方向 | S1 角色 | 核心优化目标 | 一票否决硬约束 | 独立优化目标与反例合同卡 |
| --- | --- | --- | --- | --- |
| CLI / `nn-code` | S1-B 主扛首次诚实飞轮晋升 + `C-G1` 原型 | 成本感知排序（步数/字节/调用下降）+ `git blob sha` 锚定失败恢复 + `C-G1` Schema 角色映射 | 假达成 = 0；禁陈旧快照标签入训；禁 `C-G1` 越权；禁准确率持平靠 loss 噪声晋升 | [objectives/cli.md](objectives/cli.md) |
| Browser / `nn-browser` | S1-A 主扛 `NNBIN v2` FiLM 推理核 | 同几何多候选 Goal 条件化绑定 + Goal 翻转反事实 + 置换不变性 + 诚实终止（含 `OBSERVATION_INCOMPLETE` 四分型） | 假达成 = 0；置换一致率 = 100%；Goal 翻转失败或风控未停机直接 FAIL | [objectives/browser.md](objectives/browser.md) |
| Computer Use / `nn-computer` | S1 修复 AX 入口 + 统一 IR 跨端对照 | 标准 AX 树同名/同角色控件消歧 + 已满足准确 `NOOP` + AX 盲区/失焦诚实 `capability_gap` 拒识 | 盲区/失焦/过期误派发 = 0；`dispatched` 冒充达成 = 0；置换一致率 = 100% | [objectives/computer-use.md](objectives/computer-use.md) |

## §9 详细实现与评估方案索引

以下四份蓝图给出各模块精确源码落点、`NNBIN v2`（FiLM）二进制布局、工程切片顺序与分层评估口径（纯设计文档，不代表代码已实施）：

| 范围 | 详细实现与评估蓝图 | 关键验收锚点 |
| --- | --- | --- |
| 共享底座（`NNBIN v2` FiLM + 统一 IR + 飞轮内核） | [implementation/shared-core-nnbin-v2-and-flywheel.md](implementation/shared-core-nnbin-v2-and-flywheel.md) | v1->v2 恒等误差 `<= 1e-12`；梯度检验 `< 1e-6`；5 道门禁注入红/绿测试 |
| CLI / `nn-code`（S1-B 飞轮首域 + `C-G1` 原型） | [implementation/cli.md](implementation/cli.md) | `git blob sha` 锚定；≥5 轮交替成本 A/B；`C-G1` 未见只读工具零越权 |
| Browser / `nn-browser`（S1-A `NNBIN v2` 主扛） | [implementation/browser.md](implementation/browser.md) | Goal 翻转反事实；100 次置换 100% 一致；`OBSERVATION_INCOMPLETE` 四分型；install symlink 无漂移 |
| Computer Use / `nn-computer`（AX 修复 + 跨端对照） | [implementation/computer-use.md](implementation/computer-use.md) | `--help`/坏 JSON 规范退出；盲区/失焦/过期零误派发；共享 SQLite provenance 100% |
| Agent 双“手”实用化升级（`nn-code` + `nn-browser` H1–H6） | [implementation/agent-hands-usability-upgrade.md](implementation/agent-hands-usability-upgrade.md) | 零新增 L1 算子/零新增站点；`calls --compact <= 3,500B`；`page_read` 与 `reveal_trigger`（`BUG-proj-cb4a27fd-0010..0015`） |
| `nn-code` 只读 Shell 替代路线（S1–S9 + P4） | [implementation/nncode-shell-replacement-roadmap.md](implementation/nncode-shell-replacement-roadmap.md) | 确定性 L1 直通（`flywheel_queued=0`）与 L2 SESE 组合 |
| 自包含单文件发布与本机统一遥测 | [implementation/self-contained-release-and-telemetry.md](implementation/self-contained-release-and-telemetry.md) | 二进制内嵌基线、启动 `sha256` 校验与只读 WAL 汇总 |
| `nn-code` 模块化微芯片工坊与双通道自进化 | [implementation/nncode-modular-foundry-and-dual-promotion.md](implementation/nncode-modular-foundry-and-dual-promotion.md) | `/Volumes/Intel/nn-code-foundry` 6 芯片 `144/144` 跨仓留出与五道门禁封版 |
