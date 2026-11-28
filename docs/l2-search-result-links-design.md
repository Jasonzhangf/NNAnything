# 浏览器二层语义：自主搜索与指定数量结果链接获取设计

日期：2026-11-27
状态：可执行设计（基于已对齐入库的 4 条本体规则，供后续样本采集与 GCM 训练直接执行）
前置依据：[inference-training-ontology.md](inference-training-ontology.md)、[b-a1-social-media-training-design.md](b-a1-social-media-training-design.md)、[search-recursive.ts](../lib/adapters/browser/search-recursive.ts)、[b-a1-real-site-browser-projection.ts](../lib/adapters/browser/b-a1-real-site-browser-projection.ts)。

## 1. 原则与基础前置（先做好基础功能）

1. **前景遮挡与 `iframe` 前端过滤**：
   - [b-a1-real-site-browser-projection.ts](../lib/adapters/browser/b-a1-real-site-browser-projection.ts) 已接入 `observeLiveDom` 的 `foreground === "occluded"` 过滤：被顶层浮层或 `iframe` 遮挡的下层候选在投影阶段直接排除并记入 `coverage.excluded`，绝不送入模型打分或动作派发。
   - `iframe` 内部内容单独规划训练与观测切片，不与顶层文档混算覆盖率。
2. **人的习惯与可观测性标准**：
   - 所有候选过滤、动作判定与结果链接抽取均以“人类用户前景可见、可点击、可读”为唯一标准；`selector` 与 `sourceFamily` 仅作样本采证与分区测试用途，严禁进入学生特征。
3. **障碍样本采集与后续训练重点**：
   - 遇到弹窗、登录墙、风控/验证浮层等意外时，保留完整观测到障碍样本池（`D`），不绕过人机校验或登录门禁。

## 2. 二层目标与四元素闭合（`browser.search.results`）

- **Goal (`G`)**：给定结构化请求 `{ queryText, targetLinkCount: N, allowedScopeRef }`，在不注入任何站点 CSS selector 的前提下：
  1. 由 B-A1 `browser / R` 选出搜索框并完成 `focus -> replace-text -> submit-enter`；
  2. 提交后通过**多锚点可视语义变化**确认是否进入有效结果态或遇到障碍；
  3. 从结果页识别并抽取属于本次查询的结果链接，直到满足 `collectedLinks.length >= N` 或确认列表已耗尽/受阻。
- **State (`S`)**：当前页面 `documentRef`、`observationId`、`revision`、动作前后可视元素变化摘要、已收集去重结果链接清单及覆盖状态。
- **Action (`A`)**：`select_search_host` / `select_result_links` / `expand_range`（滚动或翻页）/ `dismiss_or_report_obstacle` / `DEFER`。
- **Evaluation (`E`)**：多锚点打分结果归属 + 数量达成判定（`satisfied` / `partial_under_N` / `obstacle_blocked` / `unknown`）。

## 3. 多锚点可视语义变化与结果链接 64 维训练切片

1. **结果链接候选提取（基于基础 `link` + `list` + `container` 语义）**：
   - 前端只保留 `foreground === "visible"`、非导航栏/页脚固定噪点、带可读文本与有效 `href` 的可视链接组。
2. **多锚点打分特征（64 维统一 MLP：`domain: "browser"`, `decisionKind: "R"` 与 `"E"`）**：
   - **提交后页面变化锚点**：URL/查询参数变化、页面标题变化、可视输入长度变化、可视候选总数变化、无新增遮挡/登录浮层；
   - **结果链接特征**：位于主内容区/重复几何列表项（`repeatedChildGeometry`）内、文本长度档、是否含查询词命中（由独立特征投影给出，不传原始 URL/host 给学生）、邻近摘要文本/元数据存在性、是否属于侧边推荐/广告/导航区。
   - 多个锚点特征共同进入 64 维 MLP 打分，由模型学习跨站点的通用“结果链接”与“有效结果页”判别，严禁站点分支。

## 4. 搜索结果页面状态识别与二层动作策略训练（非硬编码）

1. **基础语义识别（可泛化，不写死正则/阈值规则）**：
   - **`bottom` 语义识别**与 **`next-page` 语义识别**（`L2_PAGINATION_ENCODER_VERSION`）均作为可训练语义能力，输出连续置信信号供二层决策消费，不以硬编码规则直接决定翻页。
2. **二层页面动作策略（`L2_SEARCH_PAGE_ACTION_ENCODER_VERSION`，`domain: "browser", decisionKind: "A"`）**：
   - **输入**：本页采集条目与状态特征（`collectedCount >= targetCount` 达成度、本页/本次滚动新增条目档位、滚动进度档位、`bottom` 语义信号、`next-page` 语义信号、障碍信号及独立缺测 mask）。
   - **动作空间（由 64 维两层 MLP 打分决定，控制器不硬编码“何时翻页”）**：
     - `scroll_current_page`：当前页尚有未加载/未观测区域，继续本页采集或滚动；
     - `seek_next_page`：本页条目已采尽且存在可用下一页信号，触发找/点下一页进入新页；
     - `stop_satisfied`：已收齐目标数量 `N` 条结果链接；
     - `stop_reached_end`：本页与翻页均无新增条目，到达列表末尾；
     - `stop_obstacle`：遇到登录墙、弹窗或风控遮挡，停止并保留障碍样本。

## 5. 数据分区、训练与验收门槛

- **`TRAIN` / `DEV` / `VERIFICATION`**：沿用常见社交媒体实现家族严格隔离（`bilibili` / `juejin` / `zhihu` 进 `TRAIN`，`douban` 进 `DEV`，`s-weibo` 等独立站点留 `VERIFICATION`）。
- **独立监督**：每页保留完整可视链接候选组，人可观测地标注哪些链接属于本次查询的真实结果链接，遇到弹窗/风控则标为障碍样本。
- **验收门槛**：
  1. 在独立未见社媒结果页上，无选择器注入抽取前 `N` 条（例如 `N=5`）真实结果链接；
  2. 导航栏/广告/推荐干扰链接误选受控，翻页/滚动（`expand_range`）可补充链接至 `N` 条；
  3. 遇到登录墙/风控/空结果时准确停止并报告真实原因，不把遮挡或空结果伪称为成功；
  4. 新训练候选保持 `uncalibrated/not_applied`，直到独立验收与旧能力回归通过。
