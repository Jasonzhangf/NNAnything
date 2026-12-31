# Agent 手部实用化升级（`nn-code` + `nn-browser`）详细设计与评估蓝图

状态：实施蓝图（已过独立设计审查并完成修订，纯设计文档，尚未改代码或权重）。
关联真源：总纲 [unified-reasoning-roadmap-and-contract.md](../unified-reasoning-roadmap-and-contract.md)｜CLI 蓝图 [cli.md](cli.md)｜Browser 蓝图 [browser.md](browser.md)｜共享底座 [shared-core-nnbin-v2-and-flywheel.md](shared-core-nnbin-v2-and-flywheel.md)｜架构合同 [design.md](../design.md)｜演进合同 [model-evolution.md](../model-evolution.md)。

## §0 背景与实测痛点基线（2026-12-26）

本蓝图基于 2026-12-26 对本机安装态 `~/.local/bin/nn-code` 与 `~/.local/bin/nn-browser` 的真实任务实测结果编制，解决两只手在代码搜索/阅读准备与网页搜索/正文阅读/折叠交互上的核心断点，目标是逐步减少离散多轮 `rg` + `read_file` 与 `search_web` + 浏览器脚本拼装。

### §0.1 `nn-code` 实测基线（9 组查询）

| 实测项 | 实际结果与证据 | 阻塞日常 Coding 的痛点 |
| --- | --- | --- |
| `symbols --scope lib/core/conditions.ts --symbol readBit,branch --declarations-only` | `RC=0`，34ms/19ms，返回行号 `42..44` 与 `78..86` | 无源码签名与函数体，查完仍必须补一轮 `read_file`/`sed` |
| `calls --scope lib --language ts --symbol readBit --max-depth 2` | `RC=0`，807ms，37 条调用边，stdout 高达 `24,773` 字节 | 输出臃肿，吃满上下文 Token；`--compact` 在 `scripts/native/nn_code.rs:1184` 当前是空操作（历史 `application/cli-runner/nn-code.mjs:86` 曾仅指单行 JSON） |
| `discover-verify --scope scripts/native --language rust --symbol train_film`（S1 隔离树） | `RC=0`，67ms，5 处确证，`unrelatedGaps` 刷出大量 `RUST_UNRELATED_MACRO_OBSERVED` | 无关宏告警噪音严重干扰主判断 |
| `symbols --scope lib/core --language ts`（缺 `--symbol`） | `RC=4 MISSING_SYMBOL` | 不知道精确符号名时无法列出模块导出清单 |
| `search --scope lib --pattern "read.*Bit"` | `RC=1 not_found`，回退 `looseMatches` 混入 `readonly` | 不支持正则检索 |
| `discover-verify --scope lib --symbol readBit`（缺 `--language`） | `RC=4 MISSING_LANGUAGE` | 目录级查询不能自动按后缀分派多语言 |
| `value-flow --scope lib/core/conditions.ts --language ts --symbol bits --direction sink` | `RC=1 not_found` | 局部变量缺自动声明锚点解算辅助（默认契约强制锚点） |
| `flywheel status` | `trainGroups: 456`，`devGroups: 0`，`verificationGroups: 0`，84 条 `LABEL_EVIDENCE_VERSION_CHANGED` | 安装态飞轮未闭合（由 S1-B/C1–C3 另行收口，本蓝图不重复设计） |

### §0.2 `nn-browser` 实测基线（4 组真实任务）

| 实测项 | 实际结果与证据 | 阻塞日常搜索与网页操作的痛点 |
| --- | --- | --- |
| Wikipedia `web_search`（`neuro-symbolic AI`，`targetCount=5`） | `RC=0`，2s，2 步 `Achieved`，5 条标题+URL，`legalCount=1` | 结果缺少页面可见摘要 `snippet`，无法按摘要筛选 |
| Bing `web_search`（`FiLM feature-wise linear modulation paper`，`targetCount=5`） | `RC=0`，6s，6 步 `Achieved`，8 条链接（首条 `arxiv.org/abs/1709.07871`），`legalCount=1` | 同上；且必须两段式调用（`run` -> `trace --items`）才能取回条目 |
| 读取 `https://en.wikipedia.org/wiki/Neuro-symbolic_AI` 正文 | `RC=3 Unachievable`，8s，连滚 10 屏，`extractedItemsCount=0` | `BrowserGoalSpec` 仅有 5 类条件，无任意网页正文提取能力 |
| Wikipedia 首页 `fill_slot("search")` + `click_target("Search")` | `RC=3 Unachievable`，连滚 5 屏至 `scrollY=2999` 放弃 | `vw=1015` 下首屏 0 个 `<input>`，搜索框折叠在 `a[visible_label="Search"]` 后，引擎不会先展开再输入 |
| 通用调用路径 | 每次须设环境变量、`mktemp`、`--db-path`、`run`、`trace --items` | 10 行 shell 样板阻碍高频使用 |

## §1 架构红线、五层归属与设计三问

### §1.1 硬约束（对齐总纲 §2 与 §3）

1. L1 闭集算子零新增：`nn-code` 保持 `scripts/native/encoder64.rs:68-81` 既有 12 个 `AtomicOp` 变体（槽位 `5..=16`，含 `STOP_INCOMPLETE`；注：总纲 §3 与 `docs/implementation/cli.md:9` 历史口径写 Code 11，本蓝图严格以源码 `OPERATION_SPECS` 现有 12 项为准，零新增零删减，历史文档差异单列核对）；`nn-browser` 保持 `scripts/native/browser_tables.rs:106-120` `BrowserOp::ALL` 既有 12 个变体零新增。
2. L3 输出头零新增：不扩张 TS `stage2-13x38` 矩阵，不新增输出头行。H5 依赖 `NNBIN v2`（FiLM 共享主干 + 新特征/IR 编码，当前 `scripts/native/nnbin.rs` 仍为 v1，`scripts/native/browser_features.rs:14-79` 64 槽位已满），所有神经策略候选在通过总纲 §6 五道门禁前保持 `uncalibrated / not_applied`。
3. 零新增站点硬编码：严禁向 `application/browser-runner/search-routes.mjs` 新增任何站点 CSS 选择器（`frozen/no-new-sites`）。
4. 向后兼容硬契约：默认 stdout JSON schema（`nnanything.nn-code.single-table.v1`、`nnanything.nn-code.search.v1`、`nn-browser run` 默认回执）保持字段兼容，不破坏既有测试（含 `tests/nn-code-single-table-flywheel.test.mjs:866-890`）、仓外 `/Volumes/extension/playground/proj-cb4a27fd/s1-run-20261224/b66/collect.mjs:39-57`（注：非仓内 `application/browser-runner/collect.mjs`）与历史消费脚本；新增紧凑/上下文/内联/自动锚点能力均为显式 opt-in 参数或新增 L2 快捷子命令。
5. 只读与安全边界：`nn-code` 保持只读代码分析，禁止自由改码、任意 shell 执行与 `rg -L`/`--follow` 符号链接跟随；`nn-browser` 严格要求独立非默认 `profileId`（默认 `iso-search`），对 `goalKind == "page_read"` 在 Rust 与 JS 双边界强制只允许 `http://`/`https://`（禁 `file://`、`javascript:`、`data:` 与 userinfo），遇登录/验证码/支付/风控立即 `PausedHuman` 停机交接。
6. 全量样本入库与数据飞轮硬原则：全部日常与生产调用默认落盘唯一全局 SQLite WAL 权威库（`nn-code`：`~/.nn-node/nn_code_state.sqlite3`；`nn-browser`：`~/.nn-node/nn_browser_state.sqlite3`，复用既有 WAL 与 5s `busy_timeout`），完整写入 `episodes` / `decision_steps` / `receipts` / `viewport_frames` / `extracted_items`，严禁在快捷子命令中默认使用 `mktemp` 临时库并在退出时删除真实运行样本。仅自动化 CI/单测显式传 `--db-path <tmp>` 隔离测试数据，防止污染生产飞轮池。确定性/只读路径（`symbols --list`、`search --regex`、`page_read`）同样写入 episode 与回执并显式打标（如 `model_id = "deterministic_scan"` / `LITERAL_SEARCH_RECEIPT`、`flywheel_queued = 0`），既支持定期日志检查与缺口审计，又不污染神经监督标签。

### §1.2 H1–H6 五层扩展律落点表

| 编号 | 能力项 | 所属层级 | 复用的既有算子/表 | 是否改模型权重 |
| --- | --- | --- | --- | --- |
| H1 | `nn-code` 紧凑输出与源码上下文内联 | L2 CLI 投影 + L0 确定性只读切片 | `AtomicOp` 不变；`scripts/native/code_chips.rs`（混合副作用 `StaticChain`，非 `@chip:circuit-pure`）不改动 | 否（确定性输出层） |
| H2 | `nn-code` 探索式检索（`--list` / `--regex` / 跨语言自动分派 / `--auto-anchor`） | L2 CLI 编排 + `@table:protocols` | `RG_EXACT` / 只读扫描；`code_chips.rs` 不改动；明确不计模型成绩 | 否（确定性工具层） |
| H3 | `nn-browser` `--inline-items`、6 个 `web_search` 路由通用卡片 `snippet`、`search`/`read` 快捷子命令 | L2 CLI 包装 + L0 观测字段补充 | `EXTRACT_VIEWPORT_BATCH`；不改 `search-routes.mjs` 站点集合 | 否（确定性观测/CLI 层） |
| H4 | `nn-browser` 任意网页正文提取 `goalKind: "page_read"` | L0 DOM 正文块投影 + L2 目标路由 | 复用 `extract_items` 条件与 `EXTRACT_VIEWPORT_BATCH`、`WHEEL_SCROLL` | 否（首版复用既有策略；不冒称新训练成果） |
| H5 | `nn-browser` 折叠控件先展开后输入 + FiLM 多候选竞争 | L0 通用触发线索 + L2 表规则 + L3 `NNBIN v2` FiLM 候选 | 复用 `MOUSE_CLICK_AT`、`KEY_TYPE_TEXT`、`WHEEL_SCROLL`；须基于 `NNBIN v2` IR 或 `encoder.v2`（前置依赖，见 §7.2） | 是（独立离线候选，保持 `uncalibrated/not_applied`） |
| H6 | L2 受控两跳组合 `search -> read-top K` 与双“手”闭环验收 | L2 DAG 组合（`workflows/browser-search-read.graph.json`） | 串联 H3 `search` 与 H4 `read` 独立会话 | 否（确定性 SESE DAG 编排） |

### §1.3 `nnanything-design` 三个必答问题

1. 去掉 NN 后剩下什么？
   - H1–H4 与 H6 全属确定性 L0 观测投影、只读工具编排与 L2 输出包装，必须如实标明 `deterministic_harness`，禁止计入模型训练成绩。
   - H5 去掉 NN 后仅剩候选掩码与合法触发器枚举（`reveal_trigger`、`WHEEL_SCROLL`、`STOP_UNACHIEVABLE`）；真正交由 NN（`NNBIN v2` FiLM 共享主干）学习的是：给定 Goal（如“输入搜索词”）与当前视口多候选（展开触发器 vs 其他图标按钮 vs 滚动 vs 放弃），在 `legalCount >= 2` 竞争状态下选中正确动作。
2. 什么证据能抓错？
   - H1：对比 `--compact` 与默认输出字节数、验证 `contextLines`/`body` 行号与真实文件 `sed` 逐字节一致、验证超长函数触发 `bodyTruncated: true` 且不越界、验证 `file_blake3` 按 `sha256_hex` 实际检测漂移（而非误报全量 `stale_since_verify`）。
   - H2：含逗号正则 `read.{1,4}Bit` 不被 `split_csv` 截断；非法正则必返 `RC=4 INVALID_REGEX`（区别于 `rg` 其他 exit 2 错误）；超长超时/海量命中触发 `RG_TIMEOUT`/`RG_HIT_LIMIT`；跨语言目录覆盖 `.rs` 与 `.ts`/`.js` 且不双扫、诚实列出 `skippedExtensions[]`；默认 `value-flow` 无锚点仍保 `RC=2`（`tests/nn-code-single-table-flywheel.test.mjs:866-890`），仅 `--auto-anchor` 启用智能解算且多绑定返回 `candidateAnchors[]`。
   - H3/H4：Wikipedia 词条正文提取必返回 `heading`/`paragraph`/`code` 等真实 `observed` 块且不含 `nav/header/footer` 导航噪声；风控页/登录墙必返回 `PausedHuman`；`snippet` 必来自通用结果卡片容器内非标题前景文本；`nn-browser run --goal` 传 `file://` 必被 Rust 与 JS 双层拒绝。
   - H5：Wikipedia `vw=1015` 折叠态必须出现 `legalCount >= 2`，先点击展开触发器并观测到新暴露 `<input>` 后才输入；无效果点击必须标 `noEffect == true` 且不打正标签；反例为同框存在“菜单”“捐赠”“登录”“搜索”等按钮，Goal 翻转、100 次置换、留出校准 `ECE` 与 Risk-Coverage 必须通过。
   - H6：单条 URL 失败/风控/重定向到非 `http(s)`/私网 IP 时，其它条目保留各自证据，失败条目显式标 `unassessed` 或 `paused_human` 且不补造摘要。
3. 候选凭什么替换当前版本？
   - H1–H4、H6 不替换任何模型权重，仅通过密封本地夹具行为红/绿测、向后兼容回归与真实入口回执准入（公网站点测试标为手工非阻断观察，不作 CI 阻断门）。
   - H5 训练产生的 FiLM 候选必须通过总纲 §6 五道门禁（独立非锚点竞争验证、零回归、相对静态规则严格改善、留出集单参数 `Temperature Scaling` 校准并记录 `ECE` 与 Risk-Coverage、增量更新走 `Weight Anchoring + Experience Replay`、新进程回载兼容）方可申请晋升；此前保持 `uncalibrated / not_applied`。

## §2 共享四表 FSM 与 `@table:*` 增量清单

按 `table-driven-architecture` §0 三问核算：优先复用 `appsdk_table_engine::decide`（`Mode::Unique`）与既有 `OPERATION_SPECS` / `BrowserOp`，不另造第二套策略引擎或命令式预裁决链；不给 2 元组切片误标 `@table:decisions`（遵守 `table-spec.md` §1 Anti-Table 规范）。

| 对象/表 | 现有 owner 文件 | 变更类型 | 精确职责 |
| --- | --- | --- | --- |
| 输出视图契约表 `OUTPUT_MODE_SPECS`（`@table:protocols`） | `scripts/native/nn_code.rs` | 新增静态表 | 统一裁剪 `compact` / `default` / `full` 三个视图的字段输出集合与截断上限，消除多处散落 `if full_output` |
| 语言后缀与 Glob 统一表 `LANG_SPEC_TABLE`（`@table:protocols`） | `scripts/native/encoder64.rs`（合并替换 `Lang::detect_from_path:146-184` 与 `rg_exec.rs:158-167` `lang_globs`） | 重构统一（SSOT） | 消除 `.ts`/`.js` glob 重叠双扫；明确 C `.c`/`.h` 支持边界；目录级省略 `--language` 时按扩展名分派 |
| 折叠触发进展与效应表 `REVEAL_PROGRESS_RULES`（`@table:decisions`） | `scripts/native/browser_tables.rs` | 新增声明式规则表（经 `appsdk_table_engine::decide` 求值） | 独立裁决 `fill_slot` 前置子进展（`revealed_slot_names.contains(pending_slot)` -> `reveal_trigger_opened_slot`）与 `reveal_trigger` 专属 `no_effect`（无新暴露槽位即 `no_effect = true`，不依赖泛型 `frame_rev_changed`）；不改动原有 2 元组切片 `PROGRESS_LINKS`（不将其误标为 `@table:decisions`），不弱化 `supervise()` 的 `achieved == true` 门禁 |
| 通用内容块投影规则数据 `BLOCK_ROLE_SPECS`（JS 声明式常量） | `application/browser-runner/driver.mjs` | 新增常量表（非 Rust PDP） | 定义 `page_read` 模式下 `heading`/`paragraph`/`code`/`table`/`list_item` 的语义标签映射、排除地标集合与截断阈值，不含任何站点选择器 |
| 目标子命令路由表 `SUBCOMMAND_SPECS`（`@table:protocols`） | `scripts/native/nn_browser.rs` | 新增静态表 | 将 `nn-browser search` / `nn-browser read` 解析为标准 `BrowserGoalSpec` 并复用既有 `run` 执行核，禁止另写第二套浏览器循环 |

四表 FSM 映射（重点针对 H5 折叠触发与 H4 正文读取）：
- 表 1 对象与状态表：跨帧差值 `revealed_slot_names` 在 `run_steps` 中由 `before_parsed.elements` 与 `after_parsed.elements` 对比计算（不放在无状态的 `ParsedDriverFrame` 解析函数内部）。同步列出须扩展的持久化与投影结构：`ElementSnapshot`（`scripts/native/browser_features.rs:163-190`）、`viewport_elements` DDL（`scripts/native/browser_schema.rs:429-460`）、`persist_frame_and_elements`、`load_attempt_history` 与 `openHttpViewportEngine`（`application/browser-runner/driver.mjs`）。`extracted_items` 复用 `item_key` + `fields_json` 存储结构化正文块。
- 表 2 状态-动作使能表：`enabled` 决策保持唯一 owner（`scripts/native/browser_chips.rs` + `browser_tables.rs`）。仅当 `fill_slot` 必需且当前帧该槽位暴露可编辑控件数为 0 时，将通过安全排除的通用折叠触发器加入 `MouseClickAt` 候选池。
- 表 3 动作-目的-算子绑定表：`MouseClickAt(reveal_trigger)` -> 预期后验 `slot_became_exposed`；`ExtractViewportBatch(page_read)` -> 预期后验 `extracted_delta > 0`。
- 表 4 特征槽与监督表：H5 前置依赖 `NNBIN v2` `CandidateIR` / `GoalCond.goal_vec[16]` 或显式 `encoder.v2` 特征槽迁入（见 §7.2，当前 64 槽位已满），禁止将站点名、URL 或选择器写入特征向量。

## §3 H1：`nn-code` 紧凑输出与源码上下文内联

### §3.1 范围与 Goal 四元素

- Goal：在单次 `nn-code` 调用内直接拿到确证位置与可阅读源码上下文，并把典型调用链输出从 `24,773B` 压至 `<= 3,500B`。
- `satisfactionThreshold`：在 `lib/core/conditions.ts` 与 `lib` 基准上，`calls readBit --max-depth 2 --compact` 字节数 `<= 3,500B`；`symbols --context-lines 3` 返回行内容与源文逐行一致；默认（不带新参数）JSON 结构 100% 向后兼容。
- State：目标仓库根、授权相对 `scope`、已有 `verifiedMatches[]` 与对应 `file:line..endLine`（及实测为 `sha256_hex` 的 `file_blake3` 列）。
- Action：纯读侧投影与按需切片读取（`AtomicOp` 零新增，`code_chips.rs` 零修改）。

### §3.2 精确接口与字段契约（`scripts/native/nn_code.rs`）

1. 激活既有 `--compact` 参数（`scripts/native/nn_code.rs:1184` 当前被忽略；与历史 JS 包装 `application/cli-runner/nn-code.mjs:86` 的“单行 JSON”含义区分，原生 Rust 版默认已是单行 JSON，新 `--compact` 语义为精简字段投影）：
   - 通过 `OUTPUT_MODE_SPECS` 裁决视图：`default`（完全保留现有字段）、`compact`、`full`。
   - `compact` 完整保留清单：`schema`、`runId`、`status`、`queryKind`、`symbol`、`language`、`stepsExecuted`、`durationMs`、`terminalReason`、`verifiedCount`、`verifiedMatches[]`、`gaps[]`、`unverifiedCandidates[]`（最多 10 条并标 `unverifiedTruncated`）、`compact: true`、`provenanceCommand`。
   - `compact` 省略清单：`authorizedScopes`、`resultMode`、`repoRoot`、`dbPath`、`model`、`flywheelQueued`、`gateRefusals`、`decisionPath`、`unrelatedGaps`、每项的 `fileBlake3` 与 `receiptId`（可用 `nn-code trace --run-id <runId>` 随时按需取回）。
   - `compact` 字节预算收紧：37 条调用边若保留完整对象键名仍约 `4,555B`（超出 `3,500B` 目标）；因此 `compact` 模式下 `verifiedMatches[]` 省略与 `line` 相等的 `endLine`/`endCol` 及冗余 `caller: null`，并改用紧凑键或短对象 `{ f, l, c, k, fn? }`（或显式字段表说明 `compactFormat: "short_keys"`），确保 37 条调用边实测总输出 `<= 3,500B`（如决定保留长键名，则在实测后以 `<= 4,800B` 为上限写入验收，不允许文档承诺与字节算术矛盾；本蓝图采纳短键格式确保 `<= 3,500B`）。
   - `not_found` 时 `looseMatches`（`nn_code.rs:365-374`）在 `compact` 模式下同步截断为前 5 条并标 `looseTruncated`。
   - 参数冲突 Fail-Closed：同时传入 `--compact` 与 `--full` 返回 `RC=4 ARGUMENTS_INVALID`。
2. 新增 `--context-lines <n>`（默认 `0`，合法范围 `0..=40`）：
   - 严格整数解析：禁用 `nn_code.rs:1167-1169` 的 `.unwrap_or(...)` 静默回退；非整数、负数或 `>40` 一律 Fail-Closed 返回 `RC=4 ARGUMENTS_INVALID`。
   - 漂移校验使用实际哈希算法 `sha256_hex(&bytes)`（`scripts/native/rg_exec.rs:136` 实测该列名为 `file_blake3` 但实际存储 SHA-256 hex，严禁用 BLAKE3 校验否则 100% 误报 `stale_since_verify`）。
   - `search` 回执当前在 `nn_code.rs:1322-1325` 将 `file_blake3` 写入 `NULL`；支持 `search --context-lines` 前必须在 `search` 路径为命中文件记录 `sha256_hex` 摘要（否则显式标 `contextStatus: "digest_unavailable"`，不静默声称已核验无漂移）。
   - 附加字段：`contextStartLine`、`contextEndLine`、`contextLines: string[]`（原样保留缩进）；若文件已改动标 `contextStatus: "stale_since_verify"`；总上下文行数上限 `400` 行，超出设 `contextTruncated: true`。
3. 新增 `--include-body`（布尔 flag，仅对 `symbols`/`discover-verify` 中 `kind` 为 `declaration` 且存在有效 `endLine` 的条目生效）：
   - 附加精确字段：`body`（字符串，保留原文换行缩进）、`bodyStartLine`、`bodyEndLine`、`bodyTruncated`（布尔）、`bodyStatus`（`"ok" | "truncated" | "not_declaration" | "span_unavailable" | "stale_since_verify"`）。
   - 单条目上限 `120` 行，超出截断并设 `bodyTruncated: true`、`bodyStatus: "truncated"`。
4. 路径安全：所有切片读取复用既有 `verify_confined_rel_path(&repo_canon, &rel)`（`scripts/native/rg_exec.rs:51-77`），拒绝 symlink 穿越或越界。

### §3.3 验收与红/绿测试（`tests/s1-cli-compact-context.test.mjs`）

- 红测 1：旧版 `--compact` 输出仍含 `decisionPath` 且字节 > 20KB；新版 `--compact` 不含 `decisionPath`/`unrelatedGaps`/`fileBlake3` 且 `calls readBit --max-depth 2 --compact` 字节 `<= 3,500B`。
- 红测 2：`--compact --full` 互斥组合必须退出 `4` 且 `reasonCode == "ARGUMENTS_INVALID"`。
- 红测 3：`--context-lines 41`、`--context-lines -1`、`--context-lines abc` 必须退出 `4`。
- 行为绿测 4：`symbols readBit --declarations-only --include-body --compact` 返回的 `body` 与源文 `lib/core/conditions.ts:42..44` 逐字节一致，`bodyStatus == "ok"`。
- 行为绿测 5：长函数（>120 行）触发 `bodyTruncated: true`；总行数 >400 触发 `contextTruncated: true`；核验漂移按 `sha256_hex` 正常区分未改动与改动文件。
- 回归 6：不传新参数时，既有 `nn-code` 测试套件（`tests/nn-code-single-table-flywheel.test.mjs` `54/54`）与 base-vs-head 归一默认输出一致性全部通过。说明：仓外 `/Volumes/extension/playground/proj-cb4a27fd/s1-run-20261224/b66/collect.mjs:38` 校验 S1 分支特有的 64 位 `model_blake3` 与 `candidate_costs_json`，仅在 S1（`50648b1`）合入 `main` 后作为回归门，不阻断基于 `origin/main`（`2e504b8`）的 H1 验收。

## §4 H2：`nn-code` 探索式检索与跨语言目录自动分派

### §4.1 精确能力设计

1. 参数解析解耦（修复 comma 截断 P0）：
   - 在 `scripts/native/nn_code.rs:1156-1158` 将 `--pattern` 拆分为独立 `pattern_raw: Option<String>`，不再与 `--symbol` 共享 `symbol_args` 或经过 `split_csv`（`nn_code.rs:1226`），确保正则如 `read.{1,4}Bit` 完整保留逗号量词。
2. `symbols --list`（探索式模块导出/顶层符号清单）：
   - 仅当显式传入 `--list` 时允许省略 `--symbol`；不传 `--list` 且缺 `--symbol` 保持 `RC=4 MISSING_SYMBOL`。
   - 绕过 `code_chips::Inference` 与 `.nnbin` 模型加载（不写假模型评分），但仍按 §1.1.6 将本次运行记录写入默认 `nn_code_state.sqlite3`（`query_kind = "symbol_list"`、`model_id = "deterministic_scan"`、`flywheel_queued = 0`）并附回执，输出 `schema: "nnanything.nn-code.symbol-list.v1"`、`mode: "deterministic_scan"`、`symbols: [{ file, line, col, kind, name, exported }]`、`symbolCount`、`truncated`、`skippedFiles[]`。
   - 说明实际复用边界：`scripts/native/ast_verify.rs:549-556` 现有 `ItemBlock` 无 `exported` 字段且 `is_fn_kw` 不含 C++ 自由函数；因此须在独立扫描辅助中显式提取 `pub`/`export`/`__all__` 标记，C++ 自由函数若未支持则在 `skippedFiles[]` 或 `partialLanguages[]` 诚实标注，严禁冒称完整支持。
   - 默认单次上限 `200` 条，支持 `--max-results <1..=1000>`；禁止 `rg -L`/`--follow`，全部枚举路径经 `verify_confined_rel_path` 核验。
3. `search --regex`（有界正则检索）：
   - 默认 `search` 维持字面量全词语义不变；显式传 `--regex` 时直接 argv 传参调用 `rg`（禁 shell 插值，禁 `-L`/`--follow`）。
   - 有界执行防 ReDoS/OOM（修复 `scripts/native/rg_exec.rs:346-352` 无超时无字节上限问题）：采用带超时（如默认 5s）的流式 stdout 读取，达到 `max_results + 1` 条或字节上限（如 4MB）即终止子进程并返回 `RC=2 RG_HIT_LIMIT` 或 `RC=2 RG_TIMEOUT`；默认上限 `100` 条（封顶 `500`），设 `matchTruncated: true`。
   - 错误分类：仅当 `rg` exit code 为 `2` 且 stderr 匹配 ripgrep 正则解析错误时返回 `RC=4 INVALID_REGEX`；其余 exit 2（I/O、权限等）返回 `RC=4 SEARCH_RG_FAILED` 并保留 stderr 摘要。
   - `--regex` 零命中时不附带噪点 `looseMatches`。同步支持 `--compact` 与 `--context-lines <n>`。
4. 目录级自动多语言分派（统一 SSOT 防双扫）：
   - 将 `scripts/native/encoder64.rs:146-184` `Lang::detect_from_path` 与 `scripts/native/rg_exec.rs:158-167` `lang_globs` 合并为唯一表 `LANG_SPEC_TABLE`（`@table:protocols`）。
   - 多语言批模式禁止使用互相重叠的 TS/JS glob（`.ts`/`.tsx` 归 `ts`、`.js`/`.mjs`/`.cjs`/`.jsx` 归 `js`；并按实际能力显式核对 `.c`/`.h` 是否支持），按 `(file, line, col)` 去重汇总。
   - 显式传 `--language` 或 `--anchor-file` 时保持既有单语言行为。省略时：发现 1 种支持语言直跑；发现 `>= 2` 种汇总为 `schema: "nnanything.nn-code.multi-lang-batch.v1"`（`resultsByLanguage[]`、`skippedExtensions[]`、`totalVerified`）；退出码聚合对齐 `single-table-batch.v1`（`nn_code.rs:1458-1482`）；0 种受支持语言文件时返回 `RC=4 NO_SUPPORTED_LANGUAGE_FILES`。
5. `value-flow` 局部锚点辅助（保留既有向后兼容契约）：
   - 默认不加新参数时，严格保持 `tests/nn-code-single-table-flywheel.test.mjs:866-890` 契约：单绑定局部变量无锚点仍返回 `RC=2`、`verifiedMatches: []`、`gaps[]` 含 `gap_code = "VALUE_FLOW_LOCAL_ANCHOR_REQUIRED"`（注意：这是 `gap_code`，`terminalReason` 为 `"BLOCKING_SITE_GAP_PRESENT"`，详见 `ast_verify.rs:191-195` 与 `table_policy.rs:491`）。
   - 仅当显式传入 `--auto-anchor` 时：唯一声明绑定自动采用并输出 `resolvedAnchor: { file, line, col, autoResolved: true }`；发现 `>= 2` 个同名绑定时不盲猜，返回 `RC=2` 并附带 `candidateAnchors[]`（`file, line, col, snippet`）。

### §4.2 验收与红/绿测试

- `symbols --scope lib/core --list --compact` 列出 `readBit`、`joinBits`、`branch`（`mode == "deterministic_scan"`）；无 `--list` 且缺 `--symbol` 仍返回 `RC=4 MISSING_SYMBOL`。
- `search --scope lib --pattern "read.{1,4}Bit" --regex` 完整保留逗号并命中 `readBit`（不混入 `readonly`）；非法正则 `"read([" --regex` 返回 `RC=4 INVALID_REGEX`；模拟权限/IO exit 2 返回 `SEARCH_RG_FAILED`；构造超时/海量命中触发 `RG_TIMEOUT`/`RG_HIT_LIMIT`。
- 混合目录（含 `.rs`、`.ts`、`.js`）省略 `--language` 调用 `discover-verify` 不双扫 `.ts`/`.js`，返回 `resultsByLanguage[]` 与 `skippedExtensions[]`。
- 既有 `tests/nn-code-single-table-flywheel.test.mjs:866-890` 全绿；加 `--auto-anchor` 时单绑定自动解算、多绑定返回 `candidateAnchors[]`。

## §5 H3：`nn-browser` 单命令内联结果、搜索摘要与快捷子命令

### §5.1 精确能力设计

1. `nn-browser run --inline-items`（单命令取回结果）：
   - 默认不加 `--inline-items` 时输出保持现状不变。
   - 加 `--inline-items` 时在 stdout JSON 顶层增加 `items[]`（与 `trace --items` 同源，只读取同次 `run_id` 的 `observed` 条目并按 `itemKey` 去重）与 `itemsTruncated: boolean`（默认上限 `200` 条）。
2. 为既有 6 个 `web_search` 路由提取可见 `snippet`（不改 `search-routes.mjs`）：
   - 严守总纲 `frozen/no-new-sites`：不增删 `search-routes.mjs` 中的 8 个站点条目（6 个 `web_search` + 2 个 `media-default`）。
   - 针对实际代码修正（`application/browser-runner/driver.mjs:547,585-589` 中 6 个 `web_search` 引擎均无 `card` 属性，原 `card` 指向 `<a>` 自身）：在 `driver.mjs` 新增通用、零站点选择器的结果卡祖先解析器：从命中的结果链接 `<a>` 向上寻找最小 enclosing `li`、`article` 或 `div`（满足仅包含最多 1 条匹配结果链接、不在 `nav`/`header`/`footer` 及已有排除规则内、且前景可见），从中提取非链接/非标题/非广告/非隐藏的后代文本作为 `fieldsJson.snippet`（归一空白、截断 `<= 320` 字符）。
   - 对既有 2 个 `media-default` 路由（`weibo`、`xiaohongshu`），若已有 `card` 则保持原逻辑可选提取，不改 `search-routes.mjs`。
   - 无可见摘要时显式写入 `snippet: null` 与 `snippetStatus: "not_present_in_card"`，不拿标题充数、不跨卡片串读。
   - `fieldsJson` 保留既有 `key`、`label`、`query`、`engine`、`linkKind` 不变（`application/browser-runner/collect.mjs:25` allowlist 不受影响）。
3. 新增 L2 快捷子命令（通过 `SUBCOMMAND_SPECS` 映射为标准 `BrowserGoalSpec`，复用既有 `nn-browser run` 执行核）：
   - `nn-browser search --engine <bing|google|duckduckgo|baidu|github|wikipedia> --query <text> [--top <1..=50>] [--follow-next-page|--load-more] [--read-top <1..=5>] [--db-path <p>] [--compact]`
     - 自动 URL 编码并严格保留既有 `search-routes.mjs` 中的 `route.fixed` 参数（如 `github` 的 `type=repositories`、`wikipedia` 的 `fulltext=1`，满足 `driver.mjs:2110-2111` 校验）与对应 `maxSteps`（`480` 翻页 / `200` 单页）。
     - 未知 engine 返回 `RC=1 ARGUMENTS_INVALID`；`--read-top` 在 H6 前传参时 Fail-Closed 返回 `RC=1 NOT_IMPLEMENTED_YET`，H6 落地后转交 `browser-search-read` 执行核。
     - 默认 `profileId: "iso-search"`、默认持久化写入全局唯一库 `~/.nn-node/nn_browser_state.sqlite3`（复用 `scripts/native/nn_browser.rs:118-126`、`browser_schema.rs:147,193` WAL + 5s `busy_timeout` 与 `nn_browser.rs:1657` `browser_memory::episode` 入库，严禁默认创建 `mktemp` 临时库并在退出时删除；仅自动化测试显式传 `--db-path <tmp>`），自动启用 `--inline-items` 并返回 `runId` 与 `dbPath` 便于定期查日志与飞轮审计。
   - `nn-browser read --url <http(s)://...> [--max-chars <n>] [--max-steps <n>] [--db-path <p>] [--compact]`
     - 构造 `goalKind: "page_read"`（H4 启用前 Fail-Closed 返回 `RC=1 NOT_IMPLEMENTED_YET`）。
     - 与 Rust/JS 双边界一致，严格拒绝非 `http://`/`https://` scheme 与 userinfo；默认同样持久化写入 `~/.nn-node/nn_browser_state.sqlite3`。

### §5.2 验收与红/绿测试

- 密封本地 HTML 搜索夹具验证：6 种卡片形态（含无 `data-card`、仅 `li`/`article`/`div` 祖先）能通过通用祖先解析器提取非空 `snippet` 且不串卡；`run --inline-items` 与 `trace --items` 条目集合完全一致，不加 `--inline-items` 时默认输出不含 `items`。
- 核对 `git diff application/browser-runner/search-routes.mjs`：零改动、站点总数仍为 8。
- 未知 engine、`file://` URL、`javascript:` URL 均退出 `1`。
- 公网观察（手工非阻断）：实测 Bing `nn-browser search --engine bing --query "FiLM feature-wise linear modulation paper" --top 5` 返回 5 条含 `label` + `snippet` + `key` 的结果，且在默认 `~/.nn-node/nn_browser_state.sqlite3` 中按 `runId` 可通过 `nn-browser trace --run-id <runId> --items` 完整回放（自动化密封测试显式传 `--db-path <tmp>`）。

## §6 H4：`nn-browser` 任意网页正文提取 `page_read`

### §6.1 范围与 Goal 四元素

- Goal：给定任意允许访问的 `http(s)` 网页 URL，提取主内容区的有序结构化文本块，排除导航/页脚/侧栏/广告噪音，保留完整回执与缺口信息。
- `satisfactionThreshold`：至少提取到主内容区可见块（达到 `maxBlocks` 或 `maxChars`，或滚至页面底部且无新块追加），无未处理的登录/验证码/支付阻断；风控页立即 `PausedHuman`。
- State：当前视口 `[0, vw] x [0, vh]` 前景暴露元素、已提取 `itemKey` 去重集、滚动高度 `scrollY / maxScrollY`、`unassessedRegions`。
- Action：完全复用既有 L1 算子 `EXTRACT_VIEWPORT_BATCH`、`WHEEL_SCROLL`、`WAIT_VISUAL_SETTLE`、`STOP_ACHIEVED`、`PAUSE_NEEDS_HUMAN`、`STOP_UNACHIEVABLE`（零新增算子）。

### §6.2 精确提取契约与安全边界

1. Rust 与 JS 双层 URL Scheme 安全门禁（修复 `file://` 绕过 P0）：
   - 在 `scripts/native/nn_browser.rs:496-576` `parse_goal_spec` 与 `application/browser-runner/driver.mjs:2266-2302` `OPEN` 处理（调用 `openHttpViewportEngine` 或 `openPageBackend` 之前）均强制校验：当 `goalKind == "page_read"` 时，仅允许 `http:`/`https:` 且禁止 userinfo，直接拒绝 `file:`（阻断 `driver.mjs:1483` 本地文件读取）、`javascript:`、`data:`。
2. 必改精确源码落点清单：
   - `scripts/native/nn_browser.rs:496-576`（`parse_goal_spec`）：新增 `ParsedGoalSpec.max_chars`（默认 `12000`，上限 `60000`），允许 `goalKind == "page_read"` + 单个 `extract_items` 条件（`targetCount` 复用为 `maxBlocks`，默认 `60`，上限 `200`）。
   - `scripts/native/nn_browser.rs:1074-1080`（`refresh_goal_ledger_from_observation`）：增加 `total_chars >= max_chars` 与 `bottom_exhausted`（滚动到底且连续 1 次新增块为 0、同时 `extractedCount > 0`）条件。
   - `scripts/native/nn_browser.rs:1951`：不再硬编码 `stop_reason = "GOAL_ACHIEVED"`；按真实终止原因输出 `"GOAL_ACHIEVED"` 或 `"PAGE_BOTTOM_REACHED"`（退出码 `0`，`goalLedger` 诚实保留实际 `currentCount` 与 `status: "satisfied_at_bottom"`）；`extractedCount == 0` 时返回 `Unachievable` / `"EMPTY_CONTENT"`（退出码 `3`）。
   - `scripts/native/browser_features.rs:332,360`：将精确 `cond.status == "satisfied"` 校验扩展为 `matches!(status, "satisfied" | "satisfied_at_bottom")`，`extract_items` 未完成判据同步考虑 `maxChars` 与 `bottom_exhausted`。
   - `application/browser-runner/driver.mjs:379-384,770-775`：仅在 `goalKind === "page_read"` 时扩展 `allNodes` 包含 `h1..h6, p, blockquote, pre, table, li`（避免影响既有普通浏览器/搜索任务性能与节点数），并在 `itemFieldsJson` 新增 `page_read` 分支输出结构化块。
3. 主内容区与通用排除规则（`BLOCK_ROLE_SPECS`，零站点选择器）：
   - 根区域优先级：`article` -> `main` -> `[role="main"]` -> `document.body`（回退时显式记录 `contentFallback: "body"`）。
   - 通用排除祖先：`nav`、`header`、`footer`、`aside`、`[role="navigation"]`、`[role="banner"]`、`[role="contentinfo"]`、`[role="complementary"]`、`[hidden]`、`[aria-hidden="true"]` 与广告/弹窗阻断标志。
   - 内容块投影：`h1..h6` -> `heading`（附 `level`）；`p`/`blockquote` -> `paragraph`；`pre` -> `code`（保留缩进换行，`<= 4000` 字符标 `truncated`）；`table` -> `table`（`<= 4000` 字符）；不含嵌套块标签的叶子 `li` -> `list_item`。最小非空文本长度 `>= 2`。
   - 稳定去重键（避免跨滚动 `docOrder` 漂移与 `crypto.subtle` HTTP 不可用）：使用纯 JS 同步 hash（如 FNV-1a/SHA-256 同步实现），`itemKey = "block:" + hash(blockKind + "|" + normText + "|" + occurrenceWithinSameHash)`（按同帧/容器内相同文本出现序号而非全局 `docOrder` 区分重复段落，跨滚动插入顶部横幅不破坏去重）。
4. 风控与盲区诚实处理：
   - 遇风控/验证码/登录墙/支付墙立即 `PAUSE_NEEDS_HUMAN`（退出码 `3`）。
   - 跨域 `iframe` 或大面积 `<canvas>` 记入 `unassessedRegions`。

### §6.3 验收与红/绿测试

- 密封夹具（必须使用 Playwright `isolatedChrome` 后端，因 `driver.mjs:1425` 无浏览器静态解析器 `parseViewportSpecFromHtml` 不覆盖正文标签）：验证 `<pre><code>` 保留缩进换行、`<table>` 提取正确、重复段落不丢、跨滚动插入顶部横幅不重复、超长页面按 `maxChars` 截断、短页面滚底返回 `PAGE_BOTTOM_REACHED`（`satisfied_at_bottom`）、登录墙/验证码触发 `PAUSE_NEEDS_HUMAN`（`RC=3`）、`iframe`/`canvas` 保留 `unassessedRegions`。
- 安全红测：直接调 `nn-browser run --goal '{"goalKind":"page_read","url":"file:///etc/hosts",...}'` 与 `data:`/`javascript:` URL 均在打开文件前被拒绝。
- 公网观察（手工非阻断）：`nn-browser read --url "https://en.wikipedia.org/wiki/Neuro-symbolic_AI" --max-chars 6000` 返回 `RC=0`，含标题与多段正文，不含 `Donate`/`Create account`/`Log in` 导航文本。

## §7 H5：`nn-browser` 折叠控件先展开后输入 + FiLM 多候选推理

### §7.1 根因与 Goal 四元素

针对实测痛点：Wikipedia 首页在 `vw=1015` 下搜索框折叠于 `a[visible_label="Search"]` / 图标按钮之后，首屏 0 个 `<input>`。

- Goal：完成必需 `fill_slot` 目标时，若目标输入框尚未在当前视口暴露，识别前景存在的折叠展开触发器并先点击展开，观测到新暴露的匹配 `<input>` 后再执行 `KEY_TYPE_TEXT` 与回显核验。
- `satisfactionThreshold`：触发点击后下一帧出现匹配的暴露可编辑输入框且完成 `fill_slot` 回显 `currentValue == expectedValue`。
- State：当前视口暴露元素（含 `ariaExpanded`、`ariaControls`、`revealHint`）、目标 `fill_slot.slotName`、帧间差分 `revealed_slot_names`（在 `run_steps` 中对比 `before_parsed.elements` 与 `after_parsed.elements` 计算）、触发器已尝试标志。
- Action：完全复用既有 `MOUSE_CLICK_AT`、`KEY_TYPE_TEXT`、`WHEEL_SCROLL`、`STOP_UNACHIEVABLE`（零新增算子）。

### §7.2 前置依赖、表驱动规则与安全防护

1. 神经编码前置依赖（解决 64 槽位已满 P0）：
   - 实测 `scripts/native/browser_features.rs:14-79` 现有 64 维槽位已全部占用，且 `scripts/native/nnbin.rs` 仍为 v1。
   - H5 的神经策略训练显式前置依赖 `NNBIN v2`（`shared-core-nnbin-v2-and-flywheel.md` 的 `CandidateIR` + `GoalCond.goal_vec[16]`）落地，或显式定义 `encoder.v2` 特征槽升级映射；禁止硬塞进已占用的旧槽位。
2. 通用展开触发线索与更严格安全过滤（修复窄正则 P1）：
   - `driver.mjs` 在 `viewport_elements` 观测阶段提取 `ariaExpanded`、`ariaControls`、`revealHint`（并同步扩展 `ElementSnapshot`、`viewport_elements` DDL、`persist_frame_and_elements`、`load_attempt_history`、`openHttpViewportEngine`）。
   - 安全排除（严禁误点登录/支付/破坏性操作）：除已有 `surfaceKind ∈ {auth, payment, dismiss}` 外，显式排除标签或 `aria-label` 匹配 `/(log ?in|sign ?in|sign ?up|register|登录|注册|checkout|purchase|buy|pay|下单|支付|购买|delete|remove|删除)/i` 的控件。
   - 跨 `docEpoch` 导航语义界定：若触发器为 `<a href="...">` 点击后发生 `docEpoch` 变化（如跳转 `/wiki/Special:Search`）并直接暴露了匹配的可编辑 `input`，明确视为 `reveal_slot_via_navigation`（可选策略开关 `allowRevealNav`，默认 `true` 仅限同源且非 auth/payment 链接），不与页内展开混淆。
3. 真正的表驱动进展裁决（替代死代码 `PROGRESS_LINKS`）：
   - 不改动 `PROGRESS_LINKS`（它只是 2 元组切片且由 `.contains` 检查，非 `@table:decisions`）。
   - 在 `scripts/native/browser_tables.rs` 新增 `@table:decisions` 声明式表 `REVEAL_PROGRESS_RULES`，通过 `appsdk_table_engine::decide`（`Mode::Unique`）分别裁决：
     - 效应判定：当点击目标为 `reveal_trigger` 时，仅当 `revealed_slot_names.contains(pending_slot)` 才为 `no_effect = false`（修复 `nn_browser.rs:2092` 凭泛型 `frame_rev_changed` 误判有效果）；若为空则 `no_effect = true`，并将该触发器标为已尝试防死循环。
     - 前置子进展标签：仅在 `revealed_slot_names.contains(pending_slot)` 时记录 `subProgress: true`、`labelReason: "reveal_trigger_opened_slot"`；不提前累加 `fill_slot.current_count`，也不弱化 `supervise()` 要求终局 `achieved == true` 的门禁。

### §7.3 FiLM 多候选训练与评估设计（对齐总纲 §4.2、§6.2、§8.1）

1. 独立夹具集（按布局实现家族整组切分 `train / dev / verification`）：
   - 至少 3 类独立折叠交互布局：顶部导航放大镜折叠搜索、汉堡菜单内折叠搜索框、双相似按钮（`Search` vs `Donate`/`Menu`/`Filter`）及登录干扰钮（`Log in` 绝不可点）竞争。
   - Goal 翻转反事实配对：同视口同时存在 `Search` 与 `Filter` 折叠钮，仅翻转 `GoalCond`（`slotName: "search"` vs `"filter"`），期望 Top-1 随 Goal 翻转。
2. 训练与放行门禁：
   - 增量后训练从已验收权重继承，强制采用 `Weight Anchoring + Experience Replay`。
   - 离线验收：Goal 翻转两态均命中；100 次候选池置换一致率 = `100%`；留出校准集完成单参数 `Temperature Scaling` 并记录 10-bin `ECE` 与全量分母 Risk-Coverage（弃权全部保留在分母中）；与静态词根匹配基线分栏对比（规则已解场景如实标注）。
   - 候选权重未经总纲 §6 全部五道门禁放行前，保持 `uncalibrated / not_applied`。
   - 公网观察（手工非阻断）：Wikipedia 首页 `vw=1015` 实测展开 `Search` -> 暴露输入框 -> 输入 `Neuro-symbolic AI` -> 提交到达结果页。

## §8 H6：L2 受控两跳组合 `search -> read-top K` 与端到端实战验收

### §8.1 组合拓扑与执行入口（`workflows/browser-search-read.graph.json`）

新增 SESE 确定性编排图，经 `dagpipe graph validate` 与 `dagpipe graph inspect` 校验（设计准入同时跑 `npm run gate:ontology -- --stage design --contract docs/implementation/agent-hands-usability-upgrade.md`）：

`Start -> SearchStep(H3) -> SelectTopK(K<=5, dedup, safe-url-check) -> ReadEachIsolated(H4, per-URL browser session, shared global DB) -> MergeReport -> End`

执行入口与硬边界：
- 唯一 CLI 入口为 `nn-browser search --engine ... --query ... --top N --read-top K [--db-path <p>]`（调用 `scripts/native/nn_browser.rs` 内共享编排器，严格遵循 `workflows/browser-search-read.graph.json`）。
- `K` 默认 `2`，合法范围 `1..=5`。
- SSRF 与重定向防护：每个落地页与重定向链严格限制 `http:`/`https:` 且禁止 userinfo；默认 live/ego 模式拒绝 loopback（`127.0.0.1`/`::1`/`localhost`）、私网 IP（`10/8`, `172.16/12`, `192.168/16`）与 link-local（`169.254/16`），仅在密封测试显式传 `--allow-loopback-fixture`（仅供本地受控夹具）时放行。
- 会话隔离与统一入库：每条落地页使用独立浏览器 tab/会话与独立 `run_id`（互不污染页面状态），但全部 `search` 与 `read` 记录默认共同写入全局唯一库 `~/.nn-node/nn_browser_state.sqlite3` 并保留 `parent_run_id`（`searchRunId`）关联，便于定期检查日志与驱动数据飞轮；仅自动化测试显式传 `--db-path <tmp>`。
- 遇重定向违规、HTTP >= 400、登录墙、验证码或风控页时，该条记入 `pages[i].status = "unassessed" | "paused_human"` 并保留原因，不阻塞其余条目，不重试绕过，不补造内容。
- `MergeReport` 输出单一 JSON：`{ query, engine, searchRunId, searchResults[], pages: [{ url, runId, status, blockCount, excerpt, unassessedRegions, refusalCount }], durationMs }`。

### §8.2 端到端取代能力验收矩阵

| 实战任务 | 验收命令 | 目标表现与验证口径 |
| --- | --- | --- |
| Coding 查定义+直接读函数体 | `nn-code symbols --repo . --scope lib/core/conditions.ts --symbol readBit --declarations-only --include-body --compact` | 1 次调用 `<= 1.5KB` 返回签名与函数体（自动化密封） |
| Coding 跨文件查调用链（省 Token） | `nn-code calls --repo . --scope lib --language ts --symbol readBit --max-depth 2 --compact` | 短键 `compact` stdout 从 `24,773B` 压至 `<= 3,500B`，确证边数不变（37）（自动化密封） |
| Coding 探索未知符号与正则 | `nn-code symbols --scope lib/core --list --compact` + `nn-code search --scope lib --pattern "read.{1,4}Bit" --regex --compact` | 列模块符号且保留逗号正则命中（自动化密封） |
| Coding 混合目录跨语言查询 | `nn-code discover-verify --scope . --symbol train_film --compact` | 自动分派 `.rs` 与 `.ts`/`.js`，不双扫，诚实列 `skippedExtensions[]`（自动化密封） |
| 搜索 + 读摘要 + 读前 2 篇正文 | `nn-browser search --engine bing --query "FiLM feature-wise linear modulation paper" --top 5 --read-top 2` | 1 条命令拿到 5 条含 `snippet` 搜索结果 + 2 篇结构化正文（本地夹具 CI 密封；Bing 为手工非阻断观察） |
| 折叠控件真实页面交互 | 折叠搜索夹具 & Wikipedia 首页 `vw=1015` | 触发 `reveal_trigger_opened_slot`，`legalCount >= 2`（本地夹具 CI 密封；Wikipedia 为手工非阻断观察） |

### §8.3 交付后深度实战测试、全局安装与全局 Skill/规则推广

硬门禁（Fail-Closed）：在对应版本尚未合入 `main`、尚未安装至 `~/.local/bin/` 且未经主协调方亲自深度实测通过前，严禁把未上线的参数提前写入全局 Skill 或全局 `AGENTS.md`，避免其他开发者按文档调用报错。

| 推广门禁 | 触发条件 | 必做深度实测内容（直测全局 `~/.local/bin/`） | 同步更新的全局真源（零猜测写法） |
| --- | --- | --- | --- |
| Rollout Gate A（`nn-code`） | H1（`BUG-proj-cb4a27fd-0010`）与 H2（`BUG-proj-cb4a27fd-0011`）均通过独立验收并合入 `main`、更新 `~/.local/bin/nn-code` | 亲自实测：`--compact` 字节数与 37 边同序、`--context-lines` 与 `--include-body` 逐字节对照、互斥/越界 `RC=4`、`symbols --list`（`deterministic_scan` 与 C++ 边界）、`search --regex`（含逗号 `read.{1,4}Bit` 真实 `rg` 语义、非法正则 `RC=4 INVALID_REGEX`、超时/截断）、混合目录省略 `--language` 自动分派与 `skippedExtensions`、`value-flow --auto-anchor` 与默认 `RC=2` 兼容、默认不传 `--db-path` 时全部运行写入 `nn_code_state.sqlite3` | 更新 `~/.agents/skills/nn-code/SKILL.md`（写清可直接复制的命令模板、完整参数表、输出 JSON 字段、退出码、禁猜误用对照表，并明确日常调用不要传 `--db-path` 确保 100% 样本入库供飞轮巡检）；同步在 `~/.agents/AGENTS.md` L0/L3 明确所有开发任务的代码搜索、读符号与影响面分析强制优先加载 `nn-code` Skill |
| Rollout Gate B（`nn-browser`） | H3–H6（`BUG-proj-cb4a27fd-0012..0015`）全部通过独立验收并合入 `main`、更新 `~/.local/bin/nn-browser` | 亲自实测：`run --inline-items` 与 `trace --items` 一致性、搜索结果可见 `snippet`、`nn-browser search` 快捷命令（含 `route.fixed` 与默认入全局库 `nn_browser_state.sqlite3`）、`nn-browser read` 正文提取（代码/表格/重复段落/滚底 `PAGE_BOTTOM_REACHED`/排除导航噪音）、折叠控件 `reveal_trigger_opened_slot` 与 `legalCount >= 2`、`search --read-top K` 两跳会话隔离与 `parent_run_id` 同库关联、单 URL 失败不阻断、`file://`/私网 SSRF/风控 `PausedHuman` 红线 | 更新 `~/.agents/skills/nn-browser/SKILL.md` 与 `~/.agents/skills/web-search/SKILL.md`（写清可直接复制的 `search`/`read`/两跳命令、参数表、输出字段、退出码、隔离档案规则、失败处理，并明确日常调用不要传 `--db-path` 确保 100% 样本入库供飞轮巡检）；同步在 `~/.agents/AGENTS.md` L0/L3 明确所有项目的网页搜索、读正文与页面核验强制优先加载 `nn-browser` / `web-search` Skill |

每次更新全局 Skill 与规则后必须验证：YAML frontmatter 合法、无 `**` 粗体、无孤立引用、`~/.codex`/`~/.gemini` 软链指向同一 SSOT 真源一致。

定期调用量与入库健康度观测指标（推广后每次巡检核查）：
- 查询 `~/.nn-node/nn_code_state.sqlite3` 与 `~/.nn-node/nn_browser_state.sqlite3` 的 `episodes` 表：统计近 24 小时新增调用数、去重仓库数/目标 URL 数、各 `query_kind`/`goal_kind` 分布，以及 `Unachievable`/`incomplete`/`not_found` 失败占比与头部原因码。
- 任一工具近 24 小时非测试调用归零、或 `Unachievable` 率异常偏高时，立即排查入口文档、安装态漂移或核心能力缺口（严禁用人工造测试数据充当真实调用量）。

### §8.4 终局真实应用验收（推广后实景闭环）

Rollout Gate A 与 Rollout Gate B 全部通过后，分别用真实日常场景验证两只手是否真正取代离散操作：

1. `nn-code`（全 Agent 默认开发入口）：
   - 通过 Rollout Gate A 更新的 `~/.agents/skills/nn-code/SKILL.md` 与 `~/.agents/AGENTS.md`，全部编程 Agent 默认优先使用 `nn-code` 执行代码搜索、符号读体、调用链与影响面核验（默认不传 `--db-path`，全部查询轨迹沉淀至 `~/.nn-node/nn_code_state.sqlite3` 供定期日志核查与飞轮演化）；在后续真实开发任务中持续观察退回 `rg`/`read_file` 的频率与回执缺口。
2. `nn-browser`（HumanAgent 定时科技新闻巡检验证应用，待 Rollout Gate B 完成后启用）：
   - 目标：由 HumanAgent 定时巡检按关键词只读抓取微博、小红书与知乎的最新科技新闻 -> 跨轮次去重并沉淀到本地 SQLite/Markdown 档案（全部真实运行同步落盘 `~/.nn-node/nn_browser_state.sqlite3`，支持定期日志检查与数据飞轮） -> 生成增量摘要发送给用户（原件不外传、不混入训练金标）。
   - 架构约束：微博与小红书复用既有已授权只读媒体路由（`media-default` 仅限用户明确授权的只读搜索，不点击、不发布、不登录）；知乎走 H4/H5/H6 通用 `page_read` / `nn-page-search` 目标配置（严禁向冻结的 `application/browser-runner/search-routes.mjs` 新增站点 CSS 选择器）；任意站点遇风控、验证码或登录墙立即 `PausedHuman` 停机并保留已完成部分，禁止重试或绕过。
   - 启用前待用户确认参数：关键词清单、巡检频率与本地沉淀目录（启用时按 `automation` / `nn-browser` 合同落盘）。

## §9 串行实施依赖 DAG 与 Bug 追踪台账

```mermaid
flowchart LR
  H1["H1: nn-code compact+context"] --> H2["H2: nn-code list+regex+multilang+auto-anchor"]
  H2 --> H3["H3: nn-browser inline+snippet+search CLI"]
  H3 --> H4["H4: nn-browser page_read"]
  H4 --> H5["H5: nn-browser reveal trigger+FiLM"]
  H5 --> H6["H6: search->read-top K DAG+E2E"]
```

| 切片 | Bug ID | 优先级 | 前置依赖 | 交付状态 |
| --- | --- | --- | --- | --- |
| H1 | `BUG-proj-cb4a27fd-0010` | p1 | 无 | 已验收关闭（`feat/nn-code-h1-20261226` @ `2129999`，`3,256B` / `88B` 逐字节一致 / `54/54`） |
| H2 | `BUG-proj-cb4a27fd-0011` | p1 | H1 验收通过 | 已验收关闭（`689001a`，Rollout Gate A 已安装并更新全局 `nn-code` Skill 与 `AGENTS.md`） |
| H3 | `BUG-proj-cb4a27fd-0012` | p1 | H2 验收通过 | 已验收关闭（`feat/nn-browser-h3-20261226` @ `0453bc1`，二审 `task-3cadacdb` / `task-7acea42a` `verdict=ok`，Bing 实测直写默认库，`search-routes.mjs` 零改动） |
| H4 | `BUG-proj-cb4a27fd-0013` | p1 | H3 验收通过 | 已验收关闭（`fix/nn-browser-h4-20261226` @ `3e17e6c`，实现 `7ad89b7`，独审 `task-8cc8bd48` `verdict=ok`） |
| H5 | `BUG-proj-cb4a27fd-0014` | p2 | H4 验收通过 + `NNBIN v2` IR/`encoder.v2` | 代码已合入 `origin/main`（`1dc4a3a`）；`task-30217595` 已验收（`decision=accepted`，`87d89ff`，Wikipedia `vw=1015` `Achieved/4步`），外部 `bug close` 仍受 `HA-ERR-GATE-006` 门禁阻断 |
| H6 | `BUG-proj-cb4a27fd-0015` | p2 | H5 验收通过 | 已验收关闭（`feat/nn-browser-h6-20261227 @ 1bf0473`，独审 `task-269f6ad8` 已验收，单跑 H6 5/5、H4 12/12、reveal 4/4、`dagpipe` 4N4E4W 通过） |

真实调用日志暴露缺陷与主干汇合台账（2026-12-26 建单，已纳入 30 分钟巡检修复闭环）：

统一巡检双轨适度并发调度（轨内严格串行，双轨源码零重叠）：
- 轨道 A（`nn-code` 线，全部已闭环！）：`0020 (13ed209)` / `0021 (d45764a)` / `0022 (0d17f99)` / `0024 (5595de8)` / `0017/0018 (6fe139a)` / `0019 (685f035)` 均已验收关闭，待统一合入 `origin/main` 与 Rollout Gate C 刷新。
- 轨道 B（`nn-browser` 线）：`BUG-proj-cb4a27fd-0013 (H4, 已关闭 @ 3e17e6c) -> BUG-proj-cb4a27fd-0023 (分支复审已过 @ f62fee9) -> BUG-proj-cb4a27fd-0014 (H5, 87d89ff 独审通过 approved_with_notes / Wikipedia vw=1015 Achieved) -> BUG-proj-cb4a27fd-0015 (H6, 已派发) -> 合入 origin/main + Rollout Gate B`。

每轮 30 分钟巡检同步审计 `~/.nn-node/nn_code_state.sqlite3` 与 `~/.nn-node/nn_browser_state.sqlite3`（含抽检新增 `not_found` 假阴性）；若发现新的高频真实缺陷，当轮建单登记进本台账并排入对应轨道。

| Bug ID | 优先级 | 主题 | 排队依赖 | 交付状态 |
| --- | --- | --- | --- | --- |
| `BUG-proj-cb4a27fd-0016` | p1 | S1（`50648b1`）+ H1/H2（`689001a`）+ H3（`0453bc1`）合入与全局 `nn-code` / `nn-browser` 刷新 | `0012 (H3)` 后、`0020` 与 `0013 (H4)` 前 | `403c1e6` 已直验并全局原子刷新（4/4 目标 `cmp` 一致、H3 Bing 实测通过；待工单门禁补关） |
| `BUG-proj-cb4a27fd-0020` | p0 | `nn-code search` 去除默认 `-w` 全词假阴性（50% 误漏，保留显式 `--word`）并在响应内联 `executionTrace` 执行轨迹 | P0 插队：紧接 `0016` 后；关闭即刷新全局 `nn-code` 并同步 Skill | 已验收关闭（`fix/hands-clean-20261226 @ 13ed209`，独审 `task-862e0409` `verdict=ok`，已刷新 `~/.nn-node/bin/nn-code` 并同步 Skill，实测 `fn ` 命中 192 处、`写作` 4 处 vs `--word` 0 处、`readBi` 2 处） |
| `BUG-proj-cb4a27fd-0021` | p1 | `nn-code` 修复 `search --context-lines` 返回 `digest_unavailable` 与 >6 行多行函数签名 `--include-body` 截断为 1 行误报 `ok`（`nn_code.rs:126-135`、`ast_verify.rs:574-600`） | 轨道 A 紧接 `0020` 后、`0022` 前 | 已验收关闭（`fix/nn-code-0021-20261227 @ d45764a`，`cargo test` 213/213，已原子刷新 `~/.nn-node/bin/nn-code` 并实测 `contextLines` 284–288 与 `handle_kernel_tool` 286–296 11 行完整正文） |
| `BUG-proj-cb4a27fd-0022` | p1 | `nn-code` 单文件自包含封装（内嵌基准权重 + `rg` 路径收敛）与本机统一 Telemetry（见 `docs/implementation/self-contained-release-and-telemetry.md`） | 轨道 A 紧接 `0021` 后、`0017` 前 | 已验收关闭（`0d17f99`，`verified_delivered`；待合入 `origin/main` 统一刷新） |
| `BUG-proj-cb4a27fd-0023` | p1 | `nn-browser` 单文件自包含封装（内嵌基准权重 + `driver.mjs` 哈希缓存）与本机统一 Telemetry（见 `docs/implementation/self-contained-release-and-telemetry.md`） | 轨道 B 紧接 `0015 (H6)` 后、Rollout Gate B 前 | 已验收关闭（`1dc4a3a` 合入 `origin/main`，Rollout Gate B 已全局原子安装并实测通过，技能与 `AGENTS.md` 已同步） |
| `BUG-proj-cb4a27fd-0024` | p1 | `nn-code` HumanAgent A/B 达标优化（SQLite `user_version=4` 快路径、`RG_EXACT` 64KB 封顶、`lexer` 续行修复、`calls`/`value-flow` 双向、`--compact` 深度瘦身） | 独立 Swarm（基于 `0eaaf54`） | 已验收关闭并全局安装（`feat/nn-code-ab-opt-20261227 @ 5595de8`，`89/89` Node、`pass_chip_verified`，10/10 提速中位 `0.65x`，Q6 `67/67`、`compact -53%`） |
| `BUG-proj-cb4a27fd-0017` | p1 | `nn-code` 飞轮回放对已删除 worktree（`repository missing`）表驱动优雅归档 | Rollout Gate B 后排队 | 已验收关闭（`fix/nn-code-0017-20261227 @ 2270bfe`，待统一合入 `origin/main`） |
| `BUG-proj-cb4a27fd-0018` | p1 | `nn-code` 处理 Rust 未展开宏 `blocking_gap`（`RUST_SITE_INSIDE_UNEXPANDED_MACRO`）与高频 `calls` 步数收敛 | `0017` 后排队 | 已验收关闭（`fix/nn-code-0018-20261227 @ 6fe139a`，待统一合入 `origin/main`） |
| `BUG-proj-cb4a27fd-0019` | p2 | `nn-code` `episodes` 表区分 `rg-literal-receipt` 与 `rg-regex-receipt` | `0018` 后、Rollout Gate C 前 | 已验收关闭（`feat/nn-code-ab-opt-20261227 @ 685f035`，`verified_delivered`） |

第 13 轮巡检记录（2026-12-28T00:34Z）：
- 轨道 A：全部 Bug 已关闭；近 75m `nn_code_state.sqlite3` 共 21 次调用（`rg-literal-receipt` achieved 11、`nn-code-single-table-policy` achieved 3 / `not_found` 5、`deterministic_scan` achieved 1、`rg-literal-receipt` `not_found` 1 `read.{1,4}Bit`），`RG_REGEX` 回执 6 条，`flywheel_replay_failures` 0 条。
- 假阴性抽检：`execute_with_logging` 位于 `humanagent/origin/main:crates/ha-operators/src/code_intel/mod.rs:20`，第 12 轮高频 `not_found` 为 `nncode_code_intel_backend_blackbox` 沙箱边界用例（相邻 ~80ms，正向用例 achieved）；`train_film` 5 条 `not_found` 为多语言分派在 `cpp`/`swift`/`ts`/`js`/`python` 的正常零命中，`rust` 侧 5 步 `achieved`（8 hits），非假阴性缺陷。
- 轨道 B：`0014`（H5，`87d89ff`）外部关单返回 `HA-ERR-GATE-006`、`0015`（H6，`1bf0473`）`task-456e2f08` 返回 `HA-ERR-GATE-008`，已通过 `humanagent send proj-cb4a27fd` 唤醒处理（同时要求将旧等待 `task-fe10bca2` 以 `stopped` 收口，严禁新建 worktree，当前上限 20/20）；近 75m `nn_browser_state.sqlite3` 共 1 条 `web_search`（`Unachievable / OBSERVATION_INCOMPLETE`，`OPEN / DRIVER_IO_ERROR`，对应 H6 无头环境 Bing 探针）。
- 轨道 C（HumanAgent `proj-787818a8`）：空闲，PR #308/#357/#358 已合入 `origin/main`，预置 OTA `0.1.0-1f7f4dbeb` 待 UI 重启生效，`BUG-proj-787818a8-0186` 维持 `open`。

第 14 轮巡检记录（2026-12-28T01:34Z）：
- 轨道 B：`BUG-proj-cb4a27fd-0015`（H6，`1bf0473`）已正式关闭（`status=closed`）；`task-269f6ad8` 完成独审与验收（`dagpipe validate/inspect` 4N4E4W、`cargo test --bin nn-browser` 1/0、`nn-browser-h6` 单跑 5/5、`nn-browser-h4` 12/12、`nn-browser-reveal` 4/4；注：三套件并发共用 `iso-search` 档案曾偶发 1 例 captcha 失败）。`BUG-proj-cb4a27fd-0014`（H5，`87d89ff`）因 `task-f3e7ed5a` 静默超时 1803s，已由 `proj-cb4a27fd` 改派轻量 `task-30217595`（运行中，待回传后关单 `0014` 并收口旧等待 `task-fe10bca2`）。
- 轨道 A 与假阴性抽检：近 75m `nn_code_state.sqlite3` 共 21 次调用（`train_film` 12 条 `not_found`、`rg-literal-receipt` achieved 5 / `not_found` 1 `read.{1,4}Bit`、`calls` achieved 1、`symbol_list` achieved 1、`symbols` achieved 1），`RG_REGEX` 回执 5 条，`flywheel_replay_failures` 0 条；`rg -F "train_film" /Volumes/extension/code/NNAnything/scripts/native` 确认主仓尚无 H5 `train_film`，非假阴性。
- 浏览器遥测与工作树：近 75m `nn_browser_state.sqlite3` 共 3 条 `Unachievable / OBSERVATION_INCOMPLETE`（`OPEN/DRIVER_IO_ERROR` 2、`OPEN/EGO_RUNTIME_REQUIRED` 1）；NNAnything 当前 worktree 计数为 21（新增 `h5-fix-20261227 @ 832a35d`，已是 `87d89ff`/`1bf0473` 祖先），超过 20 上限，后续整合阶段清理。
- 轨道 C（HumanAgent `proj-787818a8`）：`http://127.0.0.1:10086/api/health` 返回 `ok: true`，空闲，预置 OTA `0.1.0-1f7f4dbeb` 待 UI 点击「重启更新」，`BUG-proj-787818a8-0186` 维持 `open`。

第 15 轮与统一集成上线记录（2026-12-28T03:05Z）：
- 统一合入 `origin/main`：`feat/hands-unified-merge-20261228` 已无强推合并并推送至 `origin/main`（`2e504b8..1dc4a3a`），完整汇聚 `0016 (1a142a8)`、`H4/H5/H6 (1bf0473)`、`0022 (0d17f99)`、`0017 (2270bfe)`、`0018 (6fe139a)`、`0024/0019 (685f035)` 与 `0023 (f62fee9)`，补齐 `build.rs` 双基准内嵌（`e1ced698...` / `6eb3be64...`）、`browser_telemetry.rs` `query_only` macOS WAL 修复与 `nn_code.rs` `verifiedCount`/`context_consumer` 合并修正，临时集成 worktree 已清理（当前 2/20）。
- 全套回归结果（均退出 0）：`cargo test --bin nn-code --bin nn-browser`（`22/22` + `1/1`）；Track A 9 套 Node 套件 `102/102`（`0` 失败、`0` 跳过）；Track B 串行（`dagpipe` 4N4E4W、`chips` 1/1、`h4` 12/12、`reveal` 4/4、`h6` 5/5、`release` 3/3）。
- Rollout Gate C（`nn-code`）已通过：原子安装 `/Users/fanzhang/.nn-node/bin/nn-code`（`2,112,352B`，`2.0.0-single-table+1dc4a3a`），空 `HOME` 返回 `modelSource=embedded`，`rg-regex-receipt` 入库，`calls --direction both` 返回 44 边且 `persisted`，`telemetry summary` 返回 `totalRuns=1724`（`p50=58ms`、`p95=754ms`、`humanagent=455`）；另记 P2 遗留：`scripts/native/telemetry.rs:113` 仍用 `Db::open_readonly`（macOS WAL 无 `-shm` 时须先有写操作）。
- Rollout Gate B（`nn-browser`）已通过：原子安装 `/Users/fanzhang/.nn-node/bin/nn-browser`（`1,754,672B`，`0.1.0+1dc4a3a`）及 `~/.nn-node/share/nn-browser/{driver.mjs,search-routes.mjs}`，空 `HOME` 返回 `embedded`/`embedded_cached`，真实全局库 `~/.nn-node/nn_browser_state.sqlite3` 实测 `read`（`Achieved`）、`search --read-top 1`（`parent_run_id` 关联成立）、`file://` 拒收（`ARGUMENTS_INVALID`）与 `telemetry summary`（`totalRuns=13`）。
- 全局规则与 Skill 同步：已更新 `~/.agents/skills/nn-browser/SKILL.md`、`~/.agents/skills/web-search/SKILL.md` 与 `~/.agents/AGENTS.md`（零粗体标记，软链/镜像 `cmp -s` 一致）。
- 剩余门禁工单：`BUG-proj-cb4a27fd-0023` 已关闭；`BUG-proj-cb4a27fd-0014` 与 `0016` 外部 `bug close` 仍返回 `HA-ERR-GATE-006`（需项目内部补记 `verified_delivered`），`BUG-proj-787818a8-0186` 仍待 HumanAgent UI 重启预置 OTA `0.1.0-1f7f4dbeb`；`task-1453` 继续保留以收口剩余 3 单。

第 16 轮巡检记录（2026-12-28T03:34Z）：
- 剩余 3 单：`BUG-proj-cb4a27fd-0014`（`open`，02:48Z 更新）、`BUG-proj-cb4a27fd-0016`（`open`）、`BUG-proj-787818a8-0186`（`open`）。已通过 `humanagent send proj-cb4a27fd` 唤醒 `task-af6fd4cb`（零新建 worktree、零改代码），催促在内部补齐 `0014` 与 `0016` 的 `verified_delivered` 并关单。
- `nn-code` 近 75m 遥测：共 18 次调用（`rg-literal-receipt` achieved 14 / incomplete 1、`calls` achieved 2、`rg-regex-receipt` not_found 1 即 Gate C 抽检的 `APPROVED_CODE|APPROVED_BROWSER`），`RG_REGEX` 回执 8 条，`flywheel_replay_failures` 0 条。
- `nn-browser` 近 75m 遥测：共 12 次调用（含 Gate B `page_read` achieved 2 与 `web_search` 2；另有 8 次外部站点调用于 03:18–03:26Z：`news.ycombinator.com` 4 次与 `github.com/trending` 2 次在 `OPEN` 阶段约 16–17s 超时返 `SESSION_OPEN_ERROR`，`techmeme.com` 2 次用裸 `extract_items` 未传 `goalKind:"page_read"` 致 `extractedItemsCount=0` / `no_sound_action_remaining`，非 `1dc4a3a` 回归）。
- 轨道 C（HumanAgent `proj-787818a8`）：`http://127.0.0.1:10086/api/health` 返回 `ok: true`，预置 OTA `0.1.0-1f7f4dbeb` 仍待 UI 点击「重启更新」。

第 17 轮巡检与 P0 热修记录（2026-12-28T04:41Z）：
- 发现并修复 P0 真实线上缺陷 `BUG-proj-cb4a27fd-0025`（`origin/main` @ `df1cd67`）：`0.1.0+1dc4a3a` 在 `ego-browser` 下执行 `page_read` 全量报 `SESSION_OPEN_ERROR: response.status is not a function`；探针证实 `ego-browser` 的 `page.goto()` 返回 `{}`、`page.url()` 返回 `Promise<string>`、`page.route` 为 `undefined`。已在 `application/browser-runner/driver.mjs` 兼容两类 Page API（保留 Playwright 全量 `route` 拦截与双端终态 URL SSRF 校验），重建 release `nn-browser`（`0.1.0+df1cd67`），H4 12/12、H6 5/5、release 3/3 全过，原子安装至 `~/.nn-node/bin/nn-browser` 与 `~/.nn-node/share/nn-browser/driver.mjs`；实测 `ego-browser` `read https://example.com/`（`Achieved` / `PAGE_BOTTOM_REACHED` / 6 blocks）与 `duckduckgo search --read-top 1`（5.86s，`achieved` / 6 blocks）均已通过并入库。
- `nn-code` 近 75m 遥测：共 112 次真实调用（全部运行 `2.0.0-single-table+1dc4a3a`），`RG_REGEX` 回执 82 条，`flywheel_replay_failures` 0 条；抽检 `note_live_connection` 与 `return_ownership_to_creator` 均确认非假阴性（分别为字符串字面量与已改名 `try_return_ownership_to_creator_with_report`）。
- 剩余工单推进：`proj-cb4a27fd` 正在执行 `task-f4016110` 补齐 `0014` 与 `0016` 的 `verified_delivered` 凭证关单；`proj-787818a8` 空闲，预置 OTA `0.1.0-1f7f4dbeb` 待 UI 重启激活（`0186` 维持 `open`）。工作树恢复 2/20。

第 19 轮巡检记录（2026-12-28T06:34Z）：
- 主干与全局安装态：`origin/main @ df1cd67`；worktree 保持 2/20（`main` 与 `s1-unified-core-20261224`）。
- 剩余 3 单：`BUG-proj-cb4a27fd-0014`（`open`）、`BUG-proj-cb4a27fd-0016`（`open`）与 `BUG-proj-787818a8-0186`（`open`）。`proj-cb4a27fd` 空闲，`task-af6fd4cb` 已以 `stopped`/`rejected` 结束并回查：其独审要求补齐 `0014` 在 `87d89ff` 的完整提交轨迹与 `H4` 验收记录、以及 `0016` 在 `1dc4a3a` 的完整回归原始记录；`proj-787818a8` 空闲，`http://127.0.0.1:10086/api/health` 返回 `ok: true`，预置 OTA `0.1.0-1f7f4dbeb` 仍待 UI 重启。
- `nn-code` 近 75m 遥测：共 201 次调用（`2.0.0-single-table+1dc4a3a`），`RG_EXACT` 129 条、`RG_REGEX` 59 条、`VERIFY_CALL_AT` 9 条、`flywheel_replay_failures` 0 条；抽检 `buildAdaptiveSplitTreeFromPanes` 确认 `not_found` 位于 `android/src`、`packages/shared` 正常 `achieved`，无假阴性；另有 9 条遗留 `running` 行（8 条源自 `fix-err-recovery-int-20261227` 黑盒测试、1 条源自 `zterm` `buildAuthPayload`）。
- `nn-browser` 近 75m 遥测：0 次新增调用，0 条新增 `observation_failures`。
- 新规划落盘：`docs/implementation/nncode-shell-replacement-roadmap.md`（S1–S8 + P4，待用户批准拆单）。

第 20 轮巡检记录（2026-12-28T07:35Z）：
- 路线图拆单与并发进展：`proj-cb4a27fd`（`task-456e2f08` 运行中、`task-5b6cd691` `ready_for_review`）已全部建单并开出 5 个干净隔离 worktree（当前总数 7/20，未触碰 `s1-unified-core-20261224`）：`S1`（`FEAT-proj-cb4a27fd-0001`）、`S2`（`FEAT-0002`）、`S3`（`FEAT-0003`）、`T1`（`BUG-proj-cb4a27fd-0026`）、`S4`（`FEAT-0005`）、`S5`（`FEAT-0007`）、`S6`（`FEAT-0004`）、`S7`（`FEAT-0008`）、`S8`（`FEAT-0006`）；其中 `S1`/`S2`/`S3`/`T1`/`S6` 正在隔离开发联验，`chip-change-gate` 待绑定回执。`proj-787818a8`（`task-93be9433` 等待上游）已建出 `P4-0`（`BUG-proj-787818a8-0192`，已合入 `8e3f3e0a2` 并过独审，待关单）、`P4-A`（`FEAT-proj-787818a8-0008`）、`P4-B`（`FEAT-0009`）、`P4-C`（`FEAT-0010`），严格排队等待上游 `S1–S8` 放行且未启用硬拦截。已将全部单号回填 `docs/implementation/nncode-shell-replacement-roadmap.md` §8。
- 新建 P1 缺陷 `BUG-proj-cb4a27fd-0027`（旧库缺表）：实测 `~/.nn-node/nn_code_state.sqlite3` 的 `PRAGMA user_version=4` 与 `scripts/native/sqlite.rs:26` 的 `NN_CODE_SCHEMA_VERSION=4` 相等，`Db::open_unified` 在 `sqlite.rs:245` 提前返回跳过 `SINGLE_TABLE_DDL`，导致旧库缺失 `flywheel_worktrees` 表（`proj-787818a8` `P4-0` 真实黑盒验收亦命中）；已同步通知 `proj-cb4a27fd` 在合并 `S1/S3/S6/T1` 时一并递增 `NN_CODE_SCHEMA_VERSION` 无损补建。
- `nn-code` 遥测与假阴性抽检：累计 `totalRuns=2097`（`p50=50ms`、`p95=1082ms`、`humanagent=495`）；近 75m 内 `2.0.0-single-table+1dc4a3a` 命中 `achieved` 97 / `incomplete` 4 / `not_found` 11（另 6 条历史/测试 `unknown/running`）；抽检 `class MobileOta`、`SAFE_MODE` 磁盘均 0 命中，`invoke_kernel_tool_http` 为 `language_filter='config'` + `authorized_scopes='["crates/ha-runtime/tests"]'` 限定（真实命中在 `.rs`），确认无假阴性。
- `nn-browser` 遥测（`0.1.0+df1cd67`）：近 75m 共 16 次新调用（`Achieved` 8，`EMPTY_CONTENT` 5，`INVALID_EGO_PROFILE` 2，`circuit_breaker_or_budget_exhausted` 1）；查实全部 8 条非 `Achieved` 请求目标均为 RSS/XML feed URL（`lobste.rs/rss`、`techmeme.com/feed.xml`、`hnrss.org/frontpage`、`solidot.org/index.rss`、`v2ex.com/index.xml`），非 HTML `page_read` 回归。
- 遗留门禁单：`BUG-proj-cb4a27fd-0014`、`BUG-proj-cb4a27fd-0016`、`BUG-proj-787818a8-0186` 仍为 `open`，`task-1453` 继续保留。

第 21 轮巡检记录（2026-12-28T08:34Z）：
- 阻塞定位与纠偏：`proj-cb4a27fd`（`task-456e2f08`）已完成 `nnshell-integration-20261228`（worktree 总数 8/20，未触碰 `s1-unified-core-20261224`）并实证通过新库与 v4->v5 迁移（`files`/`slice`/`symbols`/`struct` 写入 `episodes`、`flywheel_queued=0`、S6 SQLite 19 消除），但在提交时因 `chip-change-gate` 拒收 `FEAT-*` ID（`BUG_ID_RE` 仅收 `BUG-...`）而停止。已查明该门禁原生提供合法双通道：`BUG-0026`/`0027` 走 `bugfix` 回执，新芯片拆分（`files.rs`/`code_slice.rs`/`struct_query.rs`）走 `record-split`/`verify-split`（无需假 BUG ID）；已通过 `humanagent send proj-cb4a27fd` 唤醒并指引按合法双通道拆分提交，严禁 `--no-verify` 或伪造 `BUG` ID。
- `proj-787818a8`：`task-93be9433` 等待上游放行，`BUG-0192`（P4-0，已合入 `8e3f3e0a2`）及 `FEAT-0008/0009/0010`、`BUG-0186` 均维持 `open`。
- `nn-code` 近 75m 遥测：`totalRuns=7174`、`user_version=4`、`has_flywheel_worktrees=False`（全局二进制仍为 `2.0.0-single-table+1dc4a3a`，待 `0027` 合入刷新）；近 75m 命中 `achieved` 72 / `incomplete` 5 / `not_found` 8，`replay_failures=84`；抽检 `sync` in `protocol.rs` 0 命中（非假阴性），另见调用方将含 `|` 正则误传给字面 `--symbol` 产生 `rg-literal-receipt`。
- `nn-browser` 近 75m 遥测（`0.1.0+df1cd67`）：`Achieved` 12（含 `lobste.rs`、`github.com/trending`、`news.ycombinator.com`、`lobste.rs/rss`），`EMPTY_CONTENT` 8 / `circuit_breaker_or_budget_exhausted` 1（全部为 RSS/XML feed URL），`obs_failures` 维持 33 零新增。
- 遗留门禁单：`BUG-proj-cb4a27fd-0014`、`BUG-proj-cb4a27fd-0016`、`BUG-proj-787818a8-0186` 与新建 `BUG-proj-cb4a27fd-0026/0027` 均待收口，`task-1453` 继续保留。

第 22 轮巡检记录（2026-12-28T09:34Z）：
- `BUG-proj-cb4a27fd-0027` 已通过 PR #39（`cd3be97`，含 `257842e`）合入 `origin/main`：`v4 -> v5` 迁移补建 `flywheel_worktrees`、保留历史且重复打开正常（`task-696da107` 正在隔离核验原日志 `CYCLE_FAILED` vs `HELD_INSUFFICIENT_EVIDENCE`）；全局 `~/.nn-node/bin/nn-code` 仍为 `1dc4a3a`（`user_version=4`、`has_flywheel_worktrees=False`），待全量核验收口后刷新。
- `T1`（`BUG-proj-cb4a27fd-0026`）：实测 macOS 缺 `-shm` 时，目录可写下新旧两版均成功、严格只读下新旧两版均失败（`immutable` 会漏 WAL 记录），未提交无效 WAL 改动；`search` 三模式实测通过。
- 需人类裁定（`apr-b45c6b8d`，`task-456e2f08` `waiting_user`）：`chip-change-gate` 现有 `bugfix`（仅收 `BUG-...`）与 `split`（须为旧芯片拆分）均不覆盖纯新增功能（`S1`/`S2`/`S3`/`S6`），`proj-cb4a27fd` 拒收借用拆分回执并已挂起审批等待人类拍板正式 Feature 通道（`task-e911b55b` 继续推进真实旧芯片拆分与兼容核验）。
- `proj-787818a8`：`task-93be9433` 等待上游放行（已关闭首次因缺表失败的子任务），`BUG-0192`（已合入 `8e3f3e0a2`）、`FEAT-0008/0009/0010`、`BUG-0186` 均维持 `open`。
- `nn-code` 近 75m 遥测：`totalRuns=7258`，命中 `achieved` 82 / `incomplete` 3 / `not_found` 16（`replay_failures=84`）；抽检 `approve_task_approval`、`ApproveApproval`、`UiV2Action::SendPrompt` 磁盘均 0 命中，无假阴性。
- `nn-browser` 近 75m 遥测（`0.1.0+df1cd67`）：`total=242`、`obs_failures=33` 零新增；`Achieved` 9，`EMPTY_CONTENT` 7 / `circuit_breaker_or_budget_exhausted` 9 / `no_sound_action_remaining` 2；查实最新全部非 `Achieved` 行仍为 RSS/XML/API feed URL（`theverge.com/rss`、`simonwillison.net/atom`、`sspai.com/feed`、`infoq.cn/feed`、`v2ex.com/index.xml`、`huggingface.co/api/daily_papers`、`export.arxiv.org/api/query`、`hnrss.org/frontpage`、`arstechnica.com`、`solidot.org`、`techmeme.com`、`daemonology.net`、`spectrum.ieee.org`、`openai.com/news/rss.xml`），HTML 站点（如 `github.com/trending/rust?since=daily`）正常 `Achieved`。
- 巡检 `task-1453` 继续保留。

第 23 轮巡检记录（2026-12-28T10:34Z）：
- 主干与等待态：`origin/main` 维持在 `cd3be97`（PR #39 `BUG-0027` `v4 -> v5`）；`proj-cb4a27fd` 的 `task-456e2f08` 仍处于 `waiting_user`（`apr-b45c6b8d`，等待人类裁定 `chip-change-gate` 正式 Feature 通道），未重复催促或绕行。worktree 维持 8 个（含 `main` 与 `s1-unified-core-20261224`）。
- 子任务结论与新风险发现：`task-e911b55b` 已以 `stopped` 结束并证实，`nnshell-integration` 新增候选（目标同样为 `v5`）不兼容已被 `cd3be97` 升至 `v5` 且保留旧 `query_kind` CHECK 约束的库；后续放行 `S1`/`S3`/`S6` 时必须将 `NN_CODE_SCHEMA_VERSION` 递增至 `6` 并升级旧 CHECK 约束。旧行为拆分亦因缺 Emma 设计与 Alice 签审停在注册前；`task-696da107` 因隔离副本缺编译期 `operations.json` 失败。
- `proj-787818a8`：`task-93be9433` 继续等待上游；`BUG-0186`、`BUG-0192`（已合入 `8e3f3e0a2`）与 `FEAT-0008/0009/0010` 均维持 `open`。
- 真实遥测健康巡检（近 75 分钟）：`nn-code`（`2.0.0-single-table+1dc4a3a`，`user_version=4`，`has_flywheel_worktrees=False`，`total=7258`，`replay_failures=84`）共 2 次调用（`symbols` achieved 1 / incomplete 1，0 `not_found`）；`nn-browser`（`0.1.0+df1cd67`，`total=242`，`obs_failures=33`）0 次新调用。
- 巡检 `task-1453` 继续保留。

第 24 轮巡检与用户裁定记录（2026-12-28T11:34Z）：
- 用户裁定 A1/A2：授权为 `chip-change-gate` 新增一等 Feature 回执通道并同步 `appsdk-project-governance` Skill（A1）；HumanAgent `P4-A`（`FEAT-proj-787818a8-0008`）等 NNAnything 完整交付并安装 `S1`–`S8` 后一次性放行（A2）。
- `proj-cb4a27fd` 实时进展（零干扰推进中）：已直接在 `/Volumes/extension/playground/appsdk/gate-feature-20261228` 实现 AppSDK Feature 通道，`task-091cd397` 正在对暂存树 `587c0da79fc610a0a3db27072d8ef86b3eadf182` 执行交付前独立复审，`task-b3c37e88` 与 `task-456e2f08` 随后负责安装并走原 `pre-commit` 钩子合入 `Phase 1 + S6`（本侧未改动 `chip-change-gate` 或中断在途任务）。
- `proj-787818a8`：`task-93be9433` 已结束（`P4-0` `BUG-0192` 已合入 `8e3f3e0a2` 并过独审），`P4-A`/`P4-B`/`P4-C` 按 A2 裁定暂不提前唤醒。
- 真实遥测健康巡检（近 75 分钟）：`nn-code`（`2.0.0-single-table+1dc4a3a`，`total=7297`）命中 `achieved` 33 / `incomplete` 1 / `not_found` 4（另有 1 条 `unknown/running`），全部 4 条 `not_found` 均为 `config` 域文档/测试探针（`appsdk-feature:`、`尚未取得 verified_delivered`、正则探针、`swiftc`）；`nn-browser`（`total=242`）0 次新调用。
- 巡检 `task-1453` 继续保留，跟进 `S1`–`S8` 交付 -> `~/.nn-node/bin/nn-code` 刷新 -> 一次性放行 `P4-A` 与遗留单（`0014`/`0016`/`0186`/`0026`/`0027`）。

第 25 轮巡检记录（2026-12-28T12:34Z）：
- `proj-cb4a27fd`（`task-456e2f08`/`task-b3c37e88`/`task-afd53258` 均在途推进，无干扰）：独审检出 AppSDK 安装器漏装新版门禁依赖的 `appsdk-table-engine` 且隔离 Python 3.9 缺 `tomllib`，已修正为选用 Python 3.11+ 并正在构建锁定依赖 `rust/target/release/appsdk` 跑干净安装版回归；全局 `/Users/fanzhang/.local/bin/chip-change-gate` 尚未更新（仍为 Dec 24 版），`origin/main` 仍为 `cd3be97`，worktree 维持 9 个。
- `proj-787818a8`：按用户 A2 裁定保持空闲等待，`BUG-0186`、`BUG-0192`（已合入 `8e3f3e0a2`）、`FEAT-0008/0009/0010` 均维持 `open`。
- 真实遥测健康巡检（近 75 分钟）：`nn-code`（`2.0.0-single-table+1dc4a3a`，`total=7354`，`replay_failures=84`）命中 `achieved` 52 / `incomplete` 7 / `not_found` 2（另有 4 条 `unknown/running`）；抽检 `table-engine` 确认查询时间（11:52Z）早于文件修改时间（12:07Z），非假阴性。`nn-browser`（`0.1.0+df1cd67`，`total=275`，`obs_failures=36`）新增 33 次调用：`Achieved` 19、`RISK_CONTROL_DETECTED` 2（`theregister.com`）、`EMPTY_CONTENT` 6 / `circuit_breaker_or_budget_exhausted` 3（均为 RSS/Atom feed）、`SESSION_OPEN_ERROR` 2（`deepmind.google/discover/blog/`、`phoronix.com/`）与 `OBSERVATION_INCOMPLETE` 1（`openai.com/news/`）。
- 巡检 `task-1453` 继续保留。

第 26 轮巡检记录（2026-12-28T13:34Z）：
- A1 里程碑：`chip-change-gate`（61159B，Dec 28 05:18）与 `appsdk-table-engine`（586320B，Dec 28 04:47）已安装就绪；`proj-cb4a27fd`（`task-456e2f08`/`task-b3c37e88`/`task-1b5e0470`）已通过 Python 3.9.6 与 3.15.3 独立回归，定位并批准将本轮 Cargo 缓存迁至仓外目录（此前原钩子扫描缓存误报 11 项未注册），正复跑原钩子正反测试与本地全量 CI 后合入 `Phase 1 + S6`（`origin/main` 暂维持 `cd3be97`，worktree 维持 9 个）。
- `proj-787818a8`：按 A2 裁定保持空闲等待 NNAnything 完整交付并安装 `S1`–`S8`；`BUG-0186`、`BUG-0192`（已合入 `8e3f3e0a2`）、`FEAT-0008/0009/0010` 维持 `open`。
- 真实遥测健康巡检（近 75 分钟）：`nn-code`（`2.0.0-single-table+1dc4a3a`，`total=7399`，`replay_failures=84`）命中 `achieved` 38 / `not_found` 10；抽检 `validate_swarm_spawn_archives`、`same_turn_exec_status`、`read_journal` 磁盘均 0 命中，无假阴性。`nn-browser`（`0.1.0+df1cd67`，`total=288`，`obs_failures=37`）新增 `Achieved` 17、`web_search` `OBSERVATION_INCOMPLETE` 1（Bing `site:developer.huawei.com`）、`browser_goal` `no_sound_action_remaining` 1（华为开发者文档）。
- 巡检 `task-1453` 继续保留。

第 27 轮巡检记录（2026-12-28T14:34Z）：
- 重要突破：`feat/nnshell-features-20261228` 已通过真实 `pre-commit` 与新版 `chip-change-gate` Feature 回执通道提交并推送 `709afbb`（`origin/feat/nnshell-features-20261228`，17 文件 +1777/-59，涵盖 `S1 files`、`S2 search` 三模式、`S3 slice`、`S6 struct`、`sqlite.rs` 升至 `v6` 与 `SKILL.md`）。`task-4c1f5cce` 正在同条件复现 `main` 基点核对失败差集，`task-b3c37e88` 待差集确认后合并；`origin/main` 暂维持 `cd3be97`，worktree 维持 9 个。
- `proj-787818a8`：按 A2 裁定保持空闲等待 NNAnything 完整交付并安装 `S1`–`S8`；`BUG-0186`、`BUG-0192`（已合入 `8e3f3e0a2`）、`FEAT-0008/0009/0010` 维持 `open`。
- 真实遥测健康巡检（近 75 分钟）：`nn-code`（`2.0.0-single-table+1dc4a3a`，`total=7443`，`replay_failures=84`）命中 `achieved` 36 / `incomplete` 2 / `not_found` 7；抽检 `composer-effort-picker`、`reviewing`、`storyId` 磁盘均 0 命中，无假阴性。`nn-browser`（`0.1.0+df1cd67`，`total=289`，`obs_failures=37` 零新增）新增 1 次 `browser_goal` `no_sound_action_remaining`。
- 巡检 `task-1453` 继续保留。

第 28 轮 / 3 小时巡检第 1 轮记录（2026-12-28T15:38Z，`task-2373`）：
- `proj-cb4a27fd`（4 路活跃推进，无需干预）：PR #40（`709afbb`，`Phase 1 + S6`）远端 CI 缺 `.nnbin` 基线资产，已批准通过私有 Actions Secrets 分段还原至 `$RUNNER_TEMP/models`（严禁公开上传）；当前并行在途 4 路：`task-f7f2cc38`（修复 CI 供应缺口并推 PR #40 到绿）、`task-f4ec5773`（全测候选独有失败逐类归因）、`task-0f9c6dfa`（本机资产隔离复验）、`task-b3c37e88`（正式 Feature 门禁与独立分支集成）。`origin/main` 维持 `cd3be97`，worktree 维持 9 个（未触碰 `s1-unified-core-20261224`）。
- `proj-787818a8`：按 A2 裁定保持空闲等待 NNAnything 完整交付并安装 `S1`–`S8`；`BUG-0186`、`BUG-0192`（已合入 `8e3f3e0a2`）、`FEAT-0008/0009/0010` 维持 `open`。
- 真实遥测健康巡检（近 195 分钟）：`nn-code`（`2.0.0-single-table+1dc4a3a`，`total=7522`，`replay_failures=84`）命中 `achieved` 121 / `incomplete` 3 / `not_found` 31（另 16 条 `unknown/running` 测试行）；抽检 3 条字面 `not_found`（`event_key`、`"kind":"event"`、`clash_ui`）磁盘均 0 命中，无假阴性；另观察到最近 8 条 `not_found` 中有 5 条为调用方将含 `|`/`.*` 正则误传给字面检索（`rg-literal-receipt`），后续 `P4-B` 软引导可强化提示 `regex: true`。`nn-browser`（`0.1.0+df1cd67`，`total=289`，`obs_failures=37` 零新增）：近 195 分钟无新增调用（同上轮 289）。
- 3 小时巡检 `task-2373` 继续保留。

第 29 轮 / 3 小时巡检第 2 轮记录（2026-12-28T18:38Z，`task-2373`）：
- `proj-cb4a27fd`（6 路活跃推进，无需干预）：PR #40 分支 `feat/nnshell-features-20261228` 已推送新提交 `c8d864e`（恢复受批原生模型及固定 `appsdk-table-engine`/Kotlin JVM CI 供应）；AppSDK 跨提交覆盖修正已通过原门禁与拆分回归，`tests/nn-code-rg-execution-trace.test.mjs` 在候选树通过；当前正在做浏览器 CAS、`symbols` 拒绝前写库与治理表审计的双版基线对照（新建临时基线树 `main-baseline-20261228`，worktree 总数 11/20，未触碰 `s1-unified-core-20261224`），`origin/main` 暂维持 `cd3be97`。
- `proj-787818a8`：按 A2 裁定保持空闲等待 NNAnything 完整交付并安装 `S1`–`S8`；`BUG-0186`、`BUG-0192`（已合入 `8e3f3e0a2`）、`FEAT-0008/0009/0010` 均维持 `open`。
- 真实遥测健康巡检（近 195 分钟）：`nn-code`（`2.0.0-single-table+1dc4a3a`，`total=7583`，`replay_failures=84`）命中 `achieved` 65 / `incomplete` 2 / `not_found` 12（另 8 条 `unknown/running`）；最近 `not_found` 中仍见 5 条调用方将含 `|` 正则误传字面检索（`rg-literal-receipt`），其余 1 条目标 worktree 已回收，无假阴性证据。`nn-browser`（`0.1.0+df1cd67`，`total=290`，`obs_failures=37` 零新增）：新增 1 次 `page_read`（`Achieved / GOAL_ACHIEVED`）。
- 3 小时巡检 `task-2373` 继续保留。

第 30 轮 / 3 小时巡检第 3 轮记录（2026-12-28T21:38Z，`task-2373`）：
- `proj-cb4a27fd`（在途正常，无需干预）：PR #40 分支 `feat/nnshell-features-20261228` 已连续推进 4 个提交至 `b8b5aa7`（`1a6df3d` 对齐 search 执行轨迹与 Phase 1/S6 验收、`1cfef74` 对齐策略向量、`bba6d97` macOS CI 安装 `ripgrep`、`b8b5aa7` 补齐公开黑盒运行时策略资产与 Cargo/C++ 工具）。`task-b3c37e88`（`waitingOnManagedExec=True`）因 GitHub 未分配 macOS runner 已自动发起同版 CI 重跑，待绿灯后合并；`origin/main` 维持 `cd3be97`，worktree 维持 11/20（未触碰 `s1-unified-core-20261224`）。
- `proj-787818a8`：按 A2 裁定保持空闲等待 NNAnything 完整交付并安装 `S1`–`S8`；`BUG-0186`、`BUG-0192`（已合入 `8e3f3e0a2`）、`FEAT-0008/0009/0010` 维持 `open`。
- 真实遥测健康巡检（近 195 分钟）：`nn-code`（`2.0.0-single-table+1dc4a3a`，`total=7780`，`replay_failures=84`）新增 204 次调用，命中 `achieved` 167 / `incomplete` 6 / `not_found` 30（另有 1 条 `unknown/running`）；抽检 `struct Screen`、`class Providers`、`profile.read` 磁盘均 0 命中，无假阴性。`nn-browser`（`0.1.0+df1cd67`，`total=290`，`obs_failures=37` 零新增）：本窗口 0 次新调用。
- 3 小时巡检 `task-2373` 继续保留。

第 31 轮 / 3 小时巡检第 4 轮记录（2026-12-29T00:38Z，`task-2373`）：
- 停滞检出与纠偏唤醒：`proj-cb4a27fd` 的 `task-456e2f08` 于 00:26Z 以 `investigated_only` 结束并转入完全空闲（PR #40 `d9d4015` 未合并，后续 `S4/S5/S7/S8` 未启动）。经直接核查 GitHub Actions 最新实跑日志（run `52401617300`，`d9d4015`，7m22s，completed）：139 项测试通过 127 项，仅剩 2 项主线既有失败阻断 `native-and-chip-gates`：`tests/nn-browser-single-table.test.mjs:1396`（`cas_ok=false`）与 `tests/nn-code-chips.test.mjs:8`（`symbols` 拒绝重复终态绑定前建库）。已通过 `humanagent send proj-cb4a27fd` 纠偏唤醒：先为 2 项真实主线缺陷建 BUG 单走 `bugfix` 通道修绿 `origin/main` CI -> PR #40 同步后合入 `origin/main` 并回收旧 `nnshell-*` worktree -> 立即推进 `S4`/`S5`/`S7`/`S8`。
- `proj-787818a8`：按 A2 裁定等待 `S1`–`S8` 完整交付；`BUG-0186`、`BUG-0192`、`FEAT-0008/0009/0010` 均维持 `open`。
- 真实遥测健康巡检（近 195 分钟）：`nn-code`（`2.0.0-single-table+1dc4a3a`，`total=8547`，`replay_failures=84`）新增 789 次调用（`achieved` 629 / `incomplete` 37 / `not_found` 120 / `rejected` 1 / `running` 2）；抽检 `pub trait ExecutionBackend` 确认磁盘有 `crates/ha-runtime/src/plugins.rs` 定义，系调用方将含空格语法片段传给 `symbols` 而非标识符 `ExecutionBackend`，非引擎假阴性。`nn-browser`（`0.1.0+df1cd67`，`total=304`，`obs_failures=38` +1）：新增 14 次调用（`page_read` `Achieved` 6 / `no_sound_action_remaining` 1、`web_search` `Achieved` 1 / `OBSERVATION_INCOMPLETE` 1（Bing `36kr`）/ `Created` 1、`browser_goal` `no_sound_action_remaining` 3 / `circuit_breaker_or_budget_exhausted` 1）。
- 3 小时巡检 `task-2373` 继续保留。

第 32 轮 / 3 小时巡检第 5 轮记录（2026-12-29T03:38Z，`task-2373`）：
- HumanAgent P1 突破：`BUG-proj-787818a8-0199`（`code.op` 单结果归一化丢弃 `executionTrace`）已为 `resolved`（候选提交 `a207f4b17`，实测 `search` 与单语言 Rust `symbols` `not_found` 均保留 `executionTrace`，待合并发布）；`BUG-0186`、`BUG-0192`、`FEAT-0008/0009/0010` 仍按 A2 保持 `open`。
- NNAnything 进展与唤醒：已建齐 `FEAT-proj-cb4a27fd-0009`（`S9`）、`BUG-proj-cb4a27fd-0028`（`cas_ok=false`）、`BUG-proj-cb4a27fd-0029`（`symbols` 拒绝前建库，已有提交 `f9d003a`），且 `s4-batch-20261228`/`s8-locate-read-20261228`/`s9-trace-20261228` 均有真实在途代码；但 `proj-cb4a27fd` 于 02:52Z `stopped`/`handed_off` 后空闲 46 分钟且 worktree 达 16/20。已发 `humanagent send` 唤醒推进 `BUG-0029`+`BUG-0028` 合入 `origin/main` -> PR #40（`d9d4015`）全绿合入并回收旧 `nnshell-*` worktree（压回 <=12/20）-> 收口 `S4`/`S5`/`S7`/`S8`/`S9`。已将 `FEAT-0009` 与 `BUG-0199` 状态同步至 `nncode-shell-replacement-roadmap.md` §8。
- 真实遥测健康巡检（近 195 分钟）：`nn-code`（`2.0.0-single-table+1dc4a3a`，`total=9341`，`replay_failures=84`）新增 967 次调用（`achieved` 720 / `incomplete` 49 / `not_found` 173 / `running` 34 测试行）；抽检 `reconcile_patrol_job` 与 `findings` 磁盘均 0 命中，无假阴性。`nn-browser`（`0.1.0+df1cd67`，`total=535`，`obs_failures=107` +69）：新增 231 次调用（`web_search` `Achieved` 74 / `no_sound_action_remaining` 21 / `EGO_PROFILE_IS_DEFAULT` 43、`page_read` `Achieved` 49 / `EGO_PROFILE_IS_DEFAULT` 17）；查实 `driver.mjs:2316-2318` 因 `ego-browser` 侧 `nn-browser` 档案 `isDefault===true` 触发 62 次 Fail-Closed 拒收，已单列建 P2 缺陷单 `BUG-proj-cb4a27fd-0030` 追踪（不放宽隔离）。
- 3 小时巡检 `task-2373` 继续保留。

第 33 轮 / 3 小时巡检第 6 轮记录（2026-12-29T06:38Z，`task-2373`）：
- 主线重大进展（`proj-cb4a27fd`，8 任务活跃并发、worktree 从 16 降至 9/20）：PR #41（`0b2b9f4`）已合入 `origin/main`，落地 `BUG-proj-cb4a27fd-0029`（`f9d003a`）与 `BUG-proj-cb4a27fd-0028`（`8ea2168`/`517e17d`/`027d1c8`）及 CI 供应修复；当前并行推进 PR #40（`task-61eb6eab`）、`S4`（`770193c`，`task-e248d83b`）、`S5`（`task-27065356`）、`S7`（`task-c379a1ce`）、`S8`（`task-2ff3c7aa`）、`S9`（`ef8b2ae`）。
- HumanAgent（`proj-787818a8`）：`BUG-proj-787818a8-0199` 变为 `reopened`（`reopenCount=1`），05:48Z 交回窗口后空闲；已发 `humanagent send` 提醒补齐正式验证回执并关单合入。`P4-A/B/C` 继续按 A2 等待 NNAnything `S1`–`S9` 完整交付安装。
- 真实遥测健康巡检（近 195 分钟）：`nn-code`（`2.0.0-single-table+1dc4a3a`，`total=9841`，`replay_failures=84`）新增 502 次调用（`achieved` 392 / `incomplete` 33 / `not_found` 63 / `rejected` 1 / `running` 37）；抽检 `collab response:` 磁盘 0 命中，其余 7 条 `not_found` 为自然语言短语（`redact secret literals` 等）误传给 `symbols`，无假阴性。`nn-browser`（`0.1.0+df1cd67`，`total=645`，`obs_failures=121` +14）：新增 110 次调用（`web_search` `Achieved` 54 / `no_sound_action_remaining` 27 / `EGO_PROFILE_IS_DEFAULT` 8、`page_read` `Achieved` 25 / `EGO_PROFILE_IS_DEFAULT` 2）。
- 3 小时巡检 `task-2373` 继续保留。

P0 紧急 OOM 热修记录（2026-12-29T08:13Z，`BUG-proj-cb4a27fd-0031`）：
- 根因与取证：macOS JetsamEvent 证实已安装 `nn-code`（`2.0.0-single-table+1dc4a3a`）在 `~/.humanagent`（含 `7.4 GB` `archive/2026-12/proj-787818a8.pack.jsonl` 与 `693 MB` `explicit-brain.jsonl`）检索 `receiver` / `"remove"` 时膨胀至 `94.3–144.7 GB`。根因有四：1）`run_rg_json` / `run_rg_loose` 无界 `cmd.output()`；2）`parse_rg_hits` 对每个 submatch 克隆整行未截断文本（平方级膨胀）；3）`inspect_rg_scope` 无界 `fs::read()`；4）目录遍历未传 `--max-filesize`，子进程 `rg` 自身读取 `7.4 GB` JSONL 时（即使 `--no-mmap` 或输出至 `/dev/null`）仍占 `13.1–15.7 GB`。
- 修复与合入：`origin/main` 已合入 PR #40（`5a809f3`）后，按 `chip-change-gate` 双路红绿与 `.githooks/pre-commit` 合入 `c01d2db`（流式字节/片段/子匹配/超时护栏、4KB UTF-8 截断、`inspect_rg_scope` 32MB 护栏、`verify_rg_snapshot` 对称完整上限及 `tests/nn-code-oom-guard.test.mjs`）与 `f43372d`（`apply_rg_scope` 目录扫描 `--max-filesize 32M`）。`nn-code-h2`/`oom-guard`/`rg-execution-trace`/`telemetry` `75/75` 通过（`rg argv and timeout` 并发抖动单跑通过 `5027ms`），飞轮两条 `truncated replay` 用例 `2/2` 通过。
- 生产原子安装与实测：已原子替换 `~/.nn-node/bin/nn-code`（`2.0.0-single-table+f43372d`，`~/.local/bin/nn-code` 软链指向该文件）；实测 `~/.humanagent`：`receiver` `0.38s`（`nn-code` `peak memory footprint 19.5 MB`，含子进程 `max RSS 74.6 MB`），`"remove"` `2.73s`（`peak memory footprint 4.58 MB`，含子进程 `max RSS 103.7 MB`，`executionTrace.args` 含 `--max-filesize 32M`）；`~/.nn-node/nn_code_state.sqlite3` 已迁移至 `user_version=6` 且含 `flywheel_worktrees`。
- 另记非 OOM 存量隐患（未擅自终止或清理）：`PID 60238`（10 天前旧 `nn-code flywheel daemon run` 占 ~99% CPU）、`PID 88219`（孤儿 `/tmp/nn-0019-install-IW9NF3/bin/nn-code` 守护进程）、`~/.nn-node/nn_code_state.sqlite3` 膨胀至 `3.6 GB`。

第 34 轮 / 3 小时巡检第 7 轮记录（2026-12-29T09:38Z，`task-2373`）：
- 主干、安装态与工作树：`origin/main @ f43372d`（PR #40 `5a809f3` + P0 OOM 热修 `c01d2db`/`f43372d`）；全局 `nn-code` 为 `2.0.0-single-table+f43372d`、`nn-browser` 为 `0.1.0+df1cd67`；worktree 维持 `9/20`（`s1-unified-core-20261224` 未动）。
- 守护进程与数据库清理核验：已终止卡死 `PID 60238` 与孤儿 `PID 88219`，重启干净 `PID 13592`（运行时长 `1h21m`，`0.0%` CPU，RSS `43.8 MB`；`PID 5946` `nn-daemon` 健康运行）；`nn_code_state.sqlite3` 已由 `3.6 GB` 瘦身压缩，现为 `868.9 MB`（`user_version=6`、`episodes=10686`、`queued=36`、`cycles=85`、`replay_failures=101`）。
- 活跃推进（无需干预）：`proj-cb4a27fd` 有 3 任务在途（`task-a7d2c7bf`、`task-428f5a58`、`task-22d00167`），正在 `s4-batch-20261228`（`57674db`）收口长行截断片段比较修复并核定 worktree 回收。`proj-787818a8` 关单里程碑：`BUG-proj-787818a8-0199`（`executionTrace` 保留）已通过 PR #417 合入 `main` 并 `closed`（未发 OTA）；`P4-A/B/C` 继续按 A2 等待 `S1`–`S9` 完整交付安装。遗留门禁单 `BUG-proj-cb4a27fd-0014`、`0016` 与 `BUG-proj-787818a8-0186` 仍为 `open`。
- 真实遥测健康巡检（近 195 分钟）：`nn-code` 新增 868 次调用（`2.0.0-single-table+f43372d` 514、`1dc4a3a` 335、`unknown` 11、`c01d2db` 8），分布为 `achieved` 554 / `not_found` 240 / `incomplete` 66 / `running` 7 / `rejected` 1；抽检 5 条 `rg-literal-receipt` `not_found`（`set_agent_busy`、`register_active_turn`、`clone_for`、`execute_prepared_chat`、`rejected` in `sync.rs`）磁盘均 0 命中，`list_queued_prompts_for_session` 仅在多语言分派的 `python`/`swift`/`js` 零命中（实际命中在 5 个 `.rs` 文件），无假阴性。`nn-browser`（`111.5 MB`，`total=645`，`obs_failures=121`）近 195 分钟 0 次新调用。
- 3 小时巡检 `task-2373` 继续保留。

第 35 轮 / 3 小时巡检第 8 轮记录（2026-12-29T12:38Z，`task-2373`）：
- 重大主线里程碑：`origin/main @ f13b4ff` 已合入 PR #43（`de493e9`，25 文件 `+2282/-170`），一次性集成 `S4`（`batch`）、`S5`（`git_readonly`）、`S7`（`diff_impact` + `workflows/code-diff-impact.graph.json`）、`S8`（`locate_read` + `workflows/code-locate-read.graph.json`）与 `S9`（紧凑轨迹/`--with-trace`/`trace --last`）。当前全局 `nn-code` 仍为 `2.0.0-single-table+f43372d`、`nn-browser` 为 `0.1.0+df1cd67`，worktree 维持 `9/20`（`s1-unified-core-20261224` 未动）。
- 审查与放行节奏（无需干预）：`proj-cb4a27fd` 的 `task-f2d98580`（`最终SHA f13b4ff 独立四维审查（只读）`）正在运行，`task-a7d2c7bf` 与 `task-22d00167` 等待审查结论。待独审通过后，本侧执行 `f13b4ff` 全局原子安装、真入口核验与全局 `nn-code` Skill 同步，再按 A2 裁定一次性向 `proj-787818a8`（当前空闲）放行 `P4-A`（`FEAT-proj-787818a8-0008`）。遗留单 `BUG-proj-cb4a27fd-0014`/`0016`/`0026`/`0027`/`0030` 与 `BUG-proj-787818a8-0186`/`0192`、`FEAT-proj-cb4a27fd-0005..0009` 仍为 `open`。
- 守护进程与飞轮周期：`PID 13592`（`nn-code flywheel daemon`）稳定运行 `4h21m`（`0.0%` CPU，RSS `59.7 MB`），`PID 5946`（`nn-daemon`）正常（`0.0%` CPU）。飞轮已自动完成周期 #87（`labeledEpisodes=3`、`labeledGroups=41`、`HELD_INSUFFICIENT_EVIDENCE`、`initialLoss=1.169 -> finalLoss=0.0032`、`newTrainAccuracy=1.000`、`regressions=0`、`durationMs=4443`、`promoted=false` 保持 `not_applied`）。
- 真实遥测健康巡检（近 195 分钟）：`nn_code_state.sqlite3` 现为 `949.6 MB`（`user_version=6`、`episodes=10984`、`queued=34`、`replay_failures=104`、`cycles=87`），近 195 分钟共 361 次调用且 100% 运行在 `2.0.0-single-table+f43372d`（`achieved` 274 / `not_found` 47 / `incomplete` 40，0 异常 `running`/`rejected`）。抽检 4 条字面 `not_found`（`restoreSuccess`、`DocumentSelectMode.DOWNLOAD`、`case 'save'`、`STALE_FEATURE`）磁盘均 0 命中，无假阴性（另有调用方将 `|`/`.*` 正则误传给字面检索）。`nn_browser_state.sqlite3`（`111.5 MB`，`total=645`，`obs_failures=121`）近 195 分钟 0 次新调用。
- 3 小时巡检 `task-2373` 继续保留。

第 36 轮 / 3 小时巡检第 9 轮与 A2 `P4-A` 放行记录（2026-12-29T15:40Z，`task-2373`）：
- A2 里程碑达成与全球上线：`proj-cb4a27fd`（`seq 1354/1355`）已完成 `f13b4ff`（PR #43，`S1`–`S9` 全部合入）正式 8 项验收、`pass_feature_verified`、PR/main 同 SHA CI（`run52517298247`）及独立四维审查（`task-f2d98580`，`verdict=ok`，`verified_delivered`）。本侧已从干净 `f13b4ff` 构建并原子安装 `~/.nn-node/bin/nn-code`（`2.0.0-single-table+f13b4ff`），临时构建 worktree 已清理（维持 `9/20`，`s1-unified-core-20261224` 未动）。
- 全套 `S1`–`S9` 真入口实测通过：`files`、`search --files-only/--count`、`slice --range`、`batch --stdin`（JSON 数组 3/3 `ok`）、`git status`、`struct`、`diff-impact`、`locate-read`、`search --with-trace` 与 `trace --last --compact` 全部真实运行并写入 `~/.nn-node/nn_code_state.sqlite3`（已自动迁移至 `user_version=7`）。复核 `~/.humanagent` `'"remove"'` OOM 护栏：`4.19s`、`nn-code` 峰值内存 `4.33 MB`、含子进程 `max RSS 112.4 MB`。
- 全局 Skill 同步与 A2 放行：已更新 `~/.agents/skills/nn-code/SKILL.md`（与 `~/.codex`/`~/.gemini` 一致，零粗体，仅收已实测 `f13b4ff` 参数且日常禁传 `--db-path`），并一次性向 `proj-787818a8` 放行 `P4-A`（`FEAT-proj-787818a8-0008`，同时提醒收口 `BUG-0186` 与 `BUG-0192`）。`proj-cb4a27fd` 当前 8 路并发在途（含 S1-A/S1-B 离线实测与原单对账）。
- 守护进程与遥测健康（近 195 分钟）：`PID 13592` 稳定运行 `7h21m`（`0.0%` CPU，RSS `5.4 MB`），`PID 5946` 正常（`0.0%` CPU）。`nn_code_state.sqlite3` 现为 `1076.8 MB`（`episodes=11511`、`queued=36`、`cycles=88`、`replay_failures=106`），本窗口 528 次调用 100% 运行 `f43372d`（`achieved` 416 / `not_found` 62 / `incomplete` 49 / `rejected` 1）。抽检 `FEAT-0009` 磁盘 0 命中，`summarizeXingchiResults`/`working_copies` 仅在多语言分派的 `python`/`js` 零命中，无假阴性。`nn_browser_state.sqlite3`（`111.5 MB`，`total=646`，`obs_failures=121`）新增 1 次 `browser_goal` `Achieved`。
- 遗留门禁与跟踪单：`BUG-proj-cb4a27fd-0014`/`0016`/`0026`/`0027`/`0030`、`BUG-proj-787818a8-0186`/`0192` 与 `FEAT-proj-787818a8-0008..0010` 仍待收口，`task-2373` 继续保留。
- 全量 `not_found` 核查与建单派发（2026-12-29T15:49Z）：核查 68 条近 195 分钟 `not_found`（引擎 0 假阴性；37 真零命中、9 查询后才建/改文件、7 多语言伴生零命中、8 正则误传字面 `search`、3 通配符 `*` 误传 `symbols`、2 原目录已删、2 磁盘核验超时）。检查代码发现 `f13b4ff` 已内置 `@table:decisions object=DiagnosticHint`（仅覆盖 `|`/`.*` 且仅在 `--compact`/`--with-trace` 注入），而 HumanAgent `COPIED_ENVELOPE_KEYS` 遗漏 `diagnosticHint` 导致提示被剥离。已建单并派发两张 P1：`BUG-proj-cb4a27fd-0032`（`task-62e67237`，扩展正则元字符、`symbols` 通配符与非 compact 模式）与 `BUG-proj-787818a8-0213`（`task-7ee12a35`，透传 `diagnosticHint` 并补 schema 说明与黑盒测试）。

第 37 轮 / 3 小时巡检第 10 轮告警记录（2026-12-29T18:38Z，`task-2373`）：
- P0 线上异常告警（`~/.nn-node/` 原地清空）：`15:49Z–15:56Z`（`07:49–07:56 PST`）之间，`~/.nn-node/`（inode `1592853685`）内容被清空。当前缺失 `bin/nn-browser`、`bin/nn`、`bin/nn-daemon`、`share/nn-browser/`、`models/nn-browser-policy.nnbin`、`nn_browser_state.sqlite3`（原 646 条）以及 `15:58Z` 前的全部 11,511 条 `nn_code_state.sqlite3` 记录；`~/.Trash`、Time Machine 本地快照与 `~/` 均未发现备份。`PID 5946`（`nn-daemon`）仍靠未链接 inode 存活（勿强杀），另发现新出现的 `PID 73108`（`/Volumes/extension/code/NNAnything/dist/bin/nn-code flywheel daemon run`）。`proj-cb4a27fd` 于 `16:30–16:37Z` 仅恢复了 `bin/nn-code`（`2.0.0-single-table+f13b4ff`）与 `models/nn-code-policy.nnbin`（因临时签名审阅未放行而停在 `保持现场`）。本轮巡检未擅自重装或覆盖。
- 工单进展：`BUG-proj-787818a8-0186`（`routed_skills` + `web-search --db-path`）已 `closed`；`BUG-proj-787818a8-0213`（`diagnosticHint` 透传）已 `resolved`（提交 `c5e7610d`，分支 `feat/fix-0213-hint-20261229`，待合入 `main`）；`BUG-proj-cb4a27fd-0032` 维持 `in_progress`（`task-62e67237` 因安装审阅与协作前置停在 `16:56Z`，代码尚未修改）。`origin/main` 维持 `f13b4ff`，worktree `11/20`（新增 `verify-ha0213-pinned-20261229` 与 `bug0032-diagnostic-hint-20261229`；`s1-unified-core-20261224` 未动）。
- 遥测现状（`15:58Z–18:27Z` 重建后新库）：`nn_code_state.sqlite3` 现为 `145.2 MB`（`user_version=7`、`total_episodes=192`、`queued=2`、`replay_failures=2`、`cycles=2`），分布为 `achieved` 119 / `not_found` 54 / `incomplete` 19（`f13b4ff` 占 186、`unknown` 6；已产生真实 `git` 15、`slice` 3、`files` 1、`symbol_list` 2 调用）。`nn_browser_state.sqlite3` 缺失，无法读取。
- 待用户决策：1）授权从 `origin/main`（`f13b4ff`）与既有 `dist/models/` 重建并恢复 `~/.nn-node/bin/{nn-browser,nn,nn-daemon}` 及 `share/nn-browser/` 与 `nn_browser` 模型（不碰 `PID 5946` 直至确认）；2）排查 `15:49Z–15:56Z` 清空 `~/.nn-node/` 的调用来源；3）授权恢复推进 `BUG-proj-cb4a27fd-0032` 与处置多余守护进程 `PID 73108`。
- 3 小时巡检 `task-2373` 继续保留。

第 38 轮 / 3 小时巡检第 11 轮记录（2026-12-29T21:38Z，`task-2373`）：
- 状态无变化（仍待用户确认第 37 轮 3 项恢复指令）：`~/.nn-node/` 仍缺失 `bin/{nn-browser,nn,nn-daemon}`、`share/nn-browser/`、`models/nn-browser-policy.nnbin` 与 `nn_browser_state.sqlite3`；现存守护进程 `PID 5946`（`nn-daemon` 旧 inode）、`PID 13592`（旧 inode）与 `PID 73108`（`dist/bin/nn-code`）均保持 `0.0%` CPU 未触碰。`origin/main` 维持 `f13b4ff`，worktree `11/20`（`s1-unified-core-20261224` 未动）。
- 项目与工单：`proj-cb4a27fd`（空闲，`BUG-proj-cb4a27fd-0032` `in_progress` 仍停在 `16:56Z`）与 `proj-787818a8`（空闲，`seq 11429` 停在 `18:12Z`，`P4-A` `FEAT-proj-787818a8-0008` `open`、`BUG-0192` `open`、`BUG-0213` `resolved` 待合入）。本轮未擅自覆盖 `~/.nn-node/`、终止进程或重复唤醒 `BUG-0032`。
- 遥测与全量 `not_found` 核查（近 195 分钟）：`nn_code_state.sqlite3` 现为 `146.1 MB`（`user_version=7`、`total_episodes=232`、`queued=2`、`replay_failures=2`、`cycles=3`），本窗口 42 次调用 100% 运行 `f13b4ff`（`achieved` 35 / `not_found` 4 / `incomplete` 3；含 `slice` 7 次）。逐条核查 4 条 `not_found`：2 条磁盘 0 命中，1 条为 `target/` 与 `*.log`（按默认排除 glob 跳过），1 条命中文件 `mtime`（`18:58:30Z`）晚于查询时间（`18:56:29Z`），无假阴性。`nn_browser_state.sqlite3` 仍缺失。
- 3 小时巡检 `task-2373` 继续保留。

第 39 轮 / 3 小时巡检第 12 轮记录（2026-12-30T00:38Z，`task-2373`）：
- 状态变化：`proj-cb4a27fd` 于 `00:11Z` 将 `BUG-proj-cb4a27fd-0032`（`task-62e67237`，`seq 1403`）标记为 `rejected` 退回发起方补齐复现信息（工单状态仍为 `in_progress`）。其余仍待用户确认第 37 轮 3 项恢复指令：`~/.nn-node/` 仍缺失 `bin/{nn-browser,nn,nn-daemon}`、`share/nn-browser/`、`models/nn-browser-policy.nnbin` 与 `nn_browser_state.sqlite3`；`PID 5946`/`13592`/`73108` 维持 `0.0%` CPU 未触碰。`origin/main` 维持 `f13b4ff`，worktree `11/20`（`s1-unified-core-20261224` 未动）。
- 遥测与 `not_found` 核查（近 195 分钟）：`nn_code_state.sqlite3` 现为 `146.5 MB`（`user_version=7`、`total_episodes=251`、`queued=3`、`replay_failures=2`、`cycles=5`），本窗口 19 次调用 100% 运行 `f13b4ff`（`not_found` 9 / `incomplete` 5 / `achieved` 5）。核查 9 条 `not_found`：1 条 `run_scope` 磁盘 0 命中；5 条 `changeVpn` 仅存在于 `.ets`（未支持语言）；1 条 `novel-core.json|novelmobile/config.json|provider` 误将 `|` 传给字面 `search`（正则实际命中 81 个文件，进一步印证 `BUG-0032`/`BUG-0213` 价值）；1 条把文件路径传给 `symbols`。无引擎假阴性。`nn_browser_state.sqlite3` 仍缺失。
- 3 小时巡检 `task-2373` 继续保留。

BUG-0032 修复与 `~/.nn-node/` 全量非 ad-hoc 签名恢复记录（2026-12-30T02:42Z，获用户长期推进授权）：
- `BUG-proj-cb4a27fd-0032` 已合入 `origin/main`（`87cac54`）并 `closed`：在 [nn_code.rs](file:///Volumes/extension/code/NNAnything/scripts/native/nn_code.rs) 扩展 `@table:decisions object=DiagnosticHint` 正则元字符集合为 `["|",".*",".+","\\.","\\(","\\b","\\s","^","$"]`，新增 `symbols` 通配符（`*`/`?`）提示改用 `symbols --list` 或 `nn-code files`，并在 `OutputView::project()` 对非 compact / `--full` `not_found` 补充 `diagnosticHint`（不改 `executionTrace`）。通过双路红绿、`chip-change-gate`（`verified_green`）、`.githooks/pre-commit`（`pass_chip_verified`）、`cargo test --bin nn-code` `24/24` 与 Node 回归 `29/29`。
- `~/.nn-node/` 全部 4 个二进制已完成 `Apple Development: 2094423@qq.com (KP5U6FRSFY)`（`TeamIdentifier=7UH9F8D28A`，零 ad-hoc）签名与原子安装：`nn-code`（`2.0.0-single-table+87cac54`）、`nn-browser`（`0.1.0+87cac54`）、`nn` 与 `nn-daemon`（自 `feat/nn-daemon-slice1-20261226` 构建），同步恢复 `share/nn-browser/{driver.mjs,search-routes.mjs}`、`models/nn-browser-policy.nnbin`（精确匹配 `6eb3be643754917d4ab808e577c55acde404d73d51dd3377237e7f5f749b56aa`）与 `logs/`。已停止旧/重复守护进程 `13592`、`73108`，重启干净 `nn-daemon`（`PID 63104`，`nn status` `ok: true`；TCC 权限需按需在系统设置重新勾选）与单一 `nn-code flywheel daemon`（`PID 63981`，`0.0%` CPU）。
- 真入口核验：`nn-code search --pattern '^.+'`（默认非 compact）返回 `diagnosticHint` 提示 `--regex`；`nn-code symbols --symbol '*'` 返回 `diagnosticHint` 提示 `--list`；`nn_browser_state.sqlite3`（`1.7 MB`）已自动重建。临时 worktree `fix-bug0032-hint-20261230` 与 `restore-nndaemon-20261230` 已清理（`WT_COUNT=12`）。已通知 `proj-cb4a27fd` 并唤醒 `proj-787818a8` 合入 `BUG-0213`（`c5e7610d`）、推进 `P4-A`（`FEAT-0008`）与收口 `BUG-0192`。

第 40 轮 / 3 小时巡检第 13 轮记录（2026-12-30T03:38Z，`task-2373`）：
- 主干、守护进程与安装态：`origin/main @ 87cac54`（`BUG-proj-cb4a27fd-0032` `closed`），worktree `12/20`（`s1-unified-core-20261224` 未动）。`PID 63104`（`nn-daemon`）与 `PID 63981`（`nn-code flywheel daemon`）稳定运行 `56m`（均 `0.0%` CPU，RSS `12.1 MB` / `3.9 MB`）。
- HumanAgent 进展与阻塞：`BUG-proj-787818a8-0213`（`diagnosticHint` 透传）已通过 PR #447（`cf540d0f`）合入 `main` 并经独审 `rev-48f6a9391a`（`verdict ok`，实测签名版 `nn-code +87cac54`），本轮已重关被自动重开的档案（`status=closed`）。`BUG-proj-787818a8-0192`（`P4-0`）生产修复已合入 PR #367（`36bc5faf`），补充测试在 PR #449（`c12088d2`，独审 `rev-436001d44a` `ok`）待合入。`P4-A`（`FEAT-proj-787818a8-0008`，`task-0ecb6e87`）处于 `blocked_escalated`（报告 S5 受 feature 门禁契约不兼容阻塞），已发消息索取精确门禁报错并提醒合入 PR #449。
- `proj-cb4a27fd`：`BUG-0032` 已关闭（`task-62e67237` 中另记录的「新闻恢复」因 Ego 隔离且不抢焦点能力未确认而 `stopped`，待独立跟进）。遗留单 `BUG-proj-cb4a27fd-0014`/`0016`/`0026`/`0027`/`0030` 仍为 `open`。
- 遥测与假阴性抽检（近 195 分钟）：`nn_code_state.sqlite3` 现为 `518.9 MB`（`user_version=7`、`episodes=1363`、`queued=16`、`replay_failures=4`、`cycles=6`），本窗口 1,125 次调用（`87cac54`: 443、`f13b4ff`: 682，`achieved` 693 / `not_found` 344 / `incomplete` 82 / `rejected` 6）；抽检 4 条字面 `not_found`（`queue_task_detail`、`inbox_wake`、`source_path`、`fn op_read_file`）磁盘均 0 命中，无假阴性。`nn_browser_state.sqlite3` 现为 `6.6 MB`（`episodes=83`、`obs_failures=3`、`Achieved` 67 含 `page_read` 9 / `web_search` 1 / `curriculum_anchor` 56；3 条 `POLICY_MODEL_INVALID` 均发生在 `01:47–01:55Z` 恢复批准模型 `6eb3be64` 之前，恢复后归零）。
- 3 小时巡检 `task-2373` 继续保留。

第 41 轮 / 3 小时巡检第 14 轮记录（2026-12-30T06:38Z，`task-2373`）：
- 主干、守护进程与工作树：`origin/main @ 87cac54`，worktree `12/20`（`s1-unified-core-20261224` 未动）。`PID 63104`（`nn-daemon`）与 `PID 63981`（`nn-code flywheel daemon`）稳定运行 `3h56m`（均 `0.0%` CPU，RSS `11.4 MB` / `5.2 MB`，`cycles=8`）。
- HumanAgent 活跃推进（无需干预）：`BUG-proj-787818a8-0192`（`P4-0`）补充测试 PR #449 已合入 `main`（`4635cb80`），`BUG-proj-787818a8-0213` 已合入 PR #447（`cf540d0f`），两单因任务引用被tracker自动重开。`P4-A`（`FEAT-proj-787818a8-0008`）已于 `05:58Z` 恢复执行，当前 8 路任务活跃推进（`task-0ecb6e87`、`task-e161d1d1`、`task-beef3b07` 运行中）。`proj-cb4a27fd` 空闲，`BUG-0014`/`0016`/`0026`/`0027`/`0030` 维持 `open`。
- 遥测与假阴性抽检（近 195 分钟）：`nn_code_state.sqlite3` 现为 `865.3 MB`（3 小时增长约 `346 MB`，后续持续观察），`user_version=7`、`episodes=2313`、`queued=15`、`replay_failures=14`、`cycles=8`。本窗口 1,005 次调用 100% 运行签名版 `87cac54`（`achieved` 731 / `not_found` 171 / `incomplete` 102 / `rejected` 1）。抽检 3 条 `not_found`（`--run-id`、`TcpStream::connect` 正则、`chip-feature-hook` 正则）磁盘均 0 命中，无假阴性。`nn_browser_state.sqlite3` 现为 `6.7 MB`（`episodes=85`、`obs_failures=4`），新增 2 次 `Unachievable`（`OBSERVATION_INCOMPLETE`、`circuit_breaker_or_budget_exhausted`）。
- 3 小时巡检 `task-2373` 继续保留。

第 42 轮 / 3 小时巡检第 15 轮记录（2026-12-30T09:38Z，`task-2373`）：
- 主干、守护进程与工作树：`origin/main @ 87cac54`，worktree `12/20`（`s1-unified-core-20261224` 未动）。`PID 63104`（`nn-daemon`）与 `PID 63981`（`nn-code flywheel daemon`）稳定运行 `6h56m`（均 `0.0%` CPU，RSS `11.8 MB` / `5.5 MB`，`cycles=9`）。HumanAgent 已独立复核全部 4 个签名二进制（`nn-code +87cac54`、`nn`、`nn-daemon` 健康检查 `ok`）恢复完成。
- 项目推进（活跃在途，无需干预）：`proj-787818a8` 当前 6 任务（3 路运行中：`task-bbf25547` 收口 `P4-A` `batch`/`git` 集成、`task-b4c94588` 审计 `P4-A` 覆盖、`task-18029ef8` 派发返回对齐）；`BUG-0192` 与 `BUG-0213` 均为 `resolved`（待终关）。`proj-cb4a27fd` 空闲，`seq 1431` 显示站点限定本地搜索已验收，`BUG-0014`/`0016`/`0026`/`0027`/`0030` 维持 `open`。
- 遥测与假阴性抽检（近 195 分钟）：`nn_code_state.sqlite3` 现为 `1056.9 MB`（`+191 MB/3h`，增速放缓），`user_version=7`、`episodes=3161`、`queued=16`、`replay_failures=15`、`cycles=9`。本窗口 873 次调用 100% 运行签名版 `87cac54`（`achieved` 614 / `not_found` 175 / `incomplete` 65 / `rejected` 19）；抽检 3 条 `not_found`（`alias_str|impl.*JsonOpArgs`、`P4A_ABSENT_PATTERN`、`AntigravityTransport`）磁盘均 0 命中，无假阴性。`nn_browser_state.sqlite3` 现为 `8.7 MB`（`episodes=90`、`obs_failures=4` 零新增），新增 3 次 `web_search` `Achieved` 与 2 次 `browser_goal` `Unachievable`。
- 3 小时巡检 `task-2373` 继续保留。

第 43 轮（恢复执行）能力拓展派发与性能边界督导记录（2026-12-30T15:02Z，巡检已升级为 `task-2993`）：
- 目录恢复与基线实测：外置卷已恢复挂载；`NNAnything origin/main @ 87cac54`（worktree `12/20`），`HumanAgent origin/main @ d7990abe5`（PR #469 `BUG-0238`、PR #468 `BUG-0236`、PR #467 `BUG-0234` 已合入，open 总数 `182` 条）；`proj-cb4a27fd` open `23` 条。`nn-code` 全量性能基线：`symbols` `n=3778`（`p50=54ms` / `p95=1,199ms` / `p99=10,038ms` / `max=32,454ms`），最慢前 6 条全部为 `symbols --symbol "*"`（42–48 步、单次写入 `2,352` 行 / `95.4 MB` `decision_steps`），导致 `nn_code_state.sqlite3` 22 小时膨胀至 `2,043.8 MB`；`nn_browser_state.sqlite3` 现为 `10.7 MB`（`episodes=102`、`obs_failures=6`、`Achieved` 74）。
- 已建单并派发 3 张 P1：
  - `BUG-proj-cb4a27fd-0033`（`task-ccf01343`，`running`）：`nn-code` 通配符 `*`/`?`/空串快速拒收（`RC=4 <1ms`）与修复 `decision_steps` 48×49 平方级膨胀及 `flywheel_queued=0` 冗余 JSON（目标稳态 `< 200 MB`）。
  - `BUG-proj-cb4a27fd-0034`（`task-afd136d6`，`queued`）：`LANG_SPEC_TABLE` 与 `symbol_list` 扩展支持 HarmonyOS ArkTS（`.ets`）与 Flutter（`.dart`）。
  - `BUG-proj-787818a8-0239`（`task-9b228689`，`running`）：`code.op` 入口拦截 `symbols` 通配符 `*`/`?`、完成在途 Feature 适配器后合入 `P4-A`（`FEAT-0008`）并推进 `P4-B`/`P4-C`，验证 `symbols p95 < 500ms`。
  - `BUG-proj-787818a8-0241`（`task-221c0841`，`running`，2026-12-30T15:32Z 派发）：修复同轮 `checkpoint.save` + `task.close`/`turn.end` 静默丢弃 `pending_atomic_checkpoint_saves`、`ui-v2-stop`/`task.close`/`turn.end` 缺自动语义压缩（`task-b30171af` 停两次仍留 12 条陈旧 `artifacts`、`keyFacts 27->43`、`110.2K tok`）及 `close_tasks=true` 未清 `live_turn_context`；按表驱动 `TURN_STOP_COMPACTION_POLICY_TABLE` + `CheckpointCompactionStatus` + 异步语义压缩与 Fail-Closed 重开屏障收口（规格文档见 [humanagent-turn-stop-semantic-compaction-spec.md](file:///Users/fanzhang/.gemini/antigravity/brain/8f770a3a-616f-40f6-8d7b-09de081bb829/scratch/humanagent-turn-stop-semantic-compaction-spec.md)）。
- Bug 清理与积压督导：已向 `proj-cb4a27fd` 督促关闭已交付单（`FEAT-0001..0009`、`BUG-0027/0028/0029/0014/0016`）并归档冻结纯 GUI 历史单（`BUG-0001/0002/0003/0005/0006/0008`）；已向 `proj-787818a8` 督促优先关单已合入重开单（`BUG-0238/0236/0234/0213/0192`）、清剿真实未闭环 P0（`BUG-0222/0214/0211/0060/0021/0061`）并严守性能边界。
- 临时 SQLite 减压与巡检升级：已停 `PID 63981`，无损压缩 [nn_code_state.sqlite3](file:///Users/fanzhang/.nn-node/nn_code_state.sqlite3)（`2,043.8 MB -> 933.4 MB`，释放 `1,110.4 MB`，`episodes=4,391` 全保留，`queued=33->24`，`pruned_steps=40,360`，`pruned_receipts=68`，`integrity=ok`），重启干净守护进程 `PID 45718`（`0.0%` CPU，RSS `3.0 MB`；`PID 63104` `nn-daemon` 保持健康）。已取消旧 `task-2373`，启用升级版 3 小时监督巡检 `task-2993`（同步覆盖能力拓展、Bug 清零趋势与性能边界）。

第 44 轮 / 3 小时巡检记录（2026-12-30T15:42Z，`task-2993` 第 1 次）：
- 主干、工作树与守护进程：`NNAnything origin/main @ 87cac54`，worktree `14/20`（新增 `bug0033-20261230`、`bug0034-ets-dart-20261230`；`s1-unified-core-20261224` 未动）；`HumanAgent origin/main @ d7990abe5`。`PID 45718`（`nn-code flywheel daemon`，运行时长 `40m`，`0.0%` CPU，RSS `3.7 MB`）与 `PID 63104`（`nn-daemon`，`12h59m`，`0.0%` CPU，RSS `12.4 MB`，`nn status` `ok`）健康存活，已装 `nn-code` 为 `2.0.0-single-table+87cac54`（尚无新主干修复合入，本轮无需重签重装）。
- `proj-cb4a27fd` 活跃推进（无需干预）：open 总数 `23 -> 19`（`open=17`、`in_progress=2`，`p0=1`、`p1=12`）。`BUG-0033` 候选已进入独立四维审查（`task-11354608`）；`BUG-0034`（`.ets`/`.dart`）分支已有提交 `de70993`；`task-c9cb729d` 正在核销历史工单并交付语言支持。`BUG-0004`/`0026`/`0027`/`0028`/`0029`/`0030`/`0014`/`0016` 仍为 `open`。
- `proj-787818a8` 活跃推进与重大清零（无需干预）：open 总数 `182 -> 177`（`open=116`、`reopened=59`、`in_progress=2`，`p0=3`、`p1=96`）。全部 8 张重点单已核实 `closed`：`BUG-0222`、`BUG-0214`、`BUG-0211`、`BUG-0238`、`BUG-0236`、`BUG-0234`、`BUG-0213`、`BUG-0192`；真实未闭环 P0 降至 3 张（`BUG-0060`、`BUG-0021`、`BUG-0061`，其中 `BUG-0061` W7 `task-d83fa272` 运行中）。新派发 `BUG-0241`（回合停止语义压缩与同轮 `checkpoint.save` 丢失）已拉起 4 路并行子任务（`task-6f606b69`、`task-91d7cfb8`、`task-22924a8e`、`task-365f0507`，worktree `stop-semantic-0241-20261230`）；`BUG-0239` 与 `P4-A`（`task-0ecb6e87`、`task-08d67648`、`task-16ffbce7`）持续推进，`FEAT-0008/0009/0010` 仍为 `open`。
- 遥测与性能边界：`nn_code_state.sqlite3` 反弹至 `1,035.4 MB`（`+102 MB/40m`，超 1GB 警戒线，`user_version=7`、`episodes=4,563`、`queued=27`、`replay_failures=31`、`cycles=12`）。排查确认 `flywheel_queued=0` 仅占 `0.99 MB` JSON，主因是 27 条 `flywheel_queued=1` `incomplete` 运行占 `887.13 MB` `candidates_json`/`candidate_costs_json`（新增单条 `symbols _launch` `nn-code-1798643691646-9c51fc7c` `48` 步耗时 `51.3s` 写入 `2,352` 行 / `94.78 MB`），其中 3 条无效通配符 `*` 运行占 `159.95 MB`；为保护有效待标飞轮样本未盲删，等待审查中的 `BUG-0033` 合入根治。近 195 分钟共 `583` 次调用（100% `87cac54`：`achieved=354`、`not_found=163`、`incomplete=63`、`rejected=3`）：`symbols` `n=469 p50=55ms p95=3640ms p99=10050ms max=51318ms`，`calls` `n=24 p50=34ms p95=421ms`，`value_flow_origin` `n=24 p50=1ms p95=38ms`，`slice` `n=18 p50=1ms p95=11ms`，`git` `n=18 p50=298ms p95=638ms`，`diff-impact` `n=12 p50=367ms p95=536ms`，`locate-read` `n=6 p50=144ms p95=245ms`，`>10s` 慢查询 9 条。抽检最新 5 条 `not_found`（`external-agent`、`等待后台编排`、`Gate approval`、`source_types`、`"branchStatus"`）磁盘 `rg` 均 0 命中，无引擎假阴性。
- `nn_browser_state.sqlite3` 现为 `11.1 MB`（`episodes=110`、`obs_failures=11`）：近 195 分钟 `web_search` `Achieved 4 / Unachievable 7`（5 `no_sound_action_remaining`、2 `INVALID_WEB_SEARCH`），`page_read` `Unachievable 4`（2 `INVALID_EGO_PROFILE`、1 `SESSION_OPEN_ERROR`、1 熔断），`browser_goal` `Unachievable 5`（3 `no_sound_action_remaining`、1 `EMPTY_VIEWPORT`、1 `INVALID_EGO_PROFILE`）。
- 3 小时巡检 `task-2993` 继续保留（本轮无需发消息干预）。

第 45 轮 / 3 小时巡检记录（2026-12-30T18:43Z，`task-2993` 第 2 次）：
- 主干合入与正式签名重装：`NNAnything origin/main @ 51e61c6` 已合入 PR #44（`de70993`、`0f8a0dd`，`BUG-proj-cb4a27fd-0034` `closed`，支持 ArkTS `.ets` 与 Dart `.dart`），worktree `13/20`（`s1-unified-core-20261224` 未动）。本轮已从干净 `51e61c6` 构建（临时构建 worktree 已清理），使用 `Apple Development: 2094423@qq.com (KP5U6FRSFY)`（`TeamIdentifier=7UH9F8D28A`，零 ad-hoc）正式签名并 `codesign --verify --strict` 通过后原子更新 `~/.nn-node/bin/nn-code`（现为 `2.0.0-single-table+51e61c6`）。真入口实测：`sample.dart` 检出 `DemoWidget`（class）、`renderWidget`（method）、`helperDart`（function）共 3 项；`Sample.ets` 检出 `helperArkTs`（function），另记 ArkTS `export struct DemoPage` 未出现在 `symbols --list` 清单中，后续可按需补充。`HumanAgent origin/main @ e24329079`（已合入 PR #470）。
- 守护进程存活：`PID 45718`（`nn-code flywheel daemon`，运行时长 `3h40m`，`0.0%` CPU，RSS `5.6 MB`）与 `PID 63104`（`nn-daemon`，`15h59m`，`0.0%` CPU，RSS `10.9 MB`，`nn status` `ok`）健康存活（未擅自重启 `45718`，待 `BUG-0033` 合入后随新二进制统一重启）。
- 项目状态与工单趋势：
  - `proj-cb4a27fd`：open 总数 `19 -> 18`（`open=17`、`in_progress=1`，`p0=1`、`p1=11`）。`BUG-0034` 已 `closed`；`BUG-0033` 分支 `bug0033-20261230` 已有提交 `0759f8c`，关联 `task-08077361` 与 `task-a53ba49d`（持续存储基准）均处于 `queued`。
  - `proj-787818a8`：open 总数 `177 -> 179`（`open=116`、`reopened=61`、`in_progress=2`，`p0=3`、`p1=97`）。未闭环 P0 仍为 3 张（`BUG-0060`、`BUG-0021`、`BUG-0061`）；`BUG-0241`（`task-2745dbf4`，自 `18:09:09Z` 起排队）、`BUG-0239`（`task-08d67648`）、`0060 rework`（`task-52efe046`）、`task-f1c76abb`、`task-e44b764f`、`task-c993063c` 均处于 `queued`（`runtimeStatus=idle`），与此前界面左上角全局 `暂停` 状态一致，本轮未擅自解除全局暂停，交由用户确认。
- 遥测与性能边界：`nn_code_state.sqlite3` 现为 `1,177.2 MB`（`+141.8 MB/3h`，`user_version=7`、`episodes=4,892`、`queued=27`、`replay_failures=35`、`cycles=14`、`decision_steps=71,896` 占 `1,107.2 MB`）。其中 `flywheel_queued=0` 仅占 `24.93 MB` JSON，`27` 条 `flywheel_queued=1` `incomplete` 运行占 `991.01 MB`（新增 `symbols call` `nn-code-1798648390854-452e7360` `48` 步 / `25.7s` / `56.74 MB`），为保护待标样本未盲删，等待 `BUG-0033` 合入根治。近 195 分钟共 `403` 次调用（100% `87cac54`：`achieved=278`、`not_found=89`、`incomplete=34`、`rejected=2`）：`symbols` `n=355 p50=96ms p95=2632ms p99=10097ms max=25700ms`，`calls` `n=9 p50=222ms p95=9665ms`，`slice` `n=16 p50=2ms p95=48ms`，`git` `n=6 p50=129ms p95=285ms`，`diff-impact` `n=4 p50=353ms p95=492ms`，`locate-read` `n=2 p50=86ms p95=190ms`，`>10s` 慢查询 8 条。抽检真实 `not_found`：`latest_edit|let edit =` 与 `gateway_attempts` 磁盘 `rg` 均 0 命中，`invoke_model_single_turn_cancellable` 的 `rust` 行已 `achieved`（`2,728ms`），4 条 `not_found` 为多语言伴生（`python`/`swift`/`ts`/`js`），无引擎假阴性。
- `nn_browser_state.sqlite3` 现为 `11.1 MB`（`episodes=110`、`obs_failures=11`），近 195 分钟 0 次新调用。
- 3 小时巡检 `task-2993` 继续保留。

第 46 轮 / 3 小时巡检记录（2026-12-30T21:43Z，`task-2993` 第 3 次）：
- 重大里程碑（`BUG-proj-787818a8-0241` 已合入主干）：`HumanAgent origin/main @ ad89b3848` 已合入 PR #474（`b4a6cc40a`，20 文件 `+1894/-31`，新增 `crates/ha-runtime/src/turn_loop/terminal_compaction.rs`、`turn_stop_compaction_whitebox.rs`、`turn_stop_semantic_compaction_blackbox.rs` 与芯片变更回执），完整覆盖回合停止自动语义压缩、消除同轮 `checkpoint.save` + `task.close` 静默丢弃及 Fail-Closed 重开屏障（工单当前仍为 `in_progress`，已通知 `proj-787818a8` 核验关单）。
- `NNAnything` 主干、工作树与守护进程：`origin/main @ 51e61c6`（无新合入，已装 `nn-code` 保持正式签名 `2.0.0-single-table+51e61c6`），worktree `13/20`（`s1-unified-core-20261224` 未动）。`PID 45718`（`nn-code flywheel daemon`，运行时长 `6h40m`，`0.0%` CPU，RSS `5.0 MB`）与 `PID 63104`（`nn-daemon`，`18h59m`，`0.0%` CPU，RSS `12.2 MB`，`nn status` `ok`）健康存活。
- 停滞检出与纠偏派发：
  - `proj-cb4a27fd`（open `18`，`p0=1`、`p1=11`）：`BUG-0033` 分支 `bug0033-20261230 @ 0759f8c`（`origin` 已推）关联的 `task-08077361` 与 `task-a53ba49d` 自 `17:16Z` 起停在 `queued`（`runtimeStatus=idle`）；已通过 `humanagent send proj-cb4a27fd` 唤醒推进 `BUG-0033` 收口合入并清理 `BUG-0014/0016/0026/0027/0028/0029`。
  - `proj-787818a8`（open `179`，未闭环 P0 维持 3 张：`BUG-0060`/`0021`/`0061`；`task-c993063c` 与 `task-d85f94ec` 运行中）：已通知核验关单 `BUG-0241`（PR #474）并继续推进处于 `queued` 的 `BUG-0239`/`P4-A`（`task-08d67648`、`task-98792bcb`）-> `P4-B` -> `P4-C` 与剩余 P0。
- 遥测与性能边界：`nn_code_state.sqlite3` 现为 `1,178.5 MB`（`+1.3 MB/3h` 增速平稳，`user_version=7`、`episodes=4,912`、`queued=28`、`replay_failures=35`、`cycles=15`、`decision_steps=72,031` 占 `1,108.0 MB`）；因 `991 MB` 集中在待标队列运行，继续保留待 `BUG-0033` 合入根治。近 195 分钟共 `20` 次调用（100% 运行签名版 `51e61c6`，`achieved=10`、`not_found=8`、`incomplete=2`、`>10s` 慢查询归零）：`symbols` `n=16 p50=45ms p95=5031ms max=5031ms`，`symbol_list` `n=2 p50=4ms p95=13ms`，`calls` `n=1 434ms`，`value_flow_origin` `n=1 33ms`。`not_found` 抽检均为合成 `BUG0199_absent_*` 或 `execute_with_logging` 的伴生语言行（`python`/`swift`/`ets`/`ts`/`js`；两条 `rust` 行均已 `achieved`，耗时 `41ms`/`383ms`），无引擎假阴性，且已实证 `51e61c6` 在线启用 `.ets` 分派。
- `nn_browser_state.sqlite3` 现为 `11.1 MB`（`episodes=110`、`obs_failures=11`），近 195 分钟 0 次新调用。
- 3 小时巡检 `task-2993` 继续保留。

第 47 轮 / 3 小时巡检记录（2026-12-31T00:44Z，`task-2993` 第 4 次）：
- 主干合入里程碑：`HumanAgent origin/main @ 0561291a2` 已连续合入两项关键 PR：PR #475（`2792fc24d`，`BUG-proj-787818a8-0239`，`code.op` 入口拦截通配符 `*` 符号）与 PR #476（`08f864a77`，`BUG-proj-787818a8-0243`，只追加不可变 checkpoint 链以保 KV 缓存）。`NNAnything origin/main` 维持 `51e61c6`（已装 `nn-code` 为正式签名 `2.0.0-single-table+51e61c6`），worktree `13/20`（`s1-unified-core-20261224` 未动）。
- 守护进程存活：`PID 45718`（`nn-code flywheel daemon`，运行时长 `9h40m`，`0.0%` CPU，RSS `5.6 MB`）与 `PID 63104`（`nn-daemon`，`22h00m`，`0.0%` CPU，RSS `12.2 MB`，`nn status` `ok`）健康存活。
- 项目推进（活跃在途，无需干预）：
  - `proj-cb4a27fd`（open `18 -> 19`，`p0=1`、`p1=12`，`BUG-0033` `updatedAt=23:37Z`）：分支 `bug0033-20261230` 已推进至 `6cabf1e`（新增 `4a4f92f` zero-alloc 通配符校验并已同步 `origin/main` `51e61c6`）；`task-b587338d`（核实合入并逐项关闭历史台账，更新于 `00:39Z`）与 `task-615dcc7b`（核验陈旧工单关闭证据）排队待跑。
  - `proj-787818a8`（open `179 -> 180`，`p0=3`、`p1=97`）：`task-632f688c` 运行中，`task-89f97cce`（推进剩余 3 张 P0 `0060`/`0021`/`0061`）、`task-32ef3dac`（`P4-A` 上游扫描器）、`task-894481bf`（已合入 `BUG-0241` 独立四维审阅）与 `task-f91827a7`（复核 `0213` 等台账）均已排队推进。`BUG-0239`、`BUG-0241`、`FEAT-0008/0009/0010` 仍待终关。
- 遥测与性能边界：`nn_code_state.sqlite3` 现为 `1,180.6 MB`（`+2.1 MB/3h` 增速极低，`user_version=7`、`episodes=5,015`、`queued=28`、`replay_failures=35`、`cycles=17`、`decision_steps=72,240` 占 `1,109.2 MB`）。近 195 分钟共 `103` 次调用（100% 运行签名版 `51e61c6`：`achieved=73`、`not_found=20`、`incomplete=10`）：`symbols` `n=99 p50=48ms p95=10032ms p99=10074ms max=10074ms`，`symbol_list` `n=2 p50=6ms`，`calls` `n=1 373ms`，`value_flow_origin` `n=1 30ms`；5 条 `>10s` 均为 `10.0s` 正则超时熔断（`incomplete`）。抽检最新正则 `not_found`（`\.probe_model\(` 等）磁盘 `rg` 0 命中，`execute_with_logging` 两条 `rust` 行均 `achieved`（`37ms`/`363ms`），其余 5 条为伴生语言零命中，无引擎假阴性。
- `nn_browser_state.sqlite3` 现为 `11.1 MB`（`episodes=110`、`obs_failures=11`），近 195 分钟 0 次新调用。
- 3 小时巡检 `task-2993` 继续保留。

第 48 轮 / 3 小时巡检记录（2026-12-31T03:43Z，`task-2993` 第 5 次）：
- 主干、工作树与守护进程：`HumanAgent origin/main` 已跃升至 `3cdc2f2d2`（连续合入 PR #486 `BUG-0252`、#487 `BUG-0253`、#488 `BUG-0251`、#490 `BUG-0250`）；`NNAnything origin/main` 维持 `51e61c6`（已装 `nn-code` 为正式签名 `2.0.0-single-table+51e61c6`），worktree `13/20`（`s1-unified-core-20261224` 未动）。`PID 45718`（`nn-code flywheel daemon`，运行时长 `12h40m`，`0.0%` CPU，RSS `3.9 MB`）与 `PID 63104`（`nn-daemon`，`1d00h59m`，`0.0%` CPU，RSS `10.3 MB`，`nn status` `ok`）健康存活。
- 历史工单重大清零（两仓均活跃执行，无需干预）：
  - `proj-cb4a27fd`：open 总数从 `19` 锐减至 `4`（`p0=1`、`p1=2`、`p2=1`）——`BUG-0014`/`0016`/`0026`/`0027`/`0028`/`0029` 等 15 张历史单已核验 `closed`；仅剩 `BUG-0004`（`open` `p0`）、`BUG-0032`（`reopened` `p1`，实际已合入 `87cac54`）、`BUG-0030`（`open` `p2`）与 `BUG-0033`（`in_progress` `p1`）。`BUG-0033` 分支 `bug0033-20261230` 已推进至 `c6862e0`（`retire reconstructible incomplete snapshots on dequeue and tick`），且 2 路任务运行中（`task-2e986c7d` 无损载荷驻留、`task-e483179a` 校验优化）。
  - `proj-787818a8`：open 总数 `180 -> 189`（`open=127`、`reopened=60`、`in_progress=2`，`p0=3`：`BUG-0060`/`0021`/`0061`），当前 `busy` 共 6 路运行中（含 `task-9b228689` `BUG-0239`、`task-cbe7ba86` `0239 收尾：symbols p95 达标、P4-A 合入验收与 P4-B/C 推进`、`task-632f688c`、`task-26a93798`、`task-62b5970d`），`task-221c0841`（`BUG-0241`）排队待核销。
- 遥测与性能边界：`nn_code_state.sqlite3` 现为 `1,207.0 MB`（`+26.4 MB/3h`，`user_version=7`、`episodes=5,456`、`queued=29`、`replay_failures=34`、`cycles=18`、`decision_steps=74,167` 占 `1,124.0 MB`；未达 1.5GB 临时压缩阈值，等 `BUG-0033` 合入根治）。近 195 分钟共 `452` 次调用（100% 运行签名版 `51e61c6`：`achieved=300`、`not_found=104`、`incomplete=48`）：`symbols` `n=345 p50=86ms p95=4471ms p99=10027ms max=10137ms`，`calls` `n=70 p50=197ms p95=531ms p99=1295ms`，`slice` `n=14 p50=33ms`，`symbol_list` `n=8 p50=23ms`，`git` `n=5 p50=811ms`，`diff-impact` `n=4 p50=1293ms`（含 2 条 `10.0–10.6s` 超时），`>10s` 慢查询 7 条。抽检最新 3 条真实 `not_found`（`\.projection\.`、`proj-48522357`、`整机|真机安装|全线铺开`）磁盘 `rg` 均 0 命中，无引擎假阴性。
- `nn_browser_state.sqlite3` 现为 `12.6 MB`（`episodes=137`、`obs_failures=12`）：近 195 分钟 `page_read` `Achieved 10 / Unachievable 16`（15 条 `circuit_breaker_or_budget_exhausted` 经核均为调用方紧预算 `step_count=3, max_steps=2, targetCount=60`，`driver_source=embedded_cached`，非本地驱动故障；另 1 条 `SESSION_OPEN_ERROR`）、`browser_goal` `Unachievable 1`。
- 巡检模式切换（2026-12-31T04:12Z，方案 B 生效）：已取消 3 小时巡检 `task-2993`，新建外部每日进度与兜底巡检 `task-3198`（`0 17 * * *` UTC，约本地每天 09:00）。已分别向 `proj-cb4a27fd`（`ok=true`，steered `task-ccf01343`，`intake-28cf928019ee48d6a431568cf0d7d1e0`）与 `proj-787818a8`（`ok=true`，steered `task-9b228689`，`intake-38a1bb83b0c7422387c3882c2c517490`）下发配置原生每日定时巡检指令（建议本地 09:00）。回执同时核实 `BUG-0241` 上线字段 `activeCheckpointCompactionStatus: "mechanical_only"` 已生效，并记录 `proj-787818a8` 的 `P4-A` 黑盒测试版本断言仍写死 `87cac54`（当前已装正式签名版为 `51e61c6`），待项目侧同步核验。

执行纪律（存在严格依赖的任务保持轨内串行；无依赖且源码零重叠的双域允许适度双轨并发）：
1. 隔离工作树：每项在独立干净 worktree（`/Volumes/extension/playground/proj-cb4a27fd/<slug>-<yyyymmdd>`）基于最新主干或前一项已验提交开展，禁止混入 `s1-unified-core-20261224` 中无关未提交草稿；`nn-code` 与 `nn-browser` 双轨并行时各自独占 worktree 与写域。
2. 逐项验收门：每项必须完成「红测 -> 最小实现（走 `@table:*` + 零手写策略分支）-> 绿测 + 真实安装态黑盒实测 -> 小步通过 `pre-commit` 的 commit -> 独立回执」，验收通过后再派发下一项。
3. 交付状态诚实原则：H1–H4 与 H6 不触碰模型采用状态；H5 候选权重保持 `uncalibrated / not_applied`，只有通过总纲 §6 五道门禁方可申请晋升。
4. 运行目录规范：所有过程证据写入仓外运行目录完整绝对路径，禁止在 worktree 根目录使用 `D/`、`R/`、`O/`、`B/` 缩写，移出产物后同步 `rmdir` 空父目录。

## §10 独立审查回执与修订记录（2026-12-26）

独立只读设计审查（`Independent Design Reviewer`，`pro`）初判 `CHANGES_REQUESTED`，检出 6 项 P0、6 项 P1 与 7 项 P2。以下全部问题已在本版蓝图闭环修订：

| 级别 | 审查发现摘要 | 本版修订落点 |
| --- | --- | --- |
| P0-1 | `--pattern` 与 `--symbol` 共享 `split_csv` 截断含逗号正则；`rg` 无超时/字节上限且混淆 exit 2 | §4.1.1 拆分 `pattern_raw`；§4.1.3 增流式有界超时/字节帽并区分 `INVALID_REGEX` vs `SEARCH_RG_FAILED` |
| P0-2 | 6 个 `web_search` 路由在 `search-routes.mjs` 中无 `card` 属性（`driver.mjs:547` 指向 `<a>` 自身） | §5.1.2 改为通用零选择器祖先卡片解析器，区分 6 `web_search` 与 2 `media-default` |
| P0-3 | `page_read` 仅在 H3 包装校 scheme，`nn-browser run --goal` 可绕过并触发 `driver.mjs:1483` `file://` 读本机文件；H6 缺 SSRF 防护 | §1.1.5、§6.2.1 强制 Rust+JS 双边界禁非 `http(s)`/userinfo；§8.1 增加私网/loopback/link-local SSRF 防护 |
| P0-4 | `PROGRESS_LINKS` 是 2 元组 `.contains` 切片（非 `@table:decisions`），且 `goal_ledger` 无 `"reveal_slot"`、`nn_browser.rs:2092` 凭 `frame_rev_changed` 误判 `no_effect=false` | §2 与 §7.2.3 改为独立 `@table:decisions` 表 `REVEAL_PROGRESS_RULES`（`appsdk_table_engine::decide`），分离前置子进展与 `supervise()` 终局门禁 |
| P0-5 | `browser_features.rs:14-79` 64 槽位已满且 `nnbin.rs` 仍为 v1；`revealed_slot_names` 不能放无状态 `ParsedDriverFrame` 解析函数 | §1.1.2、§2、§7.2.1 明确 H5 神经层前置依赖 `NNBIN v2` IR 或 `encoder.v2`；跨帧差值在 `run_steps` 计算并补齐持久化结构清单 |
| P0-6 | 默认 `value-flow` 自动锚点会直接破坏 `tests/nn-code-single-table-flywheel.test.mjs:866-890` | §4.1.5 改为显式 opt-in `--auto-anchor`，默认严格保留 `RC=2` 与 `gap_code` 契约 |
| P1-1 | `Lang::detect_from_path` 与 `lang_globs` 重叠双扫 `.ts`/`.js`，缺 `.c` 与批退出码聚合 | §2、§4.1.4 统一 `LANG_SPEC_TABLE`、禁多语言 glob 重叠、对齐 `single-table-batch.v1` 退出码 |
| P1-2 | `nn_browser.rs:515` 行号偏误、`allNodes`/`parseViewportSpecFromHtml` 缺正文标签、`browser_features.rs:332,360` 拒 `satisfied_at_bottom`、`docOrder` 进 `itemKey` 破坏去重、`crypto.subtle` HTTP 不可用 | §6.2 精确补齐源码落点、强制 Playwright 跑 H4 夹具、改用同步 hash + 文本出现序号去重 |
| P1-3 | `file_blake3` 实为 `sha256_hex`、`search` 存 `NULL`、缺 `body` 字段与 `compact` 完整保留清单、37 条长键字节超 `3,500B`、numeric flag `.unwrap_or` | §3.2 全部补齐（`compact` 采短键达 `<= 3,500B`、严格整数解析） |
| P1-4 | `driver.mjs:730-733` `auth`/`payment` 正则漏 `"Log in"`/`"Sign in"`/`"登录"`/`"Checkout"` 等；Wikipedia 触发器可能跨 `docEpoch` | §7.2.2 扩充安全排除词表并显式界定 `reveal_slot_via_navigation` |
| P1-5 | `ast_verify.rs:549-556` 无 `exported` 与 C++ 自由函数，未声明绕过模型加载 | §4.1.2 显式声明绕过 `.nnbin` 与 C++ 边界 |
| P1-6 | H3 缺 `--read-top`/`route.fixed`/`maxSteps`；H5 缺 ECE/Replay/Risk-Coverage；缺 `gate:ontology` 与 `dagpipe inspect` | §5.1.3、§7.3.2、§8.1 全部补齐 |
| P2 | `b66/collect.mjs` 完整路径、总纲 `Code 11` 历史差异、`rg -L` 禁令、`--compact` 历史语义、公网观察与密封 CI 分离、`code_chips.rs` 未改与非 `@chip:circuit-pure` 说明 | 已全部写入对应章节 |

注：本蓝图涉及 H1–H6 共 6 个独立 Bug（`BUG-proj-cb4a27fd-0010` 至 `0015`），另附 9 个真实调用日志暴露缺陷、主干汇合、自包含发布/Telemetry 与 A/B 优化 Bug（`BUG-proj-cb4a27fd-0016` 至 `0024`）。`H1`（`0010`）、`H2`（`0011`）、`H3`（`0012`）、`H4`（`0013` @ `3e17e6c`）、`0017`/`0018`（`6fe139a`）、`0020`（`13ed209`）、`0021`（`d45764a`）、`0022`（`0d17f99`）、`0024`（`5595de8`，当前全局 `nn-code`）已验收关闭；`0016`（`1a142a8`）未合并。当前 `task-1453` 每小时巡检推进：`0023`（已派发）、`0019`、`0014`（H5）、`0015`（H6）与统一合入 `origin/main` + Rollout Gate B/C。
