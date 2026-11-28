---
name: nn-browser-automation
description: 基于 NNAnything 标准化框架（application/sdk + Rust nn-infer REST + .nnbin + ego-browser）编写新浏览器自动化 App 的操作指南。用于把重复浏览器流程（搜索采集、多账号登录签到、授权注册等）沉淀为可单命令直启的节点式 nn-node 应用。
---

# 编写 NNAnything 浏览器自动化 App

先读 [标准化应用框架合同](../../../docs/browser-automation-app-framework.md) 与 [nnanything-design](../nnanything-design/SKILL.md)。

## 1. 标准目录结构

在 `application/<app-name>/` 下创建独立目录（不修改 `lib/core/` 或新增根级目录）：
- `main.mjs`（或按职责拆分为 `signin-app.mjs` / `register-app.mjs`）：CLI 入口，使用 `application/sdk/app-runtime.mjs` 的 `runWithEgoBrowser` 支持单条 `node` 命令直启。
- `nodes.mjs`（可选）：按阶段划分节点，每阶段输出独立 JSON（`writeStageJson`）。
- `README.md`：说明输入参数、输出 JSON 路径、所需 `.nnbin` 模型与安全边界。

## 2. 编写步骤（大模型按此顺序生成 App）

1. **定义输入、Stage JSON 与本地路径合同**
   - 明确 CLI 参数 / JSON 配置（如 `url`、`keyword` / `accountsFile`、`outputRoot`、`modelDir`、`inferUrl`）。
   - 明确每个节点的输出 JSON 与目录结构（例如 `<outputRoot>/<keyword>/<platform>/<YYYY-MM-DD>/` 或按业务日期组织的结果 JSON）。
2. **接入 `application/sdk/app-runtime.mjs`**
   - 用 `runWithEgoBrowser(fileURLToPath(import.meta.url), process.argv.slice(2), async ({ taskSpace, claimTaskSpace, profiles }) => { ... })` 包装主流程。
   - 用 `openAppInferClient(inferUrl || modelDir)` 连接 Rust `nn-infer` REST 服务，通过 `decide(modelName, payload)` 获取语义决策；不要在 App 内写 64 维编码或加载权重矩阵。
3. **Profile 隔离与可见窗口规则**
   - 社交/单主号场景使用用户已登录的 `Default` profile（非 headless）。
   - 多账号场景（如 `xingchi-app`）为每个账号绑定独立 `profileId` / `spaceId`（通过 `claimTaskSpace` 或 `taskSpace(id, { profileId })`），逐账号串行执行。
   - 每个账号读完页面证据后，先关闭本任务打开的目标标签，再调用 `await task.finish({ keep: [] })` 释放空间。
4. **障碍与凭据安全边界**
   - 遇到登录墙、CAPTCHA 或人工验证（`D`），立即停下并记录 `blocked_obstacle` / `needs_human`，交还用户，绝不绕过验证。
   - 密码与 API Key 只能从用户授权输入或 `0600` 私密文件流式读写，严禁写入普通日志、账号本或输出到终端。
5. **测试与交付后手工复盘**
   - 在 `tests/` 为新 App 编写离线 mock-driver 单元测试（验证节点流程、障碍分支、凭据不泄露与 JSON 交付）。
   - 实测运行后执行手工复盘：核对输出 JSON 字段、目录命名、提取完整度与标签页清理情况，确认无误后再汇报完成。
