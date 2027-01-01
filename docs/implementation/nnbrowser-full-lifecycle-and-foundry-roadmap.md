# `nn-browser` 全阶段拟人自主化与微芯片工坊演进蓝图（`B1–B6`）

状态：实施蓝图与架构合同（对标 `nn-code` 模块化工坊体系与总纲五层扩展律，分阶段 `B1–B6` 串行闭环推进）。
关联真源：总纲 [unified-reasoning-roadmap-and-contract.md](../unified-reasoning-roadmap-and-contract.md)｜Browser 目标合同 [browser.md](../objectives/browser.md)｜现行实现说明 [browser.md](browser.md)｜手部实用化一期（H1–H6）[agent-hands-usability-upgrade.md](agent-hands-usability-upgrade.md)｜外部训练工坊 `/Volumes/Intel/nn-browser-foundry`。

## §0 背景、实测基线与四大核心瓶颈（2026-12-31）

一期（`H3–H6`）已跑通 `nn-browser` 的只读网页搜索（`search`）、正文结构块提取（`read` / `page_read`）、折叠搜索框揭示（`reveal_trigger`）与两跳受控组合（`search --read-top K`）。但基于当前源码（`scripts/native/nn_browser.rs`、`browser_tables.rs`、`browser_features.rs`、`browser_chips.rs`、`application/browser-runner/driver.mjs`）与本机生产库 `~/.nn-node/nn_browser_state.sqlite3` 实测审计，向「全阶段人类浏览器自主代理」演进仍存在四大硬瓶颈：

1. **物理层「零熵节拍器」极易触发平台行为风控**：
   - `application/browser-runner/driver.mjs:69-112` 中 `TIMING` 为硬编码常数：点击固定 `7` 步 × `10ms`、死点元素几何正中心 `(0.5, 0.5)`、抖动固定正负交替 `±0.6px`；打字固定 `16ms/字`（`62.5` 字/秒超人匀速）；滚轮固定 `5` 等分脉冲 × `16ms`；步间仅 `30ms~35ms`，**认知阅读驻留为零**，且缺失单账号/单域名滑动窗口频控账本。
2. **场景与上下文栈被只读单页锁死**：
   - `browser_features.rs:413` 中 `has_human_barrier` 对 `auth / payment / captcha` 一刀切封死所有非终止算子，不支持用户显式授权的持久化业务 Profile 内自动登录、签到、填表与断点续跑；
   - `driver.mjs:238,1252` 对社媒路由锁死单 URL（`MEDIA_SEARCH_LOCATION_CHANGED`）与单 `page` 视角，不支持社媒瀑布流「刷流 -> 点卡片（浮层抽屉或 `target="_blank"` 新 Tab）深读/翻多图/看评论 -> 弹栈回原滚动锚点 `scrollY` 继续刷」，亦不支持 OAuth 弹窗登录、局部容器/横向轮播滚动、上传下载进度与流式吐字长守候（当前 `WAIT_VISUAL_SETTLE` 封顶 `360ms × 2 = 720ms`）。
3. **策略层单表 64 槽耗尽且飞轮卡在 `legal_count == 1`**：
   - 本机 `nn_browser_state.sqlite3` 累计 `142` 条任务（`480` 个决策步中 `144` 步已标注、`336` 步因整局未达 `Achieved` 被 `supervise_bind_evidence` 整局丢弃），最近连续 12 轮飞轮全部停在 `HeldInsufficientEvidence: no competitive non-anchor verification`。
   - 根因在于 `candidates_with_timer` 在物理门控里包办了业务二选一裁剪，导致绝大多数帧仅剩 `1` 个合法动作；同时 `browser_features.rs:14-79` 的 64 维 v1 静态槽位已满，`browser_chips.rs:127` 尚未打通 `NNBIN v2` FiLM `16+64` 条件调制。
4. **示范源依赖人工，缺乏大模型自动拓荒与离线裂变管线**：
   - 浏览器跨站通用语义理解已完全可由大模型（含本机 Mac Studio M3 Ultra 上的 `oMLX` 本地开源模型）承担「冷启动导师（LLM Teacher）」，无需人工手把手示范；线上运行则通过蒸馏进本地 `< 1ms` 的 `NNBIN v2` 微芯片保持**执行层价值中立、低延迟与零云端 API 绑架**。

## §1 架构红线、五层归属与价值中立执行原则

### §1.1 七条硬约束

1. **L1 闭集算子零新增**：严格保持 `scripts/native/browser_tables.rs` 既有 12 个 `BrowserOp`（`OBSERVE_VIEWPORT`、`EXTRACT_VIEWPORT_BATCH`、`MOUSE_CLICK_AT`、`MOUSE_HOVER_AT`、`KEY_TYPE_TEXT`、`KEY_PRESS_COMBO`、`WHEEL_SCROLL`、`BROWSER_NAV_OP`、`WAIT_VISUAL_SETTLE`、`STOP_ACHIEVED`、`PAUSE_NEEDS_HUMAN`、`STOP_UNACHIEVABLE`）数量不变。多窗口压栈弹栈、二维局部滚轮、覆写输入与四档守候全部通过既有算子的声明式子模式表扩展。
2. **零站点 CSS 选择器硬编码**：`application/browser-runner/search-routes.mjs` 维持 `frozen/no-new-sites`（8 条既有路由零增删），严禁在 Rust 或 JS 新增特定域名选择器分支。
3. **100% 确定性真值权威（`false_achieved == 0`）**：神经网络（`NNBIN v2`）与大模型导师（`LLM Teacher`）仅拥有**候选排序权与节律档位建议权**，绝无权宣布目标达成；所有子目标推进与终局 `STOP_ACHIEVED` 必须由帧间不可伪造的 DOM/URL/状态差分回执（`PostWitness`）独立裁决。
4. **执行层价值中立（手脑解耦）**：运行时微芯片仅消费 `[0, vw] × [0, vh]` 归一化几何、暴露状态、容器拓扑与 16 维抽象语义目标向量 `g[0..15]`，零提示词漂移、零内置云端拒答偏置，忠实执行用户授权的 `GoalSpec`。
5. **个人主档案硬隔离与凭据零明文**：`Default` / `Profile 1` / `Personal` 个人主档案继续保持启动期 `RC=4` 硬拒绝；持久化登录态仅允许运行在用户显式命名的受控业务 Profile（如 `scoped-<domain>-<alias>`）；密码、Token、OTP 一律通过 `vault://<handle>` 逻辑句柄传入，仅在驱动 `KEY_TYPE_TEXT` 击键瞬间解引用，SQLite、日志与训练特征零明文落盘。
6. **纯技术拟人运动学与显式安全挑战边界**：通过还原真实人类运动学（费茨速度曲线、偏心高斯落点、`LogNormal` 阅读驻留、Digraph 击键、阻尼滚轮、单站点礼貌频控账本）消除自动化机械节拍伪影；不破解验证码图像、不伪造底层 TLS/内核指纹、不绕过支付网关——遇显式安全验证挑战或到达 `stopBeforePay` 资金确认页时，携带 `ResumeToken` 进入可恢复挂起态 `PausedHuman`。
7. **外部工坊物理隔离与正式签名部署**：离线语料、冻结 DOM 快照与微芯片训练实验统一存放于 `/Volumes/Intel/nn-browser-foundry`，与主代码仓物理隔离；macOS 编译产物目录限定在已授权工作区（严禁落入 `/tmp` 或 `/var/folders`），任何安装至 `~/.nn-node/bin/` 的二进制必须使用 `Apple Development: 2094423@qq.com (KP5U6FRSFY)`（`TeamIdentifier=7UH9F8D28A`）正式签名并校验通过，严禁 ad-hoc 签名。

### §1.2 `nnanything-design` 三问核验

1. **去掉 NN 后剩下什么？**
   - 剩下 L0 纯视口与多窗口栈几何观测器、L1.5 拟人运动学与站点频控执行器、L2 五张声明式状态与安全边界表（物理门控仅屏蔽遮挡/禁用/未聚焦/越权操作，不再包办同帧多合法控件的业务二选一），以及 100% 确定性的 `PostWitness` 真值回执器。
   - 真正交由 `NNBIN v2` FiLM 四颗微芯片学习的是：在 `legal_count >= 2` 的同帧竞争候选池中，根据 16 维目标条件 `g` 精准绑定目标输入槽、触发按钮、目标宿主卡片以及「下钻 vs 回退 vs 巡航 vs 守候」阶段转移。
2. **什么证据能抓错？**
   - 运动学证据：50 次连续点击归一化相对落点零完全重复、轨迹速度呈钟形加减速、步间驻留与视口可见字数正相关、超频自动触发 `origin_pacing_ledger` 退避。
   - 状态与防伪达成证据：社媒下钻弹栈后原信息流 `scrollY` 与已见 `itemKey` 锚点恢复一致；乐观 UI（点赞/收藏/签到）在 `600ms~1200ms` 稳定窗口后二次复核未回滚；同几何异角色控件在 Goal 翻转下 Top-1 100% 随 Goal 翻转；100 次候选池随机重排得分与 Top-1 一致率 = `100%`。
3. **候选凭什么替换当前版本？**
   - 结构/确定性切片（`B1–B4`）通过密封本地多场景夹具红/绿回归、既有 `nn-browser` 全套测试零退化及真机 `ego-browser` 冒烟验证准入。
   - 微芯片权重切片（`B5–B6`）必须通过总纲 §6 五道放行门禁 + 留出集 `Temperature Scaling` 校准（`ECE <= 0.15`）+ `false_achieved == 0` 方可原子 CAS 晋升；此前保持 `uncalibrated / not_applied`。

## §2 浏览器四大域 × 12 类高频场景全景与基础原语拆解

将人类与 Agent 在浏览器中的全部高频工作流拉齐为 **四大域、12 类标准场景**，全部编译为正交基础语义原语组合：

| 域 | 场景编号与名称 | 槽位与对象角色 (`SlotRole`) | 状态门控与上下文栈 (`StateGate` / `Stack`) | 算子编排与等待档位 | 确定性后验回执 (`PostWitness`) |
| --- | --- | --- | --- | --- | --- |
| **消费与巡航** | **#1 社媒信息流巡航** | `feed_card`、`detail_close` | `FeedCruise` -> `DrillPush(modal/tab)` -> `DrillPop` | `MOUSE_CLICK_AT` + `CognitiveReadDwell` + 二维 `WHEEL_SCROLL` | 独立消费卡片数达标；弹栈后原流 `scrollY` 与锚点恢复 |
| **消费与巡航** | **#2 搜索与多跳深读** | `query_input`、`scope_filter`、`content_block` | 缺输入框触发 `RevealSlot`；落地页独立会话 | `KEY_TYPE_TEXT` + `EXTRACT_VIEWPORT_BATCH` | 结果容器绑定当前查询词；正文块去噪去重完整 |
| **消费与巡航** | **#3 多图轮播与阅读器** | `carousel_next`、`chapter_toggle`、`inner_scroller` | 识别局部滚动宿主与轮播索引 `k/N` | 局部容器二维 `WHEEL_SCROLL(dx, dy)` / 点击翻图 | 轮播帧索引或局部滚动偏移推进，多图/章节采集完整 |
| **身份与资产** | **#4 账密/验证码登录** | `principal`、`secret_vault_ref`、`auth_tab` | `IdempotentSessionCheck`（已登录即短路达成） | Tab 切换 + 句柄瞬时逐字注入 + 按钮提交 | 登录表单卸载 + 认证态锚点暴露 + 会话持久化正常 |
| **身份与资产** | **#5 注册与资料初始化** | `principal`、`secret_vault_ref`、`profile_attr`、`consent_toggle` | `InlineValidationWatch`（监测字段红字报错清零） | `KEY_TYPE_TEXT(replace_existing)` 纠错 + 协议勾选 | 必填槽位回显匹配、校验错误数为 0、进入欢迎/激活态 |
| **身份与资产** | **#6 OAuth/SSO 跨窗授权** | `sso_provider_btn`、`account_choice`、`authorize_btn` | `DrillPush(popup_tab)` -> 授权回调自动关窗 `DrillPop` | `MOUSE_CLICK_AT` + `BROWSER_NAV_OP(focus_popup)` | Popup 正常闭合、主窗口 `origin` 完成认证态翻转 |
| **身份与资产** | **#7 签到与日常卡券领取** | `claim_trigger`、`reward_modal_dismiss` | `ClaimStateDiscriminate`（未签可点 vs 已签幂等短路） | 点击领取 + 清理奖励弹窗 + `SustainedWitness` | 同卡片内状态词由未领翻转为已领，或积分/天数原子递增 |
| **筛选与交易** | **#8 多维级联筛选与比价** | `date_cell`、`range_bound`、`cascade_option`、`sort_key` | 级联浮层保活门控；提交前快照旧结果集 `WeakSet` | 局部滚轮选级联项 + 区间填值 + `MicroDomSettle` | 激活筛选标签与条件一致，且结果集确认刷新非旧列表 |
| **筛选与交易** | **#9 加购预约与交易预组装** | `sku_variant`、`calendar_slot`、`cart_trigger`、`checkout_draft` | 规格联动可用性校验；`stop_before_pay = true` 硬门禁 | 依次点选可用规格/时段 -> 提交至订单确认草稿页 | 购物车/预约草稿字段与规格一致，在支付按钮前精准停机 |
| **筛选与交易** | **#10 事件边沿触发（抢票）** | `prestage_person`、`sku_tier`、`commit_trigger` | 预选就绪后进入 `ArmedEdgeWatch`（零轮询 DOM 边沿） | `MutationObserver` 捕获 `disabled->enabled` 首帧点击 | 边沿翻转后单帧内命中点击，进入锁单/待支付确认页停机 |
| **生产力协同** | **#11 创作发布与富社媒互动** | `rich_editor`、`mention_option`、`social_toggle`、`publish_btn` | 富文本 `contenteditable` 聚焦；联想浮层绑定；防回滚守候 | 逐段拟人输入 + 选话题 + 提交 + `OptimisticRollbackGuard` | 延迟稳定窗口后点赞/关注/新帖回执仍存活且无错误 Toast |
| **生产力协同** | **#12 上传下载、复制与流式任务** | `file_upload_trigger`、`export_download_btn`、`copy_btn`、`stream_output` | 预授权附件句柄绑定；`MonotonicStreamWait` 单调进展守候 | 触发 `filechooser`/下载/复制 + 单调增量守候至静止 | 上传缩略图 `100%`、下载产物落盘非空、流式回复静止且可复制 |

## §3 严守 12 闭集算子的四项底层结构补丁

在**不增加第 13 个 `BrowserOp`** 的前提下，通过升级现有算子载荷与驱动观测结构补齐全部物理盲区：

1. **有界多窗口与抽屉上下文栈（`ContextStack`，扩展 `BROWSER_NAV_OP.nav_kind`）**：
   - `driver.mjs` 在浏览器上下文级监听 `page` / `popup` 创建与销毁，维护深度上限为 `4` 的窗口栈 `windowStack[]`，并在每帧快照输出 `stackDepth`、`surfaceLayerKind ∈ {"root_page", "modal_drawer", "child_tab", "oauth_popup"}` 与入栈前父帧 `anchorScrollY`。
   - `BROWSER_NAV_OP` 的 `nav_kind` 由 `{"next", "back"}` 扩展为声明式枚举 `{"next", "back", "reload", "focus_child_window", "close_child_and_pop"}`。
2. **局部滚动宿主、二维滚轮、覆写输入与受控附件句柄**：
   - `ElementSnapshot` 新增 `scrollableAxes ∈ {"none", "y", "x", "xy"}`（检测 `overflow-x/y: auto|scroll` 且 `scrollWidth > clientWidth` 或 `scrollHeight > clientHeight` 以及轮播容器特征）。
   - `ActionCandidate` 中 `WHEEL_SCROLL` 支持可选 `target_elem_key`（将光标移至该局部容器内执行滚轮）与 `(scroll_dx, scroll_dy)` 二维增量；
   - `KEY_TYPE_TEXT` 新增 `input_mode ∈ {"append_or_fill", "clear_then_type"}`（纠错与改写默认值时先执行聚焦全选退格再逐字键入）及 `vault_handle`（驱动层解引用密钥句柄）；
   - `MOUSE_CLICK_AT` 支持可选 `authorized_attachment_id`（仅允许匹配 `GoalSpec.authorizedAttachments[]` 白名单内的本地只读文件路径，在触发 `filechooser` 时自动喂入，严禁模型自行拼接任意路径）。
3. **四档声明式等待守候（扩展 `WAIT_VISUAL_SETTLE`）**：
   - 废除全局一刀切 `360ms × 2` 死限，由 `@table:settle_and_authority` 按当前阶段路由至四档有界契约：
     - `MicroDomSettle`：单次 `<= 600ms`，连等上限 `2` 次（常规点击/下拉展开动画）；
     - `CognitiveReadDwell`：按视口信息密度采样 `600ms ~ 8,500ms`（浏览巡航阅读驻留，计入节律账本，不计入异常卡死重试）；
     - `MonotonicStreamWait`：单次采样窗口 `1,500ms`，**只要目标容器文本长度、上传/导出 `aria-valuenow` 或已观测进度字节数发生严格正向推进（`progress_delta > 0`），即重置停滞计数器**（总时长封顶 `120,000ms`；若连续 `3` 个窗口无任何增量则立即 Fail-Closed 报停滞）；
     - `ArmedEdgeWatch`：在驱动页内挂载 `MutationObserver` 紧盯目标宿主属性/状态词翻转，零无效轮询，边沿达成微秒级唤醒。
4. **乐观 UI 防回滚持续性回执（`OptimisticRollbackGuard`）**：
   - 对点赞、收藏、关注、签到领取、评论发送等前端普遍采用乐观渲染的动作，驱动在首次观测到状态翻转后，按表规则追加一次 `650ms ~ 1,100ms` 的静默复核采样：要求 `inflightMutations == 0`、无新增错误提示（`role="alert"` / 失败 Toast），且目标状态（如 `aria-pressed="true"` 或已签状态词）依然成立，方可确认 `progressed = 1`。

## §4 L1.5 拟人运动学与站点频控包络层（`Kinematics & Pacing Envelope`）

废除 `driver.mjs` 中零熵常数 `TIMING`，将所有物理执行参数收敛至 `scripts/native/browser_tables.rs` 的声明式表 `@table:kinematics_profiles` 与驱动运动学生成器：

### §4.1 四维人类运动学仿真模型

1. **二维截断高斯偏心落点（Off-Center Truncated Gaussian Hit Sampling）**：
   - 给定目标元素裁剪安全框 `[left, right] × [top, bottom]`（内缩 `20%` 边距防擦边误触），以 `(μ_x = 0.46, μ_y = 0.48, σ_x = 0.14, σ_y = 0.14)` 采样候选落点 `(hx, hy)`。
   - **安全不变量**：采样点生成后必须在页内二次执行 `document.elementsFromPoint(hx, hy)` 确认顶层命中仍属于 `targetElemKey`，若被角标遮挡则回退至已见证的 5 点前景命中坐标，保证 **100% 物理命中精度 + 高坐标信息熵**。
2. **费茨定律钟形速度曲线与亚像素微修正（Fitts's Law Minimum-Jerk Trajectory）**：
   - 移动总耗时按费茨定律生成：$T_{\text{move}} = a + b \cdot \log_2\left(1 + \frac{D}{W}\right) \cdot \eta$，其中 $D$ 为当前光标到目标欧氏距离，$W$ 为目标短边宽度，$\eta \sim \text{LogNormal}(0, 0.16)$。
   - 轨迹采用三次贝塞尔随机法向曲率偏置 + Minimum-Jerk 钟形速度剖面（$s(\tau) = 10\tau^3 - 15\tau^4 + 6\tau^5$）：起手加速、中段高速巡航、末端 `15%` 赛程自然减速并附带 `1~2` 帧亚像素级瞄准微调；按下保持时长 `hold_ms` 采样自 `LogNormal(ln 68, 0.25)`（约 `45ms~115ms`）。
3. **信息密度驱动的认知阅读驻留与变速击键（Cognitive Dwell & Digraph Typing）**：
   - 视口驻留时长：$T_{\text{dwell}} = \text{clamp}\left(T_{\text{base}} + \alpha \cdot N_{\text{chars}} + \beta \cdot N_{\text{media}},\ T_{\min},\ T_{\max}\right) \cdot \epsilon$，$\epsilon \sim \text{LogNormal}(0, 0.28)$。
   - 击键流：按字符类别切换间隔（同手连续字母/数字 `65ms~145ms`、跨区符号/大写切换 `130ms~240ms`、词边界/标点微顿 `180ms~420ms`），杜绝恒定周期方波特征。
4. **指数阻尼惯性滚轮（Inertial Damped Wheel Sequence）**：
   - 每次 `WHEEL_SCROLL` 拆分为 `8~15` 个非均匀微脉冲：前 `2~3` 帧模拟手指拨动加速达峰，随后按 $v_k = v_{\text{peak}} \cdot e^{-\lambda k}$ 指数衰减收尾，脉冲间隔 `12ms~28ms` 微抖动；在 `DeepRead` 巡航模式下以低概率（`6%~10%`）允许微幅回滚对齐卡片上沿。

### §4.2 四档节律包络档位表（`@table:kinematics_profiles`）

| 档位 ID (`PacingProfile`) | 适用场景阶段 | 鼠标移动基准 `(a, b)` | 认知驻留区间 `(T_min..T_max)` | 滚轮阻尼特征 |
| --- | --- | --- | --- | --- |
| `SkimCruise` | 社媒/搜索结果流快速扫视略读 | `(110ms, 85ms)` | `650ms .. 1,800ms` | 中幅快滑 + 惯性长尾 |
| `DeepRead` | 帖子详情、长文、评论区深读 | `(145ms, 105ms)` | `2,200ms .. 8,500ms` | 短幅慢滑 + 偶发对齐微回滚 |
| `CarefulForm` | 登录、注册、级联筛选、后台配置填表 | `(160ms, 115ms)` | `450ms .. 1,500ms`（字段间核对） | 局部容器精准步进 |
| `FocusedEdge` | `ArmedEdgeWatch` 开售/放号边沿触发单拍 | `(55ms, 42ms)` | `110ms .. 175ms`（人类专注反应极限） | 不滚动（预锁定视口） |

*密封单测加速契约*：仅针对 `127.0.0.1 / localhost / file://` 密封回归夹具，支持显式测试开关 `kinematicsMode: "fixture_fast"`（仍然走完整的偏心高斯落点、费茨速度剖面形状与频控账本记账，仅将物理 `sleep` 时间比例尺按确定性因子压缩，既快跑 CI 又能 100% 断言轨迹非中心、非匀速数学性质；真实外网站点强制锁定人类真实时间尺度）。

### §4.3 单账号/单域名滑动窗口频控账本（SQLite `origin_pacing_ledger`）

在 `nn_browser_state.sqlite3` 新增持久化表 `origin_pacing_ledger(profile_id, origin, window_1m_actions, window_15m_actions, window_1h_navs, soft_risk_score, cooldown_until_ms, updated_at_ms)`：
- 每次 `OPEN` 与 `ACTUATE` 前核对 `(profile_id, origin)` 的速率水位：若接近人类高频上限（如单站点 `1min` 有效点击/翻页 `> 24` 次），自动拉长当前帧 `CognitiveReadDwell` 平滑降速；
- 若观测到软风控信号（挑战路径跳转前兆、异常空响应、连续瞬时骨架屏），累加 `soft_risk_score` 并写入指数退避 `cooldown_until_ms`，冷却期内拒绝继续高频撞击同一 `origin`，保护持久化账号长期信誉。

## §5 L2 五张声明式基础语义表（`appsdk_table_engine`）

在 `scripts/native/browser_tables.rs` 统一以静态类型化表 + `appsdk_table_engine::decide(Mode::Unique)` 表达全部 12 类场景语义（启动期 `validate_policies()` 穷举有限布尔/枚举域做完备性无冲突自检）：

1. **`SLOT_ROLE_SPECS`（`@table:protocols`）**：定义 `Query`、`Principal`、`SecretVaultRef`、`OtpChannelRef`、`ProfileAttr`、`ConsentToggle`、`CascadeOption`、`RichContent`、`AttachmentTrigger`、`CommitTrigger` 十类槽位角色及其允许绑定的 DOM `tag/role/inputType`、是否要求掩码脱敏、是否要求 `clear_then_type`。
2. **`CONTEXT_STACK_RULES`（`@table:decisions`）**：根据 `(current_layer_kind, child_popup_opened, blocking_detail_modal, subgoal_saturated, anchor_scroll_saved)` 唯一裁决压栈深读（`DrillPush`）、层内推进（`InLayerStep`）或弹栈回退原锚点（`DrillPop` via `dismiss` click / `close_child_and_pop` / `back`）。
3. **`STATE_GATE_RULES`（`@table:decisions`）**：统一裁决三类前置门控——`PreSatisfiedShortCircuit`（已登录/已签到/已勾选直接推进账本零点击）、`ArmedEdgeWatch`（目标暴露但 `disabled` 或状态未达基线时驻留监听边沿）、`CascadePrerequisite`（目标槽位未暴露时先触发揭示器或父级联控件）。
4. **`SETTLE_AND_AUTHORITY_RULES`（`@table:decisions`）**：按 `(profile_tier, barrier_kind, progress_stream_active, pacing_profile)` 唯一路由四档等待契约与分级授权动作（`Tier0_AnonymousReadOnly` 遇 `auth` 即停 vs `Tier1_ScopedAccount` 放行登录/注册/签到/互动，仅遇显式验证码挑战或 `stopBeforePay` 进入携带 `ResumeToken` 的 `PausedHuman`）。
5. **`POST_WITNESS_SPECS`（`@table:protocols`）**：为每类场景语义绑定确定性真值差分谓词（`ResultBoundToNewQuery`、`FormUnmountedAndSessionAnchored`、`ValidationErrorsCleared`、`SustainedStateFlipNoRollback`、`MonotonicProgressConverged`、`OrderDraftLockedBeforePay`）。

## §6 `/Volumes/Intel/nn-browser-foundry` 微芯片工坊与大模型自动示范飞轮

完全对齐 `/Volumes/Intel/nn-code-foundry` 已验证的模块化微芯片范式，将 `nn-browser` 从 64 维单表 v1 升级为 **4 颗 `NNBIN v2`（`16 维 FiLM + 64 维候选特征`）专用微芯片** + **全自动大模型导师（`LLM Teacher`）示范蒸馏闭环**。

### §6.1 四颗正交微芯片边界与职责

只对存在真实同帧多候选竞争（`legal_count >= 2`）的决策面分配微芯片；单一定则路径（如协议级 URL 校验、频控冷却硬门、空帧超时）保持纯表驱动（`flywheel_queued = 0`）：

| 微芯片目录名 | 16 维 FiLM 条件向量 `g[0..15]` | 核心消歧任务 | 典型硬反例对（Goal-Flip / 硬负例） |
| --- | --- | --- | --- |
| `op-slot-bind` | 目标 `SlotRole` one-hot + 必填/纠错/级联阶段位 | 同视口多输入框、多 Tab、多下拉/日历格的目标控件绑定 | 同几何账号框 vs 密码框 vs 验证码框；主搜索框 vs 页脚订阅框 |
| `op-trigger-actuate` | 目标动作意图（揭示/提交/签到领取/边沿锁单/上传/复制） | 多按钮视口中区分主业务触发钮、折叠揭示器、次要外链与误导广告钮 | 登录提交钮 vs 注册跳转钮；折叠搜索图标 vs 捐赠/菜单图标 |
| `op-card-disambig` | 容器约束匹配度摘要、目标规格/票档/帖子阅读偏好编码 | 瀑布流多帖子卡片、多票档卡、多签到任务卡、多条评论的宿主容器选择 | 双卡片同名「立即领取 / 回复 / 预订」按钮的跨卡防串点 |
| `op-stack-and-phase` | 栈深度、当前层已消费比例、等待进展率、节律水位 | 在「继续刷流 vs 下钻详情 vs 弹栈回原列表 vs 单调守候 vs 终止达成」间裁决 | 抽屉读完应弹栈回流而非在抽屉底部死滚；流式吐字未完继续守候而非提前截断 |

### §6.2 统一 `16 + 64` 特征表示契约（零域名/零选择器泄露）

- `g[0..15]`：16 维 FiLM 目标与阶段条件向量，生成隐藏层逐通道仿射调制参数 $(\gamma(g), \beta(g))$，$h' = \gamma(g) \odot h + \beta(g)$。
- `x[0..19]`：20 维共享视口元核心（`BrowserOp` 动作族编码、归一化几何面积/纵横比/视口相对位置、前景暴露度、置换不变候选池均值/最大值对比度 `score - pool_mean` / `score - pool_max`）。
- `x[20..51]`：32 维微芯片专属局部结构与邻域特征（同容器兄弟节点角色分布、表单相对拓扑序、卡片信息密度、帧间尝试历史与局部进度增量；非本芯片槽位硬置 `0.0` 控制小样本容量）。
- `x[52..62]`：11 维显式缺失与盲区掩码（`cross_origin_iframe_nearby`、`aria_state_unknown`、`container_unresolved`、`scroll_extent_unknown` 等，Fail-Closed 绝不静默填 `false`）。
- `x[63]`：常数偏置 `1.0`。

### §6.3 全自动大模型示范（`LLM Teacher`）+ 双门禁验真 + 离线裂变管线

1. **盲区按需唤醒 `LLM Teacher`（优先本机 `oMLX`）**：
   - 在线运行时，若微芯片对当前帧合法候选池的 Top-1 与 Top-2 校准概率差 `margin < tau`、首次遇到未覆盖的新语义组合、或连续 2 步 `no_effect`，引擎自动组装**脱敏结构化视口摘要**（仅含暴露元素的 `elemKey`、角色、归一化框、裁剪可见标签、父容器树及当前子目标，不含任何 `vault://` 密钥值）调用 `LLM Teacher`。
   - `LLM Teacher` 返回结构化示范决策：`{ chosenElemKey, op, slotRole, pacingProfile }`。
2. **双重铁律裁判验真（杜绝大模型幻觉污染工坊）**：
   - **门禁 1（局部因果推进回执 `StepCausalWitness`）**：解锁过去被丢弃的半途受阻局样本——不再要求整局 `episode == Achieved`，只要单步执行后通过 §5 `POST_WITNESS_SPECS` 证实产生了真实子目标推进（如成功展开折叠框、成功切换到密码 Tab、成功下钻打开帖子详情、经防回滚复核确认签到成功），该步即获正向因果认证；若 `no_effect == 1` 则自动记为同帧硬负例。
   - **门禁 2（零风控生存认证 `ZeroRiskSurvival`）**：该步所属会话及同源后续观察窗内未触发 `hasCaptchaBarrier`、`RISK_CONTROL_DETECTED` 或 `soft_risk_score` 跃升。触发风控的轨迹严禁进入动作正样本池，其节律参数记入频控负例用于收紧对应包络。
3. **单帧离线反事实裂变（`10x ~ 30x` 竞争度放大）**：
   - 经双门禁验真的真实视口帧快照按内容哈希存入 `/Volumes/Intel/nn-browser-foundry/blobs/<sha256>.json`。
   - 离线合成器在同一冻结多控件帧上自动遍历合法替代 `GoalCond`（如在同一帧登录注册混合页依次翻转 `GoalCond = Principal / SecretVaultRef / ConsentToggle / AuthTabSwitch`；在同一帧多票档/多签到卡页翻转目标卡片特征；在同一帧边沿触发页成对合成 `disabled` vs `enabled` 与 `unclaimed` vs `claimed`），零网络开销批量生成高竞争度（`legal_count >= 2`）配对组。
4. **五道自动化祝福门禁与校准热晋升**：
   - 严格按 `partition_family`（独立布局实现家族）整组隔离 `01_seed_pairs + 02_daily_shards`（`train`）、`03_dev_calib`（`dev`）与 `04_verify_holdout`（`verification`），任何跨集泄露由训练入口直接拒绝（`SOURCE_FAMILY_LEAK`）。
   - 晋升必须同时通过：① 零特征碰撞；② 锚点集零退化 + `Weight Anchoring & Experience Replay`；③ 独立验证集竞争组 Top-1 与 Goal-Flip 通过率严格优于静态基线，且 100 次候选随机置换一致率 = `100%`；④ `03_dev_calib` 单参数 `Temperature Scaling` 后 `ECE <= 0.15` 且 `false_achieved == 0`；⑤ 新进程重载 logit 误差 `<= 1e-12` 与原子 CAS 切换。

## §7 `B1–B6` 分步实施里程碑与验收矩阵

```mermaid
flowchart LR
  B1["B1: L1.5 拟人运动学+频控账本+二维滚轮/覆写底座"] --> B2["B2: 分级业务 Profile+Vault零明文+多窗口ContextStack"]
  B2 --> B3["B3: 消费巡航域闭环 (#1社媒流下钻/#2搜索/#3多图轮播)"]
  B3 --> B4["B4: 身份/筛选/交易/互动/异步长任务五表闭环 (#4..#12)"]
  B4 --> B5["B5: nn-browser-foundry 四颗 NNBIN v2 FiLM 微芯片工坊"]
  B5 --> B6["B6: LLM Teacher (oMLX) 自动示范+反事实裂变+5门禁自演化"]
```

| 阶段 | 主要变更文件 | 核心交付物 | 密封红/绿验收门禁 |
| --- | --- | --- | --- |
| **B1** | `scripts/native/browser_tables.rs`、`browser_schema.rs`、`nn_browser.rs`、`application/browser-runner/driver.mjs`、`tests/nn-browser-b1-kinematics.test.mjs` | `@table:kinematics_profiles` 四档节律表；费茨钟形轨迹 + 二维截断高斯偏心落点（二次命中复核）；`LogNormal` 密度驻留与 Digraph 变速打字；阻尼二维/局部容器滚轮与 `clear_then_type`；SQLite `origin_pacing_ledger` 频控退避 | 50 次点击落点坐标非死点中心且 100% 命中宿主；移动耗时随 `D/W` 单调增长；局部滚动容器与横向轮播精准推进；超频触发退避冷却；既有 `nn-browser` 全套回归 100% 全绿 |
| **B2** | `browser_tables.rs`、`nn_browser.rs`、`driver.mjs`、`tests/nn-browser-b2-session-stack.test.mjs` | `Tier1_ScopedAccount` 受控业务 Profile 门禁（仍硬拒 `Default`）；`vault://` 句柄瞬时解引用零明文落盘；`Modal/Tab/Popup` 深度 `<=4` 上下文压栈弹栈与 `ResumeToken` 断点续跑 | SQLite 与 trace 全表检索零密钥明文；点击 `target="_blank"` 或 OAuth Popup 自动压栈聚焦、完成后弹栈恢复父页 `scrollY` |
| **B3** | `browser_tables.rs`、`browser_features.rs`、`driver.mjs`、`workflows/browser-feed-cruise.graph.json` | 解除社媒只读单页硬锁，落地 `nn-browser browse` 流式巡航、卡片选择性下钻深读、多图轮播翻阅、评论区局部滚动与弹栈回流 SESE 工作流 | 密封瀑布流+详情抽屉/新 Tab 多图夹具连续巡航下钻 `>= 3` 帖并零丢失退回原锚点；真实 `ego-browser` 冒烟观察通过 |
| **B4** | `browser_tables.rs`、`nn_browser.rs`、`driver.mjs`、`tests/nn-browser-b4-lifecycle.test.mjs` | 五张 `@table:*` 语义表全量上线：幂等登录/签到短路、注册红字纠错、级联筛选防旧列表误读、预组装 `stopBeforePay`、`ArmedEdgeWatch` 边沿首帧点击、`OptimisticRollbackGuard` 防假点赞、`MonotonicStreamWait` 流式与上传下载守候 | 12 类场景密封夹具逐一红/绿闭环：乐观 UI 静默回滚必被抓出拒判达成；流式持续吐字 `>3s` 不误熔断、停滞即断；`disabled->enabled` 边沿首帧命中 |
| **B5** | `scripts/native/nnbin.rs`（复用 v2 FiLM）、`browser_chips.rs`、`browser_features.rs`、`/Volumes/Intel/nn-browser-foundry/` | 物理门控与业务打分解耦（开放 `legal_count >= 2`）；落地 `16+64` 编码器 v2 与 4 颗微芯片卡槽；步骤级局部因果监督回收半途局有效样本 | 同几何账号/密码框 Goal-Flip 100% 翻转；100 次候选置换一致率 100%；跨家族分区零泄露 |
| **B6** | `scripts/native/browser_flywheel.rs`、`/Volumes/Intel/nn-browser-foundry/tools/` | `LLM Teacher`（本机 `oMLX` / 脱敏视口 IR）低置信度自动接管示范 -> `StepCausalWitness ∧ ZeroRiskSurvival` 双门禁入库 -> 离线反事实裂变 -> 5 道门禁 + `ECE <= 0.15` 原子晋升 | 陌生布局首轮由 Teacher 示范通关并自动裂变入库，飞轮晋升后同家族新页面本地微芯片独立通关、Teacher 介入率单调下降且 `false_achieved == 0` |
