# STABLE 训练方法与经验

本页维护 NNAnything 已验证可复用的训练方法、失效方式和恢复动作。每次完成取证、拟合、回载或独立压测，就把新增经验写入本页对应条目。记录触发条件、实际动作、结论适用范围和可回放的运行回执。任务过程和原始样本、模型、日志继续由各自的运行目录维护。表中的相对证据路径以[独立验证目录](#继续写入-stable)为根。

语义合同见[设计](../../docs/design.md)，训练 I/O 见[训练工作流](../../docs/training-workflow.md)，候选状态与采用见[模型演进](../../docs/model-evolution.md)，工程操作见[训练 Skill](../../.agents/skills/nnanything-training/SKILL.md)。

## nn-code 的训练流程

1. 从用户实际使用的结构化请求和公开 CLI 开始。明确动作、目标、满足条件、覆盖分母和停止原因。保留源码位置、真正读过的范围和棘手的反例。多跳用一次 CLI 测出每步如何依赖上一阶段的实际回执。
2. 明确模型负责哪一个选择。AST、编译器和 rg 提供观测、执行和独立核验。模型接收当前可见特征及合法候选，再选择读取、提交关系、核验或停止。验证器只核对已提交的假设。选择错误、无据和冲突进入未决，保留原始模型选择。
3. 先做零优化实测。用公开入口取得候选顺序、64 维输入、缺测原因、实际模型分数、动作和后验。构造相同或近似表面语法但不同真值的配对。向量碰撞时定位缺失的观测或合同，收束受影响范围。只有能区分监督才进入拟合。
4. 按来源谱系先分 TRAIN、DEV 和独立压力。来自同一生成模板的文件、标识符、字面值和语言变体归同一来源族。独立预期来自可重现的源码语义、实际 Node 执行、独立 compiler 或直接 rg。已经看到的反例可以转为后续训练或已知回归，并标记其来源变化。
5. 后训练用已经合格的保存包作初始化，按固定配方复放旧监督和新监督。保留旧输入、候选序、缺测、标签、阈值和资源。运行真实数据门后确认零优化回执，然后执行已审定的训练入口。保存候选和 checkpoint，保留初始化和实际优化证据。
6. 重新开进程回载候选和 checkpoint。逐组复算原始分数、胜者、当前状态、动作后验、验证结果和用户可见输出。跑缺包、错包、选错和模型分数变化对照，界定模型对结果的实际控制。只使用隔离的诊断候选验证因果。
7. 由独立 GCM worker 在隔离环境通过公开 nn-code 运行固定黑盒。文本逐条与直接 rg 对照，绑定和调用用独立的编译器和实际范围核验，值流用独立运行结果或具名语义见证。已确认结果逐项正确。漏检、未决、未访问和覆盖耗尽独立计数，留出分母不能靠全部未决过关。
8. 把可复用结论更新到本页。将退出码、实际命令、模型包、逐例原始回执和恢复条件链接到对应条目。候选、拟合、回载、独立验收和采用分别记录。TS/JS 四向验收完整通过后，用这套流程推进其它语言。

## 已验证的训练与工程经验

| 现象 | 可复用处理方式 | 证据位置 |
| --- | --- | --- |
| 源码读点后的声明也能使整个文件产生语法早期错误 | 在形成属性评分输入前，对同一保留源码做完整的只读语法核验。TS 先由固定编译器消去类型，再用 Node 检查 JavaScript。用真实 CLI 对照直属提升声明、内嵌块冲突及合法 sibling 块。验证评分后源发生变化时，保留分数和核验轨迹，撤销发布边。 | `value/property-origin-contrast/model-stage-design/whole-source-syntax-typed-fixed.jsonl`、`value/property-origin-contrast/model-stage-design/model-controls.jsonl` |
| 简单搜索的结果正确，但截断或 rg 报错后误断言无匹配 | 使用真的 rg，保存原始退出码、诊断及解析记录。完整扫描与部分匹配分开。将真正截断后的实际回执作为新状态，只有明确追加额度且模型选择补查时再次执行。保留 Git 与非 Git 忽略规则、二进制、Unicode、长行及流不完整对照。 | `search/recheck-contrast-zero-step/`、`search/current-integrated-gcm/` |
| 精确位置能查到，目录同名却无法由一次请求读、验、停 | 具名任务分别监督读取、按同一份收据批量核验、见证结束和范围穷尽。保留有两个合法动作的反例。在同一观测状态下，`one` 可先核验，`all` 继续读。旧位置输入逐组回放，语义结果用新进程的保存模型验证。 | `relations/symbol-named-warmstart/` |
| 按符号命中后误报当前范围完整 | 见证存在与范围穷尽各有真实依据。即使无匹配，也要完成实际读、相应语言语法校验和最终范围验证。多文件不仅重读，还在所有重读与枚举完成后核对每个文件版本。这样可发现重读后一份文件时，较早文件又被改变。保留受影响的旧回执，同时撤销最终确认。 | `relations/symbol-named-package-zero-step/v2-revision-fitted-author.jsonl`、`relations/fitted-symbol-revision-final/` |
| 匹配拼写与真正引用混淆，或同一名字有局部遮蔽 | 把原始 token、Unicode code-point 列、编译器 UTF-16 偏移、完整声明和名字范围绑定到同一读收据。保留竞争声明。模型选择一项，核验器只证明它。对象简写有实际值引用，静态键、字符串与写目标各按实际角色处理。独立 token census 核对遗漏。 | `relations/local-reference-fix-final/` |
| 看起来每次都能得到真实声明，但无法证明模型控制了结果 | 在同一候选组保留模型分数和输掉的候选。使用独立诊断包改变原分数顺序，确认实际提交跟着改变。核验拒绝错误绑定后，报告仍未决。诊断参数和回执保持在隔离试验里。 | `relations/named-reference-r2-review-fix-author.jsonl` |
| 调用点有多个同起点 AST 调用，或环回入口时漏扫兄弟 | 用完整 AST 调用表达式核对精确起点。共享起点留歧义。第零层只处理指定调用点，后续环回复用原模型决策回执并形成新层见证，重新处理该层完整函数体。变动源码、配置或身份绑定时不扩边。 | `relations/calls-position-final/` |
| JS 与 TS 表示相同，但原模型训练不足或动态效果可能修改绑定 | 先用旧权重验证新输入是否保留旧向量及分数，确认新样本来自真正 JS 源和独立 Node。后训练用旧 TS 义务加 JS 新监督。源读之后用语言和实际运行语义约束误确认。 | `value/js-origin-warmstart/`、`value/js-origin-trained-gcm/` |
| 表面写读顺序相同，期间发生隐式执行 | 保留实际词法与执行域。getter、强制转换、计算属性、短路、类作用域、资源注册和退出是不同事实。同一字符偏移可有不同求值顺序，注册发生在资源自身的绑定写入之前、初始化表达式的赋值之后。保持之前已经证实的边，后续不确定边留证。 | `value/value-forward-effects-gcm-retry/`、`value/disposal-shadow-resource-author.jsonl` |
| 新关系的旧权重将所有实参—形参候选判真 | 先记录错误 owner、错误 ordinal 的真实分数和独立拒绝。保留原始 ordinal 和 owner 观测，不把两者计算成正确答案输给模型。先证明原到读位置、真实调用和最后一个参数假设连续同源，再拟合新关系。后训练前用 Node 对照重复形参、mapped arguments、参数写、捕获、循环头及两包互换。 | `value/local-parameter-zero-step/author-r3.jsonl`、`value/local-parameter-zero-step/edge-controls-loop-final.jsonl` |
| 源族数量看起来多，实际只是同一模板换参数 | 同模板归同源族。旧作者探针做已知回归。独立压力样本使用不同源码结构、实际调用方式和不同来源族，先记录真值及范围，再运行已保存的候选。 | `value/local-parameter-zero-step/warmstart-r2/` |
| 损失下降、训练完成和包成功回载，仍可能没有学会新的正例 | 实参—形参的首轮后训练保留全部旧位置值流判定，但新关系从旧权重的全选真变成全选假。逐标签看原始分数和胜者，保留这轮真实失败，不启动独立留出。后续调表示时分别表达实参与形参的原始位置、owner 观测与动作，保留错误序号和错误 owner 的竞争，不加入组合答案。 | `value/local-parameter-zero-step/warmstart-r2/postfit.jsonl`、`value/local-parameter-zero-step/warmstart-r2/candidate/run-report.json` |
| 新编码的零步包会改选，旧任务仍要求完全复现 | 在同一初始张量上逐项比较旧候选的顺序、64 个值、缺测、原始分数与胜者。新关系分开记录错误 owner、错误 ordinal 和两者同时不同。把真实模型选错后撤回错误候选并保留正确局部前缀写成验收。零步结果用于判断新表示是否可测，拟合之后重新核对所有旧义务。 | `value/local-parameter-r3-zero/legacy-parity.jsonl`、`value/local-parameter-r3-zero/probe-verified.jsonl` |
| 公开推理已使用新版本，但训练脚本仍引用旧编码 | 数据门前逐项对齐实际 CLI 包、训练配置、旧样本迁移、新样本的 encoder 和 warmstart 源包。数据门 READY 只证明它收到的配置，不能证明实际拟合的是这轮要训练的编码。保留原运行，用另一个候选目录重做真实收集和零优化校验。 | `value/local-parameter-r3-zero/warmstart/validate/run-report.json`、`value/local-parameter-r3-zero/warmstart-v3/validate/run-report.json` |
| 两条重导出路径可以共享声明端点 | 在同一组保留两条完整路径及未决动作。核验模型选择的每段文件、模块解析、原始 token、跨度和类型角色。模块无法解析时以缺测记录，已观察到的竞争路径不合才填 0。用隔离诊断包分别选择真实路径和同端点错路径，再用冻结包验证模型可保留未决。诊断结果仅用于验证模型控制与核验边界。 | `relations/reexport-r3-zero/final-probe.jsonl` |
| 报告引用已穷尽之前，候选预算、动态语境或文件版本可能发生变化 | 在达到真实候选上限时停止评分，记录被跳过的出现位置数量和首个停止点。动态作用域和未准入模块保留覆盖缺口。先完成全部重读，再核对较早文件是否在后续重读期间发生变化。保留旧评分和证明回执，取消有影响的最终确认。用明确的 type-only hop 和引用角色进行核验，即使源码关闭了编译器诊断。 | `relations/reexport-r3-zero/final-probe.jsonl` |
| 已读下游不等于已读上游，一项存在见证与完整覆盖需要不同条件 | 上游缺页要从每个实际观察到的导入和重导出草稿进入覆盖判断。即使根声明集合为空，也保留该缺口。部分文件读取失败时，`one` 可发布其余已读源形成且已确认新鲜的具体引用，`all` 继续保持未决。核验器用同一保留正文验证假设，最终的新鲜度由请求通过原字节授权执行。加入文件在首读后增长的黑盒，检查核验途中没有无界重读。 | `relations/reexport-r3-zero/review/result.txt`、`relations/reexport-r3-zero/fixed-probe.jsonl` |
| 原始模型正确选路，独立入口仍可能在核验或覆盖阶段失败 | 对照同一次 CLI 的候选分数、核验诊断和未核语言位置。多目录配置须复用已实际观测的祖先配置缺席，并在路径出现时失效。文件是否存在用同一套目录项语义检查，加入最终复读期间新增悬空符号链接的对照。区分对象简写中的词法值引用与后续点访问的字段名，按不同语法角色记排除回执。固定权重复测前后差异，已暴露的独立用例转为已知回归。 | `relations/reexport-r3-zero/training-observations/independent-pressure/gcm/pressure.jsonl`、`relations/reexport-r3-zero/training-observations/known-pressure-after-fix.jsonl`、`relations/reexport-r3-zero/training-observations/metadata-symlink.jsonl` |
| 确认被调用函数之后，返回值仍可能由不同执行结果决定 | 真实 Node 对照分开记录同步返回、参数转发、提前退出、finally 覆盖、抛错、Promise 及无显式返回。运行时回执保留值的类型，避免 JSON 把 `undefined` 和 `null` 压成同一真值。若不同返回点给出同值，保留确切站点见证。调用关系可给出已确认的函数身份，返回值仍需逐段模型选择、核验和覆盖。 | `value/return-origin-contrast/typed-result.jsonl`、`value/return-origin-contrast/design-review/review/result.txt` |
| 同名字段未必是同一个值流站点 | 入口按完整点访问和源码跨度区分基对象、字段名和同名词法变量。用实际保留源码记录 receiver 的声明、对象字面量分配位置、字段身份、写点先后和可见效果。先用冻结包对比同名不同对象及同对象多次写的特征碰撞，再分别表达 receiver 和 key 的身份与区间观察。独立运行检查改写、对象重绑定、别名、getter、计算键和逃逸。用字段前有非 BMP 字符的用例核对 CLI 列与编译器偏移。通过显式 evidence-only CLI 暴露这些事实，训练完成后再验收属性来源。 | `value/property-origin-contrast/public-observation-fixed.jsonl`、`value/property-origin-contrast/public-controls-freshness.jsonl`、`value/property-origin-contrast/zero-step-scores.jsonl` |
| 语法可见的写不一定属于已覆盖的区间 | 逐条记录写发生时已经读取到的 receiver 绑定。保留读后的写、对象初始化内部的写和不支持的计算写、更新写及删除。嵌套块的 receiver 未核实前保留绑定未知，避免关联到外层同名对象。遇到资源声明、可选访问和未证实的自有字段时保持未决。源码复读失败与读到不同版本给出不同原因。原生入口和参数解析都要验证显式证据模式。 | `value/property-origin-contrast/review-findings-nested.jsonl`、`value/property-origin-contrast/public-controls-freshness.jsonl` |
| 后续写的 receiver 计数与 key 计数相同，实际可能写向不同的字段 | 在两门语言中配对后续两次写。两次分别匹配 receiver 和 key，与其中一次同时匹配两项，可以给出相同的分项计数和相反的 Node 结果。保留同一个实际写点上的两项身份观测，重新检查全部竞争向量。用写点事实做输入，最终覆盖与来源仍由模型选择和独立核验决定。 | `value/property-origin-contrast/paired-marginals-score.jsonl`、`value/property-origin-contrast/paired-joint-score.jsonl` |
| 冻结模型错判写点，核验器仍能避免错误边发布 | 分开保留候选级模型胜者、核验拒绝和公开结果。属性候选从实际 CLI 取向量，原模型的 74 个判断里有 30 个误判，逐项留在分母。对同值写点增加独立站点见证。后训练前用数据门核对新旧组与初始化张量，回载后复算全部新旧胜者，再以公开 CLI 的写入跨度和 Node 实际值验收。 | `value/property-origin-contrast/model-stage-design/actual-model-train-receipts.jsonl`、`value/property-origin-contrast/model-stage-design/fit-review/review/result.txt`、`value/property-origin-contrast/model-stage-design/cold-reload.jsonl` |
| 拟合候选通过已知用例，仍需验证真实入口用了什么包以及选择能否改变结果 | 对独立压力回执核对包的实际路径和版本。用单独的数值实现从保存张量复算原始分数，冻结起点与拟合包在同一向量上比较胜者。独立数据继续留出。固定源码和输入，用隔离诊断包改变选择。全假、未决或同分不产生边。全真只保留经核验的局部边，根查询未决。源码变化撤销边，缺包或错包在推理前明确拒绝。 | `value/property-origin-contrast/model-stage-design/independent-pressure/forward-audit.jsonl`、`value/property-origin-contrast/model-stage-design/fitted-model-controls.jsonl` |
| 独立消费者退出成功时，部分 CLI 请求可以按约定未决 | 支持用例逐条核对唯一写入跨度、实际模型分数、核验、源回执和 Node 实际值。输入超出范围时要求明确未决原因和空边。将消费者退出码和各 CLI 请求退出码都保留，正例与未决对照分别计入预先约定的分母。 | `value/property-origin-contrast/model-stage-design/independent-pressure/gcm/consumer.jsonl`、`value/property-origin-contrast/model-stage-design/independent-pressure/gcm/consumer.exit` |
| 同一函数中的早期初始化与实际 return operand 可以落到完全相同的学习输入 | 在同一个 return 站点下比较真实 operand 和同 owner 的较早 scalar。只把「字面量或标识符」压成一位，无法表达两个位置的差别。用 TypeScript 的类型谓词或 SyntaxKind 数值提取角色。枚举名称反查可能返回 `FirstLiteralToken` 这类别名，造成假的可辨性。在冻结模型上分别表达两个实际位置后，复查原反例是否可分，再决定是否拟合。 | `value/return-origin-contrast/zero-step-collision-v3.jsonl`、`value/return-origin-contrast/zero-step-with-positions.jsonl` |
| 函数返回到了一个变量，后续改写也使用同一绑定 | 单独保留接收调用结果的确切写点和较晚写点。原 reaching-def 模型在实际调用确认和作用域观测满足后仍须选择来源。调用效果回执只解除对应调用位置和执行域的限制，原观察仍携带该调用。两个写点属于同一绑定时，用各自位置构成独立候选。较近写通过模型选择与核验后，根查询沿该写继续。 | `value/return-origin-contrast/typed-effect-receipt-controls.jsonl`、`value/return-origin-contrast/receiver-contrast.jsonl` |
| 已确认调用目标，调用方声明仍可能超出可证明的执行范围 | 使用同一源码的真实调用回执和 Node 真值对照。分别检查普通 const、let 后续覆盖、const 赋值失败以及 var。调用入口已拒绝 const 赋值的情形，组合器沿用该回执。组合器只准入约定的普通 const/let，并保留 var 的已确认调用及该阶段未决。 | `value/return-origin-contrast/caller-execution-red.jsonl`、`value/return-origin-contrast/caller-execution-fixed.jsonl`、`value/return-origin-contrast/production-boundary-after-caller-check.jsonl` |
| 两段返回关系都需要单独证明模型选择生效 | 固定同一源码快照、候选向量和 AST 核验，比较已拟合起点、隔离诊断打分、未知、同分及缺模型。正确假设只有在模型选中并经核验后才能留下边。错误 operand 或接收点被核验否决后，回执保留该选择及停止原因。将离线证据按实际范围保存，下一阶段再核对真实公开入口。 | `value/return-origin-contrast/scorer-causality.jsonl` |
| 更近的写在语法上存在，运行可能在到达它之前中断 | 独立核对从调用到根读取的正常完成条件。实跑 const 改写、初始化前写入、调用抛错和合法 let 覆盖。对未执行到的读取保留模型分数与停止原因。合法覆盖从较新写结束，真实调用核验沿用原回执。 | `value/return-origin-contrast/composition-implementation-review/review/result.txt`、`value/return-origin-contrast/composed-abrupt-fixed.jsonl` |
| 公开流程在较早阶段正确停止，后续评分器仍缺负例 | 先在真实 CLI 证明旧调用被更近同绑定写覆盖，公开查询停在一跳。用该回执和同一源码在隔离零优化 scorer 记录正反接收点各三项输入。以独立运行和扰动见证给后写标假。运行行为维持原阶段顺序，原模型、诊断数据、TRAIN 和独立验证各自留有证据。 | `value/return-origin-contrast/return-fit-review/review/result.txt`、`value/return-origin-contrast/return-training-author/isolated-overwrite-receivers.jsonl` |
| 公开已知请求正确，冷回载发现原始候选判断仍有错 | 公开流程会在覆盖写结束，因此还要逐组重放后续关系的已知竞争。首个真实拟合包正确回放旧组和公开请求，仍把同一调用的两个后续写判成返回接收点。保留候选与正反分数，独立压力继续留出。用原始 AST 写入角色和位置变化诊断缺口，并在独立审定后再形成下一轮。 | `value/return-origin-contrast/return-training-author/cold-reloaded-groups.jsonl`、`value/return-origin-contrast/return-training-author/reloaded-public.jsonl` |
| 同一槽在新关系中增加了源码事实 | 用显式的包与 encoder 身份选择对应投影。使用相同父张量确认其它关系的向量、缺测及原始分数一致。通过真实公开入口核对实际加载的投影，再用已观察写点分别核对新槽。旧身份配新 encoder、反向配对和错误 route 均应明确失败。 | `value/return-origin-contrast/return-training-author/receiver-role-parity.json`、`value/return-origin-contrast/return-training-author/receiver-role-v2-transport-parity.jsonl`、`value/return-origin-contrast/return-training-author/receiver-role-package-pairing.json` |
| 独立脚本把两个同值、同文本的返回点当成同一个 | 保留初次失败和原始 CLI 输出。把期望跨度绑定到确切的目标函数，分别改变它与竞争函数的返回式，用 Node 检查哪个改变了根结果。保持模型与查询一致，再用独立执行者复验更正的 oracle。 | `value/return-origin-contrast/return-independent-pressure/gcm/consumer.jsonl`、`value/return-origin-contrast/return-independent-pressure/oracle-recheck/gcm/consumer.jsonl` |
| 最后一轮读取发现源文件或配置变化 | 用真实变化对照检查公共结果是否撤销边。将读取、调用确认、完成回执、关系判断及其证据依赖标记为过期，并保留历史分数用于复盘。通过新进程分别保存正常三段执行、各阶段单独的错选/未知/同分和缺包回执。用旧入口的同模型回执比较向量、分数、动作及结果。 | `value/return-origin-contrast/public-model-controls.jsonl`、`value/return-origin-contrast/public-old-entry-parity.jsonl` |
| worker 启动成功与固定压测真实完成是两个结果 | 给已在 GCM profile 中执行的 worker 指定一次固定公开命令。以实际 cli、oracle、消费者和 worker 的退出回执为准。保持首轮超时或重复执行的记录，另用独占目录取得可验收结果。 | `value/local-parameter-r3-zero/warmstart-v3/gcm/worker-exit.json`、`value/local-parameter-r3-zero/warmstart-v3/isolated-pressure/gcm/worker-exit.json` |
| 布尔开关移动后，相同的符号请求走了不同的 CLI 路径 | 将等价参数顺序作为同一份真实原生 CLI 的对照。分别用已保存候选和缺包条件检查，以退出码、实际模型调用和确证跨度判断等价。TS/JS 的 `--include-references` 曾误吞后续参数，导致请求在到达模型前失效。 | [修复前](/Volumes/extension/playground/nnanything-runs/tsjs-evidence-first-20261201/tsjs-final-replay-20261204/native-switch-order-red.jsonl) · [修复后](/Volumes/extension/playground/nnanything-runs/tsjs-evidence-first-20261201/tsjs-final-replay-20261204/native-switch-order-fixed.jsonl) · [缺包回归](/Volumes/extension/playground/nnanything-runs/tsjs-evidence-first-20261201/tsjs-final-replay-20261204/native-switch-regression-fixed.log) |
| 文本模型的动作合同只依赖请求与 rg 执行回执，迁移语言时可以复用已拟合包 | 换用目标语言文件，并加真实标准库范围。独立逐条比较原始 rg JSON 记录、退出码和忽略规则。用受限 stdout 对照模型选择再次读取和停止未决。Python 文本搜索复用已保存的通用候选，通过 Git/非 Git、Unicode、长行、装载失败和两种预算边界。 | [固定消费者退出](/Volumes/extension/playground/nnanything-runs/tsjs-evidence-first-20261201/python-model-query-20261204/python-search-pressure/gcm/consumer.exit) · [独立实测](/Volumes/extension/playground/nnanything-runs/tsjs-evidence-first-20261201/python-model-query-20261204/python-search-pressure/gcm/consumer.jsonl) |

## Python 迁移中已验证的观测方法

| 现象 | 可复用处理方式 | 证据 |
| --- | --- | --- |
| 同一拼写在多个模块和嵌套域出现，读点还可能位于局部写入之前 | 对同一份源码分别建立 AST 提案、CPython `symtable` 词法角色和实际运行见证。对照参数遮蔽、早读、分支写和普通模块引用。一次早读可以词法上属于本地，运行时仍会抛出 `UnboundLocalError`。多个写可以共享一个词法身份。值流监督须另有执行和路径证据。 | [CPython 对照](/Volumes/extension/playground/nnanything-runs/tsjs-evidence-first-20261201/python-model-query-20261204/observation-lexical-contrasts-fixed.jsonl) |
| `global`、`nonlocal` 和模式捕获使语法域不能直接支持绑定提案 | 在同名竞争处把语法风险带到实际观测出口。保留锚点、已读源码和未决原因。用 CPython 角色核对风险，再用真实 CLI 复现相关名字和普通名字的差别。 | [原独立审查](/Volumes/extension/playground/nnanything-runs/tsjs-evidence-first-20261201/python-model-query-20261204/observation-review/review/result.txt) · [修复后测试](/Volumes/extension/playground/nnanything-runs/tsjs-evidence-first-20261201/python-model-query-20261204/observation-fix-tests.log) |
| 静态导入已看见模块文件，精确导入身份还需要声明证据 | 保留原始模块 token 的半开跨度、源码拼写及 Python 规范化名称。对实际已读目标形成声明提案，同时引用本地别名和目标声明的读取回执。使用同名异模块、目标未读及 Unicode 控制。CPython 可能将 `K` 规范化为 `K`，非 BMP 字符也会让 UTF-8 字节、Unicode 字符和 UTF-16 列不同。把这些事实留给随后真实模型选择和核验。 | [原始 CLI 回执](/Volumes/extension/playground/nnanything-runs/tsjs-evidence-first-20261201/python-model-query-20261204/observation-native-receipts-fixed.jsonl) · [Unicode 回归](/Volumes/extension/playground/nnanything-runs/tsjs-evidence-first-20261201/python-model-query-20261204/observation-fix-tests.log) |
| 共享动作编码迁移后，多份待核验文件可能产生完全相同的评分输入，或让提前退出评分压过合法工作 | 用冻结父包复算真实中间状态和合法动作分数。当前名称编码只区分动作类别及请求状态。同类动作绑定一份可核验的明确工作，模型继续选择读取、核验或停止。空清单核验能增加覆盖，只有已核验的具体声明增加见证。用多个待核验文件与空清单分别测动作冲突和维持见证。Python 的冻结包回放证明三份实际已读文件可逐份核验，零命中 census 保留覆盖。 | [独立分数复算及动作冲突](/Volumes/extension/playground/nnanything-runs/tsjs-evidence-first-20261201/python-model-query-20261204/scoring-r2-review/review/result.txt) · [冻结包原生回放](/Volumes/extension/playground/nnanything-runs/tsjs-evidence-first-20261201/python-model-query-20261204/frozen-scoring-current.jsonl) |
| 跨行导入的坐标正确，回执里的源码拼写仍可能被换行归一化 | 从同一份已授权源码得到两种视图。解析与分词按 Python 行边界处理。回执用 token 端点截取保留原始行尾的文本。对 LF、CRLF、CR 分别断言规范化模块名、字节列、字符列和原始 spelling。 | [独立复现](/Volumes/extension/playground/nnanything-runs/tsjs-evidence-first-20261201/python-model-query-20261204/observation-finding-recheck/review/result.txt) · [修复前 CLI](/Volumes/extension/playground/nnanything-runs/tsjs-evidence-first-20261201/python-model-query-20261204/observation-line-endings-red.jsonl) · [修复后 CLI](/Volumes/extension/playground/nnanything-runs/tsjs-evidence-first-20261201/python-model-query-20261204/observation-line-endings-fixed.jsonl) |

| 初次迁移跨语言包时，旧无包入口仍可能返回成功，或同一输入能改走旧代码 | 在真实可执行入口先复现无包、旧包和错资源。隔离保存冻结张量，逐元素与合格父包对照。再次开进程复算同一向量。用独立诊断包选择错误同名候选，核验必须保留该选择并拒绝确定结果。缺包、跨域两方向和错阈值在评分前拒绝。 | [旧入口证据](/Volumes/extension/playground/nnanything-runs/tsjs-evidence-first-20261201/python-model-query-20261204/scoring-entry-red.json) · [张量迁移](/Volumes/extension/playground/nnanything-runs/tsjs-evidence-first-20261201/python-model-query-20261204/frozen-package/transfer.json) · [模型与核验对照](/Volumes/extension/playground/nnanything-runs/tsjs-evidence-first-20261201/python-model-query-20261204/frozen-scoring-current.jsonl) |
| 范围内存在未支持的绑定形态，或支撑空结果的文件后来变化 | 用名称相关的 AST 绑定位点和独立 census 反证 absence。Python 泛型类型参数可实际存在，即使早期观察器没提出候选。另对照同 inode 改字节和异 inode 同字节。零命中文件变动同样撤回应答的范围完整性，保留最初的分数与核验。 | [原错误 absence](/Volumes/extension/playground/nnanything-runs/tsjs-evidence-first-20261201/python-model-query-20261204/generic-name-red.json) · [泛型复验](/Volumes/extension/playground/nnanything-runs/tsjs-evidence-first-20261201/python-model-query-20261204/frozen-scoring-current.jsonl) · [真实变动回执](/Volumes/extension/playground/nnanything-runs/tsjs-evidence-first-20261201/python-model-query-20261204/python-scoring-freshness.jsonl) |
| 用同一个词法块标签处理整段声明，会漏掉实际锚点或确认不在训练范围内的绑定 | 按 AST 字段决定观测属性。用同步默认值、异步默认值、annotation、class decorator、class base 和普通非 Name token 成对复放。未支持的 Name 仍保留实际 token 和所属块，由模型评分选择未决。一个已知可读取的修饰器写入仍能通过独立 census。 | [独立发现](/Volumes/extension/playground/nnanything-runs/tsjs-evidence-first-20261201/python-model-query-20261204/scoring-implementation-review/review/result.txt) · [前置复现](/Volumes/extension/playground/nnanything-runs/tsjs-evidence-first-20261201/python-model-query-20261204/lexical-region-red.jsonl) · [修复后的真实 CLI](/Volumes/extension/playground/nnanything-runs/tsjs-evidence-first-20261201/python-model-query-20261204/lexical-region-final.jsonl) |
| 冻结模型的输出经核验都安全，确认覆盖仍会被错误排序拉低 | 查看被核验否决的真实模型选择，并按参数、局部导入、局部函数与局部 class 分别比较同名模块候选。Python 冻结包在这些情形选错，旧模块正例仍正确。保留原始 raw score、正确跨度及 CPython 角色。用来源隔离的后训练评估选择是否改进，同时回放旧能力。 | [冻结包和 CPython 对照](/Volumes/extension/playground/nnanything-runs/tsjs-evidence-first-20261201/python-model-query-20261204/frozen-developer-contrasts.jsonl) |
| `validate-data` 通过时，需要证明实际后训练也使用了相同的来源和入模约束 | 比较原始监督和运输后的继承行，复算优化前每个候选组。分别在验数和实际 warmstart 入口提供错 padding 与无声明的缺测。warmstart 使用可加载的正确初始化包，检查首因来自数据门、优化计数为零且产物未创建。坏初始化的报错另留原回执。 | [迁移对照](/Volumes/extension/playground/nnanything-runs/tsjs-evidence-first-20261201/python-model-query-20261204/posttraining-corpus/migration.json) · [优化前分数](/Volumes/extension/playground/nnanything-runs/tsjs-evidence-first-20261201/python-model-query-20261204/posttraining-corpus/epoch-zero-scores.jsonl) · [两条入口的负对照](/Volumes/extension/playground/nnanything-runs/tsjs-evidence-first-20261201/python-model-query-20261204/posttraining-corpus/data-gate-controls.jsonl) |
| 每个候选组都有合法金标，合在一起仍可能要求模型对同一对向量作相反排序 | 在优化前用真实入模向量和唯一金标建立严格排序有向图。查跨组循环，保留每条边的来源；组内等向量检查仍需要。Python 一条确定写与多写、模块引用与 free 引用分别形成实际循环。先用已有源码观测投影新事实，再验证原反例能否表达；本轮未优化。 | [严格排序原始冲突与投影对照](/Volumes/extension/playground/nnanything-runs/tsjs-evidence-first-20261201/python-model-query-20261204/posttraining-corpus/pairwise-ranking-check.json) · [表示修订草案](/Volumes/extension/playground/nnanything-runs/tsjs-evidence-first-20261201/python-model-query-20261204/scoring-r4-context.md) |

本节回执来自已见开发样本。Python 已完成观测阶段独立复核。冻结包的真实评分、冷回载和开发因果对照已有记录。有限拟合及四向独立压力仍沿各自的验收回执推进。

## 已完成的本地训练实例

| 能力 | 保存和回载的实例 | 运行目的 |
| --- | --- | --- |
| 字面搜索与补查 | `search/recheck-contrast-zero-step/first-warmstart/` | 在真实输出后验上做停止或补查选择，并以直接 rg 核对。 |
| 精确名称声明 | `relations/symbol-named-warmstart/candidate/` | 继承位置查询权重，以相同固定引擎拟合具名读取、核验和停止，保持旧位置竞争的实际赢家。 |
| TS/JS 局部值流 | `value/js-origin-warmstart/candidate/` | 从 TS 训练起点继承并重放旧监督，增加真实 JS 局部语义样本。 |
| TS/JS 同文件实参到形参 | `value/local-parameter-r3-zero/warmstart-v3/` | 保持固定拟合配方，从已合格的局部值流包后训练。实参与形参各自的位置和 owner 分别入模。新进程回放旧能力、新组原始选择、核验与公开命令。独立入口在该目录的 `isolated-pressure/gcm/`，包括实际参数、后续覆写、词法遮蔽、独立 Node 真值和保留未决的默认参数。 |
| TS/JS 有界具名重导出 | `relations/reexport-r3-zero/training-observations/validation-corpus/` | 从 v2 学到的声明和位置权重后训练。保存候选回载后，复查新增路径选择、见证和不足证据动作。新的独立来源覆盖嵌套目录、对象简写、两跳类型导出、未经授权的配置和缺少中间模块，见 `relations/reexport-r3-zero/training-observations/pressure-after-fixes/gcm/`。 |
| TS/JS 同文件静态属性来源 | `value/property-origin-contrast/model-stage-design/warmstart-corpus/candidate/` | 从保存的参数 v3 张量继承，重放 88 个旧组，与 74 个实际属性组按独立审定配方拟合。新进程回放全部候选组及 14 个已知 CLI 请求。独立 GCM 以四个支持用例逐项验证写入来源，并以三个超范围用例验证明确未决。候选保持 `uncalibrated/not_applied`。 |
| TS/JS 同文件跨函数返回来源 | `value/return-origin-contrast/return-training-author/corpus-receiver-role-v2/candidate/` | 从已验收 R3 张量后训练，回载后所有旧新候选组通过。公开入口保留覆盖写一跳或依次确认三跳。独立压力用 Node 值、确切写入和返回跨度比对，保留对象返回和间接调用的具体未决。从实际 CLI 回执独立复算两个模型的分数，见 `value/return-origin-contrast/return-independent-pressure/oracle-recheck/forward-audit.jsonl`。候选保持 `uncalibrated/not_applied`。 |

上表指实验候选。具体配置、版本、分区、评价和采用状态以各候选所在运行报告为准。已证实方法可以复用，试验参数只用于其对应配方。较新的状态沿本页证据入口取得。

## 继续写入 STABLE

每次有新发现就在对应条目补下列信息。可复用方法更新本页，逐例原始证据继续链接原 run。

| 字段 | 记录内容 |
| --- | --- |
| 触发条件 | 哪个公开请求、能力、来源族、模型包和异常案例触发了发现。 |
| 真实证据 | 实际 argv、退出状态、模型和候选分数、源读取与后验、独立真值和压力回执。 |
| 可复用结论 | 何时复用现有模型、何时需要观测或表示修订、何时应该保留未决。 |
| 下一轮行动 | 责任人、具体动作、候选产物和完成证据。写清哪些旧样本已变成已知回归。 |

当前原始证据统一入口为 [TS/JS 运行笔记](/Volumes/extension/playground/nnanything-runs/tsjs-evidence-first-20261201/note.md) 和 [独立验证目录](/Volumes/extension/playground/nnanything-runs/tsjs-evidence-first-20261201/independent-design-review-20261203)。各能力完整验收范围及待完成事项继续在任务笔记和领域合同中跟踪。
