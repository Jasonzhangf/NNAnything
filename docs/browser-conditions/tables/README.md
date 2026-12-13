# 条件语义表索引

本目录只定义研究合同。JSON 采用 UTF-8。生产动作编号和用户行为名称沿 [browser_tables.rs](../../../scripts/native/browser_tables.rs)，生产状态机不读取这些设计表。

| 表 | 键 | 用途 |
|---|---|---|
| [semantics.json](semantics.json) | goals、relations、predicates、composition 下的名称 | 12 类目标、对象关系、原子条件与组合关系 |
| [lessons.json](lessons.json) | id | T01–T20 的目标、行为、组合关系、训练问题、验收证据 |
| [decisions.json](decisions.json) | 决策名称 | select 决定是否必须选中候选，native 标明可对应的原生算子 |
| [priority.json](priority.json) | order、guard | 从上到下匹配第一条适用规则，decision 引用决策表。meaning 是研究判据，当前没有规则解释器 |

## 联接方式

先由样本的 lesson 查课程。goal 指向 goals，behavior 指向已有原生目录。links 的每一项引用 composition。input.when.test 引用 predicates。expected.decision 引用 decisions。act 需要按 expected.choice 回查本行唯一候选，操作来自该候选。unknown 没有原生动作映射，禁止静默改成点击或成功。stop 仍需保留穷尽或预算原因。

`sameScope` 用前后 scope 引用验证。`sameSubject` 要求观测对象与目标引用一致。`sameOwner` 比较触发者与候选的 owner。`sameQuery` 检查查询和结果版本。`replaces` 只说明旧节点被换掉，必须另证新对象身份。关系只在证据实际提供时成立。

条件可分为显隐事件、属性、数量、内容、空间、对象关系、时间、执行反馈和异常中断。精确等值共用 equals，作用于不同 field。数量只计算已经确认归属的唯一键。静态 visible 和边沿 appeared 不可互换。

## 读一个对照

打开[训练样本](../../../playground/browser/conditions/train.jsonl)，对比 train-018、train-019 和 train-020。三行同属 T06，候选位置保持不变。触发者归属从 east 换成 west，再变为未知。对应选择应从 y 换成 x，最后不派发。这是检查关系绑定的例子，不代表模型已经学会识别容器。

## 维护

新增语义先查原生目录。已有行为只引用，新增判据先定义可观测证据、未知情况和停止条件。扩充课程时同时增加同源对照、明确拟合边界并更新[样本说明](../../../playground/browser/conditions/README.md)。表或示例变化后从仓库根执行 `node --test tests/browser-condition-contract.test.mjs`。
