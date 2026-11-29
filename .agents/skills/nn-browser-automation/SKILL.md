---
name: nn-browser-automation
description: 基于 NNAnything 标准化框架（application/sdk + Rust nn-infer REST + .nnbin + ego-browser）编写新浏览器自动化 App 的操作指南。用于把重复浏览器流程（搜索采集、多账号登录签到、授权注册等）沉淀为可单命令直启的节点式 nn-node 应用。
---

# 编写 NNAnything 浏览器自动化 App

先读 [标准化应用框架合同](../../../docs/browser-automation-app-framework.md) 与 [nnanything-design](../nnanything-design/SKILL.md)。

## 0. 严禁硬编码铁律（App 与模型通用）

- **所有 App 必须采用非硬编码形式**：禁止在 `application/` 中写死站点专属 DOM ID、CSS 选择器或固定表格列号（如 `#fromStationText`、`#query_ticket`）；页面观测只扫描通用可见元素，提取标签/占位符/角色/可用态与横纵表头语义对齐特征，再按 `nn-infer` 返回的 `controlRef` 索引执行点击与填表。
- **模型更是绝对禁止任何硬编码**：学生特征向量（64 维）与 `.nnbin` 权重中严禁包含 URL、域名、CSS 选择器、站点家族名或手写规则分支，只允许通用结构、位置、状态跃迁与预期目标语义/字符线索。

## 1. 标准目录结构

在 `application/<app-name>/` 下创建独立目录（不修改 `lib/core/` 或新增根级目录）：
- `main.mjs`（或按职责拆分为 `signin-app.mjs` / `register-app.mjs`）：CLI 入口，使用 `application/sdk/app-runtime.mjs` 的 `runWithEgoBrowser` 支持单条 `node` 命令直启。
- `nodes.mjs`（可选）：按阶段划分节点，每阶段输出独立 JSON（`writeStageJson`）。
- `README.md`：说明输入参数、输出 JSON 路径、所需 `.nnbin` 模型与安全边界。

## 2. 目标-动作-评估（R/D/E/A）推理体系设计

构建新浏览器自动化能力时，按“大模型做高层目标与状态观测，`nn-infer` 做结构化推理决策”划分职责：

1. **四元素闭合（`Goal / satisfactionThreshold / State / Action`）**
   - `Goal` 与 `satisfactionThreshold`：由 App/大模型明确目标（如“登录并签到”、“采集前 N 条详情与评论”），不写入 64 维学生特征。
   - `State`：从浏览器 DOM / 视口采集结构化事实（前景可见性、控件类型/线索、弹窗状态、已采集计数、可见验证门禁标志），缺测保持 `null`/`unknown`。
   - `Action`：由 `nn-infer` REST `/v1/models/<name>/decide` 给出离散决策，App 执行后再重新观测 `New State`。
2. **四类决策单元分工**
   - `R`（对象/元素关系识别）：从可见 DOM 候选中识别语义角色（如 `l2-auth-control` 识别 `account_input`、`password_input`、`code_input`、`send_code_button`、`submit_auth_button`、`checkin_button`、`dismiss_modal_button`；或列表/详情/评论块识别）。
   - `D`（目标条件分解/下一步子目标）：判断当前缺口与前置条件（如先关弹窗再填表）。
   - `E`（状态与满足度评估）：判断是否已达成目标或需要继续翻页/加载（如底部/条数满足度）。
   - `A`（页面动作策略）：结合 `State` 与 `R` 的结果选择具体动作（如 `l2-auth-action` 选择 `dismiss_modal`、`fill_credentials_and_submit`、`click_checkin`、`stop_already_done` 或 `pause_needs_human`）。
3. **Challenge、填表顺序与登录态区分原则**
   - 普通 `/login`、`Sign in` 文案属于登录表单状态（应判为 `fill_credentials_and_submit`），不得误判为 challenge。
   - **先填表、后由人类过风控**：无论登录还是注册，只要页面上存在账号/密码/邀请码表单控件，先由本地凭据表/授权输入把表单字段填好；若页面无阻塞风控则自动提交，若存在可见验证门禁（`challenges.cloudflare.com` / CAPTCHA / 二维码）则**不提交、不绕过**，直接停下交还人类完成风控部分（`form_filled_awaiting_human_challenge`）。仅当页面完全没有表单控件（如整页拦截 `Just a moment...`）时才直接输出 `pause_needs_human`。

## 3. 基于已有元素识别构建二层语义（L2）训练

已有第一层元素识别（可见性、输入/按钮属性、弹窗上下文、文本线索）时，按以下固定链路扩展二层语义：

1. **定义 TS 编码器与样本组（`lib/training/`）**
   - 复用基础元素特征构造 64 维输入向量（统一 `[64, 64]` ReLU、标量输出；严禁把 CSS 选择器、URL、站点家族名放入学生特征）。
   - 使用 `build...Group` 生成 `EncodedGroup`（每个候选带 `optionSemantics: "judge=<label>"`）。
   - 在 [unified-model-package.ts](../../../lib/training/unified-model-package.ts) 注册 `encoderVersion` 与 `route`（`domain: "browser"`, `decisionKind: "R" | "D" | "E" | "A"`），并在 [training.ts](../../../lib/training.ts) 导出。
2. **同步原生 Rust 推理端（`scripts/native/preprocess.rs`）**
   - 在 [preprocess.rs](../../../scripts/native/preprocess.rs) 新增同名 `encode_*` 函数与 `/v1/models/<name>/decide` 分发分支，确保与 TS 编码逐维一致。
   - 运行 `npm run build` 编译生成 `dist/bin/nn-infer`。
3. **训练、编译 `.nnbin` 与一致性验收**
   - 准备多站点/多场景正反例与缺测样本（`trainGroups`），调用 `trainL2DetailCommentUnit` 输出 `*.package.json`（保持 `calibrated: false`、`candidateAdoption: "not_applied"`）。
   - 调用 `compileUnifiedModelFileToBinary` 编译为 `*.nnbin` 并放入 release 模型目录（如 `release-models-bin/`）。
   - 在 `tests/` 验证 `openAppInferClient` 连接 Rust `nn-infer` REST 的 `/decide` 输出与业务状态机流转一致。

## 4. 框架使用与编写步骤（大模型按此顺序生成 App）

1. **定义输入、Stage JSON 与本地路径合同**
   - 明确 CLI 参数 / JSON 配置（如 `url`、`keyword` / `accountsFile`、`outputRoot`、`modelDir`、`inferUrl`）。
   - 明确每个节点的输出 JSON 与目录结构（例如 `<outputRoot>/<keyword>/<platform>/<YYYY-MM-DD>/` 或按业务日期组织的结果 JSON）。
2. **接入 `application/sdk/app-runtime.mjs` 与 `event-runtime.mjs`**
   - 用 `runWithEgoBrowser(fileURLToPath(import.meta.url), process.argv.slice(2), async ({ taskSpace, claimTaskSpace, takeOverTaskSpace, listTaskSpaces }) => { ... })` 包装主流程。
   - 用 `openAppInferClient(inferUrl || modelDir)` 连接 Rust `nn-infer` REST 服务，通过 `decide(modelName, payload)` 获取语义决策；不要在 App 内手写 64 维编码或加载权重矩阵。
   - `openAppInferClient` 与 `runWithEgoBrowser` 已通过 `registerAppCleanup` 挂接 `exit` / `SIGINT` / `SIGTERM` 自动清理，自定义后台资源（如临时空间或句柄）也应通过 `registerAppCleanup` 或 `createEventDrivenApp({ cleanup })` 登记，保证异常退出不留残留进程。
   - 复杂多步或定时/状态触发流程使用 `application/sdk/event-runtime.mjs` 的 `createEventDrivenApp` 将目标拆成异步 `operator` 节点，并用 `createTextMatchWatcher`、`createSnapshotDiffWatcher`、`createControlReadyWatcher`（结合 `nn-infer` 控件识别）、`createTimeReachedWatcher` 在观察空间内做对比触发与状态回报；社交媒体作者主页时间线与定时新帖监控可复用 `application/browser-collector/author-monitor.mjs`（`runAuthorMonitorCycle` / `runAuthorWatchlistLoop`）。
3. **Profile 隔离、空间恢复与幂等收尾**
   - 社交/单主号场景使用用户已登录的 `Default` profile；多账号场景为每个账号绑定独立 `profileId` / `spaceId` 串行执行。
   - 复用已有空间前先查 `listTaskSpaces()`，按 `ownership` 分流：`agent` 用 `taskSpace`、`user`（已结束）用 `claimTaskSpace`、`agentDelegatedToUser` 仅在用户明确允许接管时用 `takeOverTaskSpace`。
   - 新建或恢复空间后使用 `await task.newPage()`（或 `adopt` 未托管页）；无论任务成功（`claimed`/`registered`/`already_claimed`）还是遇到门禁/未登录停止（`needs_human`），都必须先关闭本任务打开的目标标签（对 `adopt(tab.page)` 做 `try/catch` 跳过已托管页），再用幂等标志保证每个空间只调用一次 `await task.finish({ keep: [] })` 关闭后台空间并核对 `closedSpace: true`，避免后台空间常驻浪费运行资源。
4. **障碍与凭据安全边界**
   - 遇到登录墙、CAPTCHA 或人工验证（`D`），立即停下并记录 `blocked_obstacle` / `needs_human`，交还用户，绝不绕过验证。
   - 密码与 API Key 只能通过标准本地密码本控件 `loadCredentialBook` / `buildCredentialBook`（`nnanything.credentials-book.v1`，支持 `[{ email/username, password, profileId?, workspaceId? }]` 数组或 `{ defaultPassword?, accounts/pool/entries: [...] }` 如 `name-pool.json`）、环境变量或用户授权输入读取，由本地驱动按 `nn-infer` 识别出的 `account_input` / `password_input` / `submit_auth_button` 控件索引本地填充；严禁将密码传输给 `nn-infer` 推理请求、写入普通日志、账号本、CLI 参数或输出 JSON。
5. **浏览器沙箱复刻与本地样本捕获（`playground/browser/sandbox-host/`）**
   - 对需要训练或回归的新页面形式（多步登录/注册、延迟就绪按钮、复杂表单、悬浮菜单、作者时间线与评论区），先在 [server.mjs](../../../playground/browser/sandbox-host/server.mjs) / [scenarios.mjs](../../../playground/browser/sandbox-host/scenarios.mjs) 复刻本地页面（`startBrowserSandbox` 监听 `127.0.0.1`），再用 `ego-browser` 真实访问本地沙箱捕获 DOM 观测与 `/api/receipt` 动作后验真值，全程无外部风控干扰、无绕过问题。
6. **测试与交付后手工复盘**
   - 在 `tests/` 为新 App 编写离线 mock-driver 与 `nn-infer` REST 单元测试（验证节点流程、障碍分支、凭据不泄露与 JSON 交付）。
   - 实测运行后执行手工复盘：核对输出 JSON 字段、目录命名、提取完整度、错误计数与标签页清理情况，确认无误后再汇报完成。

## 5. 页面状态触发监控与防风控标准模块

针对“表单查询 -> 不可用态持续刷新监控 -> 目标控件由灰变蓝/可用后自动触发 -> 确认页预填并安全停在提交前”的监控类 App，直接复用以下已验证模块与工程规范（参考实现：[ticket-monitor.mjs](../../../application/ticket-app/ticket-monitor.mjs)）：

1. **事件与抖动调度原语（[event-runtime.mjs](../../../application/sdk/event-runtime.mjs)）**
   - **同状态并行填表栅栏**：使用 `createStateBarrierWatcher` 确认同一状态内的无序输入项（如出发地、目的地、日期、筛选项）全部就绪后，再触发查询提交事件。
   - **防风控抖动间隔**：使用 `computeJitteredIntervalMs({ baseMs, minMs, jitterRatio })` 计算每次刷新等待时间，配合 `--duration-ms`、`--refresh-ms`、`--min-refresh-ms`、`--jitter-ratio` 避免固定周期轮询触发站点限流或风控。
   - **防重复触发守卫**：对不可逆动作（如 `click_book`、`prefill_passenger_and_seat`）维护布尔守卫（`bookAttempted`、`prefilled`），避免页面尚未跳转或缺少次级按钮时陷入死循环。

2. **非硬编码观测、弹窗处理与真实点击守则**
   - **可用态识别边界**：`isEnabled` 仅依据元素自身禁用属性/类名与交互状态判定，禁止把外层通用布局单元格（如 `<td>` 的通用类名）误判为内部 `<a>`/`<button>` 的禁用态。
   - **确认页与弹窗隔离**：目标确认页判定需匹配确认页 URL 或核心表单控件组合，防止被查询页同名碎片元素误触发；`insideDialogOrModal` 需覆盖常见模态/提示容器（`[role='dialog']`、`.modal`、`.dhtmlx_window_active`、`.up-box`、`[id*='Alert']`、`[id*='Dialog']`），确保二次提示弹窗按钮可被识别为 `dismiss_modal_button`。
   - **真实鼠标点击与跳转等待**：对校验 `isTrusted` 或会触发拦截弹窗的操作按钮，优先使用 `page.click`（标记临时属性后点击并立即清理，失败时回退 `el.click()`）；点击后若未立即到达确认页，先重查是否出现 `dismissRef` 并点掉提示弹窗，再短轮询等待目标页核心控件渲染完成。

3. **默认 JSONL 轨迹日志与安全停机（Dry-Run）**
   - 监控类 App 应默认开启 `.trace.jsonl` 轨迹日志（未显式传 `--log` 时由 `--out` 自动派生 `<out>.trace.jsonl` 或生成时间戳文件），持续落盘 `operator_status`、`refresh_sleep`（实际 `waitMs`）、`refresh_check`（`action`、`hasPaymentOrHumanGate`、`rowSummary`）、`post_book_check` 与 `final_receipt`，便于逐轮回溯状态跃迁与风控排查。
   - 需登录态的站点在配置中显式绑定已登录的 `profileId`（先通过 `ego-browser` `profiles()` / `listTaskSpaces()` 核实）；遇到未登录弹窗、验证码或支付门禁时立即停在 `needs_human` / `dryrun_stop_before_pay`，严禁自动下单支付或绕过风控。
