---
name: nn-browser
description: "单一全局表、纯视口感知（[0, vw] x [0, vh]）与 12 算子纯拟人浏览器操作优先入口。用于网页结构化目标执行、视口批量提取、动作回执审计与双小时自进化飞轮观测。"
---

# nn-browser 纯视口拟人浏览器引擎

## 从任意项目检查真实页面

验收 localhost、其他项目首页或普通网页的可见文字，直接在当前目录用全局入口和已建立的独立 Ego 档案。只需要填目标 URL 和必须出现在前景的文字。不要自行编造 profileId。`iso-search` 是逻辑名，`nn-browser` 指独立档案绑定。已配置本机绑定时，直接运行 `nn-browser doctor --profile-id iso-search` 即可检查。显式环境映射优先。无需安装另一个浏览器，无需切到 NNAnything 仓库。

```sh
(
  set -eu
  umask 077
  export PATH="$HOME/.local/bin:/opt/homebrew/bin:$PATH"
  export NN_BROWSER_BACKEND=ego-browser NN_BROWSER_EGO_PROFILES='{"iso-search":"nn-browser"}'
  cli="$HOME/.local/bin/nn-browser"
  "$cli" doctor --profile-id iso-search
  goal=$(node -e 'const [url,expectedValue]=process.argv.slice(1);console.log(JSON.stringify({profileId:"iso-search",url,maxSteps:3,conditions:[{id:"visible",kind:"reach_text",expectedValue,required:true}]}))' -- "${PAGE_URL:?set PAGE_URL}" "${VISIBLE_TEXT:?set VISIBLE_TEXT}")
  out=$(mktemp -d)
  echo "$out"
  rc=0
  "$cli" run --db-path "$out/session.db" --goal "$goal" >"$out/run.json" || rc=$?
  cat "$out/run.json"
  id=$(node -p 'require(process.argv[1]).runId || ""' "$out/run.json")
  if [ -n "$id" ]; then
    "$cli" trace --db-path "$out/session.db" --run-id "$id" >"$out/trace.json"
  fi
  exit "$rc"
)
```

只把 `Achieved` 且相应条件满足作为文字可见证据。不能据此宣称整个页面、控制台或业务流程正常。仅检查首页时不要加入点击、输入或提交条件。遇风控、登录或支付交接即停。

| 首次失败 | 处理 |
| --- | --- |
| `DRIVER_SPAWN_ERROR` | 先查 `ls -l "$HOME/.local/bin/nn-browser" "$HOME/.nn-node/share/nn-browser/"` 和是否误设 `NN_BROWSER_DRIVER_PATH`。若旧版报仓库相对路径而安装目录有 driver.mjs 与 search-routes.mjs，保留原回执，用同一目标及绑定显式指定 `--driver-path "$HOME/.nn-node/share/nn-browser/driver.mjs"` 做一次启动诊断。 |
| `DRIVER_IO_ERROR` / EOF / SyntaxError | 保留 stderr 和回执，核对安装版二进制、Node、驱动和路由表是否配套。不要直接用 ego-browser 执行 driver.mjs 文件路径。 |
| stderr 含 `listen EPERM` 和 `/tmp/nn-ego-…/driver` | 桥接进程已启动，宿主拒绝本地套接字监听。记录环境权限限制，只有在已授权使用本机 IPC 的环境才可复测。不要重装驱动、改用个人档案或宣称页面不可用。 |
| `EGO_PROFILE_IS_DEFAULT` | Ego 当前把独立档案标记为默认。先从当前目录重跑全局 doctor，勿沿用历史错误。检查本机专用绑定和实际档案状态。不得使用默认档案或修改个人档案。 |
| `EMPTY_VIEWPORT` | 有限次数等待页面变化后仍无前景证据。保存 runId 和 trace，按观测不足处理，不标为目标不存在。 |
| `INVALID_EGO_PROFILE` / `EGO_PROFILE_NOT_FOUND` | 检查目标逻辑名和映射，确认独立档案存在且唯一。禁止改用默认档案。 |

引擎未能打开页面时，报告启动失败。其他工具的结果单独说明，不能代替 nn-browser 验收。以下标明仓库根目录的命令仅适用于 NNAnything 研发或对应场景。

适配新页面的搜索框、提交、结果列表或续取锚点时，先用 [nn-page-search](../nn-page-search/SKILL.md)。只填写页面目标并回放验收。缺少通用算子时单独交回开发，不在适配过程中修改驱动或规则表。

## Installation (schedule-neutral option)

Default install keeps the 2-hour flywheel LaunchAgent. To install the same binaries and driver without registering any timer or LaunchAgent, use the supported installer flag:

```sh
node application/browser-runner/install-global.mjs --skip-build --no-timer
```

`--no-timer` still copies the binary, the driver, `search-routes.mjs`, `kinematics.mjs`, the model, and the Skill. It skips plist staging and the `~/Library/LaunchAgents` write, and the JSON receipt reports `launchAgentPlist: null`, `intervalSec: null`, and `scheduleMode: null`. Copy the reported `driverPath`, `modelPath`, and binary paths as the installed identity. `package.json` `deploy:global` still installs both timers.

## Public publisher listings

Contract A supports these exact homepage URLs: `https://www.ithome.com/`, `https://www.theverge.com/`, and `https://techcrunch.com/`. Use the existing command:

```sh
nn browser extract_items '{"profileId":"iso-search","url":"https://www.ithome.com/","targetCount":1,"maxSteps":24}'
```

The Rust route data in `scripts/native/publisher-routes.json` contains article path grammars, not selectors. The Table Engine assigns canonical same-origin article URLs to exposed links. Query strings and fragments are excluded, not removed. This is read-only and does not follow article links or pagination. Existing STOP requirements still apply. Report the actual count and stop reason, and inspect the returned `data.runId` with `nn browser trace` and `items: true`.

## `page_read` — structured page content

Use `page_read` for a read-only extraction of visible content blocks from an HTTP(S) page. It returns ordered `heading`, `paragraph`, `code`, `table`, and `list_item` blocks collected from the main readable content. Navigation, header, footer, aside, and other page chrome are excluded. Repeated paragraphs are preserved in page order. The character budget is controlled by `maxChars` (default 12000; accepted range 1–60000).

Example goal:

```json
{"goalKind":"page_read","profileId":"iso-search","url":"https://example.org/article","maxChars":12000,"conditions":[{"id":"blocks","kind":"extract_items","targetCount":60,"required":true}]}
```

The result reports its stop reason and unassessed regions. An iframe or canvas is not read by this top-document extractor; those regions remain explicitly unassessed. A login, CAPTCHA, or payment wall pauses for human handling. A successful local HTTP fixture proves the tested extractor behavior only; it does not establish broad public-site compatibility. Respect site access limits and do not treat HTTP errors (including rate limits) as successful extraction.

| 任务场景 | 固定命令 | 说明 |
| --- | --- | --- |
| 执行普通网页目标 | 沿用上面的 Ego 环境和同名绑定，再用 `"$HOME/.local/bin/nn-browser" run --goal "$GOAL_JSON_OR_FILE"` | 任务库和 trace 路径须一致 |
| 按 `runId` 回放目标账本、每步算子与物理增量回执 | `/Users/fanzhang/.local/bin/nn-browser trace --run-id "$RUN_ID"` | 核对 `focusAcquired`、`echoMatched`、`scrollDelta`、`extractedItemsCount` |
| 查看 SQLite 状态与当前生效模型摘要 | `/Users/fanzhang/.local/bin/nn-browser table status` | 检查 `episodes`、`decision_steps`、`flywheel_cycles`、`conflict_records` |
| 校验 64 维纯视口特征零碰撞与零站点字符串泄漏 | `/Users/fanzhang/.local/bin/nn-browser verify-features` | 退出码 `0` 为零碰撞，退出码 `2` 为检测到冲突并已落表 |
| 查看 2 小时周期自进化飞轮状态、历史与冲突记录 | `/Users/fanzhang/.local/bin/nn-browser flywheel <status\|history\|conflicts>` | 普通业务执行无需手工触发重训 |

### 恢复独立 Ego 档案

已经有本机绑定时直接使用它。仅在新建独立档案已获授权且现有绑定不可用时，通过 Ego 官方增量导入入口，从临时空白 Chromium 数据目录创建名为 `nn-browser-isolated` 的档案。必须指定空白目录的 `--data-path`，不得导入个人数据或清除已有档案。`--no-default` 只控制系统默认浏览器，仍要单独验证 Ego 返回的新档案 ID、名称唯一和 `isDefault=false`。不得重复创建同名档案。

本机配置 `~/.nn-node/nn-browser-ego.json` 只保存 `alias`、`name`、`id` 三个字段，分别为 `iso-search`、`nn-browser-isolated` 和刚才核实的 SDK 档案 ID。仅本用户可写。不要把内部 ID 填入 Goal。无配置的旧安装继续按同名非默认 `nn-browser` 解析。绑定异常时禁止自动切换。恢复后用 doctor 和无副作用页面连续验证，再恢复原任务的已授权部分。任何提交都须按原任务授权单独判断。

## 1. 固定入口与硬红线

- 可执行文件：`/Users/fanzhang/.local/bin/nn-browser`（真实二进制位于 `~/.nn-node/bin/nn-browser`，薄驱动位于 `~/.nn-node/share/nn-browser/driver.mjs`）。
- 唯一状态库：`~/.nn-node/nn_browser_state.sqlite3`；唯一策略权重：`~/.nn-node/models/nn-browser-policy.nnbin`（`nnanything.browser.single-table-policy.encoder.v1`，自动加载，禁止手传旧版多模型目录）。
- `profileId` 必填。直接填写空值、`Default`、`Profile 1`、`personal`、`system`、`user` 会在启动前被拒绝。常规操作和测试使用独立档案。只有用户授权的微博和小红书真实只读搜索可按第 5 节显式绑定默认档案，禁止自动切换。

## 2. BrowserGoalSpec 精确 JSON 契约（不用猜）

```json
{
  "profileId": "iso-search",
  "url": "https://example.com/pricing",
  "sourceFamily": "pricing:plan_selection",
  "maxSteps": 48,
  "stopBeforePay": true,
  "allowNavBack": false,
  "submitOnEnter": false,
  "containerFilter": { "mustInclude": ["Pro Tier"], "mustExclude": ["Sold Out"] },
  "conditions": [
    { "id": "fill_q", "kind": "fill_slot", "slotName": "query", "expectedValue": "annual", "required": true },
    { "id": "pick_pro", "kind": "click_target", "expectedValue": "Select Plan", "required": true },
    { "id": "collect_rows", "kind": "extract_items", "targetCount": 50, "required": false },
    { "id": "verify_banner", "kind": "reach_text", "expectedValue": "Confirmed Pro Tier", "required": true }
  ]
}
```

`conditions[].kind` 固定为 5 类：
1. `fill_slot`：先点击可编辑输入框获取焦点，再逐字符拟人键入并核验视口回显 `currentValue == expectedValue`。
2. `click_target`：匹配前景暴露（`exposed`）且父容器不为 `excluded`/`unresolved` 的交互控件，执行贝塞尔轨迹点击并核验动作后增量。
3. `extract_items`：通过 `EXTRACT_VIEWPORT_BATCH` 批量非变异读取当前视口暴露条目并按 `itemKey` 去重落库，配合 `WHEEL_SCROLL` 多屏推进。
4. `dismiss_modal`：当前视口无阻断遮罩（`hasBlockingModal == false`）。
5. `reach_text`：当前视口前景可见文本包含 `expectedValue`。只观察对话框时，仅填写要看到的文字。只有当前对话框内可见的目标文字能解除该阻挡。无需点确认。明确指定弹窗点击时，要求唯一精确名称。支付、登录和验证码仍须交接。

## 3. 两层语义与 12 个全局原子算子

- Layer 1（纯视口人类感知）：严格裁剪 `[0, vw] x [0, vh]`（暴露宽高 `>= 4px`、`effectiveOpacity > 0.05`），屏外元素零泄漏；5 点 `elementsFromPoint` 前景命中见证区分 `exposed` 与 `occluded`；跨域 `iframe` / `<canvas>` 记入 `unassessedRegions` 覆盖缺口；内存 `WeakRef` 绑定 `(docEpoch, frameRev)`，动作前实时核验节点连通性、标签与前景命中，SPA 换节点时返回 `TARGET_STALE_AT_ACTUATION` 拒绝盲点并重采样。
- Layer 2（12 个纯拟人算子）：`OBSERVE_VIEWPORT`、`EXTRACT_VIEWPORT_BATCH`、`MOUSE_CLICK_AT`（贝塞尔微抖动轨迹）、`MOUSE_HOVER_AT`、`KEY_TYPE_TEXT`（焦点门控逐字输入，禁 `el.value`）、`KEY_PRESS_COMBO`、`WHEEL_SCROLL`（分段滚轮脉冲，禁 `scrollIntoView`）、`BROWSER_NAV_OP`、`WAIT_VISUAL_SETTLE`（锚定静止窗口，禁裸 `sleep`），以及硬门控终点 `STOP_ACHIEVED`、`PAUSE_NEEDS_HUMAN`、`STOP_UNACHIEVABLE`（含 4 次拒绝确定性熔断）。

## 4. 退出码与双小时无轮询自进化

- 退出码：`0` 为 `Achieved`；`1` 为参数或目标 JSON 错误；`2` 为特征碰撞或门禁未达标；`3` 为 `PausedHuman`（登录/验证码/支付屏障交接人类）或 `Unachievable`；`4` 为 `Rejected`（`profileId` 缺失或禁用 `Default`）。
- 双小时（7200s）自进化：由 macOS `launchd` `StartInterval = 7200` 定时单次触发 `nn-browser flywheel tick --promote-local`（无常驻 `sleep` 轮询）。执行当下冻结 1-step 64 维候选与客观 delta 回执（观测不全标 `incomplete` 绝不打标），按 5 条件门禁（独立 `verification` 非空、零特征碰撞、锚点零退化、`verification` 严格增益、重载前向一致 + 磁盘摘要 CAS）原子晋升。

`doctor --profile-id iso-search` 与 OPEN 复用档案检查，使用示例中的环境变量。它不打开页面，不测试页面内容，也不创建任务库。若失败，先看 errorCode。若已经发起 run，则按同一 db-path 和 runId 查 trace。每步的 legalCount、goalProgress、labelReason 分别表示可选动作数、必需条件是否有对应进展、监督依据。历史缺证保留 null。

只有完成目标且动作有对应必需条件进展时才产生自动正标签。旧的页面变化标签和终止标签保留在原库，排除出拟合。晋升要求独立验证中存在非课程、至少两个合法候选的决策，且其合法候选之间和整体验证都达到增益门槛。用 `nn-browser flywheel history` 查 competitiveVerificationGroups，历史未记录为 null。任务私有库与默认库分别统计。

## 5. 单次采集与风控中止

### 大模型发起搜索示范

在仓库根目录使用 Node 22 和已安装的 `~/.cargo/bin/appsdk-table-engine` v1（appsdk-table-engine，routecodex 修订 `ae45194cbfd7a55b6878e9078e9730a4e0630902`）。大模型将需求转成一个结构化目标。先预览计划，确认范围后执行，交给人审阅结果与停止原因。无需录制人工点击。

```sh
request='{"goal":"collect","source":"github","query":"rust","count":5}'
printf '%s' "$request" | node application/browser-runner/collect.mjs
# 以下命令仅用于已构建的仓库和独立 Ego 档案
out=$(mktemp -d)
printf '%s' "$request" | NN_BROWSER_BACKEND=ego-browser NN_BROWSER_EGO_PROFILES='{"iso-search":"nn-browser"}' \
  node application/browser-runner/collect.mjs --run --db-path "$out/search.db"
# 使用上述输出的 runId 设置 RUN_ID
dist/bin/nn-browser trace --db-path "$out/search.db" --run-id "${RUN_ID:?}" --items
```

- 预览只输出 BrowserGoalSpec。执行要求私有库路径，原样返回原生回执和退出码。审阅同一运行的去重条目、查询词、回执、后帧与风险状态。未达标须报告实际数量。示范不自动变成训练样本。
- `source` 支持 google、bing、baidu、duckduckgo、github、wikipedia、weibo、xiaohongshu。预览中 `followNextPage` 允许同词翻页，`loadMore` 允许同页加载。仅在授权包含这些动作时执行。媒体站沿下节的单独授权与绑定，不使用上面的测试档案。
- 普通表单用 `source:"page"`，预览和执行都加 `--page <模板文件>`。按 nn-page-search 的 `assets/search-links.json` 配置页面锚点，保留独立档案。仅替换查询词和目标数。微博、小红书及其子域不能用作普通表单入口。
- `count` 是正整数目标。可选 `object` 为微博 post、小红书 note、其他 result。`fields` 只声明最低需求，限 key、label、query，不裁剪回执，不支持作者、时间或全文。`constraints` 中 deduplicate 和 stopOnRisk 固定开启，传 false 被拒绝。

### 已授权的真实媒体搜索

使用同一版本的仓库原生入口和驱动。起始地址只接受一个非空查询参数，目标只接受一个 `extract_items` 条件。按任务替换搜索词并做 URL 编码。每站使用独立的私有数据库，不提交页面记录。只允许读取、滚动、等待及显式授权的同词下一页导航。遇到风控立即暂停，禁止重试或切换档案。不得用于沙箱、登录、点击或发布。

微博按需设置 `followNextPage:true`，步数上限为 480。页面耗尽后，仅跟随前景中唯一且再次核实的同源、同路径、同词、连续页码链接。不得手工拼接后续 URL。关闭翻页时步数上限仍为 200。小红书滚动加载，使用 `https://www.xiaohongshu.com/search_result?keyword=%E6%98%A5%E5%A4%A9`，去掉 `followNextPage` 并设置 `maxSteps:200`。

```sh
GOAL='{"profileId":"media-default","url":"https://s.weibo.com/weibo?q=%E6%98%A5%E5%A4%A9","followNextPage":true,"maxSteps":480,"conditions":[{"id":"items","kind":"extract_items","targetCount":200}]}'
NN_BROWSER_EGO_PROFILES='{"media-default":"Default"}' NN_BROWSER_BACKEND=ego-browser \
  dist/bin/nn-browser run --db-path "${TASK_DB:?}" --model-path dist/models/nn-browser-policy.nnbin \
  --driver-path "$PWD/application/browser-runner/driver.mjs" --goal "$GOAL"
```

在媒体搜索中，小红书加载后可在原查询上添加路径尾斜杠或 `type=51`，其他跳转停止。首屏等待期间持续核对前景风险。微博使用同一卡片中的可见帖子文本与时间链接，小红书使用同一卡片中的可见标题与封面链接。只保留规范链接、可见文本片段（最多 160 个字符）和查询词。未打开详情页，不能据此声称取得全文。

```sh
dist/bin/nn-browser trace --db-path "${TASK_DB:?}" --run-id "${RUN_ID:?}" --items
```

按同一 run 的 `itemKey` 去重。逐条核对 `evidenceStatus=observed`、查询词、提取步骤、回执与可见后帧。微博翻页时，按 `receiptId` 将每个已执行的 `BROWSER_NAV_OP` 与 `navigation` 逐一匹配，检查 `targetElemKey`、`source`、`href` 和 `arrived`。来源应与上一页衔接，实际到达地址须等于见证链接，条目 `page` 须与后帧 `docEpoch` 相符。最后一批可能使数量超过目标。未满 200 条、存在拒绝或缺少证据时保留原始结果，禁止合并多次运行补足数量。

### 普通链接搜索

在仓库根目录使用本次构建的原生入口和配套驱动。本机测试用 `EGO_TEST_ID=nn-browser`。驱动按名称唯一匹配并验证非默认状态，直接指定内部编号 `Profile 1` 仍会被拒绝。将普通搜索目标的 `profileId` 写为 `iso-search`，将 `TASK_DB` 指向任务私有数据库。测试不得绑定个人或默认档案。

```sh
export NN_BROWSER_EGO_PROFILES="$(node -e 'console.log(JSON.stringify({"iso-search":process.argv[1]}))' "${EGO_TEST_ID:?}")"
NN_BROWSER_BACKEND=ego-browser dist/bin/nn-browser run \
  --db-path "${TASK_DB:?}" --model-path dist/models/nn-browser-policy.nnbin \
  --driver-path "$PWD/application/browser-runner/driver.mjs" --goal "$GOAL"
NN_TEST_EGO_PROFILE="${EGO_TEST_ID:?}" node --test --test-name-pattern "Ego submits" tests/nn-browser-single-table.test.mjs
```

最后一条只验证本机受控页的搜索与 200 条回放。没有设置测试档案时，该用例跳过。遇到 `EGO_PROFILE_NOT_FOUND` 或 `INVALID_EGO_PROFILE` 时停止并核对绑定，不切换档案或浏览器。

在 NNAnything 仓库根目录运行。已确认页面有具名输入框、明确提交按钮和唯一结果区时，可使用独立临时 Chrome。指定本机 Playwright 模块的绝对路径。`NN_BROWSER_BACKEND=http-viewport` 让原生入口使用 Node 启动仓库驱动，`NN_BROWSER_PLAYWRIGHT` 显式选择 Chrome。不会读取个人浏览器登录态。

```sh
NN_BROWSER_BACKEND=http-viewport NN_BROWSER_PLAYWRIGHT="$PLAYWRIGHT_PATH" \
  /Users/fanzhang/.local/bin/nn-browser run \
  --driver-path "$PWD/application/browser-runner/driver.mjs" --goal "$GOAL"
```

以下为目标片段，需按实际站点填写并加入独立 profileId、url 和 maxSteps。只能在已确认该路径前缀唯一标识搜索条目时使用。页面结构不符时保留缺口。

```json
{
  "searchResults":{"slotName":"q","submitId":"submit","queryParam":"q","path":"/search","itemPathPrefix":"/post/"},
  "conditions":[
    {"id":"query","kind":"fill_slot","slotName":"q","expectedValue":"spring"},
    {"id":"submit","kind":"click_target","expectedValue":"Search"},
    {"id":"items","kind":"extract_items","targetCount":200}
  ]
}
```

提交时要求命名控件前景回显匹配。结果地址必须同源、路径一致且查询参数唯一并精确相等。只采集 main 内有可见正文、同源且路径前缀匹配的新链接。跳过含查询串的条目链接、既有节点和外站链接。忽略片段去重，回放字段为 key、label 和 query。站点复用节点、未提供稳定路径或依赖登录时，不能据此宣称覆盖。运行本地对照可用 `NN_TEST_PLAYWRIGHT="$PLAYWRIGHT_PATH" node --test --test-name-pattern "Chrome submits" tests/nn-browser-single-table.test.mjs`。

### 单次验收

只用已确认的独立 Profile 和目标。对已具备稳定 itemKey 的列表，把 `extract_items` 的 `targetCount` 设为 200，`maxSteps` 设为 200。搜索还需独立核验提交的查询、结果页面和逐条归属。仅输入回显、页面文字出现或累计数量都不足以证明搜索成立。普通网页缺少条目标识时报告缺口。

在 shell 中把已核准的 BrowserGoalSpec JSON 赋给 GOAL，按下列方式只运行一次。回放只读本地数据库。回执可能包含页面内容，请在私有目录保存。

```sh
(
  set -eu
  umask 077
  out=$(mktemp -d)
  echo "$out"
  cli=/Users/fanzhang/.local/bin/nn-browser
  export NN_BROWSER_BACKEND=ego-browser NN_BROWSER_EGO_PROFILES='{"iso-search":"nn-browser"}'
  rc=0
  "$cli" run --goal "${GOAL:?missing BrowserGoalSpec}" >"$out/run.json" || rc=$?
  case "$rc" in 0|3) ;; *) cat "$out/run.json" >&2; exit "$rc";; esac
  id=$(node -p 'require(process.argv[1]).runId' "$out/run.json")
  "$cli" trace --run-id "$id" --items >"$out/trace.json"
  node -e 'const r=require(process.argv[1]); console.log(r.runId,r.status,r.stopReason,r.items.length,r.items.filter(x=>x.evidenceStatus==="unknown").length)' "$out/trace.json"
  exit "$rc"
)
```

- 看到风控、验证码或账号安全提示立即停止。返回 `PausedHuman` / `RISK_CONTROL_DETECTED` 时保留先前结果并交接人类。禁止自动重启、重试、拖动验证或补数。即使达到目标数也不能报成功。图形、跨域区域和未覆盖提示可能无法判定。
- 默认回放不含条目正文。显式 `--items` 返回首次提取的条目，按 `itemKey` 去重。只有 `observed` 才可解析 `fieldsJson`，并用 `stepIdx`、`receiptId`、`frameId` 查同次提取。缺证为 `unknown`。同一站须在同一 run 内无错误完成，禁止跨次拼接。

## 通用网站只读搜索

在仓库根目录用已构建的 CLI 和当前驱动。独立 Ego 档案名必须为 `nn-browser`。按下表对查询词做 URL 编码，只替换 Q。直接打开结果页，不点击结果，不操作登录或挑战。匹配规则由 `application/browser-runner/search-routes.mjs` 的 `searchRoutes` 维护。

| 范围 | 起始 URL |
| --- | --- |
| Google | `https://www.google.com/search?q=Q` |
| Bing | `https://www.bing.com/search?q=Q` |
| 百度 | `https://www.baidu.com/s?wd=Q` |
| DuckDuckGo | `https://duckduckgo.com/?q=Q` |
| GitHub 仓库 | `https://github.com/search?q=Q&type=repositories` |
| 英文维基百科全文 | `https://en.wikipedia.org/w/index.php?search=Q&fulltext=1` |

```bash
(
  set -eu
  umask 077
  out=$(mktemp -d)
  echo "$out"
  export NN_BROWSER_BACKEND=ego-browser NN_BROWSER_EGO_PROFILES='{"iso-search":"nn-browser"}'
  goal='{"profileId":"iso-search","goalKind":"web_search","url":"https://github.com/search?q=rust&type=repositories","followNextPage":true,"maxSteps":120,"conditions":[{"id":"items","kind":"extract_items","targetCount":50}]}'
  rc=0
  dist/bin/nn-browser run --db-path "$out/search.db" --model-path dist/models/nn-browser-policy.nnbin \
    --driver-path "$PWD/application/browser-runner/driver.mjs" --goal "$goal" >"$out/run.json" || rc=$?
  cat "$out/run.json"
  case "$rc" in 0|3) ;; *) exit "$rc";; esac
  id=$(node -p 'require(process.argv[1]).runId' "$out/run.json")
  dist/bin/nn-browser trace --db-path "$out/search.db" --run-id "$id" --items >"$out/trace.json"
  exit "$rc"
)
```

只接收一个必需的 `extract_items` 条件。目标数为正整数，按视口批量返回，末批可能超过目标。默认仅在本页滚动。Google、Bing、GitHub 仓库和英文维基百科可显式开启 `followNextPage:true`，上限 480 步。百度和 DuckDuckGo 请省略此字段。禁止拼接下一页地址或跨运行补数。

页底仅跟随前景中唯一、再次核实、同源同词的下一页链接。Bing 还要求相邻数字页码指向同一偏移量。缺少证据时保留已有结果，不能据此断言全站已读完。遇风险立即停止并交接。

### 同页加载更多

DuckDuckGo 英文结果页可通过 `loadMore:true` 明确允许点击“More Results”。此选项与 `followNextPage:true` 互斥。其他站点不支持此选项。使用上一节的独立档案和执行脚本，将 `goal` 替换为下列内容。

```bash
goal='{"profileId":"iso-search","goalKind":"web_search","url":"https://duckduckgo.com/?q=rust+programming+language","loadMore":true,"maxSteps":120,"conditions":[{"id":"items","kind":"extract_items","targetCount":50}]}'
```

引擎先提取当前结果。到页底后，只允许点击唯一、可见、可用且文字匹配的加载按钮。移动鼠标后再次核对目标和风险。未提取到新的去重链接时，不会再次点击。部分结果不足目标时按实际状态报告，不将无新增解释为全站耗尽。

回放时按 `fieldsJson.batch` 分组。首批为 1，后续批次对应 `steps` 中已执行的 `MOUSE_CLICK_AT`。逐项检查提取步骤及回执，只有后续批次出现新增链接才说明加载取得进展。点击回执本身不证明新增结果。

### 搜索结果回放

只读取 `observed` 条目的 `fieldsJson`，核对 `engine`、`query`、可见标题片段 `label` 和去重键 `key`。`linkKind=redirect` 仅表示引擎跳转引用，可能依赖原页面。`direct` 表示直接地址。两类均未验证落地页。开启翻页后按 `page` 分组，在 `trace.json` 中用 `navigation[].receiptId` 对应实际操作，核对 `source`、`href`、`arrived` 的查询词与连续页码或偏移量。回执省略引擎临时参数，维基百科可能追加 `ns0=1`。另查 `refusalCount`，如实报告中途拒绝。

## Full-Lifecycle v2 Capabilities (Phases B1–B6)

- **Waterfall Feed Cruise & Selective Card Drill-Down (`browse`)**:
  `nn-browser browse --url <http(s)://...> [--profile-id <isolated-id>] [--cards <1..50>] [--drill-top <0..10>] [--filter <kw>] [--max-slides <1..12>] [--comments-top <0..20>] [--resume-token <tok>]`
- **3-Tier Profile Isolation & Zero-Plaintext `vault://` Handles**:
  Personal browser profiles (`Default`, `Profile 1`, `Personal`, `System`, `User`) are hard-refused (`RC=4`). Use `isolated-*` (`Tier0_Ephemeral`) for anonymous runs and `scoped-*` (`Tier1_ScopedAccount`) with `vault://<namespace>/<key>` handles (resolved exclusively at driver typing time via `NN_BROWSER_VAULT_JSON`) for authenticated sessions.
- **4 Modular `NNBIN v2` (`16+64` FiLM) Cartridges (`chips`)**:
  `nn-browser chips <status|sync|permute-check> [--chips-dir <p>] [--foundry-dir <p>] [--rounds <n>]` manages `op-slot-bind`, `op-trigger-actuate`, `op-card-disambig`, and `op-stack-and-phase` in `~/.nn-node/chips/nn-browser/`.
- **Online `oMLX` Pure-Viewport Teacher & Closed-Loop Foundry Flywheel (`foundry`)**:
  Pass `--teacher-url <http://127.0.0.1:PORT/v1/chat/completions>` (or `NN_BROWSER_TEACHER_URL`), `--teacher-tau <0..1>`, optional `--teacher-force`, and `--teacher-timeout-ms <500..120000>` on `nn-browser run` to escalate low-margin/stalled (or forced) competing steps via zero-secret, zero-URL `nnanything.nn-browser.teacher-viewport-ir.v1` with non-thinking fast JSON (`chat_template_kwargs.enable_thinking = false`, `<think>` stripping, and `teacherFailureReason` trace diagnostics). Distill and evolve cartridges via `nn-browser foundry <harvest|amplify|evolve> [--foundry-dir /Volumes/Intel/nn-browser-foundry] [--chips-dir ~/.nn-node/chips/nn-browser]`.
- **Bounded Flywheel Incomplete-Step Growth Control (`flywheel compact`)**:
  `FLYWHEEL_INCOMPLETE_RETENTION_RULES` enforces a hard cap on `incompleteSteps` (`incompleteCap = 32` by default, configurable via `NN_BROWSER_MAX_INCOMPLETE_STEPS` or `--max-incomplete <n>`) automatically on every `run`, `flywheel label`, and `flywheel tick`, while preserving 100% of curriculum anchors and verified `labeledSteps`. Run `nn-browser flywheel compact [--max-incomplete <n>] [--max-failed-episodes <n>] [--vacuum] [--db-path <p>]` for explicit compaction + `.memory` orphan sweep + SQLite `VACUUM`.
- **Isolated `read --profile-id` & Inner Scroll Pane Kinematics**:
  `nn-browser read --url <http(s)://...> [--profile-id <isolated-id>]` accepts explicit isolated profile aliases (refusing personal profiles with `RC=4`) and automatically scrolls mdBook / SPA inner `overflow-y: auto|scroll` primary panes when `document.documentElement` is `overflow: hidden`.

### Sealed installer and page_read evidence

Use `node application/browser-runner/install-global.mjs --skip-build --no-timer --from-commit <reviewed-sha>` (or `--no-schedule`) only after review. The installer rejects dirty sources, source input hash mismatches, and a dist binary that differs from the revision-recorded `DIST_SHA256`. `--verify-source-only` checks the seal and exits without copying. The receipt binds source and installed hashes. Before any live replacement, the full real foundry set must pass isolated sync and permute-check. There is no foundry bypass flag. A denied evaluator receipt must be repaired through foundry evaluation/publication, never by editing `allowed`.

`page_read` blocks expose `contentRoot` (`article`, `main`, `[role="main"]`, or `body`) and raw `landedUrl`. Semantic regions never carry `contentFallback: body`. `publishedAt` and `publishedSource` use observed article:published_time metadata first, then visible datePublished time datetime, then publication-labelled visible text. Values are raw; no timezone is assigned. `publishedMeta` is separate metadata evidence. `publishedVisible` and `publishedVisibleSource` expose a visible timestamp in the semantic region, which alone does not establish original publication. `publicationEvidence` reports observed/absent metadata, visibleTimestamp and originalVisibleTimestamp. Missing timestamp values are omitted. Generic dates do not become publishedAt.

### Declared publisher read region

Some publishers wrap the article in a plain `div` and expose no native `article`, `main`, or `[role="main"]` element. `scripts/native/publisher-read-regions.json` holds the declarative read-region rows; each row is an exact landed origin, an article path grammar, one region selector, and one timestamp field selector. The Rust Table Engine selects a row uniquely for the landed URL of a `page_read` goal; the driver only applies the declaration and reports the observation. A selector never leaves the table.

`contentRoot` then reports `declared_region` and no `contentFallback` field is present. The declared timestamp field contributes `publishedDeclared` / `publishedDeclaredSource: "declared_region:publication_field"` and `publicationEvidence.declaredField`. A declaration applies only when the page has no native semantic element and the selector matches exactly one visible element; zero or several matches leave the existing native scope, including `contentFallback: body`. A query string or fragment on the landed URL never selects a region.
