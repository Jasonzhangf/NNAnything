---
module: production-map
mode: manual
updated_at: 2026-12-15T07:08:45Z
verified_commit: bbc5263
source_paths:
  - package.json
  - lib/index.ts
  - lib/core/conditions.ts
  - lib/core/static-tables.ts
  - lib/core/table-engine.ts
  - lib/core/table-plans.d.ts
  - scripts/build-tables.mjs
  - lib/workflow/goal-schedule.ts
  - lib/workflow/recursive-goal/module.ts
  - lib/training/layered-samples.ts
  - playground/sandbox/cases.mjs
  - playground/cli/evidence/query.mjs
  - playground/cli/evidence/syntax.mjs
  - playground/cli/evidence/plans.json
  - playground/sandbox/generate.mjs
  - playground/sandbox/reproduce.mjs
  - .agents/skills/nnanything-sample-analysis/scripts/triage.py
  - .agents/skills/nnanything-sample-analysis/scripts/draft.py
  - playground/sandbox/measurement.mjs
  - playground/sandbox/cli.mjs
  - playground/sandbox/browser.mjs
  - playground/sandbox/layered.mjs
  - playground/sandbox/sample-inventory.mjs
  - lib/core/contracts.ts
  - lib/recursive-goal.ts
  - lib/workflow/compiler.ts
  - lib/workflow/runner.ts
  - lib/workflow/recursive-goal/contracts.ts
  - lib/workflow/recursive-goal/planning-contracts.ts
  - lib/cli-search.ts
  - lib/cli-read.ts
  - lib/cli-call-depth.ts
  - lib/cli-value-flow.ts
  - lib/cli-symbols.ts
  - lib/cli-call-depth-bin.ts
  - lib/cli-goal.ts
  - lib/adapters/cli/filesystem-sandbox.ts
  - lib/adapters/cli/command-search-recursive.ts
  - lib/adapters/cli/value-flow-contract.ts
  - lib/browser-classify.ts
  - lib/adapters/browser/file-weight-classify.ts
  - lib/adapters/browser/capture-bundle.ts
  - lib/training.ts
  - lib/training/basic-kind-training.ts
  - workflows/recursive-goal.workflow.json
  - workflows/recursive-goal.graph.json
  - workflows/bounded-goal-planning.graph.json
  - workflows/cli-entry-search.graph.json
  - workflows/cli-content-search.graph.json
  - workflows/cli-command-search.graph.json
  - workflows/cli-read-composition.graph.json
  - workflows/cli-read-multi-source.graph.json
  - workflows/cli-file-property.workflow.json
  - workflows/cli-filesystem-training.workflow.json
  - workflows/code-modular-chip-dispatch.graph.json
  - workflows/code-operator-foundry-promotion.graph.json
  - workflows/code-adaptive-check.graph.json
  - workflows/code-unused-verify.graph.json
  - workflows/browser-visual-overlay.graph.json
  - workflows/browser-capture.graph.json
  - workflows/node-training.workflow.json
  - workflows/model-evolution.graph.json
  - workflows/model-conflict-design.graph.json
  - extension/manifest.json
  - extension/content.ts
  - extension/background.ts
  - extension/controller.ts
  - extension/demonstration.ts
  - extension/demo-store.ts
  - extension/demo-wake.ts
  - extension/library.ts
  - .agents/skills/nnanything-sample-analysis/scripts/demonstration.py
  - application/native-infer-client.mjs
  - application/cli-runner/install-global.mjs
  - application/cli-runner/cpp-call-sites.mjs
  - application/browser-runner/driver.mjs
  - application/browser-runner/collect.mjs
  - application/browser-runner/search-routes.mjs
  - application/browser-runner/install-global.mjs
  - scripts/build-native-infer.mjs
  - scripts/native/lib.rs
  - scripts/native/policy.rs
  - scripts/native/nnbin.rs
  - scripts/native/nn_infer.rs
  - scripts/native/nn_code.rs
  - scripts/native/code_chips.rs
  - scripts/native/modular_chips.rs
  - scripts/native/modular_chips_shell.rs
  - scripts/native/ast_query.rs
  - scripts/native/adaptive_check.rs
  - scripts/native/unused_verify.rs
  - scripts/native/git_readonly.rs
  - scripts/native/sqlite.rs
  - scripts/native/ast_verify.rs
  - scripts/native/cpp_call_verify.rs
  - scripts/native/encoder64.rs
  - lib/adapters/cli/cpp-direct-call-observation.ts
  - lib/adapters/cli/cpp-retained-observation.ts
  - scripts/native/rg_exec.rs
  - scripts/native/table_policy.rs
  - scripts/native/flywheel.rs
  - scripts/native/browser_tables.rs
  - scripts/native/browser_chips.rs
  - scripts/native/Cargo.toml
  - scripts/native/Cargo.lock
  - scripts/native/browser_schema.rs
  - scripts/native/browser_features.rs
  - scripts/native/browser_flywheel.rs
  - scripts/native/browser_memory.rs
  - scripts/native/nn_browser.rs
  - scripts/native/nn_gui.rs
  - scripts/native/gui_tables.rs
  - scripts/native/l0_geom.rs
  - scripts/native/l0_ocr.rs
  - scripts/native/l0_pixel.rs
  - scripts/native/l0_encode.rs
  - scripts/native/l0_score.rs
  - scripts/native/l0_safety.rs
  - scripts/native/l0_action.rs
  - scripts/native/gui_io.rs
  - scripts/native/gui_l1_perceive.rs
  - scripts/native/gui_l2_plan.rs
  - scripts/native/chip_registry.rs
  - scripts/native/sealed_chips.rs
  - lib/adapters/computer-use/main.swift
  - lib/adapters/computer-use/operations.json
---
# NNAnything production entry map

本地图索引跨模块入口、运行对象和资源归属。运行规则来自源码、图文件和应用配置。`source_paths` 绑定入口及关系的核对锚点。

## Objects

| Object | IdField | AuthorityStore | DerivedViews | Owner | Stateful |
| --- | --- | --- | --- | --- | --- |
| NNAnything | package.name | package.json | dist exports; extension bundle; native binaries | package.json; scripts build tools | no |
| GoalTask | id | scheduleGoals invocation | observed evidence; terminal result | lib/workflow/goal-schedule.ts | yes |
| LayeredSample | id | external review and ordered batch metadata | domain, layer and split JSONL | lib/training/layered-samples.ts | yes |
| WorkflowDefinition | graph.id | workflows/*.graph.json + *.workflow.json | compiled nodeBindings | lib/workflow/compiler.ts | no |
| RecursiveGoalRequest | requestId | caller request envelope | admission result; root bindings | lib/workflow/recursive-goal/contracts.ts | no |
| RecursiveGoalRun | requestId | invocation-local controller | report; trace; control; effect ledger | lib/workflow/recursive-goal/module.ts | yes |
| RecursiveGoalFrame | frameId | controller frame stack | evaluation; dispatch and child summaries | lib/workflow/recursive-goal/module.ts | yes |
| RecursiveGoalContinuation | requestId + frame references | explicit v1/v2 continuation payload | restored stack and atomic ledger | lib/workflow/recursive-goal/contracts.ts | yes |
| PlanningCheckpoint | versioned checkpoint references | request planning control + continuation v2 | planning report; candidate paths | lib/workflow/recursive-goal/planning-contracts.ts | yes |
| CliSession | sessionId | CliFilesystemSandbox session map | cwd/revision/grantedEffects snapshot | lib/adapters/cli/filesystem-sandbox.ts | yes |
| ObservedObjectRef | observation authority + reference | sandbox observation registry | directory/file references | lib/adapters/cli/filesystem-sandbox.ts | no |
| BrowserDocument | injected Document + observation scope | live top-level browser document | DOM observations; ordered candidate slots | lib/adapters/browser/live-dom.ts | yes |
| BrowserCapture | capture session and bundle identity | local capture session/bundle | exported samples; correction evidence | lib/adapters/browser/capture-bundle.ts | yes |
| ModelProfile | profileId / candidateId | explicitly supplied profile or asset | numeric predictions; comparison reports | lib/training/basic-kind-training.ts; domain profile loaders | no |
| BrowserTaskSpace | spaceId / profileId | ego-browser isolated profile host | single-session page handle | application/browser-runner/driver.mjs | yes |
| NativeInferClient | baseUrl | application/native-infer-client.mjs | health; model list; decide/infer replies | application/native-infer-client.mjs | yes |

## Relations

| From | Relation | To | Cardinality | Direction | Cascade |
| --- | --- | --- | --- | --- | --- |
| NNAnything | exposes graph compiler and Flowed runner | WorkflowDefinition | 1:N | outward | package.json; lib/workflow/compiler.ts; lib/workflow/runner.ts |
| NNAnything | exposes recursive-goal consumer | RecursiveGoalRequest | 1:N | outward | package.json; lib/recursive-goal.ts |
| NNAnything | exposes cli-search/read/call-depth/value-flow/command/content consumers | CliSession | 1:N | outward | package.json; session authority remains in sandbox |
| NNAnything | exposes browser/classify and extension consumers | BrowserDocument | 1:N | outward | package.json; lib/browser-classify.ts; extension/content.ts |
| NNAnything | exposes single-table nn-browser pure-viewport engine | BrowserTaskSpace | 1:N | outward | package.json; scripts/native/nn_browser.rs; application/browser-runner/driver.mjs |
| NNAnything | exposes training and explicit model consumers | ModelProfile | 1:N | outward | lib/training.ts; candidate is not automatic adoption |
| GoalTask | invokes subject to root effects and budget | RecursiveGoalRun | 1:0..N | forward | lib/workflow/goal-schedule.ts; recursiveStep |
| NNAnything | reads reviewed partitions | LayeredSample | 1:N | outward | lib/training/layered-samples.ts |
| RecursiveGoalRequest | admits into | RecursiveGoalRun | 1:0..1 | forward | rejected admission does not create an executing controller |
| WorkflowDefinition | binds recursive bind/run/report operators | RecursiveGoalRun | 1:N | forward | workflows/recursive-goal.workflow.json; module.ts owns all three nodes |
| RecursiveGoalRun | owns | RecursiveGoalFrame | 1:N | downward | module.ts owns frame dispatch; do not merge frame phase with invocation lifecycle |
| RecursiveGoalRun | yields explicit resume payload | RecursiveGoalContinuation | 1:0..1 | outward | contracts.ts; unknown writes are not replay permission |
| RecursiveGoalContinuation | restores referenced stack and ledger | RecursiveGoalFrame | 1:N | forward | same request/root/bindings and compatible versions required |
| RecursiveGoalContinuation | preserves planning recovery | PlanningCheckpoint | 1:0..N | forward | planning-contracts.ts; budget/retry/ledger not reset by a changed plan |
| RecursiveGoalRun | records real boundary/checkpoint | PlanningCheckpoint | 1:0..N | outward | bounded-goal-planning.graph.json is a responsibility design, not six runtime operators |
| CliSession | issues and verifies | ObservedObjectRef | 1:N | outward | filesystem-sandbox.ts; stale/untrusted references do not grant authority |
| RecursiveGoalRun | invokes explicitly injected CLI adapters | CliSession | N:1 | forward | entry/content/command/read/call-depth/value-flow keep separate evidence and cursors |
| BrowserDocument | supplies local observation/correction evidence | BrowserCapture | 1:N | outward | capture-bundle.ts; no automatic training or adoption |
| ModelProfile | scores explicit observations | BrowserDocument | N:N | forward | file-weight-classify.ts loads asset for each actual call; failure is explicit |
| NativeInferClient | loads compiled artifacts for | ModelProfile | 1:N | forward | .nnbin via native inference; no JS weight fitting in app runtime |

## Protocols

| Direction | Protocol | WireKey | Canonical | TargetOp | Source |
| --- | --- | --- | --- | --- | --- |
| ui | explicit top-document demonstration | nn-browser.demonstration.v1 | unverified user-confirmed steps | openDemonstration, demonstrationStore, analyze | extension/demonstration.ts, extension/demo-store.ts, .agents/skills/nnanything-sample-analysis/scripts/demonstration.py |
| ui | local demonstration recovery | demo.status, demo.claim | one unfinished draft per extension profile | checkDemo, updateDraft | extension/demo-wake.ts, extension/demonstration.ts, extension/background.ts, extension/demo-store.ts |
| req_in | package export | nnanything/recursive-goal | RecursiveGoalRequest | runRecursiveGoal | lib/recursive-goal.ts |
| req_in | native CLI | nn-browser memory | one episode split and optional explicit rebuild | recall | scripts/native/browser_memory.rs |
| req_in | stdin JSON | collect | goal, source, query, count | compile via AppSDK Table Engine v1, optional nn-browser run | application/browser-runner/collect.mjs, application/browser-runner/search-routes.mjs |
| req_in | local JSON | nn-browser.hypothesis.v1 | complete train group and model-selected condition | draft | .agents/skills/nnanything-sample-analysis/scripts/draft.py |
| req_in | package export | nnanything/cli-search | CliSession + typed exact-name request | runCliEntrySearchGoal | lib/cli-search.ts |
| req_in | package export | nnanything | GoalTask array and shared limits or reviewed LayeredSample partition | check; branch; scheduleGoals; appendSamples; readSamples; inspectSampleCatalog | lib/index.ts; lib/workflow/goal-schedule.ts; lib/training/layered-samples.ts |
| req_in | sandbox consumer | playground/sandbox/layered.mjs | sample root and independent signed approvals | inventory; publish; read; recover | playground/sandbox/cases.mjs; playground/sandbox/layered.mjs; playground/sandbox/sample-inventory.mjs |
| req_in | diagnosis | .agents/skills/nnanything-sample-analysis/scripts/triage.py | typed decision and reviewed sandbox revision | browser-usage, evidence, propose, review, reproduce, reassess | playground/sandbox/reproduce.mjs, playground/sandbox/cases.mjs, playground/sandbox/cli.mjs, playground/sandbox/browser.mjs |
| req_in | package export | nnanything/cli-content-search | CliSession + typed byte needle | runCliContentSearchGoal | package.json; workflows/cli-content-search.graph.json |
| req_in | package export | nnanything/cli-command-search | CliSession + explicit model package and scopes | runCliCommandSearchGoal | package.json; lib/adapters/cli/command-search-recursive.ts |
| req_in | package export | nnanything/cli-read | CliSession + exact child source/range | runCliReadCompositionGoal | lib/cli-read.ts |
| req_in | package export | nnanything/cli-goal | CliSession + policy/profile + typed property goal | createCliCommandPolicy; runCliCommandTraining | lib/cli-goal.ts |
| req_in | package export | nnanything/cli-call-depth | CliSession + source scope and entry | runCliCalleeCallGraphGoal | lib/cli-call-depth.ts |
| req_in | package export | nnanything/cli-value-flow | CliSession + source point/direction/scope | runCliValueFlowCli; reusable goal API | lib/cli-value-flow.ts |
| req_in | repository executable | nn-code | typed CLI args and single-table SQLite WAL | DAGPipe observation, eligible candidates, single-table or per-operator NNBIN v2 FiLM scoring, decision log, dispatch, post-state and foundry shard harvesting. Literal search uses its own fixed operation | scripts/native/nn_code.rs; scripts/native/code_chips.rs; scripts/native/modular_chips.rs; scripts/native/table_policy.rs |
| req_in | local consumer | debug, change | scope, symbols or error literal, evidence budget | AppSDK Table Engine v1 plan, native nn-code, syntax observations, local sections | playground/cli/evidence/query.mjs, playground/cli/evidence/plans.json, playground/cli/evidence/syntax.mjs |
| req_in | repository executable | nn-computer | one typed JSON request on stdin | AppSDK Table Engine v1 selects the operation, macOS AppKit and AX return a receipt | lib/adapters/computer-use/operations.json; lib/adapters/computer-use/main.swift |
| req_in | repository executable | nn-gui | typed HTTP/CLI frame, perceive, extract and plan requests | AppSDK Table Engine v1 single-table gui_tables policy and locked chip registry | scripts/native/nn_gui.rs; scripts/native/gui_tables.rs; scripts/native/chip_registry.rs |
| req_in | repository executable | nn-infer | NNBIN001 and 64 input features | shared NNBIN decoder and forward computation | scripts/native/nn_infer.rs; scripts/native/nnbin.rs |
| req_in | repository executable | nn-browser | typed BrowserGoalSpec JSON + isolated profileId | DAGPipe observation, gated action ranking and receipt supervision | scripts/native/nn_browser.rs; scripts/native/browser_tables.rs; scripts/native/browser_chips.rs |
| req_in | repository executable | nn-browser doctor | isolated logical profile | check binding without a TaskSpace | scripts/native/nn_browser.rs; application/browser-runner/driver.mjs |
| req_in | repository executable | nn-browser behavior-report | explicit offline policy file | behavior catalog and gated curriculum replay | scripts/native/browser_tables.rs; scripts/native/browser_flywheel.rs; scripts/native/nn_browser.rs |
| req_in | package export | nnanything/browser-classify | BrowserDocument + explicit file weight options | classifyBrowserBasicKinds | lib/browser-classify.ts; lib/adapters/browser/file-weight-classify.ts |
| ui | extension activeTab injection | extension action | BrowserDocument + BrowserCapture | DOMInspectorController.mount/toggle | extension/manifest.json; extension/content.ts |
| req_out | native inference REST | /v1/models/<name>/decide | NativeInferClient | decide structured payload | application/native-infer-client.mjs |
| req_in | public training entry | nnanything/training; cli-training; cli-goal | ModelProfile | explicit trainer and candidate save | lib/training.ts; lib/cli-goal.ts; package.json |

## Resources

| Resource | Owner | ConcurrencyRule | AcquireAt | ReleaseAt | Recovery | Source |
| --- | --- | --- | --- | --- | --- | --- |
| recursive controller trace/hooks | RecursiveGoalRun | one invocation-local stack | admitted recursive request | outer trace finally; normal report cleanup then collect | workflow fault keeps its existing synchronous projection; no extra hooks inferred | workflows/recursive-goal.workflow.json; lib/workflow/recursive-goal/contracts.ts |
| sandbox session/ref authority | CliSession | caller supplies session and granted effects | createCliFilesystemSandbox + session open | caller sandbox lifecycle | refs verified against current authority/revision | lib/adapters/cli/filesystem-sandbox.ts |
| browser isolated taskSpace | BrowserTaskSpace | one isolated profile session per run_id; Default forbidden | driver OPEN command | outer try/finally space.close + stdin EOF/SIGTERM | BrowserDriverGuard drop closes stdin and terminates child pid | scripts/native/nn_browser.rs; application/browser-runner/driver.mjs |
| managed infer server | NativeInferClient | owner closes only server it started | startNativeInferHttpServer | client.close | external HTTP connection does not acquire daemon ownership | application/native-infer-client.mjs |
| extension presentation/capture session | DOMInspectorController | singleton per window | content injection/mount | controller lifecycle invalidates presentation and capture eligibility | UI does not own recursive controller or infer daemon | extension/content.ts; workflows/browser-visual-overlay.graph.json; workflows/browser-capture.graph.json |

## Runtime and design graph ownership

本节只作导航，不复制节点绑定、迁移行、模型 wire 或事件订阅。配置 `graphRef` 和实际 owner 优先于历史 README 中的版本说明。

| Module | Actual entry and owner | Graph source and execution boundary | Terminal and recovery evidence |
| --- | --- | --- | --- |
| core / workflow | lib/workflow/compiler.ts + runner.ts; lib/core/contracts.ts | workflows/*.workflow.json resolves graphRef; compile binds NodeDefinition/operator version/effects; Flowed schedules | one graph input/output; contract errors before node execution; runtime output/failure event |
| recursive-goal | lib/recursive-goal.ts → lib/workflow/recursive-goal/module.ts | recursive-goal.workflow.json → recursive-goal.graph.json, actual bind/run/report 3N2E | root evaluation, control, errors and effects remain separate; continuation contracts own recovery |
| bounded planning | recursive-goal controller; planning.ts and planning-contracts.ts | bounded-goal-planning.graph.json 6N5E is design responsibility only | real checkpoint, failure attribution, versions and budget live in controller/continuation; not a new scheduler |
| CLI entry/content/command | lib/cli-search.ts; lib/cli-content-search.ts; lib/cli-command-search.ts → domain recursive adapters → runRecursiveGoal | cli-entry/content/command-search.graph.json are responsibility diagrams | sandbox.execute is command I/O boundary; separate cursors and coverage semantics |
| CLI read | lib/cli-read.ts → read-composition-recursive.ts | cli-read-composition.graph.json and cli-read-multi-source.graph.json describe responsibilities; runtime reuses recursive-goal | explicit regular-file ref/range; byte evidence is not content understanding |
| CLI property/training | lib/cli-goal.ts; CLI foundation/path entrypoints exported by package.json | cli-file-property.workflow.json and cli-filesystem-training.workflow.json bind actual nodes | explicit command policy/profile; actual OS receipt differs from goal satisfaction; candidate not auto-applied |
| nn-code single-table | scripts/native/nn_code.rs + table_policy.rs + flywheel.rs + sqlite.rs | `~/.nn-node/nn_code_state.sqlite3` + `~/.nn-node/models/nn-code-policy.nnbin` | Full query and trace share episode filters, anchors and limits. Missing filters stay null. policy_states stores each observed decision boundary once per run. Only executed tools have post-state references. STOP_RULES filter terminal candidates before scoring and check the selected action before dispatch. REPLAY_RULES keep pending evidence available to manual retries and out of scheduled replay. Query caches use repo_id. Natural training and status share the receipted source_id partition. Exclude legacy, diagnostic, mixed and conflicting sources. Same-verifier proposals lack independent validation. The two-hour daemon records adoption blockers. Stop requires lock release. |
| Anchored TS/JS calls and value flow | scripts/native/rg_exec.rs and flywheel.rs → ast_verify.rs | TsJsMemberBinding, TsJsModuleBinding and TsJsLexicalBinding | Direct named imports can link a use to the anchor. Simple let and const declarations shadow within their block. Same-line ambiguous block anchors retain gaps unless the declaration column resolves them. Replay uses the same anchor and requires matching scope, versions and coordinates. |
| C++ direct calls | scripts/native/rg_exec.rs and flywheel.rs → cpp_call_verify.rs → cpp-direct-call-observation.ts | Versioned RG candidates and confined Clang evidence | The chosen VERIFY_CALL_AT batch sends the retained source bytes to Clang once. Publish edges with a bound same-file declaration and report unsupported scope or depth. Replay compares the original compiler batch before labeling. |
| nn-browser single-table | scripts/native/nn_browser.rs + browser_tables.rs + browser_features.rs + browser_flywheel.rs + application/browser-runner/driver.mjs | `~/.nn-node/nn_browser_state.sqlite3` + `~/.nn-node/models/nn-browser-policy.nnbin` | Atomic episode and condition ledger. Persist the decision before dispatch. Run and trace reference the observed frames and the matching action receipt. Missing or mismatched receipts leave effects unknown. observation_failures records the failed phase and protocol code atomically with the terminal status. Missing historical phase evidence remains null. Evidence storage errors stop the run. Pure viewport `[0, vw] x [0, vh]`, 5-point hit witness, WeakRef freshness, 12 humanized operators and 5-rule promotion gate. |
| DOM classify / Extension | lib/browser.ts + browser-classify.ts; extension/content.ts → controller.ts | DOM candidate/basic-kind configs; content imports browser-visual-overlay.graph.json 4N3E and browser-capture.graph.json 1N0E | live DOM → candidates → classify → present; capture separate; top document only, iframe/shadow unobserved coverage not claimed |
| nn-code modular foundry & micro-chips | scripts/native/modular_chips.rs + code_chips.rs + ast_query.rs + adaptive_check.rs + unused_verify.rs + ast_verify.rs + flywheel.rs + nn_code.rs (`ast`, `check`, `unused`, `flywheel tick/chips-status/sync-chips/harvest-foundry`); scripts/native/nn_infer.rs + train_entry.rs + film.rs + flywheel_core.rs | code-modular-chip-dispatch.graph.json (5N4E), code-operator-foundry-promotion.graph.json (6N5E), code-adaptive-check.graph.json (4N3E) & code-unused-verify.graph.json (4N3E); `~/.nn-node/models/chips/op-*.nnbin` & `/Volumes/Intel/nn-code-foundry` | neural micro-chips strictly optimize step ordering while `verdictAuthority = deterministic_symbolic_receipts` owns 100% of truth sets; `nn-code check` runs config-driven pre-commit adaptive checks; `nn-code unused` proves zero-consumer ablation (with `op-symbol-disambig.nnbin` 1-step witness early-stop, `--ignore-tests`, and config binding checks); 2h `flywheel tick` & `daemon` auto-harvest conflict/incomplete/multi-step episodes and hot-sync 5-gate blessed cartridges |
| training / model evolution | lib/training.ts; cli-training.ts; cli-goal.ts; scripts/native/browser_flywheel.rs | node-training workflow configs; model-evolution.graph.json and model-conflict-design.graph.json | 5-condition promotion gate (non-empty independent verification, 0 feature collisions, 0 anchor regressions, positive verification gain, reload parity + CAS digest check) |

## Executable rule owners

- [条件](../../lib/core/conditions.ts)保存读数并消费 LOGIC_GATE。[任务调度](../../lib/workflow/goal-schedule.ts)通过 WAIT_ACTION 判定派发、阻塞或终止，通过 GOAL_OUTCOME 判定任务证据是否可放行依赖。三个规则均由下列固定表编译。

- [固定表](../../lib/core/static-tables.ts)定义递归停止与报告、任务调度、目录项和内容搜索终点。[构建脚本](../../scripts/build-tables.mjs)把每张完整表交给 AppSDK Table Engine 裁决，运行时只读取对应计划。[递归控制器](../../lib/workflow/recursive-goal/module.ts)负责帧调度、续接、规划恢复以及调用清理和采集。
- [共享策略](../../scripts/native/policy.rs)负责 CLI 与浏览器候选的有限分数排序及动作与目标身份。两个领域分别维护合法性事实、执行回执和进展证据。
- CLI 各入口从各自的证据生成终点回执。规则见[目录项搜索](../../lib/filters/cli-entry-search.ts)、[内容搜索](../../lib/cli-content-search.ts)和[命令搜索](../../lib/filters/cli-command-search.ts)。
- 浏览器操作的单一真值表、12 算子状态迁移、资源归属与晋升门禁来自 [browser_tables.rs](../../scripts/native/browser_tables.rs)，64 维纯视口特征编码与物理门禁来自 [browser_features.rs](../../scripts/native/browser_features.rs)，薄视口与拟人执行桥接器位于 [driver.mjs](../../application/browser-runner/driver.mjs)。

运行 `table_tool.py context --root . --touch NNAnything` 查看模块关系，或用文件路径查询对应表。运行 `audit --root . --live --check-code --strict` 检查源码表与映射，用 `status --module production-map` 查看映射锚点是否有改动。公开入口验收见 [.appsdk/project.json](../../.appsdk/project.json) 和各消费端的现有黑盒套件。
