# 浏览器条件与行为学习设计

版本 v1，研究设计与合成监督提案。本文定义条件如何约束已有目标。已有 [29 项用户行为与控制目录](../../scripts/native/browser_tables.rs) 和 [行为验收细则](../browser-behavior-framework.md) 继续生效。本文没有注册新的生产 Goal、模型输入或动作。未经设计审计和真实采样，禁止将样例作为黄金或自动采用依据。

## 1. 文件导航与责任

| 问题 | 唯一入口 |
|---|---|
| 条件成立后如何选、如何停、如何验证 | 本文 |
| 可读的词表、关系、决策优先级及课程表 | [表说明与索引](tables/README.md) |
| 样本字段、标签、三分区、反例与本地导出 | [样本说明](../../playground/browser/conditions/README.md) |
| 训练、评价、失败与放行条件 | [实验方案](training.md) |
| 可运行的文件合同检查 | [Node 黑盒测试](../../tests/browser-condition-contract.test.mjs) |
| 当前已实现的动作排序 | [原生课程和回放](../../scripts/native/browser_flywheel.rs) |

## 2. 建模与可证伪目标

使用 [通用 Goal / satisfactionThreshold / State / Action](../design.md) 四元素。Condition 是 Goal 对真实状态的要求，Relation 是事实或待验证的对象关系。事件来自两个时刻的观测。三者都不新增顶层执行器。仅接收有类型的结构化目标，语言解析由上层完成。

先验证两件事。把卡片里出现标记 A 的位置从东换到西时，正确的详情按钮 B 应随归属变化。保持页面完全不变，仅把期望状态从关闭改为打开时，已经满足的一侧必须零派发。顺序、文案相同、相邻或几何重叠都不能单独证明归属。

| 维度 | 输入、输出与证据 |
|---|---|
| Goal | 根目标与直接父条件固定。目标含逻辑对象、范围、要求的效果或值。触发对象可以不同于操作对象 |
| satisfactionThreshold | 激活、精确值、绑定和安全条件逐项满足，阈值 100。数量按已验证唯一键计算，部分进展不能抵消必要条件 |
| State | 保存当前对象绑定、前后观测、未满足子条件、可用授权、预算、进行中的动作、已消费事件和后验引用。缺测单列 |
| Action | 候选引用确定操作、对象和参数。模型只能在物理和授权允许的候选中排序。派发前重验，执行回执与实际效果分别保存 |

横向按不同目标复用同一条件和动作。输入框既能服务搜索，也能服务表单。纵向保留父目标、条件、观察对象、候选对象、动作、后验之间的关联。`related` 和课程表的 `links` 表示语义联系，不预设所有子条件都需执行。

## 3. 单步执行与跨步状态

一次决策沿下列单入口、单出口路径进行。只在上层 [递归目标控制器](../../workflows/recursive-goal.graph.json) 发起下一步。该图表示复用边界，当前没有将本设计接成可执行浏览器工作流。

```text
目标和已授权范围
  → 读取前景观测及历史
  → 绑定对象、核对条件与证据
  → 依据优先级决定是否选择动作
  → 仅对 act 执行一次新鲜度检查与派发
  → 对已尝试动作获取后验，未派发时保留原观测
  → 统一返回决策、执行事实、后验、剩余预算和未决原因
```

每个节点可携带终止原因直达统一出口。禁止用缺失的观测伪造状态变化。新帧、重绑、页面跳转和子目标切换都不重置根预算。候选为空或歧义未解时不按数组首项猜测。控制层给出终点，学生不学习延长预算、授权或放宽成功条件。

### 3.1 WHEN A 出现后操作 B

1. 先定义范围 S、逻辑对象 A、目标 B、必要关系和后条件。以同一文档、同一受监视范围、可比的观测覆盖为前提。原生适配需保留 docEpoch、frameRev、对象引用和容器证据。
2. 只有确认 A 在前帧缺席、本帧可见时产生上升沿。首帧已经可见、遮挡、离开视口、跨文档、跨域内容不可见都不能补成前帧缺席。需要“只要现在可见”时使用 IF visible。下降沿同理。
3. 事件键由根目标实例、条件、逻辑来源对象、可比范围和边沿序号组成。持续可见不产生新事件。一次性任务默认最多派发一次。显式重复任务只有在确认反向边沿、上一事件已收口且还有预算时才重新武装。
4. 触发后若 B 暂不可用，只有明确变化源与期限才可保留待处理事件。默认要求 A 的触发后状态持续有效。A 回落、范围变化或授权过期使待处理事件失效。无明确新帧来源时结束为未知。
5. 在同一事件下检查 B 的逻辑身份、可用性、归属、命中及引用新鲜度。多个可操作项中只接受关系证据支持的唯一对象。已知引用失效且存在新帧时重新观察。滚动后同坐标的新节点不得继承旧身份。
6. 派发前在事件账本原子占用执行名额。已占用、待回执或结果不明时不得重复派发。已派发即消费本次事件。重启后先对账，无法确认是否已执行则保留未知。若后验失败，只有显式允许恢复、已确认无副作用且预算允许时才能另开恢复步骤。
7. 点击回执最多证明激活。若目标是展开详情，必须另取归属于该对象的真实详情状态。未知、确认失败和实际成功分别记录。

### 3.2 Ensure、Verify 与 Maintain

Ensure 先核对同一对象已有属性。符合期望立即满足，不产生点击。值未知时不能用反向切换试探。写入后重观测，替换节点必须先证明逻辑身份延续。Maintain 还需检查监视周期，周期内已满足只会等待受监视属性变化，周期结束再评估。超时不构成目标达成。

### 3.3 三值逻辑与中止

条件使用真、假、未知。AND 遇假为假，OR 遇真为真，其他含未知的组合保留未知。NOT 未知仍未知。矛盾事实保留 conflict 原因并按未知处理。短路求值不能跳过独立安全检查。优先级见 [priority.json](tables/priority.json)，首个适用行生效。已确认访问限制优先于数量和成功。必要安全证据缺测不执行。登录、验证码、支付和风控只中止交接，不识别挑战内容或执行验证动作。

#### 风控解除的只读观察

在 BrowserGoalSpec 顶层可选传入下面的字段。anchor 应当是受限时不可见、正常业务页面恢复后才出现的唯一前景文字，例如当前工作区的标题。不要使用挑战页内的提示或“验证成功”作为业务锚点。

```json
{"riskRecovery":{"anchor":"工作区概览","timeoutMs":30000}}
```

未配置时沿用立即暂停。启用时 timeoutMs 必须是 1000 到 120000 的整数，观察从发现风控开始。真实视口驱动只在原页面会话内读取前景，不填写、不点击、不重放。自动结束和用户手动完成共用同一个判断，回执不推断操作者。

| stopReason | 判据 |
|---|---|
| RISK_CONTROL_DETECTED | 最近一次观察仍受限，或未请求继续观察 |
| RISK_CONTROL_CLEARED | 同源前台页面新出现唯一业务锚点，同一文档的两次合格观测相隔至少 300 ms。均无风控、登录、支付、遮罩、加载、待稳定变更或未评估区域 |
| RISK_CONTROL_UNCONFIRMED | 观察不完整、驱动缺少证据，或限制提示消失但未能证明业务页面恢复 |

三种结果都保留 PausedHuman 和退出码 3。调用方读取 stopReason 区分结果。解除只证明本次前景满足恢复条件，原业务目标仍需重新评估。静态页面驱动不能证明解除。导航导致观测上下文失效时保留未确认。详见[沙箱证据](../../playground/sandbox/README.md#风控解除)。

用 `nn-browser trace --run-id <id>` 核查 frames[].hasCaptchaBarrier 和 recoveryWitness。count 是业务文字匹配数量，sameSite 按同源比较，foreground 表示页面处于前台。documentId 和 revision 必须在稳定窗口内保持一致。observedMs 是该文档内的观测时间。DOM 变更会重置窗口，因此持续刷新的页面可能保持未确认。

### 3.4 训练与执行边界

| 能力 | 谁负责 | 数据要求 |
|---|---|---|
| 可见性、元素引用、执行后实际变化 | 浏览器适配器 | 视口前景、五点命中、文档和帧版本、明确缺测 |
| Find / Relation | 关系与对象候选评分 | 合法候选全部保留，显式归属对照，模糊或冲突标未决 |
| Trigger / Ensure / Verify | 事实比较由引擎执行，学习对象绑定、语义前提及效果关联 | 可比前后帧、实际状态、条件归因，不能用动作回执替代目标效果 |
| Search / Collect | 当前子条件和可用对象选择 | 提交回执、真实结果版本、同查询唯一条目键、覆盖证据 |
| 比较、时间、去重、预算、权限和中止 | 确定性引擎 | 不从模型分数推导授权或终点 |

输入沿现有 64 维、两层与统一引擎约束。样本是结构化监督，不直接拼成新向量。已有特征不能区分的对照应先停在设计阶段，见 [训练准入](training.md)。

## 4. 组合验收

搜索依次核对搜索域、编辑宿主、查询回显、提交标记及结果版本。若已有当前查询的有效结果，直接读取。旧结果残留、换词后尚未更新和无归属的空列表均不能宣告成功。带本次查询证据的明确空结果可以完成搜索，但不能满足数量目标。

收集按同一次运行和同一查询范围累计，键为范围加稳定条目身份，重复只更新证据。新内容已可见时优先读取，已读完当前视口后再考虑翻页或滚动。无新增时区分加载、真实边界和缺测。仅在完整覆盖时可以声明穷尽。两站实测仍沿[浏览器基础计划](../browser-foundation-plan.md)各一次搜索取得 200 条同查询唯一结果，遭遇风控立即停止。

下一步按 T02/T06/T07 的触发与归属、T08/T17 的状态及免重复、T09–T14 的搜索与收集推进。T15/T16/T18–T20 的失败与限制作为每批必跑反例。表单与搜索共享编辑对象时，用目的不同的配对检验能否区分当前子条件。

## 单次状态变化的运行范围

[原生引擎](../../scripts/native/nn_browser.rs)支持 T05 当前状态、T02 单次状态变化、T03 节点移除和 T18 有界等待。只在配套的新版原生引擎和真实视口驱动上使用。旧引擎可能忽略未知字段。先用[本地对照](../../playground/sandbox/README.md#独立条件触发)核对版本与行为。下面是 BrowserGoalSpec 的字段片段，运行时仍需隔离 profileId 和目标 URL。

```json
{
  "statusCondition": {"mode": "IF", "to": "Ready"},
  "conditions": [
    {"id":"continue","kind":"click_target","expectedValue":"Continue"},
    {"id":"proof","kind":"reach_text","expectedValue":"Finished"}
  ]
}
```

只接受上述顺序、必需且各一次的两个条件。监视范围内须有唯一同名 button。单状态模式要求其容器内唯一 role=status 单文本节点。状态文字去除首尾空格后精确匹配。按同一文档、视口、滚动位置和元素键核对绑定。

### 单次按钮触发与相对时间

以下是一个独立的 BrowserGoalSpec 字段片段。它等待指定卡片中的按钮从禁用转为可用，最早在首帧后 280 毫秒按下。执行器只点击一次，并在首帧后 3000 毫秒内核对同卡反馈。

```json
{
  "statusCondition": {"mode":"WHEN","event":"enabled","anchor":"Selected","afterMs":280,"timeoutMs":3000},
  "conditions": [
    {"kind":"click_target","expectedValue":"Continue"},
    {"kind":"reach_text","expectedValue":"Finished"}
  ]
}
```

| event | 首帧要求 | 触发要求 |
| --- | --- | --- |
| appeared | 卡内没有 button，隐藏按钮也会阻止认定缺席 | 出现唯一匹配且可用的按钮 |
| statusAppeared | 卡内没有状态节点，目标按钮已存在 | 指定状态出现且保持可见，原按钮可用 |
| enabled | 唯一匹配按钮处于禁用状态 | 同一节点变为可用 |
| timer | 唯一匹配按钮已经可用 | 到达 afterMs 时重新核对同一按钮 |

时间从驱动取得首帧起按单调时钟计算。毫秒数须为整数，必填的 timeoutMs 不超过 30000。要求 0 ≤ afterMs < timeoutMs。timer 必填正数 afterMs，其他事件省略时为 0。页面变更或时间边界唤醒观察。移动完成后再次核对目标和期限。窗口包含等待、操作和结果取证。它不保证在指定毫秒准时按下。

锚点匹配视口内完整可见的唯一 article，其 aria-label 与可见文本均须匹配 anchor。当前仅支持卡内唯一、单文本节点的原生 button。只接受原文档原卡片的可见结果。禁止与外部容器过滤、搜索结果采集或关闭支付前停止混用。遇到风控等屏障沿原有规则停止。

首帧不符返回 EDGE_NOT_OBSERVED，缺证或绑定不明返回 EDGE_UNKNOWN，动作前失效可返回 EDGE_EXPIRED，已有结果返回 EDGE_PROOF_PREEXISTING。点击后未见结果返回 EDGE_POSTCONDITION_MISSING。超时或成功证据迟到返回 TRIGGER_TIMEOUT。检查步骤回执区分是否已经点击，禁止据超时自动重按。

触发基线见 [browser_tables.rs](../../scripts/native/browser_tables.rs)，操作节奏见 [driver.mjs](../../application/browser-runner/driver.mjs) 的 TIMING。配置好沙箱的 NN_TEST_PLAYWRIGHT 后用 `NN_TIMING_SEED=711 node --test tests/browser-trigger-time.test.mjs` 复现。种子只改变本地页面事件的延迟。真实站点动作不注入随机等待。此能力不需要训练或改写页面搜索适配。

### 观察状态 A，点击按钮 B，验证结果 C

用以下字段等待 Selected 卡片新增 Ready 状态，点击该卡原有的 Continue，再核对同卡的 Finished。另一张卡片的同名状态、按钮和反馈均不能满足此任务。

```json
{
  "statusCondition": {"mode":"WHEN","event":"statusAppeared","anchor":"Selected","source":"Ready","timeoutMs":5000},
  "conditions": [
    {"kind":"click_target","expectedValue":"Continue"},
    {"kind":"reach_text","expectedValue":"Finished"}
  ]
}
```

仅 statusAppeared 接受且要求非空 source。它按去除首尾空白后的单个可见文本节点精确匹配唯一的 `role="status"` 元素。首帧出现隐藏状态、候选冲突或不确定的状态时停止。若已有状态文字从 Pending 变为 Ready，使用原有 WHEN 的 from 和 to。

状态出现时按钮可以仍被禁用。驱动在原期限内等按钮可用，并在按下前复查状态和按钮。观察到状态撤回、来源或按钮节点替换时取消本次触发。只核对观测帧，不保证识别两帧之间已恢复的瞬时变化。当前仅支持同卡单次操作。

### 同卡当前状态组合

保留上面的 conditions，把 statusCondition 换成下列对象。它要求加载状态为 Ready，且锁状态有明确读数并且不等于 Locked。

```json
{
  "mode":"IF",
  "expr":{"op":"AND","args":[
    {"status":"load","equals":"Ready"},
    {"op":"NOT","args":[{"status":"lock","equals":"Locked"}]}
  ]}
}
```

叶子按同卡片前景 role=status 的 aria-label 精确绑定名称，只比较实际显示的单文本节点。相同名称只采一次。缺失、隐藏、无法读值时为 unknown，多个前景匹配为 conflict。两者均按未知求值。AND 和 OR 至少需要两项，NOT 只接受一项，允许嵌套。expr 仅用于 IF，不能同时传 to。

按第 3 节求值。假返回 STATUS_NOT_MATCHED，未知返回 EDGE_UNKNOWN。名称保留首尾空格，拒绝纯空白名称。真仍须通过风控、绑定、加载状态和按钮可用性检查。OR 的真分支允许另一项缺失，但若检测到同名绑定冲突则返回 EDGE_UNKNOWN。移动后重查整组读数与绑定，值变化或同值换节点均拒绝按下。执行一次后仍须看到新出现的完成文字。参见[组合回归](../../playground/sandbox/README.md#同卡组合条件)。

### 同卡元素属性

在 IF 的 expr 中可以混用普通元素属性与状态文字。下面的条件要求同卡中名为 Option 的控件可用且已选中，加载状态也须为 Ready。通过后才允许对原 conditions 指定的按钮派发一次点击。

```json
{
  "mode":"IF",
  "expr":{"op":"AND","args":[
    {"element":"Option","property":"enabled","equals":true},
    {"element":"Option","property":"checked","equals":true},
    {"status":"load","equals":"Ready"}
  ]}
}
```

element 精确匹配前景节点的 aria-label，保留首尾空格。条件元素与唯一目标按钮必须属于同一卡片且为不同节点。自绑定按冲突处理。属性值必须是 JSON 布尔值。按名称和属性分别取证，状态文字与同名控件可分别引用。

| property | 可判定范围 | 缺测与冲突 |
|---|---|---|
| visible | 视口内通过前景命中检查的具名元素 | 不可见、遮挡或不存在均为未知，不能据此证明消失 |
| enabled | button、input、textarea、select 的禁用状态，同时检查禁用的 fieldset、inert 与 aria-disabled | 不支持的控件或自身 aria-disabled 值无效时保留未知 |
| checked | 原生 checkbox 和 radio 的当前勾选值 | 半选为未知。原生值与 aria-checked 矛盾时为冲突，包括半选时声明明确布尔值 |
| selected | role 为 tab 或 option 的 aria-selected | 无明确布尔声明时为未知 |
| expanded | button 或 role 为 button 的 aria-expanded | 无明确布尔声明时为未知 |
| pressed | button 或 role 为 button 的 aria-pressed | mixed、缺测或非法值为未知 |
| focused | 当前文档 activeElement 与具名节点的身份关系 | 无法唯一绑定时保留未知或冲突 |

同一名称出现多个前景候选时保留冲突。即使 OR 另有真分支也不能以冲突绑定发起点击。按下前复核全部读数和节点键。此入口只判断当前状态，不能证明从无到有的上升沿。未指定关系时仍要求唯一目标按钮。见[属性回归](../../playground/sandbox/README.md#同卡元素属性)。

### 关系表单与同名按钮

运行 `nn-browser table relations` 读取当前编译版本的关系表单。下面的 statusCondition 片段适用于两张卡片都有 Continue 按钮的页面。它指定 Beta 卡片，并要求其中的 Option 已勾选。完整请求仍需提供独立 profileId、URL、click_target 和能区分目标卡片结果的 reach_text。

```json
{
  "mode":"IF",
  "relation":{"kind":"sameOwner","anchor":"Beta"},
  "expr":{"element":"Option","property":"checked","equals":true}
}
```

1. 原生入口从 [ELEMENT_RELATIONS](../../scripts/native/browser_tables.rs) 生成公开表单和 OPEN.statusTo.relation。调用方只填 kind 和 anchor，不能覆盖 operation。relation 只与 IF expr 一起使用，不接受同时指定 containerFilter。
2. 真实视口驱动在当前前景中按 aria-label 精确绑定唯一锚点，保留首尾空格。采用锚点最近的 `[data-card], article, li, tr, section` 容器，限定其中唯一同名的前景按钮。锚点不能是该按钮。表达式只读取该容器内的事实。
3. OBSERVE 返回锚点、容器和按钮键。原生入口核对请求、回传关系和当前帧的归属证据。锚点缺失、多解或目标不唯一时返回 EDGE_UNKNOWN。移动后换卡片或替换锚点时返回 EDGE_EXPIRED。已确认的风控始终优先。

归属只对当次视口有效。该操作没有跨文档跟踪对象，也没有自动推断哪个业务对象符合用户意图。参见[关系样本](../../playground/sandbox/README.md#同卡关系)。

#### 属性表单与观察消息

运行 `nn-browser table properties` 读取 `nn-browser.element-properties.v1`。该命令只读编译进当前引擎的定义，无需加载模型、打开数据库或启动浏览器。调用方按 fields 构造 IF 叶子，例如 `{"element":"Pin","property":"pressed","equals":true}`。rows 中的 operation、selector、attribute 由引擎绑定，调用方不得在目标中传入。

| 消息 | 内容与责任 |
|---|---|
| OPEN.statusTo.names | 引擎按名称和属性去重，给每个属性观察请求绑定表行。原状态文字仍用名称字符串 |
| OBSERVE → frame.edge.facts | 驱动按作用范围读取前景节点，回复属性、键、状态和已知值。没有匹配的读取算子时观察失败 |
| ACTUATE → 回执 | 复核同一组事实与绑定，沿用原动作、风险和后验判断 |

[ELEMENT_PROPERTIES](../../scripts/native/browser_tables.rs) 是属性与读取算子绑定的唯一真源。给现有布尔 ARIA 算子增加 pressed 只需添加一行，复用按钮范围并填入 aria-pressed。focused 用新读取算子复用视口已有的 focused 证据。两者均不增加动作编号、推理分支或独立采样流程。发布时需要重编原生入口并配套使用新版驱动。

### 单状态对照

| statusCondition | 首帧 Ready 且已稳定 | 首帧 Pending，随后 Ready |
|---|---|---|
| `{"mode":"IF","to":"Ready"}` | 允许点击一次 | 直接返回 STATUS_NOT_MATCHED，不等下一帧 |
| `{"mode":"WHEN","from":"Pending","to":"Ready"}` | 直接返回 EDGE_NOT_OBSERVED | 容器 aria-busy 先为 true 再解除，且状态和绑定复核通过时允许点击一次 |
| `{"mode":"UNTIL","to":"Ready","maxWaits":2}` | 首帧直接允许点击 | 只在同卡加载期间等待，最多两次，最后一次后验达到目标仍允许点击 |

IF 匹配时如容器仍在加载，结果为 EDGE_UNKNOWN。各模式都不接受空文本。IF 禁止 from，WHEN 的两个状态值必须不同。原有 `whenAppears: {"from":"Pending","to":"Ready"}` 在入口归一为 WHEN。两个字段同时存在、模式不支持或条件包含未定义字段时，返回 INVALID_GOAL_SPEC。

T03 用 `{"mode":"WHEN","from":"Pending","event":"removed"}`，禁止同时传 to。首帧必须见证原状态并确认卡片正在加载。一次等待后，容器须在视口内，原节点须已脱离文档，容器内不得有替代状态节点，且容器加载已经结束。按钮、卡片、文档和视口绑定保持一致。隐藏、遮挡、屏外、替换、首帧缺失都不能证明移除。此能力只覆盖已绑定的状态控件，不能据此断言页面上所有同类对象都消失。

T18 的 maxWaits 是等待算子的执行次数，取整数 1 或 2，受[原生等待上限](../../scripts/native/browser_tables.rs)和根目标步数预算共同约束。仅同一容器的 aria-busy=true 可驱动下一轮。未达标且缺少变化来源时返回 WAIT_SOURCE_MISSING。耗尽等待次数后仍在加载时返回 WAIT_LIMIT_REACHED。两者均保留观测不完整，不能当作目标不存在。证据不可比则返回 EDGE_UNKNOWN。

```text
第一帧绑定 → IF 核对当前值，WHEN 比较一次变化，或 UNTIL 有界重读
  → 收窄原生合法候选 → 移动后复核 → 最多一次点击 → 核对后验并停止
```

任一阶段可显式中止。风控优先暂停。缺少可靠状态、对象重绑或加载未收口时保留未知。目标遮挡或状态撤销时不补点。后验使用原有视口 reach_text 规则，提前满足则拒绝派发。后验只证明目标文字在页面可观察，不能证明服务端操作成功。点击已尝试后不再消费剩余等待次数或重新派发。不支持持续订阅、任意 DOM 插入、跨文档续接或同名按钮多选。

[运行决策](../../scripts/native/browser_tables.rs)在模型排序前缩小动作集合。明确条件由调用方提供，模型未学习条件推导。决策单独标记 rule_proposed，排除在自动标注及拟合之外。逐例预期和失败原因见[采样说明](../../playground/sandbox/README.md#独立条件触发)。
