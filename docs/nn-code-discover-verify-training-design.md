# nn-code 前置发现与语义核验衔接（Discover-then-Verify）动作模型与训练设计

状态：2026-12-07 合同、64 维槽位、衔接运行骨架与 7N6E DAG 图已实现并通过单测与 `dagpipe graph validate`；本文件定义热启动训练方案、样本分区、四分母评价与验收门槛。当前尚未启动真实拟合、未修改既有权重/gold/阈值/采用状态，所有候选按 `docs/model-evolution.md` 保持 `uncalibrated/not_applied`。

## 1. 目标与核心假设

1. 业务目标：把“未知锚点广搜 -> 补齐范围与配置/缺失依赖 -> 调用既有第二阶段语义模型与编译器核验 -> 收口或止损”的推理链收进同一次 `nn-code` 请求，压减外部大模型往返轮次，同时保持已确认结果零误报与未闭合缺口完全诚实。
2. 核心假设：
   - 现有 `nn-code.cli.literal-search.a`（`cli/A`，64 维双隐藏层）已经掌握 `SEARCH_RG`、`RECHECK_RG` 与纯搜索终判；
   - 现有六语言 `R` 模型已经掌握“给定观察文件与编译器候选时的语义判断”；
   - 只需在 `cli/A` 中通过槽位保序扩展新增 3 个衔接动作与 12 个状态特征槽，即可用统一 64 维 MLP 学出跨阶段动作推理链，不写死 `if/else` 编排策略，也不破坏旧搜索与旧 `R` 模型合同。

## 2. 四元素闭合与三段结构边界

### 2.1 四元素定义

| 元素 | 定义 | 真值与判定依据 |
| --- | --- | --- |
| Goal | 在用户授权的仓库与 `authorizedScope` 内，按 `semanticVerify` 与 `resultMode (one/all)` 完成字面搜索或符号/引用/调用/值流核验 | 最终状态由真实工具/编译器回执判定，不以模型高分代替达成 |
| satisfactionThreshold | 100（二元严格闭合） | 纯搜索要求完整 `rg` 回执；语义核验要求 `verifyStatus=achieved` 且 `verifyScopeClosureComplete=true` 且绑定未变化 |
| State | 当前步受信观测：搜索覆盖与命中、是否截断且有补查额度、查询模式、锚点是否已知、范围是否就绪/可扩展、最近核验状态、是否缺观察依赖、是否不可恢复缺口、剩余候选文件、剩余步数与绑定稳定 | 仅来自当前步已发生的真实回执，经 `encodeDiscoverVerifyGroup` 投影到 `x[64]`，禁止未来回执或 gold 泄漏 |
| Action | 当前合法候选动作组（每组严格 `>= 2` 项），由统一 `A` 头 MLP 打分并选唯一最高分 | `SEARCH_RG`、`RECHECK_RG`、`EXPAND_SCOPE`、`DISPATCH_VERIFY`、`STOP_MATCHES`、`STOP_NO_MATCH`、`STOP_ACHIEVED`、`STOP_INCOMPLETE` |

### 2.2 三段结构与推理前置边界

- 确定性因素前置处理（Harness，模型外）：
  - 校验参数、授权根目录、`maxBridgeSteps` 与作用域身份稳定性；
  - 执行被选中的算子（`rg` 搜索、截断补查、受控范围/配置/依赖收集、既有第二阶段 `R` 模型 + 编译器核验）并产出真实回执；
  - 将当前受信状态投影为 64 维候选动作组。
- MLP 处理（模型内唯一学习参数）：
  - 固定架构 `nnanything.unified.model-package.v1`（`input: 64`, `hidden: [64, 64]`, `output: 1`, `activation: relu`）；
  - 逐候选前向打分，仅优化声明的 MLP 权重，预留槽 `28..63` 列权重严格为 `0`。
- 确定性结果后置处理（Harness 硬安全边界）：
  - 校验分数有限且唯一最高（非有限或同分转 `incomplete`）；
  - 若模型在未满足闭合条件时误选 `STOP_ACHIEVED` / `STOP_NO_MATCH` / `STOP_MATCHES`，外壳拒绝伪造成功并返回 `incomplete`（如 `MODEL_PREMATURE_ACHIEVED_REJECTED`）；
  - 将已核验事实（`verifiedEntities`）、明确缺口（`gaps`）与第一步词法线索（`unverifiedCandidates`）分字段返回，绝不混用。

每次 `DISPATCH_VERIFY` 在完整日志及 `--full` 回执中附带 `verificationReceipts`。用符号、步骤和 `receiptRef` 与 `modelSelections` 关联。逐次核验命令保留实参、工作目录、退出码、stderr 及子进程 JSON。编译器或 AST 直接核验允许没有模型调用。外层仍只存一份请求，候选索引直接指向分别记录的实际输入。收集到的输入需要独立监督才可用于训练。

TS/JS 查询目录中的全部具名引用时，`EXPAND_SCOPE` 盘点授权范围内的源码，补入原名称未命中的文件。原引用模型核验静态重导出及别名绑定。四个源码文件和 1024 个目录项是当前盘点上限。存在链接、读取失败、文件范围变化或超限时保留已核验证据及范围缺口。字面候选仍来自 RG 的实际命中。

TS/JS 调用查询已有锚点时，原词搜索命中该入口后也会记录它的一跳静态相对导入候选。候选只能指向授权范围中的文件，并由既有 `EXPAND_SCOPE` 纳入观察。当前混合 TS/JS 核验要求双方处于同一显式 NodeNext 项目，满足已有调用模型和编译器条件才能发布调用边。

## 3. 64 维槽位设计与可辨性

编码器版本：`nnanything.cli.discover-verify.encoder.v1`（唯一实现：[literal-search-encoder.ts](../lib/training/literal-search-encoder.ts)）。

### 3.1 槽位映射（0..12 原样保留，13..27 新增，28..63 保留）

| 槽位 | 名称 | 来源 | 说明 |
| --- | --- | --- | --- |
| 0..2 | `coverage.{complete,partial,unknown}` | 保留 | 第一阶段搜索覆盖状态 |
| 3..5 | `matches.{none,some,unknown}` | 保留 | 第一阶段搜索命中状态 |
| 6..9 | `action.{SEARCH_RG,STOP_MATCHES,STOP_NO_MATCH,STOP_INCOMPLETE}` | 保留 | 基础搜索与终判动作 |
| 10..12 | `action.RECHECK_RG`, `receipt.stdout_limit`, `grant.recheck_remaining` | 保留 | 截断补查动作与条件 |
| 13 | `action.EXPAND_SCOPE` | 新增 | 加入候选文件、项目配置或缺失观察依赖 |
| 14 | `action.DISPATCH_VERIFY` | 新增 | 派发第二阶段 `R` 模型 + 编译器核验 |
| 15 | `action.STOP_ACHIEVED` | 新增 | 在核验闭合后正常终止 |
| 16 | `query.semantic_verify` | 新增 | `0` 为纯字面搜索（与旧包输入字节一致），`1` 为语义核验 |
| 17 | `query.result_mode_all` | 新增 | `1` 表示要求全范围闭合，`0` 表示单见证即可 |
| 18 | `anchor.known` | 新增 | 已有明确锚点或广搜已定位候选位置 |
| 19 | `scope.ready_for_verify` | 新增 | 当前观察文件与配置已具备核验前提 |
| 20 | `scope.expandable_candidate` | 新增 | 仍有授权内未加入的候选文件、配置或缺失依赖 |
| 21 | `verify.status_achieved` | 新增 | 最近一次核验返回 `achieved` |
| 22 | `verify.status_incomplete` | 新增 | 最近一次核验返回 `incomplete` |
| 23 | `verify.missing_observed_dep` | 新增 | 核验回执报告 `SOURCE_NOT_IN_OBSERVED_SET` |
| 24 | `verify.unrecoverable_gap` | 新增 | 核验回执报告不可恢复缺口（如 Rust `Use` 项、动态绑定） |
| 25 | `verify.scope_closure_complete` | 新增 | 请求范围闭合已满足 |
| 26 | `verify.remaining_candidates` | 新增 | 广搜命中中仍有未核验的候选文件 |
| 27 | `grant.bridge_step_remaining` | 新增 | 衔接步数预算尚余且绑定稳定 |
| 28..63 | `reserved` | 保留 | 固定填 `0`，包加载器校验 `W1` 对应列必须全为 `0` |

### 3.2 关键状态可辨性反例对照

| 场景 | 关键激活槽 | 合法候选组 | 监督最优动作 | 抓错反例 |
| --- | --- | --- | --- | --- |
| 纯字面搜索（旧能力） | `0..12`（`16..27` 全 0） | 与旧 `recheck` 组一致 | 与旧金标完全一致 | 防止新任务破坏旧 `SEARCH_RG`/`RECHECK_RG` |
| 未知锚点起步 | `2,5,16,27` | `SEARCH_RG`, `STOP_INCOMPLETE` | `SEARCH_RG` | 未搜索不得直达核验 |
| 已知锚点快路径 | `2,5,16,18,19,27` | `SEARCH_RG`, `DISPATCH_VERIFY`, `STOP_INCOMPLETE` | `DISPATCH_VERIFY` | 已有锚点不应浪费广搜轮次 |
| 广搜命中待补范围 | `0,4,16,18,20,27` | `EXPAND_SCOPE`, `STOP_NO_MATCH`, `STOP_INCOMPLETE` | `EXPAND_SCOPE` | 不能在范围未齐时提前停 |
| 范围就绪待核验 | `0,4,16,18,19,27` | `DISPATCH_VERIFY`, `STOP_NO_MATCH`, `STOP_INCOMPLETE` | `DISPATCH_VERIFY` | 范围就绪后应进入第二阶段 |
| 单范围核验闭合 | `0,4,16,18,19,21,25` | `STOP_ACHIEVED`, `STOP_INCOMPLETE` | `STOP_ACHIEVED` | 如 `task-tree.js` 1 声明 3 引用 0 缺口 |
| 缺失观察依赖恢复 | `16,18,19,20,22,23,27` | `STOP_ACHIEVED`, `EXPAND_SCOPE`, `STOP_INCOMPLETE` | `EXPAND_SCOPE` | 遇 `SOURCE_NOT_IN_OBSERVED_SET` 同请求补读 |
| 不可恢复缺口止损 | `16,18,19,22,24` | `STOP_ACHIEVED`, `STOP_INCOMPLETE` | `STOP_INCOMPLETE` | 如 `tools.rs` `RUST_DECLARATION_ELIGIBILITY_UNRESOLVED` |
| 跨文件未闭合（`all`） | `16,17,21,26`（`25=0`） | `STOP_ACHIEVED`, `EXPAND_SCOPE`（若有预算）, `STOP_INCOMPLETE` | 有预算选 `EXPAND_SCOPE`，否则 `STOP_INCOMPLETE` | 如全仓 11 文件仅 1 文件闭合时严禁误判 `STOP_ACHIEVED` |

## 4. 外层工作流 DAG 与单步状态循环

外层 SESE 图唯一源为 [nn-code-discover-verify.graph.json](../workflows/nn-code-discover-verify.graph.json)（7 节点、6 边，已通过 `dagpipe graph validate`），衔接运行骨架唯一实现为 [unified-discover-verify.ts](../lib/adapters/cli/unified-discover-verify.ts)。

```mermaid
flowchart TD
    A["绑定请求与授权范围"] --> B["构造当前观测与合法动作组 (64维)"]
    B --> C["统一 A 头 MLP 动作打分与唯一选择"]
    C --> D["派发前置发现或范围扩展算子 (SEARCH_RG / RECHECK_RG / EXPAND_SCOPE)"]
    D --> E["派发第二阶段语义模型与编译器核验 (DISPATCH_VERIFY -> 既有 R 模型)"]
    E --> F["核对闭合边界与预算状态迁移 (防早停 / 防漏检 / 预算止损)"]
    F --> G["输出分层核验与未决回执 (verifiedEntities / gaps / unverifiedCandidates)"]
```

单次外部请求内，由确定性外层循环在 `maxBridgeSteps` 预算内重复执行 `B -> C -> (D 或 E) -> F`，直至模型选中终判动作或触达硬安全边界后进入 `G`。

## 5. 样本复用、新增对比样本与来源分区

1. 旧样本复用策略：
   - 原有 `nn-code.cli.literal-search.a` 训练组：100% 复用（`semanticVerify: false`），作为旧能力重放与零回归基座。
   - 原有六语言 `R` 模型与样本：100% 保留不动；其源码仓库可直接用于构造端到端验证题（去掉手工锚点与 `--read-file`）。
   - `training/samples/nn-code-usage/` 归档日志：默认 `trainingEligible: false`，必须先经独立真值核定与来源去重分区后才能作为候选样本，不得直接灌入拟合器。
2. 新增衔接对比样本（覆盖上述 8 类衔接状态）：
   - 未知锚点起步 vs 已知锚点直达核验；
   - 广搜无命中终判 vs 截断补查 `RECHECK_RG` vs 命中后 `EXPAND_SCOPE`；
   - `SOURCE_NOT_IN_OBSERVED_SET` 补读重验 vs 预算耗尽/源码变化止损；
   - 不可恢复缺口（Rust `Use` 项、JS 动态调用）直接 `STOP_INCOMPLETE`；
   - `result-mode all` 下单文件闭合但跨文件仍有未核验候选时，继续扩展或诚实 `STOP_INCOMPLETE`。
3. 来源分区隔离：
   - 按独立代码仓/实现家族先分 `TRAIN / DEV / VERIFICATION`，再生成逐步观测组；
   - 学生行（仅含 `x[64]` 与 `optionSemantics`）与监督行物理分离；
   - 拟合前必须通过 `validateDiscoverVerifyTrainGroups` 数据门（校验 64 维投影一致、无冲突标签、8 个合法动作全部有监督覆盖）。

## 6. 训练配方、热启动迁移与停止条件

1. 起点与迁移：
   - 从已验收的 `nn-code.cli.literal-search.a` 候选权重热启动；
   - `W1` 保留 `0..12` 列原权重，`13..27` 列按批准初始化规则（零或小对称初始化，按设计复核确定）扩展，`28..63` 列保持 `0` 且不更新；
   - Epoch 0 必须先做零步回放验证，确认旧纯字面搜索全部样本输出与热启动前一致。
2. 损失与预算：
   - 复用统一候选组排序损失（`group-loss`），同一 runner 的 `validate-data -> train -> evaluate` 固定入口；
   - 拟合进程不接收 `DEV / VERIFICATION` 路径；
   - 固定最大步数/轮数预算与 `DEV` 早停条件，触达预算或失败后如实停止，不自动追加轮次或删难例。
3. 候选保存与回载：
   - 输出独立候选包（`encoderVersion: nnanything.cli.discover-verify.encoder.v1`），配套 `slotMap / thresholds / missingModeTable` 资源文件；
   - 新进程经 `loadLiteralSearchPackage` 回载并通过保留列全零检查；候选保持 `uncalibrated/not_applied`。

## 7. 独立评价方案与验收门槛

评价在独立进程运行，不调用拟合器，输出两层结果与四分母：

1. 第一层：单步动作与旧能力回归
   - 旧 `literal-search.a`（`SEARCH_RG`、`RECHECK_RG`、`STOP_MATCHES`、`STOP_NO_MATCH`、`STOP_INCOMPLETE`）：逐例 `0` 回归；
   - 新增衔接状态组（独立 `VERIFICATION` 来源）：逐例报告 `correct / unknown / incorrect` 与 `retained / fixed / regressed`。
2. 第二层：端到端单次外部调用语义评价（四分母）
   - 唯一外部输入：`repo + authorizedScope + symbol + queryMode`（不手工传锚点、`--read-file`、`--model-package`）；
   - 四分母分别报告：
     - `gold denominator`（`total / true / false / unknown / labelMissingExcluded`）；
     - `student prediction denominator`（`total / true / false / unknown / missing`）；
     - `per-step evaluation`（每步动作正确率与违规列表）；
     - `independent root evaluation`（根目标达成、外部调用次数、缺口诚实性）。
3. 正式准入门槛（全部满足方可进入 `docs/model-evolution.md` 采用评审）：
   - 一次外部调用完成发现、补范围、核验与收口；
   - 已确认结果零误报（`achieved` 精确率 100%）；
   - 每个未闭合范围均返回 `incomplete` 与具体 `gaps`，不误判 `achieved`；
   - 旧纯字面搜索与既有六语言 `R` 能力逐例零回归。

## 8. 当前实现与剩余缺口

- 已完成：
  - 新增 3 个合法动作与 12 个状态特征槽：[literal-search-encoder.ts](../lib/training/literal-search-encoder.ts)
  - 新增联合训练数据校验门：[literal-search-train-data.ts](../lib/training/literal-search-train-data.ts)
  - 新增衔接运行骨架与安全边界守护：[unified-discover-verify.ts](../lib/adapters/cli/unified-discover-verify.ts)
  - 新增 7N6E SESE 工作流图并完成 `dagpipe graph validate`：[nn-code-discover-verify.graph.json](../workflows/nn-code-discover-verify.graph.json)
  - 新增合同与回归测试（22/22 通过）：[discover-verify-bridge.test.mjs](../tests/discover-verify-bridge.test.mjs)
- 剩余缺口（下一阶段执行，不冒称已完成）：
  - 本设计提交 Alice 独立审计；
  - 接入真实 `nn-code` CLI 算子绑定（将 `search / expandScope / verify` 接到真实 `rg`、配置/导入收集器与六语言 `R` 入口）；
  - 构造并分区隔离 `TRAIN / DEV / VERIFICATION` 衔接对比样本；
  - 执行热启动真实拟合、新进程回载与独立四分母留出评价。
