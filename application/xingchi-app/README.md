# XingchiAPI Multi-Profile Automation App (`application/xingchi-app/`)

将 `xingchi-auto` 的多账号隔离签到与授权注册流程沉淀为标准化 `nn-node` 应用：

- `signin-app.mjs`：按 `accounts.json` 串行恢复各账号独立 `profileId` / `spaceId`（可见 `ego-browser` 窗口），检查登录/验证障碍（遇人工验证立即返回 `needs_human` 不绕过）、关闭公告、点击签到并校验 `Claimed today` 证据，逐账号关闭自身标签并释放空间，输出 `signin-<YYYY-MM-DD>.json`。
- `register-app.mjs`：授权账号隔离注册节点，遇到未通过的人机验证立即停止交还用户，不在日志或 JSON 中保存密码。

## 运行示例

```bash
node application/xingchi-app/signin-app.mjs \
  --accounts /Volumes/extension/code/xingchi-auto/accounts.json \
  --out /Volumes/extension/code/xingchi-auto/runs
```
