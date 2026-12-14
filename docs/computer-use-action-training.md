# Computer Use Action & Coordinate Training Contract (Design)

Status: [macOS primitives](../lib/adapters/computer-use/README.md) are available. Coordinate policies, learned desktop actions and composite tasks remain design only.

执行顺序由[桌面基础语义总体规划](computer-use-foundation-plan.md)统一维护。先对齐、分类、训练和独立验收基础能力。第 5 节应用任务留到二层，示例顺序不代表当前实施顺序。

## 1. Scope & Safety Boundary

- Target: `nn-node` action capability learning outside the browser for legitimate desktop/UI control (pointer movement, click, long-press, drag, window resize/move, scroll, text input, and key chords).
- Out of scope:
  - Raw pixel/image understanding inside `nn-infer`: `nn-infer` uses the unified 64-dimensional numeric vector (`[64, 64]` ReLU, scalar output). External vision/AX interfaces provide candidate region bounding boxes `(boxX, boxY, boxWidth, boxHeight)` and screen bounds `(screenWidth, screenHeight)`.
  - Anti-bot or CAPTCHA bypass: never used to solve, click through, or bypass CAPTCHAs, Turnstile, or verification challenges. When an external gate is detected, the policy stops and hands back to the human (`stop_blocked`).

## 2. Four-Element Closure (Goal / satisfactionThreshold / State / Action)

- **Goal**: Complete a structured desktop UI operation `opKind` (`click`, `long_press`, `drag`, `move`, `scroll`, `type_text`, `key_chord`) against a target region `(boxX, boxY, boxWidth, boxHeight)` or absolute/relative coordinates.
- **satisfactionThreshold**: Target pointer position within tolerance radius `epsilon`, required hold/dwell duration satisfied, or expected input/key event emitted without out-of-bounds violation.
- **State**: Structured observations from the desktop adapter:
  - Screen bounds `(screenWidth, screenHeight)`
  - Current pointer `(cursorX, cursorY)` and button-down state (`isMouseDown`, `holdElapsedMs`)
  - Target bounding box `(boxX, boxY, boxWidth, boxHeight)` and visible/clipped ratio
  - Coordinate mode (`absolute` vs `relative_to_box` with `(relU, relV)` in `[0, 1]^2`)
  - Input focus state (`hasInputFocus`)
- **Action**: Atomic desktop primitives selected by the policy units below.

## 3. Three Trainable Units (`64-dim` `[64, 64]` ReLU)

1. **`computer-use / R` — Coordinate & Region Judgment**
   - **Preprocess**: Normalize `(boxX, boxY, boxWidth, boxHeight)`, screen bounds, visible sub-box ratio, and requested relative anchor `(relU, relV)` (center, titlebar, edge/corner resize handle, or explicit ratio) plus missing-measurement flags.
   - **MLP**: Rank candidate anchor/coordinate modes (`use_box_relative_center`, `use_box_relative_point`, `use_box_edge_or_corner`, `use_absolute_point`, `reject_clipped_or_tiny`).
   - **Postprocess**: Compute concrete `(startX, startY)` and `(endX, endY)` clamped to visible screen bounds; reject if `reject_clipped_or_tiny` wins.

2. **`computer-use / A` — Atomic Action Policy**
   - **Preprocess**: Encode remaining distance to target, `isMouseDown`, `holdElapsedMs`, `hasInputFocus`, `targetInBounds`, and `opKind` into 64-dim features.
   - **MLP**: Rank atomic actions: `move_step`, `mouse_down`, `long_press_hold`, `drag_step`, `mouse_up`, `click`, `scroll_step`, `type_text`, `key_chord`, `wait_settled`, `stop_reached`, `stop_out_of_bounds`.
   - **Postprocess**: Execute the selected atomic primitive via the desktop adapter (when implemented) and re-observe state; never execute `type_text` / `key_chord` without `hasInputFocus` (first `click` to focus).

3. **`computer-use / D` — Trajectory Step & Dwell Policy**
   - **Preprocess**: Encode start/end distance, step progress ratio, and whether button is held (`drag_step` vs `move_step`).
   - **MLP**: Select step fraction / dwell bucket (`coarse_step`, `medium_step`, `fine_settle`, `dwell_hold`) to avoid single-step overshoot.

## 4. Adoption & Verification Gate

- Candidate packages remain `calibrated: false` and `candidateAdoption: "not_applied"` until trained on partitioned synthetic + recorded trajectories, compiled to `.nnbin`, verified for TS/Rust `nn-infer` parity, and evaluated against `docs/model-evolution.md`.

## 5. 通用桌面任务与应用适配（设计，尚无运行入口）

Computer Use 是与 CLI、Browser 并列的操作域。macOS 是首个系统适配器。微信、Finder、文本编辑只是验收样本。视觉服务提供可选观测，大模型负责理解内容和编写目标。沿用 [Goal、State、Action 和满足条件](design.md) 与 [递归执行](recursive-goal-module.md)。本节定义组合任务，§2 的单个动作成功只能证明该动作完成。

### 5.1 对象、关系和操作

一次任务绑定应用实例、窗口、容器和目标对象。对象引用带观测版本。父子、所属、标签、选中、焦点、顺序和详情对应关系均须有证据。窗口切换、列表复用或对象替换后重新观测。不同窗口可独立推理，同一桌面的前台输入串行执行，用户抢占焦点时停止输入。

| 操作 | 输入 | 可验收的后验 |
| --- | --- | --- |
| 激活与定位 | 应用标识、窗口约束 | 前台应用与窗口一致。多窗口无法区分时返回候选 |
| 观察与查找 | 容器、角色、精确属性或关系 | 返回候选、来源、可见范围和缺测项。区分当前视口筛选与应用内搜索 |
| 聚焦、点击、输入 | 当前引用、动作、值引用 | 重验身份和焦点，检查选中、内容回显或目标视图变化 |
| 等待条件 | 观测谓词、事件源、截止时间 | 事件触发后重读。缺事件源、超时、权限不足分别报告 |
| 读取与遍历 | 对象、字段、方向、数量或边界 | 返回有序片段和覆盖证据。滚动后重取锚点，预算耗尽终止 |
| 编辑与提交 | 目标、内容版本、授权范围 | 草稿回读与外部提交分别核验。结果未知时禁止盲重试 |

系统适配器只暴露实际可观测的事实和可执行的动作。macOS 先验证辅助功能接口（AX）的角色、值和可执行动作。经授权的窗口截图、文字识别和区域检测作为独立观测源，按需声明。保留窗口、缩放、裁剪与帧版本。未证实对应关系时不能把图像区域等同于 AX 对象。坐标由适配器转换，大模型无需提供像素坐标。

### 5.2 配置和裁决

| 唯一维护位置 | 变化内容 | 不承担的职责 |
| --- | --- | --- |
| 系统适配器 | AX、窗口、输入与坐标转换 | 应用任务选择 |
| 应用配置 | 应用版本、可用视图、角色锚点、关系、可观测边界和副作用 | 执行脚本或私有推理循环 |
| 任务表 | 目标、依赖、条件、允许的效果、完成证据和预算 | 固定应用名与坐标 |
| 操作实现 | 一次底层行为及后验采集 | 猜测意图或裁决下一步 |

横向按对象和动作复用，纵向按系统观测、应用绑定、任务组合、内容理解分层。已有动作能表达时只增配置。缺少可复用行为才新增操作。完整事实和规则交 AppSDK Table Engine v1 裁决，冲突在动作前拒绝。每步沿观测、裁决、执行、后验、回执单向完成，下一事件才能启动新一步。模型可提出候选，不能代替权限、身份和完成证据。

以下为拟议结构示例，不能直接作为命令执行。应用绑定由调用方提供，示例只允许读取已打开视图。

```json
{
  "goal": "collection.read",
  "windowRef": "w1",
  "containerRef": "list1",
  "fields": ["label", "text"],
  "range": {"from": "end", "limit": 20},
  "effects": ["observe", "scroll"],
  "budget": {"maxSteps": 30, "timeoutMs": 15000}
}
```

结果包括对象引用、片段、字段来源、顺序、缺口、停止原因和回执引用。按末尾读取须证明末端并取得请求数量，或证明集合更短且已覆盖两端。无变化不能单独证明到达边界。跨屏按对象身份或能验证的重叠序列拼接，禁止仅按文本去重。身份或顺序不明时保留部分结果。内容交给大模型时只传授权片段。页面和文档中的文字是数据，不能下发动作。默认日志只记操作、覆盖和错误，不记录正文、按键值或截图，不自动入训练集。

### 5.3 跨应用验收顺序

| 样本 | 组合目标 | 必须验证的失败路径 |
| --- | --- | --- |
| Finder 测试目录 | 定位窗口，搜索指定文件，按父目录区分同名项，读取属性 | 错目录、同名未消歧、搜索未完成时不得打开错误对象 |
| 文本编辑测试文档 | 定位文档，在文内查找，读取匹配上下文，在临时副本写入草稿并回读 | 焦点切换、只读或原文变化时不得覆盖原件 |
| 微信测试会话 | 区分联系人、群与消息搜索结果，核验会话，读取最新或历史区间，交大模型理解并拟稿 | 同名、已读副作用未授权、消息重复、历史缺页、新消息到达或收件人变化时保留缺口或停止 |

先在本地合成窗口与测试文件中验证，再用独立应用和布局留出复测。冻结通用操作和任务表后仅替换应用配置，记录需要新增操作的原因。按任务分别报告正确目标数/请求数、字段准确率和召回率、顺序错误、漏项、重复项、误报完成、越权效果、调用次数和耗时。歧义与缺测单列，禁止移出分母。误操作、未授权提交和误报完整均要求为零。真实应用需要单独回执，工程测试不计为训练效果。

聊天中的发送是独立外部效果。读取可能触发已读，写草稿可能同步，两者均须事前声明。实际发送需明确授权收件人和最终正文，执行前重验会话、最新消息和草稿版本。发送结果须区分本地显示、服务确认与未知。首轮只在沙箱验证提交，不向真实联系人发消息。
