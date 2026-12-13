# 用真实执行生成本地样本

[场景表](scenes.mjs)定义来源、分区、输入和目标。[生成器](generate.mjs)按来源派生对照，调用仓库 dist 中的真实引擎。保留原 CLI 固定向量库。这里交付的是可复查的监督提案，不直接写训练库或替换权重。

## 维护入口

生成后可通过[盘点与分层审核入口](../../training/README.md#沙箱盘点与外部审核)查看提案的来源、用途、重复记录和失败。独立审核文件由采集流程之外提供。

| 要调整的内容 | 唯一维护位置 | 判断依据 |
|---|---|---|
| 场景来源与分区 | [scenes.mjs](scenes.mjs) | 同源派生例共用分区 |
| 批次用例、变体与记录 ID | [cases.mjs](cases.mjs) | 生成与审核共用同一场景集合 |
| 批次调度、失败归档、清单 | [generate.mjs](generate.mjs) | 先核对全部来源，再执行首例 |
| 单次执行计量 | [measurement.mjs](measurement.mjs) | 只记录原生回执、决策和耗时，沿用场景判定 |
| 子进程环境与超时 | [invoke.mjs](invoke.mjs) | 独立 HOME，显式数据库，保留错误流 |
| CLI 输入及判定 | [cli.mjs](cli.mjs) | 检索范围、声明位置、未找到 |
| 浏览器目标及判定 | [browser.mjs](browser.mjs) | 真实操作回执、满足条件、风控终止 |
| 浏览器生命周期与驱动桥接 | [offline.mjs](offline.mjs)、[driver.mjs](driver.mjs) | 采样器持有 Chrome，驱动只打开指定本地页 |
| 外部采集包 | [replay.mjs](replay.mjs) | 只投影活动上下文的几何 |

浏览器行为分类沿用[课程表](../../docs/browser-conditions/tables/lessons.json)。T09 检查输入回显，T01 检查激活及正文出现，T07 检查卡片归属，T19 检查风控停止。每个编号只说明该场景所覆盖的部分。整体进度见[项目记录](../../note.md)。

## 从仓库根目录运行

使用 Node 22.13+、仓库已构建的 dist/bin/nn-code、nn-browser 和 dist/models 下的配套策略。浏览器需要本机 Google Chrome 与 Playwright。`NN_TEST_PLAYWRIGHT` 填可加载的模块绝对路径，已安装在仓库时可用下面的命令。测试未设置该变量会跳过 Chrome 用例。

```sh
export NN_TEST_PLAYWRIGHT="$(node -p "require.resolve('playwright')")"
mkdir -p training/samples/dual-sandbox
run=$(mktemp -d training/samples/dual-sandbox/run-XXXXXX)
node playground/sandbox/generate.mjs cli "$run/cli"
node playground/sandbox/generate.mjs browser "$run/browser"
node --test tests/sandbox-samples.test.mjs
```

每个输出目录必须全新，父目录须存在。读取 `manifest.json` 的 counts、mismatches 和 failures。退出 0 表示本轮预期都匹配，2 表示存在偏差且保留原例，1 表示执行异常。CLI 和浏览器逐例异常写入 `failures.jsonl`，保留可读取的标准输出、错误流和本地数据库副本，随后继续下一例。无清单或有异常的批次不可消费。所有清单均为 `trainingApproved:false`。

## 单次执行量化

CLI 和浏览器在执行第一例前按已选场景确定计划数和 `evaluation.contract`。当前只支持 `measure_only`。模型不能更改指标、选择评价方式或比较路径。几何回放没有执行任务，不生成此报告。

| manifest.json 字段 | 口径 |
|---|---|
| `evaluation.bySplit` | 分区独立。分母为 planned。pass、mismatch、unknown 三项之和等于 planned。符合预期比例为 pass / planned，不能去掉异常再计算 |
| `evaluation.runs[].outcome` | 复用 matchesExpected。true 为 pass，false 为 mismatch，执行异常或证据无法判断为 unknown |
| `status` | 原生终态。预期内的 not_found 或 PausedHuman 可以通过场景检查，业务成功另看 achieved 或 Achieved |
| `operationCount` | 当前 runId 对应的操作回执条数，包括有回执的失败动作。纯停止无动作回执 |
| `decisionCount` | CLI 计已选候选行，浏览器计决策步骤，包含终止决策。字面搜索没有策略决策。此项不代表神经网络前向调用次数 |
| `elapsedMs` | 单调时钟记录单例沙箱调用时长，包含场景准备与浏览器启动关闭，排除报告写盘。异常时记录到异常发生为止 |

按 id 和 split 查原例。异常时计数和未取得的运行标识保留 null，查看 failures.jsonl。量化信息只存入清单，不写入训练样本。按下面的顺序处理已经生成的批次。scan 读取指定样本根下的所有双沙箱批次，使用同一个本机问题库。

```sh
node -p "JSON.stringify(require('./$run/cli/manifest.json').evaluation.bySplit)"
triage=.agents/skills/nnanything-sample-analysis/scripts/triage.py
python3 "$triage" scan sandbox training/samples
python3 "$triage" events
```

有 runId 的偏差首次登记会产生 ANALYZE_ISSUE。按[样本分析 Skill](../../.agents/skills/nnanything-sample-analysis/SKILL.md)复核原始证据。没有回执的异常留在失败归档中，不伪造样本或事件。重复扫描不会重复登记。

## 扩展同源对照

沿用上面的环境和批次目录。默认运行只取每个来源的基础场景。加上 `--matrix` 后，同一次运行包括基础场景和派生场景。两次产物有重叠，合并时按 ID 去重，保留各次实际回执。

```sh
node playground/sandbox/generate.mjs cli "$run/cli-matrix" --matrix
node playground/sandbox/generate.mjs browser "$run/browser-matrix" --matrix
node --test tests/sandbox-matrix.test.mjs
```

| 对照 | 保持不变 | 改变的参数 | 必须观察到的结果 |
|---|---|---|---|
| CLI 位置 | 语言、符号、查询范围和范围外干扰 | 增加目录层级，同时前置 2 或 5 行 | 命中文件和行号同步变化，缺失目标仍未找到 |
| 输入 T09 | 同一输入框 | 期望值 sun 或 moon42 | 实际回显匹配目标 |
| 展开 T01 与出现 T02 | 从 Show 入口开始 | 正文或带 Available 标记和 Continue 按钮的区域 | T02 点击前帧中标记从未出现到可见，两次点击按序且各一次，最后确认 Finished |
| 归属 T07 | 两张卡片、同名 Open | 东西顺序与目标独立切换 | 必须只点击一次，按动作前帧的按钮键追到正确父卡片 |
| 中止 T19 | 每个浏览器场景 | 加入风控提示 | 第一步暂停，零点击 |

基础 ID 为 `域/来源/变体`，派生 ID 在变体前插入参数键。扩展时只在 [场景表](scenes.mjs) 内定义来源及派生参数。分区由来源继承，禁止给派生例重新分桶。浏览器输出 `witness` 用于从实际回执复核动作，不能作为训练输入。

基础矩阵的 T02 通过原生 details 同时显示标记与按钮，只验证事件顺序。独立触发对照见下节。

## 独立条件触发

使用同一版本的原生引擎和仓库驱动。旧引擎会忽略新增字段并可能提前点击。以下命令只在仓库本地构建，须先按上文准备模型、Chrome 和 Playwright。

```sh
rustc --edition 2021 -O scripts/native/nn_browser.rs -o dist/bin/nn-browser
node playground/sandbox/generate.mjs browser "$run/triggers" --triggers
node playground/sandbox/generate.mjs browser "$run/status" --status
node --test tests/browser-rise.test.mjs tests/browser-status.test.mjs
```

[触发表](triggers.mjs)固定首帧可见且启用的 Continue。采样驱动在取得首帧后通知夹具完成一次加载，保留真实快照，条件判断和派发在原生引擎内完成。所有变体同源，只写 dev.jsonl。检查实际 receipts 的 actuation_status。动作入选后被拒绝不计为点击。

| 变化 | 允许的结果 |
|---|---|
| 同卡 Pending 变为 Ready，点击后出现 Finished | 只点一次，后验达成 |
| 首帧已经就绪（含随后回落的夹具） | EDGE_NOT_OBSERVED，首帧直接结束，不等待或点击 |
| 没变化或仅另一张卡片就绪 | EDGE_NOT_OBSERVED，零点击 |
| 状态缺失或节点替换 | EDGE_UNKNOWN，观测不完整 |
| 按钮被盖住、鼠标移动时状态撤回 | EDGE_TARGET_UNAVAILABLE 或 EDGE_EXPIRED，零点击 |
| 风控出现 | RISK_CONTROL_DETECTED，暂停 |
| 成功文字提前出现 | EDGE_PROOF_PREEXISTING，零点击 |
| 点击后仍缺成功文字 | EDGE_POSTCONDITION_MISSING，不重试 |

精确范围与限制见[条件合同](../../docs/browser-conditions/README.md#单次状态变化的运行范围)。这组数据不进入自动训练。

### 同页切换 IF 与 WHEN

`--status` 在同一来源下生成配对的开发样本，ID 以 `/status` 结尾。检查 ready-if 和 ready-when 的页面正文与目标一致，前者直接点击，后者零派发。对 loading-if 和 loading-when 则应看到前者首帧结束，后者在确认变化后点击。保留按钮禁用、状态歧义、隐藏、其他卡片命中、风控、移入撤回和缺少后验等对照。不要单用最终状态评估，须检查首帧、实际点击回执和后验。

### 节点移除与有界等待

沿用前面的运行环境与输出父目录。新建批次时运行以下命令。

```sh
node playground/sandbox/generate.mjs browser "$run/wait" --wait
node --test tests/browser-wait.test.mjs
```

[场景表](triggers.mjs)将同源样本放在 dev.jsonl，ID 以 `/wait` 结尾。移除正例要同时核对首次可见、前后 binding、removed=true 和动作回执。空 edge 表示缺证。hidden-replacement 用隐藏的多角色状态节点替换原节点，应保留未知。reappeared 在鼠标移入后恢复原节点，候选入选但不允许真的按下。

later 和 short 复用同一页面，首帧后夹具发布 Working，在第一轮等待后验被读取后发布 Ready。只改变 maxWaits，核对 WAIT_VISUAL_SETTLE 次数、最后可见值和实际点击。timeout 保持加载，idle 没有加载来源。unproven 执行一次点击却没有成功后验，剩余等待次数不得转成重试。该组只验证确定性操作合同。

## 分区和证据

故障时先写回执，再按 archivePrefix 复制可读的 SQLite 文件。数据库归档失败另记 `archive-errors.jsonl`，不会覆盖执行错误或终止后续场景。

每域的 `train.jsonl`、`dev.jsonl`、`verification.jsonl` 每行一个场景变体。同源派生例必须留在同一分区。重复生成、换名或仅改文案仍算同源。新增场景时由作者先核对生成模板与来源，程序只校验来源键。公开验证分区只做已知回归。未见验证需要另留从未用于设计、修复或调参的来源。

| 域 | 运行环境 | 预期与证据 |
| --- | --- | --- |
| cli | 每例临时仓、独立 HOME 和 SQLite，范围外放同名干扰，只查询固定源码 | TS、JS、Python 的声明、字面命中和未找到。核对退出码、状态、路径、行号和覆盖缺口。symbols 有模型与声明回执，search 只作检索证据 |
| browser | 每例独立库、权重副本、独立 profile。采样器启动无头 Chrome，通过本机回环接口供驱动连接，超时也由采样器关闭。离线上下文仅放行固定本地页 | 输入回显、展开后前景正文、同名卡片选择。每族加风控对照，只准第一步暂停。保留 steps 候选与选择、receipts 和 elements |

`input` 是复现实例，`expected` 来自场景，`exit/evidence` 来自进程，`matchesExpected` 表示二者是否一致。`status:rule_proposed` 不代表 gold。来源、分区、预期和事后回执不可作为学生输入。临时库运行后清理，回执中的路径和 runId 仅供关联本次记录。这里隔离数据和浏览器上下文，不能用它执行不受信任的程序。浏览器场景代码须经审查。

## 同卡组合条件

沿用上面的 Chrome 环境，输出到新目录。

```sh
node playground/sandbox/generate.mjs browser "$run/logic" --logic
node --test tests/browser-logic.test.mjs
```

[场景表](triggers.mjs)固定另一张卡片的干扰状态。逐行检查 `dev.jsonl` 的 `input.statusCondition.expr`、`witness.observations[].edge.facts`、`witness.clicks` 和 `evidence.stopReason`。缺失或冲突不补假。withdrawn 在鼠标移入后改变值，replaced 保留原值并替换节点，两者均应在按下前拒绝。no-proof 只允许一次点击。risk 必须暂停且零点击。

## 同卡元素属性

沿用上面的独立 Chrome 环境和新批次目录。

```sh
node playground/sandbox/generate.mjs browser "$run/properties" --properties
node --test tests/browser-properties.test.mjs
```

[场景表](triggers.mjs)在另一张卡片保留同名控件。核对 dev.jsonl 中的 input.statusCondition.expr、witness.observations[].edge.facts、witness.clicks 和 evidence.stopReason。已知属性的 value 是布尔值。unknown 和 conflict 不提供 value。enabled 同时观测同一节点的两种属性及另一状态节点。conflict 在 OR 另有真分支时仍须零点击。revoked 和 replaced 覆盖移入后改值与同值换节点。

在 `witness.observations[].requests` 查看真实发送的读取请求，在 `edge.facts` 查看当帧回复。新增属性时在场景表加入成功与拒绝对照，并给公开回归指定预期结果。测试从 `nn-browser table properties` 读取所有绑定，逐行比对真实请求，并检查每个属性都经过 Chrome。缺失算子的协议故障用例单独运行，不进入训练集。

## 同卡关系

```sh
node playground/sandbox/generate.mjs browser "$run/relations" --relations
node --test tests/browser-relations.test.mjs
```

使用上面的离线 Chrome 配置。检查 dev.jsonl 的 witness.observations[].relationRequest、edge.relation、witness.clicks 与 evidence.stopReason。两张卡片有相同的按钮和选项，点击后各自产生独立的完成文字。first、second 只更换锚点，reordered 调换页面顺序。changed-owner 与 new-anchor 在移动后改变归属或节点。legacy 不提供关系，仍要求全局唯一按钮。

## 风控解除

沿用 Chrome 沙箱的环境和独立输出目录。

```sh
node playground/sandbox/generate.mjs browser "$run/recovery" --recovery
node --test tests/browser-risk-recovery.test.mjs
```

T19 对照在合成页面中独立发布变化。automatic 立即恢复，later 延迟恢复，returned 先消失再出现。检查 dev.jsonl 中的 evidence.stopReason、witness.frames 和空 receipts。所有场景保持暂停，不读取挑战图案或操作验证控件。该组验证可见结果，未进行真人验证或真实网站验收。

## 已采集页面的离线回放

```sh
node playground/sandbox/generate.mjs replay "$run/page" "$capture"
```

`capture` 指向本地 `nnanything.browser-capture-bundle.v1`。只读取当前上下文的 clippedRect 数值。空白页重建矩形，按 origin 平移后还原原坐标，允许负位置。最多 4096 个矩形，含原点的合成画布每边最多 8192 CSS px，回读误差上限 0.05 CSS px。canvas 不代表原始视口。

`quarantine.jsonl` 只保存未标注几何，不执行捕获脚本，不复制正文、账户、URL 或页面标识。几何仍留本机。不能据此断言遮挡、语义或交互成功。后续由研究员在本地按原始采集来源归组，复核标签和证据，独立审计后再转训练或留出。原采集与所有派生版本不可跨区。缺少来源关联或标签时继续隔离。
