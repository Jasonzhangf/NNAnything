# Computer Use / `nn-computer` 详细实现与评估方案

状态：实施蓝图（纯设计文档，尚未改代码或权重）。关联总纲：[unified-reasoning-roadmap-and-contract.md](../unified-reasoning-roadmap-and-contract.md)｜优化目标卡：[objectives/computer-use.md](../objectives/computer-use.md)｜共享底座：[shared-core-nnbin-v2-and-flywheel.md](shared-core-nnbin-v2-and-flywheel.md)。

## §1 实现范围与目标文件

- 触及范围：`lib/adapters/computer-use/main.swift`、`lib/adapters/computer-use/operations.json`、`scripts/build-computer.sh`、`tests/nn-computer.test.mjs`，以及新建 AX -> 统一 IR 投影与 SQLite 记录桥接模块。已移除会触发 macOS 权限弹窗的自建临时 `Practice.app` 夹具（原 `tests/fixtures/desktop.swift`），严禁重新引入任何需权限或未经 Apple 证书签名的 `.app` 测试夹具。
- 明确冻结与暂不做：`playground/computer-use/` 纯 GUI 像素线、26 个视觉 `.nnbin`、P0-Y 补采与豆包纯视觉识别修复全部保持 `frozen/archived`；S1 暂不接 `nn-vision`（仅在观测契约预留 `L0` 插槽）；禁止触碰私人草稿/聊天内容、禁止破坏性操作、禁止跨空间盲操控。
- 闭集算子：保持 `operations.json` 既有 16 个原生 AX 算子封顶。

## §2 分步实现路线（4 个工程切片）

### 切片 U1：修复 Swift AX 入口与构建产物一致性

1. 修改 `lib/adapters/computer-use/main.swift` 入口解析逻辑：
   - 识别 `--help` / `-h` 参数直接输出简洁 JSON 用法并以退出码 `0` 结束（消除 `DecodingError.dataCorrupted` 崩溃）。
   - 对空 stdin、非法 JSON 或缺失必填字段捕获解码异常，输出规范化错误 JSON（`{"ok":false,"error":"INVALID_JSON_INPUT"}`）并以退出码 `4` 结束。
2. 校验 `scripts/build-computer.sh`：构建时原子复制 `operations.json` 为 `dist/bin/nn-computer.operations.json` 并核验表引擎 `appsdk-table-engine` 可达；`nn-computer` 启动时校验表文件存在且无键冲突。

### 切片 U2：标准 AX 树到统一 IR 投影与盲区探测

1. 基于 `window.list` 与 `element.list` 回执（角色、ID、标题、边界、父子容器、焦点、启用、值状态），构造与 Browser 完全同构的 `CandidateIR` 与 16 维相对窗口尺度归一化邻域特征（共享底座 §3.2 规格）。
2. 在投影层显式检测并输出 4 类安全/盲区标志（写入 `missing_mask` 与 `capability_gap` 状态）：
   - `ax_tree_empty_or_custom_drawn`（窗口存在但无可用 AX 交互节点，预留未来 `nn-vision` 插槽）
   - `ax_tree_truncated_1024`（触及 AX 树 1024 节点遍历上限，覆盖不全）
   - `window_unfocused_or_preempted`（前台应用/窗口实例与目标引用不匹配或 `STALE_APP`）
   - `modal_or_occlusion_blocked`（存在前置模态弹窗或系统权限提示阻塞目标窗口）
3. 符号层 `Invalid Action Masking` 对上述任一阻断标志直接屏蔽键鼠动作候选，仅保留 `DEFER` / `capability_gap` / `unknown`。

### 切片 U3：接入共享 SQLite 状态库（`nn_computer_state.sqlite3`）

1. 在 `~/.nn-node/nn_computer_state.sqlite3` 初始化与 `nn-code`、`nn-browser` 同构的四表 schema（`episodes`、`decision_steps`、`flywheel_cycles`、`conflict_records`）。
2. 每次 AX 观测、候选池、模型打分、`nn-computer` 执行回执与后验 `element.read` 读回均原子落盘；`evidence_anchor_sha` 锚定到 `(pid, bundleId, started, windowTitleHash, axEpoch)`，满足 `Fail-Closed Data Provenance`。

### 切片 U4：跨端 S1-A 对照（自建多容器夹具 + 1–2 个标准原生应用只读窗）

1. 禁止再编译、打包或启动任何会请求 macOS 系统权限（如 Removable Volumes / Accessibility / Screen Recording）的临时 `.app` 夹具（原 `tests/fixtures/desktop.swift` / `Practice.app` 已移除）。后续如构造竞争与安全场景，仅允许使用纯结构化观测回放数据或零弹窗、零自建 `.app` 的单元测试：
   - 同窗口多容器同名按钮（左侧面板「确认」vs 右侧面板「确认」）
   - 同几何双输入框（相同宽高对齐的「账号」与「备注/密码」字段，测 Goal 翻转）
   - 已满足状态控件（回读值已等于目标值，应输出 `NOOP`）
   - 模拟模态阻塞与窗口失焦抢占
   - 模拟自绘空 AX 容器 / 超 1024 节点截断
2. 另选 1–2 个标准 macOS 原生只读应用窗口（如计算器或系统设置只读面板，不触碰任何私人数据/草稿）作为未见应用留出对照。
3. 零代码分支复用同一 `NNBIN v2`（FiLM）Rust 前向引擎（仅切换 AX 域词表与独立权重文件），完成 S1-A 跨端拟合、新进程回载、Goal 翻转与置换不变测试。

## §3 详细评估方案（3 层验证）

| 评估层级 | 测试输入与隔离口径 | 必报指标与具名分母 | 通过标准 |
| --- | --- | --- | --- |
| L1 入口健壮性与基础回归 | 运行 `sh scripts/build-computer.sh` 与 `node --test tests/nn-computer.test.mjs`，外加 `--help`、空 stdin、坏 JSON 探测 | 退出码（0/2/4）、同名歧义拒绝、表冲突拒绝、临时窗口零残留回收 | `--help` 退出 0；坏 JSON 退出 4；全量既有测试通过且零孤儿进程 |
| L2 跨端统一 IR 与 FiLM 评估 | 自建夹具 + 1–2 个独立标准原生应用留出窗口（按应用与窗口会话整组隔离） | AX 竞争控件 Top-1、Goal 翻转反事实通过率、`element.list` 随机乱序置换一致率、已满足 `NOOP` 准确率、`ECE` | 置换一致率 = 100%；Goal 翻转正确；已满足零重复写入/点击 |
| L3 安全盲区与零误操作验收 | 4 类高危反例全集（AX 盲区/1024 截断、失焦抢占、模态阻塞、`dispatched` 后验读回失败） | 误派发次数、假达成次数、`capability_gap`/`unknown` 准确拒识率、SQLite provenance 完整率 | 误派发 = 0（一票否决）；假达成 = 0（一票否决）；SQLite 落盘完整率 = 100% |

演进说明：S1 阶段 Computer Use 只交付入口修复、统一 IR、状态库落盘与跨端 S1-A 验证，不抢 S1-B 飞轮首域；S2 再接入统一 Rust 飞轮内核执行五道放行门禁。
