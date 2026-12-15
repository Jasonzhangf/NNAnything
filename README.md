# NNAnything

以 filter 为基础节点、用事件传递输入输出、通过节点接续组合 workflow 的框架。画布、配置文件或代码都是可选的编辑方式。应用和训练共用节点/workflow 合同，各自保留 I/O 语义。黑白名单、DOM 拆分、判断与 operation 均由节点组合，不固定进核心。第一个实验方向是网页 DOM 的结构化候选与语义识别。

当前候选 7 节点、采样 3 节点与第一层 DOM 基础种类节点保持已交付。当前增量为第一层基础种类六节点离线训练框架（training.prepare / partition / fit / compare / assess / report @ 0.1.0）、6N6E SESE 训练工作流图与持久配置（绑定 0.1.0）、真实 Handwired 数值图反传与 Adam 优化器、TypeScript 动态源码加载器、公开训练 consumer 及已有 158 条复核样本的拟合试验证据。保存的候选 profile 绝不自动采用；第二层业务卡片组合语义（帖子、作者、评论、广告等）、WebUI、Rust 实现仍为后续规划。验收与交付结果由 parent 维护于 [note.md](note.md)。

新增 Chrome/Chromium 页面标注与采集入口，复用上述第一层分类器。支持类别色框、Focus、点选确认/纠错、未知批量采集和本地 JSON 导出。扩展构建与加载步骤见 [extension/README.md](extension/README.md)，节点与证据边界见 [docs/browser-overlay-m1.md](docs/browser-overlay-m1.md)。采集不会自动训练。

独立 CLI 基础入口为 `nnanything/cli`，从显式工作目录、pwd、纯路径解释和文件属性开始。运行 `npm run demo:cli` 可验证三项公开能力。合同和后续 help 学习范围见 [CLI 基础语义](docs/cli-foundation.md)。基础入口本身不包含搜索或训练；文件系统训练由下方共享命令模型提供。原生 Computer use 仅文档占位。

首个函数表达训练现由独立 `nnanything/cli-training` 提供：`cwd+input→词法绝对路径`。公开合成样本64train/16development/32holdout，真实Handwired动作拟合和新进程回载；运行 `npm run demo:path-training -- --handwired-root /absolute/handwired`。见 [路径训练合同与实测](docs/cli-path-training.md)。该模型不自动采用，也不替换CLI基础入口。

文件系统语义训练由 `nnanything/cli-goal` 提供 `createCliCommandPolicy`、`runCliCommandTraining` 与单一共享 `CliCommandProfile` 合同 `cli.command-policy.v1`。运行入口只接受 typed `file.property` Goal，当前已接 sessionCwd 的 `observed(this_run)`/`equals`、directory.entries 的 `observed(this_run)`、路径词法属性与 `entry.inspect` 属性观测；模型在同一 10×30、300 参数矩阵内选择7个语义执行操作（head）`pwd`、`cd`、`ls`、`path.resolve`、`path.relative`、`path.parts`、`entry.inspect`，以及3个控制 head `unsupported`、`DEFER`、`NOOP`。推理图6N5E与训练图8N8E均为`0.3.0.0000`；显式 session、typed引用和真实执行由 harness 绑定，`NOOP`/`DEFER` 零执行，模型不生成 shell 语法，也不解析输出正文。旧六参数 PWD API、旧 Goal kind、旧 4×4 运行对象和旧命令图已物理退役；旧 4×4 权重只能经显式离线迁移工具按名称扩展。运行 `npm run demo:command-training -- --handwired-root /absolute/handwired` 完成真实拟合、保存和新进程回载；当前候选`35bd5ad9-15dc-409e-9001-bcab24f75398`完成262条训练图真实执行，新进程回载`executed=262`、`failed=0`，保持uncalibrated/not_applied。训练报告保持`fullyVerified=false`，外部独立套件有限通过56/56并保留5项`UNVERIFIED`。合同与结果见[文件系统训练](docs/cli-filesystem-training.md)和[共享训练实测](docs/cli-filesystem-training-results.md)。

独立递归 Goal 模块已实现并完成行为验收。公开入口 `nnanything/recursive-goal` 导出 `runRecursiveGoal` 与合同类型；调用者必须按请求显式提供 adapter、启用技能与评价器、selector、comparators、effects 授权及可选取消信号，没有默认 adapter/profile。外层为 `0.1.0` 3N2E SESE；三个 `NodeDefinition` 的唯一 owner 是 `lib/workflow/recursive-goal/module.ts`，不在 `lib/nodes/` 复制实现。`initialObservation` 只用于新请求并与 continuation 互斥，根 Goal、阈值和绑定不变；子条件必须用真实 State、证据和 effects 反向满足。错误、根事实、control、effects 和 atomic ledger 分别记录。组合选择当前是固定有限规则，不宣称神经模型学会任意高级 Goal；browser/computer operation 尚未接入。完整边界和验收见[独立递归模块合同](docs/recursive-goal-module.md)，Review 与 main 交付回执统一记于 [note.md](note.md)。

## 快速开始（L1 能动切片与离线训练）

基线要求：Node.js >= 20（ESM 模块规范）。测试环境已验证 Node 22（Bun 未经验证）；TypeScript 为已安装的 devDependency。

```bash
# 安装依赖
npm ci

# 首次构建需要本机 ~/.cargo/bin/appsdk-table-engine
cargo install --git https://github.com/Jasonzhangf/routecodex.git --rev ae45194cbfd7a55b6878e9078e9730a4e0630902 --locked appsdk-table-engine

# 编译 TypeScript、固定规则表及原生入口
npm run build

# 类型检查
npm run typecheck

# 运行公开测试
npm test

# 运行基础核心公开 Consumer（非 DOM 事件流与调度）
npm run demo

# 运行浏览器候选公开 Consumer（离线页面观测与 7 节点候选链路）
npm run demo:browser

# 运行基础规则采样公开 Consumer（离线 DOM 记录规则匹配、样本组装与安全持久化）
npm run demo:sampling

# 运行基础种类公开 Consumer（离线合成候选数据与单节点工作流运行）
npm run demo:basic-kinds

# 运行基础种类离线训练公开 Consumer（6 节点工作流、Handwired 拟合与回载复核）
npm run demo:training -- --handwired-root <path-to-handwired>

# 运行共享 CLI 命令训练公开 Consumer（10×30 profile真实拟合、保存与新进程回载）
npm run demo:command-training -- --handwired-root <path-to-handwired>

# 运行递归 Goal cwd 公开 Consumer（显式回载已有候选，不训练、不自动采用）
node playground/recursive-goal/cwd.mjs --profile explicit.json

# 运行递归 Goal 非 CLI 泛化公开 Consumer
node playground/recursive-goal/finite-search.mjs

# 训练浏览器最低单步语义（显式样本、真实Handwired、独立候选）
node playground/browser/single-action/train.mjs --handwired-root <path-to-handwired> --samples <cases.json> --output <artifact-directory>

# 新进程回载，不拟合、不自动采用
node playground/browser/single-action/reload.mjs --profile <candidate.json> --cases <verification.json>

# 单次失败反馈：独立36参数，统一infer/train接口
node playground/browser/feedback/train.mjs --handwired-root <path-to-handwired> --samples <train-dev.json> --output <artifact-directory>
node playground/browser/feedback/infer.mjs --profile <feedback-candidate.json> --input <previous-attempt.json>
```

- 浏览器 Consumer 固定入口为 playground/browser/demo.mjs，负责完整演示保存观测加载、7 节点有限图编译运行及保序候选槽位输出。
- 采样 Consumer 固定入口为 playground/sampling/demo.mjs，负责演示离线语义规则匹配、单任务训练样本组装与安全 JSONL 持久化（见 [playground/sampling/README.md](playground/sampling/README.md)）。
- 基础种类公开 Demo 入口为 npm run demo:basic-kinds，使用标准的 1 节点图与完整合成候选数据离线运行（见 [playground/basic-kinds/README.md](playground/basic-kinds/README.md)）；可选 --input 参数接收已保存的候选 batch。纯属性诊断调用不属于工作流合格分类。
- 离线训练公开 Demo 入口为 npm run demo:training（见 [playground/training/README.md](playground/training/README.md)）。默认使用合成样例数据（故意弱化基础参数以演示拟合）；`--input` 接入真实复核数据时使用真实手写基础权重；必须通过 `--handwired-root` 或 `HANDWIRED_ROOT` 环境变量显式指定 Handwired 源码根目录；输出根默认指向仓库内 `training/` 目录树（每次运行生成唯一 runId 资产）。
- 两个递归 Goal consumer 都从 `nnanything/recursive-goal` 调用产品模块。cwd consumer 只加载 `--profile` 给出的已有命令候选并执行真实 fixture；它不训练、不修改 profile，也不自动采用候选。finite-search consumer 使用纯计算 adapter 验证有限规则、嵌套依赖和分支边界。
- 公开 API 包含主入口 nnanything（事件模型、配置加载与编译执行基座）、浏览器子入口 nnanything/browser（7 个手写 DOM 算子定义、3 个采样算子、基础种类算子 domBasicKindsNode、纯函数 classifyBasicKind、classifyBasicKindBatch、validateBasicKindProfile、默认配置与手写 profile）、以及训练子入口 nnanything/training（6 个训练算子工厂 createTrainingNodeDefinitions、多分类样本与请求校验器、分区/比较/评估/报告辅助函数及 loadTrainingProfiles）。

## 架构职责与已实现算子

浏览器单步展开从 `nnanything/browser-single-action` 调用。控制关系与 CLICK/NOOP/DEFER 两个成员组成一个可训练单元，包含推理环、训练环、样本及50参数profile。目标达成由原生输入后的真实观测判定。合同与本轮结果见 [browser-single-action-training.md](docs/browser-single-action-training.md)；任意自然语言、其他浏览器行为和自动权重升级仍未实现。

- DAGpipe：负责项目图拓扑静态检查与 SESE（单入口单出口）校验。公开图唯一真源集中于 `workflows/`（如 [dom-candidates.graph.json](workflows/dom-candidates.graph.json)、[dom-rule-sampling.graph.json](workflows/dom-rule-sampling.graph.json)、[dom-basic-kinds.graph.json](workflows/dom-basic-kinds.graph.json)、[node-training.graph.json](workflows/node-training.graph.json)）。
- Flowed (v1.15.0)：负责有限事件 DAG 的动态调度与异步扇入执行，保证每个 ARC 单次运行产出确定状态事件，单次运行有穷结束。
- L1 七个候选节点：
  1. dom.observe：读取保存的页面观测，保留必要几何、结构与安全属性，不传播原始 class、账号或正文。
  2. dom.viewport：正面积相交计算视口候选，父容器离屏不误剪可见后代。
  3. dom.focus：按 within 与 region 收缩关注范围，范围失效报 stale_scope，无依据不冒充 owned。
  4. dom.deny：评估黑名单规则，deny 优先于 allow，记录排除原因且不生成训练负标签。
  5. dom.allow：评估白名单规则，未配置不限制，显式空集合拒绝全部。
  6. dom.split：按 DOM 层级展开候选项，显式 nodeRefs 保持保长保序。
  7. dom.candidates：复检展开项规则，输出保序槽位与排除映射，不调用神经网络。
- 基础规则采样三节点：
  8. sample.match：纯三值逻辑语义规则匹配，单项单语义分类，隔离 teacher 与学生特征。
  9. sample.assemble：单任务训练样本组装，按任务映射正负监督并保留原始语义分类。
  10. sample.save：独占排他（wx）持久化 JSONL，受限根目录与防越界安全检查。
- 第一层 DOM 基础种类节点：
  11. dom.basic_kinds：接收候选槽位与可选补充观测，执行两阶段（大类 -> 细类）确定性基础种类判断，输出保序槽位、分数区间、决策路径与审计证据。
- 基础种类离线训练六节点：
  12. training.prepare：准备多分类复核样本与学生观测投影，区分 candidate_qualified 与 properties_offline 范围。
  13. training.partition：按 snapshot/post/asset 来源闭包分组划分训练与评估用途，支持 source_group_holdout。
  14. training.fit：通过 Handwired Circuit evaluate/backprop 真实反传与 Adam 优化器拟合稀疏权重参数，输出候选 profile 与轨迹。
  15. training.compare：在相同样本上调用正式前向分类器逐例比对新旧输出（fixed/regressed/retained/unresolved/unassessed）。
  16. training.assess：评估指标改善、黄金样本退化与证据不足边界。
  17. training.report：独占写入候选权重 profile（*.weight.json）与训练报告（*.result.json），声明 filesystem.write。

边界说明：当前包含手写候选过滤、基础离线规则采样、第一层基础种类算法与六节点离线训练闭环。初始与候选参数保持未校准，不冒称概率；重新拟合使旧校准失效，候选不自动采用。已运行三站跨页评估及用户随后授权的MAP式增量实验，训练与留出分开，结果见下方实验记录。尚无第二层业务语义模型、WebUI、Rust、浏览器动作节点或跨站效果保证。

## 文档导航

### 1. L1 当前运行契约与使用指南
- [L1 浏览器候选切片使用指南](docs/l1-usage.md)
- [L1 能动切片目标与约束](docs/goals/l1-browser-candidates.md)
- [基础规则采样公开 Consumer 说明](playground/sampling/README.md)
- [第一层基础种类公开 Consumer 说明](playground/basic-kinds/README.md)
- [第一层基础种类离线训练公开 Consumer 说明](playground/training/README.md)
- [第一层DOM基础种类数值连线与算法设计](docs/basic-kinds-wiring.md)
- [第一层基础种类离线训练 workflow 设计与验收](docs/training-workflow.md)
- [真实训练、六页评估与MAP式增量实验](docs/training-m1-results.md)
- [通用递归目标算法设计](docs/recursive-goal-design.md)
- [独立递归目标模块、错误与使用合同](docs/recursive-goal-module.md)
- [递归目标 cwd 验证与公开运行入口](docs/recursive-goal-cwd-validation.md)
- [工作流清单与拓扑真源 (workflows/)](workflows/README.md)
- [L1 候选图真源 (7N6E SESE)](workflows/dom-candidates.graph.json)
- [基础采样图真源 (3N2E SESE)](workflows/dom-rule-sampling.graph.json)
- [第一层基础种类图真源 (1N0E SESE)](workflows/dom-basic-kinds.graph.json)
- [基础种类离线训练图真源 (6N6E SESE)](workflows/node-training.graph.json)
- [节点定义与合同清单 (lib/nodes/)](lib/nodes/README.md)
- [训练算子与适配实现目录说明 (lib/training/)](lib/training/README.md)
- [真实权重资产目录说明 (training/weights/)](training/weights/README.md)
- [可复用经验节点合同](docs/node-contract.md)
- [Workflow基础配置](docs/workflow-config.md)
- [优先级分类器、训练对照与规模计时](docs/priority-classifier.md)
- [Viewport、Focus、白黑名单与单标签合同](docs/focus-and-labeling.md)

### 2. 实施计划与工程治理
- [总体设计与分阶段计划](docs/design.md)
- [目录、首批节点与实施计划](docs/implementation-plan.md)
- [推进节奏、治理、交付与审批](docs/project-governance.md)
- [本轮Framework M1范围与验收](docs/framework-m1.md)

### 3. L2+ 长期设计与调研（后续计划，非当前交付）
- [Filter节点与统一Workflow](docs/node-workflows.md)
- [画布、事件输入输出与基础节点](docs/canvas-events.md)
- [现成Workflow框架选型依据](research/workflow-engines.md)
- [结构化分类与查询合同](research/semantic-query-contract.md)
- [成分与关系阶段边界](research/compositional-recognition.md)
- [浏览器双模式与监督回归](research/browser-semantic-modes.md)
- [Handwired 卡片数值连线草案](research/filter-wiring-audit.md)
- [GitHub 项目与训练锚点](research/github-semantic-anchors.md)
- [Gemini 4 整体评估及修订结果](docs/reviews/gemini4-design-review.md)
- [D0增量设计复核原始结果](docs/reviews/gemini4-d0-incremental-review.json)
