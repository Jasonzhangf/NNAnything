# 项目工作流清单与拓扑真源 (workflows/)

本目录为 NNAnything 项目所有 DAG 图定义（`*.graph.json`）与持久化配置（`*.workflow.json`）的唯一物理真源目录。
遵循单源单汇（SESE）DAG 原则，每个工作流保持单一入口与单一出口。

## 1. 流程清单与状态

| 工作流图文件 | 对应配置文件 | 拓扑规格 | 状态 | 职责与交付范围 |
| :--- | :--- | :--- | :--- | :--- |
| `code-adaptive-check.graph.json` | 内置通用 TOML + `<repo>/.nncode/checks.toml` | 4 节点 3 边 (4N3E SESE) | `0.1.0` 已实现 | `nn-code check` 配置驱动多步自适应提交前违规巡检：只读 Git 差异范围与未追踪文件解析 → Tree-Sitter `ast-grep` 结构匹配筛除注释/字符串与白名单范围 → `op-diagnose-rank.nnbin` FiLM 微芯片打分驱动 `slice` 作用域、`value-flow` 汇点与 `calls` 调用链自适应复核 → 输出 `nnanything.nn-code.check.v1` 报告并落库收割。 |
| `code-unused-verify.graph.json` | CLI 参数与已安装微芯片目录 | 4 节点 3 边 (4N3E SESE) | `0.1.0` 已实现 | `nn-code unused` 确定性零消费者消融核验：声明锚点唯一化 → `op-symbol-disambig.nnbin` FiLM 候选文件排序与首个消费者 1 步早停证伪（排除自递归调用、同名遮蔽与 `--ignore-tests` 测试域，无法穿透的宏或 `export *` 诚实返回 `RC=2` `gaps[]`）→ `.json`/`.toml`/`.yaml` 结构化配置绑定扫描 → 输出 `nnanything.nn-code.unused.v1` 证明报告。 |
| `code-modular-chip-dispatch.graph.json` | 设计责任图，无独立运行配置 | 5 节点 4 边 (5N4E SESE) | `0.1.0-design` | `nn-code` 双轨分流与按算子隔离 `NNBIN v2` FiLM 微芯片调度：协议边界校验 → 确定性直通或微芯片选路 → `16+64` 算子特征投影与 FiLM 推理 → AST/`git blob sha` 后验核验 → 状态落库与信封输出。合同见 `docs/implementation/nncode-modular-foundry-and-dual-promotion.md` |
| `code-operator-foundry-promotion.graph.json` | 外置工坊晋升责任图 | 6 节点 5 边 (6N5E SESE) | `0.1.0-design` | `/Volumes/Intel/nn-code-foundry` 单算子增量晋升：采集 `git blob sha` 锚定分片 → 算子专属表征实时投影 → Stage-1 均匀多正例对称预训练 → Stage-2 `nn-infer train-entry` 强锚定 FiLM 拟合 → 独立 `dev` 温度校准与五道门禁评测 → 原子签发 `.blessed.nnbin` 或保留 `not_applied`。合同见 `docs/implementation/nncode-modular-foundry-and-dual-promotion.md` |
| `nn-code-repository-table-build.graph.json` | 后台索引责任图 | 3 节点 2 边 (3N2E SESE) | `0.1.0` 试用 | 对账文件输入 → 重抽变动文件及核验受影响关系 → 发布或返回失败回执。后台服务执行一次更新，监听触发下一批。状态迁移来自源码标注表。 |
| `l2-four-head-step.graph.json` | 内部单步责任设计，无运行配置 | 8 节点 7 边 (8N7E SESE) | `0.1.0-design`，未实现 | 绑定Goal/State→对象关系→条件分解→当前评价→选择当前一步→执行观察→后验评价/范围证伪→归还。四语义头复用既有recursive-goal，不新增执行引擎；数值输出、CLI/browser有限验收与后训练准入见docs/l2-four-head-experiment.md |
| `search-input-host-binding.graph.json` | 内部责任设计，无独立运行配置 | 4 节点 3 边 (4N3E SESE) | `0.1.0-design`，未实现 | B-A1 搜索输入宿主判定责任链设计：request→生产观测/投影→可选成员推理及显式结果→binder→统一report出口；拒绝/冲突/none/selected 同一report；可选成员节点在基础模式透传。实施复用现有 `bindSearchInputHostScope` 组合与 binder，不新增 runtime 执行器、无回边；合同见 run 目录 alice-combination-plan-review.md 与 r2-evidence-combination-plan.md |
| `cli-read-composition.graph.json` | 内部责任设计，无独立运行配置 | 7 节点 6 边 (7N6E SESE) | `0.1.0-design`，未实现 | 显式目录内严格名称 regular 项的只读字节组合：绑定→列举→精确匹配→类型/引用核验→范围读→字节谓词与根事实评价→汇总；实施复用recursive-goal与cli-file-property，根目标`file.property.content.bytes`。合同见docs/cli-read-composition.md |
| `cli-entry-search.graph.json` | 内部责任设计，无独立运行配置 | 7 节点 6 边 (7N6E SESE) | `0.2.0-design`，已实现 | 精确名称查找：绑定→当前列举→按深度派发子目录列举→名称候选归并→类型/引用核验→评价目录项匹配与根事实→汇总控制回执；实施复用recursive-goal与cli-file-property，支持`flat|nested`递归与`one|all`基数、`scan.maxDirectoryDepth`范围边界。合同见docs/cli-entry-search-design.md |
| `cli-content-search.graph.json` | 内部责任设计，无独立运行配置 | 9 节点 8 边 (9N8E SESE) | `0.2.0-design`，P2 实现中 | 按范围递归筛出候选并做字节级内容包含判定的只读搜索：绑定搜索范围与文件条件→取得目录直接子项证据→按深度派发子目录列举→按文件条件归并候选并排序→核验候选类型与受信引用→不重叠连续分块读取→收束部分覆盖与历史命中→评价内容包含与根事实→汇总；复用recursive-goal与cli-file-property，list/inspect/read为独立原子分派，根目标`file.property.content.bytes`且谓词为字节级`contains`。P2开放`one/flat`与`all/flat|nested`、depth边界与chunk扫描；公开入口`nnanything/cli-content-search`。合同见docs/cli-programming-search-m1.md |
| `cli-command-search.graph.json` | 内部责任设计，无独立运行配置 | 5 节点 4 边 (5N4E SESE) | `0.2.0-design`，Slice 3 已实现 | SC 正式产品接入：`validate_request` → `evaluate_rdea_state` → `derive_or_close` → `execute_sandbox_command` → `project_domain_result`；`R`/`E`/`D`/`A` 每步真实推理，执行只经 `sandbox.execute` 的 `directory.search.entries|content` 与受控读取；公开入口`nnanything/cli-command-search`，支持单范围 `one|all`、双槽位 `one`，双范围 `all` 显式拒收。合同见docs/cli-filesystem-semantics.md |
| `bounded-goal-planning.graph.json` | 设计责任图，无独立运行配置 | 6 节点 5 边 (6N5E SESE) | `0.2.0-design`，内部责任已接既有controller | 真实起点→有界预测或复用→路线比较→当前一步→真实结果与checkpoint→控制汇总；无六个独立绑定算子。正常复用，分叉先检备选，边界/checkpoint或无适用路时重推；唯一合同docs/bounded-goal-planning.md |
| `recursive-goal.graph.json` | `recursive-goal.workflow.json` | 3 节点 2 边 (3N2E SESE) | `0.2.0.0001` 反馈归因修订，交付沿note.md | `goal.recursive.bind/run/report` 唯一owner为`lib/workflow/recursive-goal/module.ts`；v1行为保留，v2有界规划和action-boundary，失败限制须显式领域归因，不从错误码自动排除。finite/cwd及历史证据沿模块合同，不承诺任意语义已训练 |
| `cli-file-property.graph.json` | `cli-file-property.workflow.json` | 6 节点 5 边 (6N5E SESE) | `0.3.0.0000` 已实现 | 图与六个`NodeDefinition`均为0.3.0.0000；保持绑定→同一策略选择→条件与固定执行→实际属性/副作用观测→满足度评价→统一结果。当前7个语义执行操作、3个控制head、30条wire和10×30矩阵已运行；执行操作含path.resolve/path.relative/path.parts/entry.inspect |
| `cli-filesystem-training.graph.json` | `cli-filesystem-training.workflow.json` | 8 节点 8 边 (8N8E SESE) | `0.3.0.0000` 已实现 | 图与八个`NodeDefinition`均为0.3.0.0000；保持分区→prepare/独立验证支路→fit→save→execute合流→verify→report。10×30已训练并在训练图真实执行262条；历史6×14仅用于显式按名迁移，当前候选35bd5ad9保持uncalibrated/not_applied |
| `project-design.graph.json` | 当前治理标准，无运行配置 | 7 节点 6 边 (7N6E SESE) | `0.2.0-design` | 每个语义及训练设计的四元素闭合、训练反推、固定调用、图纸、独立验收与最小必要性准入。操作方法见 nnanything-design Skill，项目验收入口见 [项目治理](../docs/project-governance.md)。 |
| `model-evolution.graph.json` | 设计态，无运行配置 | 10 节点 10 边 (10N10E SESE) | `0.2.0-design` | 单元升级：必需自动采样、隔离训练/回载、独立配对评价与回归、条件自动采用，回归/冲突保留并移交裁决；唯一合同docs/model-evolution.md |
| `model-conflict-design.graph.json` | 设计态，无运行配置 | 5 节点 4 边 (5N4E SESE) | `0.2.0-design` | 大模型对回归/冲突定位owner并裁决保留、拒绝、补证或修复；必要时修图并输出下一轮方案，不直接改在用权重 |
| `cli-filesystem-curriculum.graph.json` | 设计态，无运行配置 | 7 节点 6 边 (7N6E SESE) | `0.2.0-design` | CWD/pwd→cd→列举→补全目录/路径属性单元→文件属性单元；每项沿统一file.property图和独立训练合同，批次1的路径与inspect单元已由现有共享图实现，其余新增单元尚未实现 |
| `cli-path-training.graph.json` | `cli-path-training.workflow.json` | 4 节点 3 边 (4N3E SESE) | `0.1.0` 已实现 | 路径动作样本准备、真实Handwired拟合、自主完整路径评估与create-new候选/报告保存 |
| `cli-path-resolve.graph.json` | `cli-path-resolve.workflow.json` | 1 节点 0 边 (1N0E SESE) | `0.1.0` 已实现 | 显式profile绑定的词法路径函数，执行与评估共用相同node/rollout合同 |
| `cli-foundation.graph.json` | `cli-foundation.workflow.json` | 1 节点 0 边 (1N0E SESE) | `0.1.0` 已实现 | CLI 独立基础观测：显式 cwd、pwd、纯路径解释及 stat/lstat 属性；不训练、不搜索 |
| `dom-candidates.graph.json` | `dom-candidates.workflow.json` | 7 节点 6 边 (7N6E SESE) | `0.1.0` 已实现 | L1 能动候选切片：读取页面观测并经视口、focus、黑白名单与拆分复检输出有序候选槽位与排除映射 |
| `dom-rule-sampling.graph.json` | `dom-rule-sampling.workflow.json` | 3 节点 2 边 (3N2E SESE) | `0.1.0` 已实现 | 基础规则采样流：显式 semantic rules 确定性分类 DOM 记录、下游按任务映射正负监督并持久化至本地 JSONL |
| `dom-basic-kinds.graph.json` | `dom-basic-kinds.workflow.json` | 1 节点 0 边 (1N0E SESE) | `0.1.0` 已实现 | 第一层 DOM 基础种类判断流：接收保序候选槽位与可选补充观测，经两阶段（大类 -> 细类）区间计算输出基础种类槽位与审计证据 |
| `dom-recognition.graph.json` | 待按需配置 | 10 节点 10 边 (10N10E SESE) | `0.1.0-design` 设计态 | L2 完整卡片语义识别流：候选展开后经白名单特征提取、单标签语义分类并组装回原槽位 |
| `node-training.graph.json` | `node-training.workflow.json` | 6 节点 6 边 (6N6E SESE) | `0.2.0` 已实现；算子与绑定 `0.1.0` | 第一层基础种类离线训练流：复核样本、来源分区、Handwired 拟合、新旧比较、评估与安全保存；未校准候选不自动采用 |
| `operation-episode.graph.json` | `browser-single-action.workflow.json` 为SetExpanded切片绑定；其他待配置 | 7 节点 6 边 (7N6E SESE) | 通用图仍`0.1.0-design` | L3观测→识别→当前选择→人类操作→重观测→验证→报告；本轮只实现单次展开切片，不扩大其他行为 |
| `browser-single-action-training.graph.json` | `browser-single-action-training.workflow.json` | 6 节点 6 边 (6N6E SESE) | `0.1.0.0000`，已实现并真实拟合 | 独立50参数关系/能力profile；准备、family分区、Handwired拟合、比较、评价、保存；候选未采用，沿浏览器单次训练合同 |
| `browser-feedback.graph.json` | `browser-feedback.workflow.json` | 1 节点 0 边 (1N0E SESE) | `0.1.0.0000`，已实现 | 解释上次真实执行及后验；原事实/错误保留，诊断不替代目标验收 |
| `browser-feedback-training.graph.json` | `browser-feedback-training.workflow.json` | 6 节点 6 边 (6N6E SESE) | `0.1.0.0000`，已实现并真实拟合 | 3×12独立反馈参数已完成拟合与回载；F1候选未采用，不改原子50参数或独立F2策略20参数 |
| `browser-receipt.graph.json` | `browser-receipt.workflow.json` | 1 节点 0 边 (1N0E SESE) | `0.1.0.0000`，已实现，候选未采用 | 回执三态知识公开入口：显式候选文件 → browser.receipt.infer → 回执知识；公开入口 `nnanything/browser-receipt`；9参数候选沿用外置run，不重训 |
| `browser-strategy-step.graph.json` | `browser-strategy-step.workflow.json` | 5 节点 4 边 (5N4E SESE) | `0.1.0.0000`，已实现并完成限定原生行为验收 | 当前策略与候选自身反馈→一次原子执行→真实回执；多轮仅由既有递归runner管理 |
| `browser-strategy-training.graph.json` | `browser-strategy-training.workflow.json` | 6 节点 6 边 (6N6E SESE) | `0.1.0.0000`，已实现并真实拟合；候选未采用 | 20参数共享候选竞争，原子/F1固定，当前步监督不训练n与继续；原oracle失败与前提裁决沿F2合同保留 |

> [!NOTE]
> `dom-candidates.graph.json` (7N6E SESE)、`dom-rule-sampling.graph.json` (3N2E SESE)、`dom-basic-kinds.graph.json` (1N0E SESE) 与 `node-training.graph.json` (6N6E SESE) 均已升级为已实现版本，经 `dagpipe graph validate` 与 `inspect` 验证通过。当前 CLI 推理图 `cli-file-property.graph.json` 与训练图 `cli-filesystem-training.graph.json` 也通过同一静态校验；旧 `cli-command-step` 与旧 cli-goal 图已退役。
> 运行时可通过 `compileWorkflow` 配合 `nnanything/browser`、`nnanything/training` 与 `nnanything/cli-goal` 导出的算子节点执行。当前第一层基础种类判断、离线训练框架及 typed `file.property` CLI 推理/训练路径已闭环，第二层业务卡片语义（`dom-recognition.graph.json`）仍保持后续设计态。
> `recursive-goal.graph.json` 与配置均为 `0.1.0`，三个算子由 `nnanything/recursive-goal` 的公开运行时提供。公开递归回归与两个consumer通过；完整验收和交付回执见模块合同及note.md，静态图校验不替代这些运行证据。

训练图、节点端口、内部 wire、数据范围、真实试验证据及验收统一见 [训练 workflow 设计](../docs/training-workflow.md)。公开离线 consumer 见 [playground/training/README.md](../playground/training/README.md)。

## 2. 基础规则采样流设计 (dom-rule-sampling)

### 2.1 业务流程图（遵循 flow-presentation 规范）

```mermaid
flowchart TD
  S([输入原始DOM记录数组 raw_records]):::boundary --> M[按显式规则匹配DOM记录]:::action
  M -->|matched_records| A[组装单任务训练样本]:::action
  A -->|task_samples| W[保存样本到本地目录]:::action
  W -->|save_receipt| Z([返回保存回执与样本统计]):::success

  classDef boundary fill:#E9EEF5,stroke:#64748B,color:#0F172A,stroke-width:1.5px
  classDef action fill:#E8F1FF,stroke:#2563EB,color:#0F172A,stroke-width:1.5px
  classDef decision fill:#FFF4CC,stroke:#D97706,color:#0F172A,stroke-width:1.5px
  classDef data fill:#F1EAFE,stroke:#7C3AED,color:#0F172A,stroke-width:1.5px
  classDef success fill:#E8F7EE,stroke:#16A34A,color:#0F172A,stroke-width:1.5px
  classDef failure fill:#FDECEC,stroke:#DC2626,color:#0F172A,stroke-width:1.5px
  linkStyle default stroke:#475569
```

### 2.2 图与配置一一对应关系

持久配置 `dom-rule-sampling.workflow.json`（v1 格式）与 `dom-rule-sampling.graph.json` 严格一一对应：
1. `graphRef`: 对本地图文件显式相对路径 `"./dom-rule-sampling.graph.json"`；
2. `configs`: 提供局部配置对象（`cardMatchRule`、`cardSampleSpec`、`localSaveSpec`），配置采用合成语义规则与任务监督映射（如 `post.card`、`post.body` 等合成类别，非私有生产规则）；
3. `bindings`: 键名必须与图文件中的中文节点 ID 完全一致：
   - `"按显式规则匹配DOM记录"` 绑定 `cardMatchRule`
   - `"组装单任务训练样本"` 绑定 `cardSampleSpec`
   - `"保存样本到本地目录"` 绑定 `localSaveSpec`

三节点完整 I/O、三值逻辑真值表、白名单清洗、副作用、防越界写入及验收要求唯一维护于 [lib/nodes/README.md](../lib/nodes/README.md)。
公开消费端用法与运行方式见 [playground/sampling/README.md](../playground/sampling/README.md)。

## 3. 第一层 DOM 基础种类流设计 (dom-basic-kinds)

### 3.1 业务流程图（遵循 flow-presentation 与 SESE 规范）

```mermaid
flowchart TD
  S([输入候选槽位与可选补充观测 candidate_slots]):::boundary --> B[判断DOM基础种类]:::action
  B -->|basic_kind_slots| Z([输出基础种类槽位 basic_kind_slots]):::success

  classDef boundary fill:#E9EEF5,stroke:#64748B,color:#0F172A,stroke-width:1.5px
  classDef action fill:#E8F1FF,stroke:#2563EB,color:#0F172A,stroke-width:1.5px
  classDef success fill:#E8F7EE,stroke:#16A34A,color:#0F172A,stroke-width:1.5px
  linkStyle default stroke:#475569
```

### 3.2 图与配置一一对应关系

持久配置 `dom-basic-kinds.workflow.json`（v1 格式）与 `dom-basic-kinds.graph.json` 严格一一对应：
1. `graphRef`: 对本地图文件显式相对路径 `"./dom-basic-kinds.graph.json"`；
2. `configs`: 提供局部配置对象 `basicKinds`（`{ "taskId": "dom.basic-kinds.v1", "minScore": 0.6, "minMargin": 0.15 }`）；
3. `bindings`: 键名必须与图文件中的节点 ID 完全一致：
   - `"判断DOM基础种类"` 绑定 `basicKinds`。

本工作流规格为 1 节点 0 边单入口单出口（1N0E SESE），已完成 SESE 拓扑验证。
输入接收 `candidate_slots`（可选携带 `itemObservations` 补充观测），经两阶段（大类 -> 细类）确定性计算后输出 `basic_kind_slots`。
完整节点合同与端口参数见 [lib/nodes/README.md](../lib/nodes/README.md)，算法设计真源见 [docs/basic-kinds-wiring.md](../docs/basic-kinds-wiring.md)。

## 4. 第一层基础种类离线训练流设计 (node-training)

### 4.1 业务流程图（遵循 flow-presentation 与 SESE 规范）

```mermaid
flowchart TD
  S([输入多分类训练请求 training_request]):::boundary --> P[准备节点输入与期望输出]:::action
  P -->|samples| D[按来源分组并划分用途]:::action
  D -->|partitions 训练集| F[拟合目标节点参数]:::action
  F -->|candidate 候选参数与记录| C[比较新旧节点在相同样本的输出]:::action
  D -->|partitions 验证集与来源簇| C
  C -->|comparison 双轨比对结果| A[评估修复退化与证据不足]:::action
  A -->|assessment 采用评估与证据边界| W[保存候选参数与训练报告]:::action
  W -->|training_result| Z([输出保存回执与指标汇总]):::success

  classDef boundary fill:#E9EEF5,stroke:#64748B,color:#0F172A,stroke-width:1.5px
  classDef action fill:#E8F1FF,stroke:#2563EB,color:#0F172A,stroke-width:1.5px
  classDef success fill:#E8F7EE,stroke:#16A34A,color:#0F172A,stroke-width:1.5px
  linkStyle default stroke:#475569
```

### 4.2 图与配置一一对应关系

持久配置 `node-training.workflow.json`（v1 格式）与 `node-training.graph.json` 严格一一对应：
1. `graphRef`: 对本地图文件显式相对路径 `"./node-training.graph.json"`；
2. `configs`:
   - `prepareSpec`: `{ "taskId": "dom.basic-kinds.v1", "inputScope": "candidate_qualified" }`
   - `partitionSpec`: `{ "mode": "source_group_holdout", "seed": 20261017, "evalFraction": 0.3 }`
   - `targetSpec`: `{ "taskId": "dom.basic-kinds.v1", "minScore": 0.6, "minMargin": 0.15, "objective": { "targetScore": 0.8, "rivalCeiling": 0.4, "otherGap": 0.05 }, "fit": { "epochs": 25, "learningRate": 0.01, "anchorLambda": 0.01 } }`
   - `assessSpec`: `{ "forbidGoldRegression": true }`
   - `reportSpec`: `{ "weightsDirectory": "training/weights/dom-basic-kinds", "resultsDirectory": "training/results/dom-basic-kinds" }`
3. `bindings`:
   - `"准备节点输入与期望输出"` 绑定 `prepareSpec`
   - `"按来源分组并划分用途"` 绑定 `partitionSpec`
   - `"拟合目标节点参数"` 绑定 `targetSpec`，显式引用 `profileId: "dom-basic-kinds-handwritten-v1"`
   - `"比较新旧节点在相同样本的输出"` 绑定 `targetSpec`，显式引用相同 `profileId: "dom-basic-kinds-handwritten-v1"`
   - `"评估修复退化与证据不足"` 绑定 `assessSpec`
   - `"保存候选参数与训练报告"` 绑定 `reportSpec`

本工作流规格为 6 节点 6 边单入口单出口（6N6E SESE），已完成 SESE 拓扑与算子定义（0.1.0）验证。
完整节点合同与端口参数见 [lib/nodes/README.md](../lib/nodes/README.md)，算法设计、Handwired 反传、优化器与试验证据见 [docs/training-workflow.md](../docs/training-workflow.md)。
公开 Consumer 使用说明见 [playground/training/README.md](../playground/training/README.md)。

## 实时网页标注与采集

`browser-search.workflow.json`为普通text输入搜索原子步的持久绑定，复用`operation-episode.graph.json`闭合7N6E，operator版本仍为`0.1.0-design`，不修改既有设计图版本。领域运行实现由`lib/nodes/browser-search.ts`提供；多步条件由既有recursive-goal 3N2E控制，纯评价不触发观察。公开入口`nnanything/browser-search`及consumer见[搜索说明](../playground/browser/search/README.md)。设计版本图的可执行领域切片不代表该图所有浏览器行为均已实现。

`browser-input.workflow.json`是B2单次文本输入的独立持久绑定，同样引用`operation-episode.graph.json`（7N6E），不新建拓扑。领域运行实现由`lib/nodes/browser-input.ts`提供，公开入口`nnanything/browser-input`，新进程consumer见[输入说明](../playground/browser/input/README.md)。它只做显式绑定普通`input type=text`的一次写入与真实读回，不含搜索的提交、结果集合或组合语义；真实浏览器52例验收状态以项目`note.md`为准，静态绑定不替代行为证据。

`browser-visual-overlay.graph.json` 是 4N3E 实际绑定图：`browser.observe_live` → `browser.qualify_live` → `browser.classify_live` → `overlay.present`。`browser-capture.graph.json` 为 1N0E 的 `browser.capture`。版本均为 0.1.0，使用同一 compiler/runner 与 Flowed 浏览器构建。滚动、页面变化和 Focus 变更触发新运行，不添加回边。图在构建时明确传入，Document、profile、Focus、present/download 与采集会话由 consumer 注入。

节点合同见 [lib/nodes/README.md](../lib/nodes/README.md)，Chrome 入口见 [extension/README.md](../extension/README.md)。采集包可提取为现有训练请求；采集流程本身不训练、不采用候选权重。
