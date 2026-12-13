---
name: nn-page-search
description: "用 nn-browser 适配新页面的搜索框、提交按钮、结果列表和续取锚点。用户要求适配页面搜索、复用搜索流程、排查页面改版或只填配置时使用。只交付目标 JSON 和回放证据，算子开发另行处理。"
---

# 页面搜索适配

一次适配只做两件事。把已观察到的页面锚点填入现有目标，再用真实入口验证。交付可复用的 `goal.json` 和验收记录。不得编辑驱动、站点表、模型、测试、工作流或本 Skill，不写站点脚本、选择器解析器或补丁。

## 先选现有流程

| 已有证据与目标 | 直接复用 | 验收边界 |
| --- | --- | --- |
| 已支持的搜索结果页，用户允许直达 | [nn-browser 通用网站只读搜索](../nn-browser/SKILL.md#通用网站只读搜索) 的 `web_search` | 只验证结果读取，不声称操作过首页搜索框 |
| 用户明确授权的微博或小红书真实搜索 | [媒体搜索](../nn-browser/SKILL.md#已授权的真实媒体搜索) | 档案例外只适用于授权范围，不用于新页面适配 |
| 新页面有具名输入、明确提交、同源结果地址和稳定条目路径 | [普通链接模板](assets/search-links.json) | 输入回显 → 提交 → 结果地址与查询一致 → 提取去重 → 达到数量或停止 |
| 页面只提供查询相关的可见反馈，目标仅要求确认提交 | [提交确认模板](assets/search-confirm.json) | 只能证明提交和反馈。若用户要求提取，仍须报告提取缺口 |

优先复用已验证的同页配置。用户要求实际操作输入框时选择表单流程。新页面不要指定 `web_search` 来猜测站点支持。两个模板里的 `example.invalid` 必须换成已确认的入口。

每种页面布局保留一份脱敏的 `goal.json`，直接用现有 BrowserGoalSpec 作为适配文件，不另建映射表。入口、槽名、按钮文字、结果路径和前缀属于页面配置。查询词、数量和步数属于本次任务。换词只改输入值和相关的确认文本，换站才重新核对页面锚点。不要把示例域名、`q`、`Search` 或 `/post/` 当作默认值。

## 按证据填锚点

先看用户给的页面、已授权的前景观测或同一页面已有回执。首次适配先核对搜索前的可见输入和提交控件，再对照同一查询的结果地址和至少两个可见详情链接。已有库可用下方只读命令取证。只有截图时，槽名和链接通常仍缺测。不要为发现控件试点多个按钮。不要保存屏幕坐标、运行时元素编号、会话参数或用户资料作为锚点。

| 锚点 | 证据 | 填写位置 |
| --- | --- | --- |
| 入口 | 确认允许访问的搜索页，输入框初始为空或已等于目标 | `url`。普通测试固定 `profileId=iso-search` |
| 输入 | 目标可编辑且唯一，前景回执有 `target_slot_name` | `fill_slot.slotName` 与 `searchResults.slotName` 同值。查询词填 `fill_slot.expectedValue` |
| 提交 | 唯一可操作控件的实际标签，输入后可启用 | `click_target.expectedValue`。保留 `id=submit` 与 `searchResults.submitId=submit` 配对 |
| 结果地址 | 已确认提交后的同源路径和唯一查询参数，如 `/search?q=spring` | `searchResults.path=/search`，`queryParam=q`。输入槽名与 URL 参数名分别取证 |
| 结果条目 | 结果位于 main 内，多个可见同源详情链接具有专属前缀，如 `/post/1` 与 `/post/2`，导航和推荐项不共用 | `searchResults.itemPathPrefix=/post/`，首尾保留斜杠，不能填根路径。含查询串的条目链接、旧链接、站外链接不计入 |
| 数量 | 本次用户要求 | `extract_items.targetCount` 填正整数。先用小目标校验绑定，再独立完成正式数量，末批可能超出 |
| 提交反馈 | 提交前不存在、提交后新出现且能对应本次查询的可见文本 | 仅确认模板使用 `reach_text.expectedValue`。核对真实提交动作，不能只看文本命中 |
| 续取 | 观察到的页面行为和已有支持范围 | 普通链接模板只滚动。已支持站点按主 Skill 选 `followNextPage` 或 `loadMore`，不得同时开启，不能为新页面自造 URL 或按钮绑定 |

同名按钮无法区分、输入框有其他旧值、结果标识不稳定或没有可确认的搜索范围时，不盲试。已有输入值直接匹配时只报告回显，不声称重新键入。模板中的 `id` 是条件之间的引用，不是网页元素 ID。

## 使用现有命令

在 NNAnything 根目录使用同版本的 CLI、驱动和权重。将填好的配置放在仓库外私有目录，令 `GOAL_FILE` 指向该文件。下面是固定执行命令，不为不同页面写脚本。使用 `jq` 把 JSON 压成单个参数，避免换行进入驱动消息。每次运行保留独立目录。

```sh
(
  set -eu
  umask 077
  goal=$(jq -ce . "${GOAL_FILE:?}")
  out=$(mktemp -d)
  echo "$out"
  export NN_BROWSER_BACKEND=ego-browser NN_BROWSER_EGO_PROFILES='{"iso-search":"nn-browser"}'
  rc=0
  dist/bin/nn-browser run --db-path "$out/search.db" --model-path dist/models/nn-browser-policy.nnbin \
    --driver-path "$PWD/application/browser-runner/driver.mjs" --goal "$goal" >"$out/run.json" || rc=$?
  cat "$out/run.json"
  case "$rc" in 0|3) ;; *) exit "$rc";; esac
  id=$(jq -er .runId "$out/run.json")
  dist/bin/nn-browser trace --db-path "$out/search.db" --run-id "$id" --items >"$out/trace.json"
  exit "$rc"
)
```

已有任务库可只读核对输入和按钮。把 `TASK_DB` 指向该次运行的私有 `search.db`。仅对单次运行库使用下面的查询，按帧判断按钮是否在输入后启用。

```sh
sqlite3 -readonly -header "${TASK_DB:?}" "SELECT frame_id,tag,target_slot_name,visible_label,enabled FROM viewport_elements WHERE exposure_state='exposed' AND tag IN ('input','textarea','button') ORDER BY frame_id"
```

## 判断是否交付

1. 先检查风险。登录、验证、账号安全提示或 `PausedHuman` 出现时立即停止并保留已有结果。禁止重试补数、切档案或自动操作验证控件。
2. 核对 `goalLedger`、`steps` 和结果。普通链接流程要求提交前查询一致、提交动作已执行、提交后才出现匹配结果。逐条核对 `evidenceStatus=observed`、`fieldsJson.query`、标题、路径、唯一键和 `stepIdx/receiptId/frameId` 对应提取操作的后帧。计数使用一次运行内的唯一键。
3. 只有状态达成、观测完整且目标证据齐全才报告通过。列出实际数量、拒绝次数、`runId` 和本地文件位置。未达数量、空结果或无法继续均保留实际状态，不推断全站耗尽。
4. 锚点错了，只凭新证据更新配置并重验。若在已确认页面上仍需新增动作、任意 CSS 选择器、跨域读取、新的条目身份规则或新的续取机制，结束适配并交回独立开发缺口。不要边适配边改引擎。

交回时给出页面范围、可直接复用的目标文件、已证实的锚点、首次偏离步骤与回执、实际结果和缺少的能力。仅当现有算子确实无法表达时标记算子缺口。缺测、风控和页面零结果各自保留，不能作为新增算子的依据。
