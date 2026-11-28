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
