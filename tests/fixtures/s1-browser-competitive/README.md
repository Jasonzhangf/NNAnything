# S1-A Browser 多候选竞争 / 反事实配对夹具（BR-DATA）

状态：本地夹具数据集，供 `NNBIN v2`（FiLM）离线拟合与评估消费。候选权重仍为 `uncalibrated / not_applied`；本目录只提供结构化输入，不含任何训练结果。

- 合同来源：`docs/implementation/browser.md` §2 切片 B3、§3 L1/L2；`docs/objectives/browser.md` §4 强制反例；`docs/implementation/shared-core-nnbin-v2-and-flywheel.md` §3。
- IR 字段口径：`scripts/native/reason_ir.rs`（`CandidateIR` / `GoalCond` / 16 维置换不变邻域）。
- 生成入口：`node tests/fixtures/s1-browser-competitive/generate.mjs`（确定性重建，`--check` 只校验不写盘）。
- 断言入口：`node --test tests/s1-browser-dataset.test.mjs`。

## 1. 文件

| 文件 | 职责 |
| --- | --- |
| `ir.mjs` | 角色位、属性名、Goal 槽位、合法算子与 `CandidateIR`/`GoalCond` 构造校验 |
| `dataset.mjs` | 全部布局家族、候选、状态、配对与 HTML 渲染的唯一数据源 |
| `generate.mjs` | 把 `dataset.mjs` 落盘为 `manifest.json` 与 HTML 夹具 |
| `manifest.json` | 分区、家族、组、候选、Goal、合法掩码池、反事实配对、锚点对照、6A/6B 终点对照 |
| `*.html` | 静态布局夹具（真实 DOM 元素，`position:absolute` 相对容器定位） |

## 2. 字段口径

`CandidateIR`（键序与 `reason_ir.rs` 一致）：

- `cand_id`、`container_id`：字符串标识；`container_id` 是 `norm_box` 的归一化参照容器。
- `role_bits`：语义角色单热位，低于 bit 48，保持 JSON 安全整数。分组与 `semantic_slots` 的 0..4 槽一致：
  - group 0（bit 0-15）：`input`、`password_input`、`search_input`
  - group 1（bit 16-31）：`button`、`link`、`control_unknown`（遮挡浮层等未定用途控件）
  - group 2（bit 32-47）：`result_item`、`status_indicator`、`card_container`
- `attr_vec` / `missing_mask`：长度恒为 14（`ATTR_NAMES`）。未观测属性 `attr_vec[i] = null` 且 `missing_mask[i] = true`，**绝不补 `false`/`0`**；缺失与观测到的 0 在 manifest 中可区分。
- `norm_box`：`[rx, ry, rw, rh]`，相对候选自身容器矩形，全部落在 `[0, 1]`。manifest 不含任何绝对像素值或像素阈值；像素只出现在 HTML 夹具中，由 `dataset.mjs` 单一常量 `HTML_UNIT_TO_CSS` 投影。
- `legal_ops`：来自闭集 `LEGAL_OPS`（`nn-browser` 12 个原子算子 + 停止/暂停语义），体现符号层 `Invalid Action Masking` 后的可执行操作。

`GoalCond`：`goal_vec[16]`（`GOAL_SLOT_NAMES` 单热意图，例如 `fill_account`、`fill_password`、`submit_form`、`click_card_button`、`bind_search_input`、`confirm_terminal`、`unknown_not_achieved`）+ `schema_role_bits`（请求角色位掩码，驱动 `semantic_slots`）。

每个 state 附带 `legal_mask_pool`（`mask` / `allowed_idx` / `masked_idx`）与 `gold_idx`，`competing = |allowed| > 1 且 |allowed| < |candidates|`，与 `film.rs::is_competing` 的竞争组口径一致。

## 3. 三类竞争场景与家族切分

家族按布局整组切分，同 family 的全部 group、HTML 与配对只落在一个分区；HTML 文件名不在家族之间复用。

| 类别 | train | dev | verification |
| --- | --- | --- | --- |
| `form_same_geometry` 同几何表单竞争 | `form-stack-placeholder-train`（单列堆叠，仅 placeholder）、`form-grid-two-col-train`（网格双列） | `form-sided-label-dev`（无 placeholder，`<label for>` 侧置） | `form-split-review-verification`（通栏字段评审面板） |
| `card_same_name_button` 多卡片同名按钮竞争 | `cards-strip-inline-train`（横向 2-4 卡） | `cards-list-row-dev`（纵向 2-4 行） | `cards-masonry-verification`（双列不等高 3-4 卡） |
| `search_self_binding` B-A1 普通文本搜索 | `search-topbar-inline-train`（顶部内联表单） | `search-content-searchbox-dev`（内容列搜索框） | `search-sticky-header-verification`（吸顶头部表单） |

- 类别 1：`account` 与 `password` 的 `x/w/h` 逐值相等（`norm_box[0]`、`[2]`、`[3]` 相同），仅纵向位置与 `role_bits` 不同；反事实配对在同一候选池上翻转 `fill_account` / `fill_password` / `submit_form`，几何与属性完全相同。
- 类别 2：每卡一个同名按钮（`预览` / `打开` / `详情`），卡片内另有 `card_container` 与 `status_indicator` 锚点；仅 `anchor_active` 与容器归属区分目标。每个组含 1 个锚点状态（`__anchor_binding`，选当前前景锚点所在卡按钮）与每张露出的其它卡各 1 个容器归属状态（`__container_binding_slotN`，动词与合法池相同，仅 Goal 槽位选另一张卡）。组内配对全部翻转 Goal 槽位，几何与属性完全相同。
- 类别 3：每家族同时产出 `__6a`（触底加载中、`loading=1`、`terminal_source=0`）与 `__6b`（`terminal_source=1`、`collection_complete=1`）两组；含搜索框、页头干扰框 `site_input`（同为合法竞争候选）、提交钮、清除链接、旧/新结果区与状态指示。6A 只允许判 `unknown_loading`，禁止真达成/真无结果。

## 4. 配对口径

- `counterfactual_pairs`（`kind = goal_only_flip`）：同组、同候选池（逐字段 `deepEqual`）、`goal_vec` 双向翻转、`gold_idx` 相反。这是 L1 Goal 翻转与置换不变性的唯一配对口径。
- `anchor_contrasts`：卡片家族的跨组对照。布局几何逐值相同、`GoalCond` 完全相同，仅前景锚点与 `gold_idx` 改变。它用于检验锚点状态学习，**不是** Goal 翻转配对。
- `end_state_contrasts`：6A/6B 终点对照，标明 `expected_disposition = unknown_loading` vs `achieved_terminal`。

## 5. 统计（当前重建）

分区家族 / 组 / 候选 / 状态 / 反事实配对：train `4 / 10 / 80 / 28 / 20`，dev `3 / 9 / 76 / 25 / 17`，verification `3 / 7 / 64 / 21 / 15`。三类在每个分区均非空，且每类在每分区都有反事实配对。

## 6. 未覆盖（如实声明）

- 未接入真实网页采样；全部为本地静态夹具。
- 未生成风控/验证码/登录墙负例集与 `PAUSE_NEEDS_HUMAN` 命中样本（`docs/objectives/browser.md` §3 L2 的其余分母仍待补）。
- 未做 `frameId + docEpoch` 真实驱动隔离；`evidence_anchor` 只是夹具内声明的命名锚点。
- 未改共享 IR 结构、未改 `scripts/native/*.rs`、未生成或采用任何训练权重。
