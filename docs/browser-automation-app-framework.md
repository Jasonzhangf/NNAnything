# NNAnything 标准化浏览器自动化应用框架 v1

## 1. 分层架构（应用与模型/推理彻底解耦）

```text
[ 用户目标 / LLM 编写的 App (application/<app-name>/) ]
   ├── 业务节点与状态机（如多账号遍历、目录落盘、媒体下载、收尾关页）
   ├── 标准化 SDK（application/sdk/app-runtime.mjs）
   │      ├── runWithEgoBrowser()：单条 `node` 命令直启，自动桥接可见 ego-browser
   │      ├── openAppInferClient()：连接/托管 Rust `nn-infer --http` REST 服务
   │      └── writeStageJson()：各阶段结构化 JSON 交付
   └── 浏览器观测与键鼠执行（ego-browser / 标准 CDP）
          ↕  HTTP REST (`POST /v1/models/<name>/decide` 或 `/infer`)
[ 独立原生推理引擎 `dist/bin/nn-infer` (纯 Rust) ]
   ├── scripts/native/preprocess.rs：自适应 64 维特征预处理编码
   └── 加载独立编译的二进制模型 `.nnbin`（NNBIN001）
```

## 2. 标准化 App 开发规范（供大模型生成新 App 遵循）

1. **零权重与零训练逻辑**：`application/` 内不存 `.package.json`、不写权重、不运行训练或 TS `forwardUnified`。所有模型推理统一通过 `openAppInferClient` 调用 `nn-infer` REST API。
2. **单命令直启**：App 入口使用 `runWithEgoBrowser(fileURLToPath(import.meta.url), process.argv.slice(2), ...)`，支持直接 `node application/<app>/main.mjs ...` 运行。
3. **节点化阶段 JSON 交付**：每个阶段（如发现/登录/签到/采集/汇总）交付独立 JSON，并在最终交付 JSON 中索引各阶段路径与本地产物路径。
4. **Profile 严格隔离**：多账号场景（如 `xingchi-app`）按账号邮箱/标识绑定独立 `ego-browser` `profileId` 与 `TaskSpace`；任务结束先读页面证据再接管关闭本任务打开的标签并调用 `task.finish({ keep: [] })`。
5. **障碍与安全边界（`D`）**：遇到未完成的人机验证、CAPTCHA、2FA 或登录墙，立即记录状态并交还用户，禁止任何绕过或自动破解逻辑；密码与 API Key 不写入普通日志、账号本或 Skill。
6. **交付后强制手工复盘**：运行结束后必须扫描实际交付的 JSON 与落盘目录（链接纯净度、作者/正文提取、媒体与评论数），发现模型打分漂移则重训居中 `.nnbin`，发现 DOM 观测漏项则修 App 提取层并重测。

## 3. 后续风控动作协同规划（Phase 2 占位）

针对授权测试目标的风控交互（如滑块移动、角度旋转等连续/离散动作研究，仍严格遵守不得绕过未授权真实站点的安全边界）：
- **分工边界**：大模型负责从可见截图/DOM 识别目标区域与参照坐标提案；`nn-infer`（独立动作策略 `.nnbin`）负责结合轨迹、步长与随机人机节奏输出移动或旋转动作控制，不把自然语言大模型直接当底层高频运动控制器。
- **状态**：当前仅作框架级边界设计，尚未实现或训练风控动作 `.nnbin` 模型。

## 5. 异常退出清理与事件驱动节点运行时（`application/sdk/`）

- **异常退出资源清理**：`application/sdk/app-runtime.mjs` 提供 `registerAppCleanup(fn)`，自动挂接 `exit`、`SIGINT`、`SIGTERM`；`openAppInferClient` 与 `runWithEgoBrowser` 在启动本地 `nn-infer` 或子进程时自动登记清理回调，确保异常退出也不残留后台 `nn-infer` 进程或受管子进程。
- **标准本地密码本输入控件（`nnanything.credentials-book.v1`）**：`application/sdk/app-runtime.mjs` 提供 `buildCredentialBook(raw)` 与 `loadCredentialBook(path)`，统一兼容数组格式 `[{ email/username, password, profileId?, workspaceId? }]` 与对象格式 `{ defaultPassword?, accounts/pool/entries: [...] }`（如 `name-pool.json`）。密码仅保留在本地内存用于按 `nn-infer` 识别的控件索引填表，`toJSON()` 自动脱敏，绝不发往 `nn-infer` 或写入 Stage JSON。
- **目标节点化与事件推动**：`application/sdk/event-runtime.mjs` 提供 `createEventDrivenApp({ operators, inferClient, onStatus, cleanup })`：
  - 每个业务能力拆成独立 `operator`（声明 `on` 触发事件与异步 `run(event, ctx)`），由事件队列驱动并实时通过 `onStatus` 回报 `running` / `completed` / `failed` / `stopped` 状态；
  - 无论正常结束、主动 `stopped` 还是异常抛出，`finally` 必然执行 `cleanup()`。
- **对比触发器（Watchers）**：在同一观察空间内对比前后快照 `(prevSnap, currSnap)` 或时间条件，满足时发出事件推动下游 `operator`：
  - `createTextMatchWatcher`：文本/证据命中特定模式时触发；
  - `createSnapshotDiffWatcher`：页面状态相对前次快照发生变化时触发；
  - `createControlReadyWatcher`：结合 `nn-infer` 控件分类，当目标控件变为可见可用时触发（例如随后执行点击）；
  - `createTimeReachedWatcher`：到达目标时间戳时触发。

## 6. 后续浏览器训练方向

1. **控件可用性与状态跃迁对比（`browser / E`）**：对比动作前后或轮询前后的控件特征，判断目标控件是否从加载/禁用转为可点击可用（`ready_enabled` vs `disabled_loading` vs `stale_unchanged`）。
2. **多步表单与筛选组合策略（`browser / A`）**：将 `l2-auth-action` 扩展到通用表单、下拉选择、标签切换与等待触发器的多步动作选择。
3. **动作后验效果核验（`browser / E`）**：对比执行前后的 DOM/文本快照，判定操作是否真正生效（`effect_confirmed` vs `no_effect_retry` vs `error_banner`）。
4. **社交媒体作者主页与监控订阅（`application/browser-collector/author-monitor.mjs`）**：识别帖子作者并支持从帖子点击进入或直达作者主页，拉取时间线链接列表后经 `runDetailStageNode` 采集正文与评论，并通过 `runAuthorWatchlistLoop` 维护已见链接状态、定时轮询并只拉取新增帖子。
5. **独立浏览器沙箱模块（`playground/browser/sandbox-host/server.mjs`）**：提供本地 `127.0.0.1` HTTP 沙箱（`/login`、`/register`、`/two-step-login`、`/dynamic-ready`、`/multi-form`、`/hover-menu`、`/dashboard`、`/author/1001`、`/post/1001-1` 与 `/api/receipt` 回执接口），供 `ego-browser` 真实捕获样本并开展固定目标训练与回归。
