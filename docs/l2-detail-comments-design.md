# L2 详情页正文与结构化评论抓取设计合同 v1

## 1. 目标与范围

本合同定义第二阶段（Stage 2）浏览器详情页抓取语义：给定第一阶段采集到的内容页地址 `detailUrl`，提取正文核心要素（标题、正文文本、图片列表、视频链接列表），并对评论区进行结构化语义识别、分阶段展开、分页/滚动加载与层级/楼主角色标注，最终输出结构化 JSON（`nnanything.l2-detail-comments.v1`）。

本阶段复用统一 64 维输入、两层 `[64, 64]` ReLU、标量输出（8385 参数）架构与 `UnifiedModelPackage` 合同；所有训练产物保持 `calibrated: false`、`candidateAdoption: "not_applied"`。`selector`、`sourceFamily`、`sourceGroup` 与 URL 字符串不作为学生特征。

## 2. 五个可训练语义单元

| 单元 | Route | Encoder Version | 输出选项 / 语义 |
| --- | --- | --- | --- |
| 评论块识别 | `browser / R` | `nnanything.browser.l2-comment-block.encoder.v1` | 判断候选 DOM 块是否为评论条目（区分主帖正文、推荐流、广告、导航） |
| 评论层级与楼主角色 | `browser / R` | `nnanything.browser.l2-comment-role.encoder.v1` | `top_level_comment` / `nested_reply` / `op_top_level_comment` / `op_nested_reply` |
| 评论展开与加载控件 | `browser / R` | `nnanything.browser.l2-comment-control.encoder.v1` | `expand_replies` / `load_more_comments` / `next_comment_page` / `non_comment_control` |
| 评论区触底判断 | `browser / E` | `nnanything.browser.l2-comment-bottom.encoder.v1` | `at_comment_bottom` / `not_at_comment_bottom` |
| 评论采集动作策略 | `browser / A` | `nnanything.browser.l2-comment-action.encoder.v1` | `expand_replies` / `click_load_more_or_next` / `scroll_comments` / `stop_satisfied` / `stop_reached_end` / `stop_obstacle` |

## 3. 特征边界（零站点/选择器硬编码）

1. **评论块特征**：前景可见性、是否位于评论容器内、是否位于主帖正文之后、是否呈重复列表模式、是否含作者/时间/点赞邻接信息、是否含正文推荐/导航标记、文本长度分档、几何缩进深度分档。
2. **层级与楼主特征**：嵌套缩进深度（`0/1/2+`）、相对上一条评论是否右缩进、是否位于回复子容器、是否含“回复 @...”线索、作者名是否与主帖作者一致、是否含显式作者/楼主标识。
3. **展开/加载/分页控件特征**：前景可见、可点击、是否位于评论区、是否含展开回复语义线索（展开/查看全部/条回复）、是否含加载更多评论线索、是否含分页下一页线索、是否数字页码、是否禁用/当前页。
4. **评论区触底与动作策略**：评论区滚动比例、滚动后高度是否增长、滚动后是否新增评论、是否存在“没有更多评论/已加载全部”线索、是否存在加载中指示器、当前可展开回复数、是否存在加载更多/下一页控件、是否已达目标评论数、是否遇到登录/风控障碍。

## 4. 结构化 JSON 输出合同

`L2DetailCommentsJsonOutput` 包含：
- `schema`: `"nnanything.l2-detail-comments.v1"`
- `status`: `"satisfied" | "reached_end" | "blocked_obstacle" | "navigation_error"`
- `detailUrl`, `finalUrl`
- `mainContent`: `{ title, author, bodyText, images: string[], videos: string[] }`
- `comments`: `Array<{ commentId, text, author, level, isOpReply, role, parentCommentId? }>`
- `commentProgress`: `{ stepsVisited, expandedReplyCount, paginationOrLoadMoreClicks, atCommentBottom, totalCommentsCollected }`
- `obstacle`: `{ detected, reason? }`
