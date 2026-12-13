# 样本诊断依据

先从原始回执重建每一步决策前可见的输入、绑定、合法候选、实际选择及证据版本。随后分别核对操作回执、后验和独立目标。用反例排除相邻层的解释。停止原因仅是线索。大模型独立选择 cause 和后续动作。下表提供可考虑的对照，不能用原因直接推导动作。程序只核对合同、证据引用和授权边界。

| cause | 判别依据 | 最小对照 |
|---|---|---|
| covered | 目标满足，未发现有效错误 | 检查已有同源场景是否重复 |
| boundary | 明确权限、风险、人工交接 | 只查停止证据，不重放 |
| observation | 真实事实缺测、过期或观察失真 | 固定对象，比较不同观测时刻 |
| binding | 候选正确却绑定到别的实体 | 同名异容器、同名异作用域 |
| rule | 输入有效，固定分支与合同相悖 | 边界两侧与未知各一例 |
| operation | 选择和绑定正确，动作执行偏离 | 对照真实调用参数及实际后验 |
| workflow | 依赖、时序、预算、合流或验证路径首先偏离 | 比较事件序列和动作账本 |
| environment | 工具、资源、版本或外部服务失效 | 恢复同一版本后检查原入口 |
| label_conflict | 同一事实的独立评价相互冲突 | 回查依据，保留冲突记录 |
| feature_collision | 需要不同决策的输入在模型可见表示上完全相同 | 核对实际编码器、缺测位及候选集合 |
| missing_semantic | 现有词表和算子无法表达目标 | 最小不可表达的结构化目标 |
| model | 有可信真值，合法候选和可辨特征齐全，模型确实选错 | 固定版本对照原始预测、后处理及执行结果 |
| unknown | 缺少来源或多个原因未排除 | 明确下一条可区分证据 |

## 判断字段

- layer 按最早发生偏差的语义层选择，L1 基础观测，L2 单项选择，L3 组合决策。证据不足用 unknown。
- proof 表示问题事实。原始证据已足以证明或受控复现时用 confirmed。相同条件下结果波动用 intermittent。复现未见原错误用 not_reproduced。未核实时用 unknown。
- truth 指目标的独立依据。只有合法且可追溯的标准可标 verified。缺失用 missing，矛盾用 conflict。大模型自己的猜测不构成独立依据。
- evidence 表示主要依据。receipt 指实际调用回执，postcondition 指实测后验，comparison 指有来源的对照，缺失用 missing。
- coverage 按观察、语义和来源家族对照已有记录。只有缺少能区分正确判断的条件或来源才标 gap。样本数小本身不能证明 gap。
- replay 表示在隔离环境中复现是否安全。无法确定用 unknown。受限动作或未知副作用用 unsafe。safe 不授予新的操作权限。
- repeat_controlled 表示按已审上限重测原条件。retest 为真也可表示修正后需回归。newSample 只表示有必要提出新的区分样本，不授权生成、发布或训练。

## 真实偏差示例

- CLI 原生 stepIdx 从 0 开始，提交分析用 stepIdx + 1。检查最早分歧时同时对照 selected、gateRefused、oracleAllowed 和同一步可选动作。缺少 oracle 与明确拒绝分开记录。飞轮标记 pending_evidence 时核对当时版本、搜索回执和截断状态。不得用新版本补写旧证据。同一校验器生成的标签和门禁结果不足以充当独立真值。
- 浏览器先读 run 或 trace 的 observationFailure.phase 和 errorCode。DRIVER_SPAWN、OPEN、OBSERVE、FRAME_PARSE 分别定位驱动启动、页面打开、观察请求、视口解析。ACT、AFTER_FRAME_PARSE、EXTRACTION 表示动作或后验问题，不能假定动作没有产生副作用。旧记录的 null 表示没有分阶段证据。缺帧时禁止认定元素分类失败。只有终止门禁标签时还需要独立目标证据。遇到权限或副作用不明的原页面只读对账。
- CLI 新查询的 decisionPath 仅保留通过 STOP_RULES 的候选，旧记录仍可能有 gateRefused。对照前序回执的 gapCode 和 sites[].gapCode，再核实同一步 policyStates。没有证据时保留未知。非法成功被排除不证明其余候选中存在唯一正确路径，也不能据此宣称模型已学会停止。

浏览器沙箱的 expand-details/reveal 两次都返回 Achieved，首次 witness.appeared 为 false，后次为 true。应查展开前后的前景观测、点击目标和时间顺序。仅凭两个终态无法证明是模型误选，不能把两个回执分别标为模型负例和正例。来源为 dev，修复后保留同源回归。

CLI 的 not_found 若范围完整、目标确实不存在，应保留正常结果。incomplete 时先查覆盖、预算、工具回执与停止依据。只有当时证据已足够、模型实际提前停止且排除了固定分支时，才考虑模型选择监督。
