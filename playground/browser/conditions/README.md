# 浏览器条件学习样本 v1

本目录保存可提交、可复制的合成输入与单步监督提案。没有私人页面数据。所有行的 status 固定为 `rule_proposed`，尚未经过人工金标复核。课程定义在[独立表目录](../../../docs/browser-conditions/tables/README.md)，实验范围见[训练方案](../../../docs/browser-conditions/training.md)。

| 文件 | 行数 | 声明来源 | 用途 |
|---|---:|---:|---|
| [train.jsonl](train.jsonl) | 73 | 20 | T01–T20 每课至少两种不同选择，含无操作对照 |
| [dev.jsonl](dev.jsonl) | 8 | 4 | 日历、地图、图书分页和权限提示 |
| [verification.jsonl](verification.jsonl) | 10 | 4 | 嵌套附件、折叠区、实时筛选与访问限制的公开回归示例 |

声明来源名称互斥，只能证明样例的分组标签没有交叉。所有公开样本均属于已知资料。真正未见的独立来源另行采集和保留。禁止根据本表计算发布精度。

## 字段和证据

一行对应一个决策时刻。UTF-8 JSONL，每行是一个完整 JSON 对象。每行的局部对象代号仅用于绑定，不能充当模型输入标识。

| 字段 | 解释 |
|---|---|
| id / source / lesson / split / status | 案例编号、来源族、课程号、分区与监督状态。全部留在审计侧 |
| input.goal | behavior 引用原生目录。subject 是目标逻辑引用，effect 是期望效果。value、query、sameOwner 只在该目标需要时出现 |
| input.when | ref 是被观察对象。test 引用谓词表，field 和 value 给出属性和精确条件。目标值比较用于 Ensure 时，成立意味着不再写入 |
| input.previous | 上一次可用于本题的观测。null 表示无基线。不能将无基线解释为事件前不存在 |
| input.now | 当前实际可得的合成事实。scope 表示可比范围，visible 为前景可见，owner 为来源对象的已证实归属。items 按对象分别保留事实，不提前计算正确目标 |
| input.candidates | 每项含局部 key、原生 op、目标引用 target、归属 owner、局部物理可用性 allowed、引用是否新鲜 fresh。key 在本行唯一。物理可用不代表授权，访问边界和全局门禁优先 |
| expected | 单一决策标签 decision、选中的本行 key 或 null、监督理由 reason。训练输入绝不读取这一段 |

now 中 consumed 表示同一事件已有派发，receipt 为此前已知回执。anchor 是可观察的变化来源，remaining 为示例剩余预算单位。rev 是观测版本，query 是观测到的查询引用，submitted 指此前提交的引用或提交状态。seen 仅含本次范围已验证的唯一键，keys 表示当前可见键。新键尚未入账。barrier 是访问限制，false 表示已排除，null 表示相关区域未知。

这是最小局部投影。未列出的属性不参与该例的判断，不代表真实环境默认安全或为 false。显式 null 是本题所需证据缺测。实际运行必须由适配器重新取得授权、可见性、文档版本、范围和安全条件。示例不提供网页坐标、真实执行凭证、未来帧或人类授权，不能直接派发。候选为空只说明该例无待排序的交互项。

### 可复算的合成前提

边沿例中 scope 是固定文档版本与完整监视区域的联合引用，when.ref 指向该范围内同一逻辑来源。两帧按行内前后顺序采样。仅在本组合成边沿样例中，visible=false 且未标注覆盖异常表示在该范围完整确认缺席，true 表示实际前景暴露。coverage=occluded、lost 或 visible=null 一律缺测。scope 不同不可比较。不得将此合成约定套到真实视口的布尔返回。pendingEvent 是上一帧尚未派发的事件键，invalidatedEvent 引用因回落撤销的同一事件。

开关目标显式给出 mode。Ensure 一次满足即结束。Maintain 的 tick 是已观察的逻辑时刻，endTick 是周期终点，remaining 只表示操作预算。访问检查若携带 goal.root，按根目标的 query 和 value 核对已验证 seen，再按安全优先级决定是否允许继续。没有 root 时只检查局部访问条件。

## 读法

- train-018 与 train-019 分别选择同名按钮 y、x。train-020 缺归属而保持 unknown。train-021 有两个同归属按钮，仍不能任取其一。
- train-023 与 train-024 只改变两个对象的库存事实，要求选择对应容器下的按钮。train-025 两个来源都符合，故未决。
- train-061 至 train-064 覆盖目标未出现、未启用、条件回落、派发结果不明。train-065 与 train-026 的实际状态相同，期望值相反。train-067 和 train-068 保持目标归属，反转候选顺序。
- train-069 相对 train-018 只改变前帧遮挡证据。train-054 和 train-070 的数量均已满足，只有访问限制不同。train-071 与 train-072 都有未完成任务和可用候选，分别要求暂停和选择。train-073 在周期终点前预算耗尽。
- T08 用已经符合、需要改变和缺测三个状态检验开关。T19 把访问限制与目标已满足放在同一帧，检查强制暂停。
- act 只监督下一候选。done 由输入中已有的后验支持。真实训练需要补齐前后帧引用和操作回执，不能把 act 自动转换成 done。

## 校验和本地准备

在仓库根运行以下命令。最后一步仅向不存在的新目录复制本版样本，不覆盖其他采集资料。

```sh
set -e
node --test tests/browser-condition-contract.test.mjs
out=training/samples/browser-conditions/v1
mkdir -p "$(dirname "$out")"
mkdir "$out"
cp playground/browser/conditions/*.jsonl "$out/"
printf '%s\n' '# 本地条件学习提案 v1' '' '参见[字段、分区与使用说明](../../../../playground/browser/conditions/README.md)。仅作合成提案，不可直接拟合。' > "$out/README.md"
```

本地目录只保存分区副本。若已存在，先逐文件比对，无需重复导出。规范样例保持在当前目录。正式采集、审核标签和权重不得覆盖这些提案。

测试检查课程引用、表间关联、同源名称隔离、重复输入、正反对照、候选合法性、归属、边沿、免重复及部分控制条件。它不运行浏览器或训练器，不能证明语义充分性、独立泛化或模型效果。
