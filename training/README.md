# 本地训练数据与权重资产 (training/)

[CLI 与浏览器采样沙箱](../playground/sandbox/README.md)生成本地 `training/samples/dual-sandbox/` 下的批次。基础批次用 `run-*`，扩展对照用 `matrix-*`。按域读取 train、dev、verification 和清单。历史采集的几何回放只进 quarantine。

浏览器条件语义见[研究设计](../docs/browser-conditions/README.md)和[合成样本与导出说明](../playground/browser/conditions/README.md)。本地提案副本位于 `training/samples/browser-conditions/v1/`。公开 verification 不作为独立验收集。

本目录为 NNAnything 本地训练样本数据、评估报告与权重资产的根目录。
遵循数据、报告与权重三分类原则，本目录与 `lib/training/`（源码/契约实现）及 `lib/nodes/trainable/`（节点定义）物理分离。
训练方法、已验证经验和可回放的证据入口见 [STABLE](STABLE/README.md)。每轮训练和复验完成后更新对应经验。

## 1. 三分类架构与唯一 Owner

| 子目录 | 唯一职责 | 资产类型与生命周期 |
| :--- | :--- | :--- |
| [`samples/`](samples/README.md) | 规范训练与评测样本数据 | 本地 JSONL 记录（单任务单标签），由采样流或 teacher 标注流生成 |
| [`results/`](results/README.md) | 拟合、校准、新旧逐例比较报告 | 本地评估与比较 JSON 报告，**仅引用权重 profile**，不重复存储权重 |
| [`weights/`](weights/README.md) | 真实参数与权重 profile **唯一存放处** | 训练产出的结构化参数文件，供运行时通过 `profileId` 显式加载 |

### 分层样本

新分层接口的所有批次共用一个本机根目录 `training/samples/layered/v1/`。首次成功发布创建批次。每个批次只生成有样本的分区。目录示意如下。

```text
training/samples/layered/v1/
  batch-0000000000/
    inventory.json
    browser/L1/train/samples.jsonl
    browser/L2/verification/samples.jsonl
    cli/L3/dev/samples.jsonl
```

| 维度 | 约定 |
|---|---|
| domain | cli、browser、vision 共享一个来源索引范围 |
| layer | L1 基础观测，L2 单项或固定语义，L3 组合目标。可独立使用任一层，无需补齐上层。层号表示语义层次，与网络层数无关 |
| split | train 用于拟合，dev 用于开发，verification 仅限独立评价，regression 仅作已知回归。未审记录留在原始采集目录或 quarantine |
| 来源 | source 为跨域稳定的关联组标识，id 全库唯一，parents 为已登记的直接父样本列表。原始样本填空数组。按来源先分区，再按父先子后写入。跨层派生继承用途 |
| 审核 | review 指向审核证据，只有 train 允许且必须设置 trainingApproved 为 true。verification 还须提供 independentReview。审核人保证来源归组、独立性与证据真实性 |
| 正文 | input 只含决策前可见输入，target 单独存放。领域数据门禁继续负责具体特征、监督与标签泄漏检查 |

从 `nnanything` 导入 `appendSamples(root, rows, lookup)` 和 `readSamples(root, {domain,layer,split}, lookup)`，见[公开读写测试](../tests/layered-samples.test.mjs)。调用者从独立审核源注入两项依据。

- `lookup.published` 按批次和批内顺序提供所有已发布样本的审核元数据，不含 input 和 target。新库从空数组开始。追加成功后调用方按返回批次号登记已审元数据，再开放下一次读写。中途失败或遗漏时，全库拒绝读写，须由审核方核对发布记录后恢复。
- `lookup.sample(id, partition)` 返回指定分区已审核的完整记录，撤销或未审核时返回 undefined。严禁从待验文件生成审核依据。读写前逐项核对全库来源清单，只有目标分区核对正文。空分区显式失败。

写入串行，完整批次一次改名发布，写入冲突后需要重新校验。异常退出遗留的 `.publishing` 需核实写入者和数据后处理。不要另开根目录绕过来源检查。

仅新增批次使用此接口。现存 dual-sandbox 开发提案、公开验证题及旧权重均不自动导入。测试临时数据只验证存取行为，不能充当训练成果或独立验收证据。

## 2. 隔离与安全底线

1. **全量 Git 忽略**：本目录下的所有样本文件、评估结果与权重参数默认受 `.gitignore` 保护，严禁提交到远端 Git 仓库。仅各子目录的 `README.md` 入版本库维护规范。
2. **私有研究数据隔离**：`research/` 下的历史私有页面数据、未脱敏登录态快照与标注细节保留在原位，绝不迁移或复制至本目录，更不得提交入库。
3. **单源原则**：
   - 真实权重 profile 仅存在于 `training/weights/`；
   - `results/` 仅记录评估指标并链接至对应 weight，不留重复副本；
   - `lib/nodes/trainable/` 仅为代码定义，不内嵌权重。
