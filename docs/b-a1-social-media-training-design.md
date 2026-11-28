# B-A1 常见社交媒体网站自主搜索训练与验收设计

日期：2026-11-27
状态：可执行设计（供 `GCM-BA1-1` / `GCM-BA1-2` / 独立 tester 直接执行，无需执行者再做设计决策）
前置依据：[inference-training-ontology.md](inference-training-ontology.md)、[b-a1-route-encoder.ts](../lib/training/b-a1-route-encoder.ts)、[b-a1-sample-converter.ts](../lib/training/b-a1-sample-converter.ts)、[b-a1-training-entry.ts](../lib/training/b-a1-training-entry.ts)、[b-a1-real-site-cdp-runtime.ts](../lib/adapters/browser/b-a1-real-site-cdp-runtime.ts)。

## 1. 目标、四元素闭合与硬边界

- **Goal (`G`)**：给定结构化搜索请求（`requestedRole: "search-input-host"`、`queryText`、`allowedScopeRef`、`satisfactionThreshold`），在不传入任何正确 CSS selector / `candidateRef` 的前提下，由统一 64 维两层 MLP 模型（`domain: "browser"`, `decisionKind: "R"`）自主选出唯一合法搜索输入宿主；随后由已有动作/后验框架完成真实输入、提交与结果归属。
- **State (`S`)**：当前页面 `documentRef`、`observationId`、`revision`、已核对 `coverage`（`complete | partial | unverified`）以及合法候选集合 `C`（绝不含 gold 或预测替换事实）。
- **Action (`A`)**：`select(candidateRef)` / `DEFER` / `reject(contract-gate)`；真实执行使用 `executeNativeAction`（`focus` → `replace-text` → `submit-enter`）及 `awaitPostDispatchObservation`。
- **Hard Constraints**：
  1. 暂不管 `postgresql-docs`；主战场为常见社交媒体与中文技术社区网站。
  2. 模型与通用控制器**严禁**任何站点硬编码分支（`if (host === ...)`）。
  3. 候选包保持 `calibrated=false`、`candidateAdoption=not_applied`，直到独立未见站点行为验收与旧能力回归通过。
  4. `DEV` 与 `VERIFICATION` 的原始观测、特征及 gold 严禁传入 `trainBA1UnifiedRelationDecision`。

## 2. 常见社媒 `BA1SourceFamily` 分类与来源分区合同

为兼容 `lib/training/b-a1-sample-converter.ts` 的 `BA1SourceFamily`（`"family-a" | "family-b" | "new-independent"`）与 `b-a1-evaluator.ts` 既有分母统计，本设计按**站点实现家族（而非换皮肤/换路由）**显式规定映射与分区隔离：

| 分区 | `sourceFamily` | `sourceGroup`（站点） | 入口 URL 与 `allowedScopeRef`（已实测可达） | 用途与隔离边界 |
| --- | --- | --- | --- | --- |
| `TRAIN` | `family-a` | `bilibili` | `https://www.bilibili.com/`（`.bili-header`）与 `https://search.bilibili.com/all?keyword=test`（`body`） | SSR+Hydration 顶栏/搜索页实现家族 A；仅进 `TRAIN` |
| `TRAIN` | `family-b` | `juejin` | `https://juejin.cn/`（`.main-header`）与 `https://juejin.cn/search?query=test`（`body`） | 掘金 SPA 实现家族 B；仅进 `TRAIN` |
| `TRAIN` | `family-b` | `zhihu-explore` | `https://www.zhihu.com/explore`（`.AppHeader`） | 知乎发现页顶栏（独立页面组，不可作 `VERIFICATION`） |
| `DEV` | `new-independent` | `douban` | `https://www.douban.com/`（`#anony-nav`） | 独立开发验证集（含 2 候选对比：`text` 搜索框 vs `other` 干扰输入）；严禁入梯度 |
| `VERIFICATION` | `new-independent` | `s-weibo` / `v2ex` / `segmentfault` | `https://s.weibo.com/`（`body`）及独立 tester 密封社区页 | 仅用于最终无注入选择器自主搜索验收；拟合前密封 |

> 注意：`b-a1-sample-converter.ts` 第 854 行规定 `TRAIN` 分区只允许 `supervisionStatus` 为 `labeled_selected` 或 `labeled_ambiguous`。无搜索框页（`labeled_none`）或 `contract-gate` / `aggregator-test` 用例只放入 `DEV` / `VERIFICATION` 或对应非语义 family，不得放入 `TRAIN`。

## 3. 执行切片规格（执行者按表运行，无需再做设计）

### 3.1 `GCM-BA1-1`：只读页面采证与原始观测包生成

- **执行入口**：在工作区外 run 目录 `/Volumes/extension/playground/nnanything-runs/browser-training-20261127/gcm-ba1-1/` 下，调用 `dist/adapters/browser/b-a1-real-site-cdp-runtime.js` 的 `createBA1RealSiteCdpRuntime()` 与 `b-a1-real-site-browser-projection.js` bundle，逐站导航并调用 `beginProjection({ scopeSelector, requestedRole: "search-input-host", access: "available" })`。
- **禁止行为**：不丢弃同 scope 干扰候选；不把登录态 Cookie 写入仓库；不修改 `lib/` 源码；不触碰 `VERIFICATION` 分区的独立测试运行。
- **输出产物**：
  1. `raw-social-observations.json`：`BA1HarnessObservationRecord[]`（`schema: "nnanything.b-a1.harness-observation.v1"`），每条保留完整 `observation`、`candidates` 列表及独立监督草案（`supervisionStatus`、`goldAllowedCandidateRefs`、`labelAuthority`、`oracleKind`）。
  2. `capture-manifest.json`：记录每站 URL、实际 `scopeRef`、`candidateCount`、`coverage.status`、`unassessedIframeCount`。

### 3.2 `GCM-BA1-2`：准入转换、固定训练、新进程回载与无注入搜索验收

1. **样本准入（`machineAdmitted=true`）**：
   - 将审核后的 `TRAIN` + `DEV` 观测数组传入 `convertObservations(observations)`（`dist/training/b-a1-sample-converter.js`），确认：
     - `trainEligibleGroups > 0`、`observationMissingGroups === 0`（或显式隔离未入 TRAIN）、转换无异常；
     - 写出 `train-student-rows.json`、`train-supervision-rows.json`、`dev-student-rows.json`、`dev-supervision-rows.json`。
2. **固定入口拟合与新进程回载**：
   - 调用 `trainBA1UnifiedRelationDecision`（`dist/training/b-a1-training-entry.js`，`nnanything/training` 导出）：
     - `route`: `{ domain: "browser", decisionKind: "R" }`
     - `encoderVersion`: `"nnanything.browser.b-a1-search-input-host.encoder.v1"`
     - `learningRate`: `0.01`, `maxEpochs`: `200`, `seed`: `20261104`
     - `resources`: 复用仓库内已验收 `thresholdsRef` / `missingModeTableRef`
     - `packageOutPath`: `/Volumes/extension/playground/nnanything-runs/browser-training-20261127/gcm-ba1-2/ba1-social-candidate.package.json`
   - 确认返回 `reloadReceipt.newProcessVerified === true`、`calibrated === false`、`candidateAdoption === "not_applied"`。
3. **无硬编码选择器真实页面自主搜索闭环验收（B2-4）**：
   - 在 `DEV`（`douban` `#anony-nav`）及独立未见页面上运行闭环脚本：
     - 只传 `{ queryText: "NNAnything", allowedScopeRef }`，**零** CSS selector / ref 注入；
     - 用 `ba1-social-candidate.package.json` 对 `beginProjection` 返回的所有候选做 `forwardUnified(encodeBA1RouteCandidate(...), tensors)` 打分，选出满足 `score >= 0.5` 且领先次高分 `>= 0.1` 的唯一 `candidateRef`（否则输出 `unknown/DEFER`）；
     - 锚定**观测点可视元素语义变化**（动作前 vs 动作后的全页可视候选与文本状态对比），而非脆弱的静态 CSS `scopeSelector` 钩子：
       - 执行 `focus` → `replace-text` → `submit-enter`；
       - 对比动作前后可视元素变化（目标输入框 `textLenBand` 变化、可视候选集变化、遮挡/隐藏状态 `cssHidden` 变化及页面跳转/结果区出现），区分“输入成功且结果变化”“仅输入未跳转”“被弹窗/风控遮挡”与“无变化”。
   - **停止与验收门槛**：
     - `TRAIN`/`DEV` 搜索框绑定 F1 与干扰框误选率 = 0；
     - 独立未见社媒页完成至少 1 条完整真实自主搜索闭环（选框 → 输入 → 提交 → 后验归属）且无任何域名硬编码分支；
     - 负例（无搜索框或 `coverage !== "complete"`）准确报 `unknown/DEFER`，不强选。
