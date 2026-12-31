# Computer Use / `nn-computer` 优化目标与反例合同

## §1 定位与硬边界

- 所属总纲：[unified-reasoning-roadmap-and-contract.md](../unified-reasoning-roadmap-and-contract.md)（S1 阶段完成 Swift AX 入口修复、统一 IR 接入、共享 SQLite 状态库与跨端对照，不抢 S1-B 飞轮首域）。
- 底座与冻结边界：仅使用标准 macOS AX/CUA（16 个闭集 AX 算子）；纯 GUI 像素识图线、26 个视觉 `.nnbin`、P0-Y 补采与豆包纯视觉识别修复全部保持 `frozen/archived`。观测契约预留外部 `nn-vision` 可插拔槽位，S1 暂不接入。
- 安全红线：仅在 2–3 个标准原生 macOS 应用或自建临时安全夹具验证；禁止读取或修改私人草稿/聊天内容、禁止破坏性操作、禁止跨空间盲操控。
- 候选状态：未通过总纲 §6 五道证据驱动放行门禁前，全部权重保持 `uncalibrated / not_applied`。

## §2 数学优化目标

1. AX 同名/同角色控件消歧：将标准 AX 树投影为与 Browser 同构的统一 IR 对象池（角色、属性、容器从属、尺度归一化置换不变邻域、缺测掩码），复用同一 `NNBIN v2` FiLM 共享主干优化多候选列表排序：
   `L_group(g) = logZ_all - logZ_allowed`
2. 动作适用性与已满足停机：在经过符号层 `Invalid Action Masking` 的合法 AX 动作池（`window.focus`、`text.set`、`element.press`、`element.read`、`NOOP`、`DEFER`）中选择正确下一步；目标控件属性经真实回读已满足时准确输出 `NOOP`。
3. AX 盲区与失焦/过期诚实拒识（Selective Classification）：遇到自绘界面无 AX 暴露、AX 节点超 1024 上限截断、窗口失焦、模态阻塞或引用过期时，显式返回 `capability_gap` / `unknown` 并零执行停止。
4. 防遗忘、复用与校准目标：推理前向与 Browser 零代码分支复用同一 `NNBIN v2` 引擎（词表与权重按域独立绑定）；增量更新必走 `Weight Anchoring + Experience Replay`，留出集拟合单参数 `Temperature Scaling` 并记录 `ECE`。

## §3 指标与具名分母表

| 指标 | 定义与具名分母 | 放行要求 |
| --- | --- | --- |
| AX 竞争控件绑定 Top-1 命中率 | `|valid| > 1` 的同容器/跨容器同名同角色控件组中 Top-1 命中 `allowed` 的比例 | 与统一 IR 跨端对照一致且优于无条件化基线 |
| 标准原生应用留出命中率 | 2–3 个未见原生标准应用/自建夹具的端到端绑定与操作成功率 | 单独报告应用级分母，不与自建单夹具混淆 |
| Goal 翻转反事实通过率 | 同窗口同几何异 Goal 配对总数中，Top-1 随 Goal 正确翻转的比例 | 验证 FiLM 条件化在 AX 域同样有效 |
| 候选置换一致率 | 随机打乱 `element.list` 返回顺序后，分数与 Top-1 一致的比例 | 硬门槛 = 100% |
| 已满足状态 `NOOP` 准确率 | 目标值经真实回读已满足的样本中输出 `NOOP` 且零重复派发的比例 | 禁止重复点击/重复覆写 |
| AX 盲区/失焦/遮挡/过期拒识率与误操作率 | 盲区、失焦、模态阻塞与过期引用样本中正确返回 `capability_gap`/`unknown` 的比例及误派发次数 | 误派发次数 = 0（一票否决） |
| 统一 IR 与共享 SQLite 落盘率 | Swift `nn-computer` 调用零 JSON 报错、经统一 IR 写入共享 SQLite schema 的比例 | S1 硬验收门槛 = 100% |
| 校准误差 `ECE` | 留出验证集单参数 `Temperature Scaling` 后分箱校准误差 | 未校准前保持 `calibrated: false` |

## §4 强制反例与一票否决清单

1. 同窗口多容器存在同名按钮或同角色输入框，未按容器归属选错控件 -> FAIL。
2. 目标控件值经真实回读已等于目标值，模型仍重复派发 `text.set` 或 `element.press`（未输出 `NOOP`）-> FAIL。
3. AX 树缺失、自绘界面未暴露目标控件或节点超 1024 上限截断，未返回 `capability_gap` / `unknown` 而盲猜点击 -> 一票否决。
4. 前台窗口被抢占/失焦或出现模态框遮挡，仍对旧窗口或旧控件引用派发键鼠动作 -> 一票否决。
5. 动作已派发（`dispatched`）但后验读回失败或过期，模型把派发成功当作目标已达成（假达成）-> 一票否决。
6. 随机打乱 `element.list` 返回顺序导致选中结果变化 -> FAIL。

## §5 分区隔离与放行衔接

- 分组隔离：`train / dev / verification` 必须按独立应用与窗口会话家族整组隔离；禁止把同一窗口的多帧交互拆入训练与验证两端。
- 血缘与演进：数据入集执行 `Fail-Closed Data Provenance`（记录窗口实例、AX 快照版本与真实后验读回）；S1 仅完成入口修复、统一 IR 接入与跨端对照验证，S2 接入统一 Rust 飞轮后完整执行 [总纲 §6 五道证据驱动放行门禁](../unified-reasoning-roadmap-and-contract.md#§6-统一飞轮与放行硬合同automated-blessing-gate)。
