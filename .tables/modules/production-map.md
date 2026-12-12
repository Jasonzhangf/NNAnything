---
module: production-map
mode: manual
updated_at: 2026-12-10T05:15:37Z
verified_commit: c72a989
source_paths:
  - package.json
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
  - lib/search-input-host.ts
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
  - workflows/browser-search.workflow.json
  - workflows/operation-episode.graph.json
  - workflows/search-input-host-binding.graph.json
  - workflows/browser-visual-overlay.graph.json
  - workflows/browser-capture.graph.json
  - workflows/node-training.workflow.json
  - workflows/model-evolution.graph.json
  - workflows/model-conflict-design.graph.json
  - extension/manifest.json
  - extension/content.ts
  - application/sdk/event-runtime.mjs
  - application/sdk/app-runtime.mjs
  - application/native-infer-client.mjs
  - application/browser-collector/collect.mjs
  - application/browser-collector/nodes.mjs
  - application/browser-collector/author-monitor.mjs
  - application/browser-collector/native-model-bundle.mjs
  - application/ticket-app/ticket-monitor.mjs
  - application/xingchi-app/signin-app.mjs
  - application/xingchi-app/register-app.mjs
---
# NNAnything production entry map

本地图索引跨模块入口、运行对象和资源归属。运行规则来自源码、图文件和应用配置。`source_paths` 绑定入口及关系的核对锚点。

## Objects

| Object | IdField | AuthorityStore | DerivedViews | Owner | Stateful |
| --- | --- | --- | --- | --- | --- |
| NNAnything | package.name | package.json | dist exports; extension bundle | package.json; scripts build tools | no |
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
| AppRun | app invocation + operator.id | createEventDrivenApp closure | outputs; statusHistory; queue | application/sdk/event-runtime.mjs | yes |
| AppWatcher | watcher.id | app-configured watcher closure | emitted events; previous snapshot comparisons | application/sdk/event-runtime.mjs | yes |
| BrowserTaskSpace | spaceId / profileId | ego-browser host | app-owned page handles | application launcher + injected host | yes |
| NativeInferClient | baseUrl | application/native-infer-client.mjs | health; model list; decide/infer replies | application/sdk/app-runtime.mjs; collector model bundle | yes |

## Relations

| From | Relation | To | Cardinality | Direction | Cascade |
| --- | --- | --- | --- | --- | --- |
| NNAnything | exposes graph compiler and Flowed runner | WorkflowDefinition | 1:N | outward | package.json; lib/workflow/compiler.ts; lib/workflow/runner.ts |
| NNAnything | exposes recursive-goal consumer | RecursiveGoalRequest | 1:N | outward | package.json; lib/recursive-goal.ts |
| NNAnything | exposes cli-search/read/call-depth/value-flow/command/content consumers | CliSession | 1:N | outward | package.json; session authority remains in sandbox |
| NNAnything | exposes browser/classify/input-host and extension consumers | BrowserDocument | 1:N | outward | package.json; lib/browser-classify.ts; extension/content.ts |
| NNAnything | exposes training and explicit model consumers | ModelProfile | 1:N | outward | lib/training.ts; candidate is not automatic adoption |
| NNAnything | contains independent application SDK consumers | AppRun | 1:N | outward | application/sdk/event-runtime.mjs; no Flowed conversion |
| RecursiveGoalRequest | admits into | RecursiveGoalRun | 1:0..1 | forward | rejected admission does not create an executing controller |
| WorkflowDefinition | binds recursive bind/run/report operators | RecursiveGoalRun | 1:N | forward | workflows/recursive-goal.workflow.json; module.ts owns all three nodes |
| RecursiveGoalRun | owns | RecursiveGoalFrame | 1:N | downward | module.ts owns frame dispatch; do not merge frame phase with invocation lifecycle |
| RecursiveGoalRun | yields explicit resume payload | RecursiveGoalContinuation | 1:0..1 | outward | contracts.ts; unknown writes are not replay permission |
| RecursiveGoalContinuation | restores referenced stack and ledger | RecursiveGoalFrame | 1:N | forward | same request/root/bindings and compatible versions required |
| RecursiveGoalContinuation | preserves planning recovery | PlanningCheckpoint | 1:0..N | forward | planning-contracts.ts; budget/retry/ledger not reset by a changed plan |
| RecursiveGoalRun | records real boundary/checkpoint | PlanningCheckpoint | 1:0..N | outward | bounded-goal-planning.graph.json is a responsibility design, not six runtime operators |
| CliSession | issues and verifies | ObservedObjectRef | 1:N | outward | filesystem-sandbox.ts; stale/untrusted references do not grant authority |
| RecursiveGoalRun | invokes explicitly injected CLI adapters | CliSession | N:1 | forward | entry/content/command/read/call-depth/value-flow keep separate evidence and cursors |
| RecursiveGoalRun | invokes explicitly injected browser adapter | BrowserDocument | N:1 | forward | BrowserSearch observes before and after action; actual facts decide root satisfaction |
| BrowserDocument | supplies local observation/correction evidence | BrowserCapture | 1:N | outward | capture-bundle.ts; no automatic training or adoption |
| ModelProfile | scores explicit observations | BrowserDocument | N:N | forward | file-weight-classify.ts loads asset for each actual call; failure is explicit |
| AppRun | evaluates configured | AppWatcher | 1:N | downward | event-runtime.mjs; caller supplies snapshots/time/infer context |
| AppRun | uses caller-owned | BrowserTaskSpace | N:1 | forward | launchers own task.finish and page lifecycle; SDK queue does not own host sessions |
| AppRun | uses explicitly connected | NativeInferClient | N:1 | forward | managed child closed by owning client; external REST endpoint is not stopped |
| NativeInferClient | loads compiled artifacts for | ModelProfile | 1:N | forward | .nnbin via native inference; no JS weight fitting in app runtime |

## Protocols

| Direction | Protocol | WireKey | Canonical | TargetOp | Source |
| --- | --- | --- | --- | --- | --- |
| req_in | package export | nnanything/recursive-goal | RecursiveGoalRequest | runRecursiveGoal | lib/recursive-goal.ts |
| req_in | package export | nnanything/cli-search | CliSession + typed exact-name request | runCliEntrySearchGoal | lib/cli-search.ts |
| req_in | package export | nnanything/cli-content-search | CliSession + typed byte needle | runCliContentSearchGoal | package.json; workflows/cli-content-search.graph.json |
| req_in | package export | nnanything/cli-command-search | CliSession + explicit model package and scopes | runCliCommandSearchGoal | package.json; lib/adapters/cli/command-search-recursive.ts |
| req_in | package export | nnanything/cli-read | CliSession + exact child source/range | runCliReadCompositionGoal | lib/cli-read.ts |
| req_in | package export | nnanything/cli-goal | CliSession + policy/profile + typed property goal | createCliCommandPolicy; runCliCommandTraining | lib/cli-goal.ts |
| req_in | package export | nnanything/cli-call-depth | CliSession + source scope and entry | runCliCalleeCallGraphGoal | lib/cli-call-depth.ts |
| req_in | package export | nnanything/cli-value-flow | CliSession + source point/direction/scope | runCliValueFlowCli; reusable goal API | lib/cli-value-flow.ts |
| req_in | repository executable | nn-code calls/symbols/value-flow | typed CLI args and observed evidence | call-depth entry; runCliSymbols; runCliValueFlowCli | lib/cli-call-depth-bin.ts; lib/cli-symbols.ts |
| req_in | package export | nnanything/browser-search | BrowserDocument + bound input/submit/result scopes | runBrowserSearchGoal | package.json; workflows/browser-search.workflow.json |
| req_in | package export | nnanything/search-input-host | explicit observation and binding request | binder/relation trainable nodes | lib/search-input-host.ts |
| req_in | package export | nnanything/browser-classify | BrowserDocument + explicit file weight options | classifyBrowserBasicKinds | lib/browser-classify.ts; lib/adapters/browser/file-weight-classify.ts |
| ui | extension activeTab injection | extension action | BrowserDocument + BrowserCapture | DOMInspectorController.mount/toggle | extension/manifest.json; extension/content.ts |
| req_in | application SDK | config.operators / watchers | AppRun | createEventDrivenApp(config).run(initialEvents) | application/sdk/event-runtime.mjs |
| req_in | application host launcher | script path + argv | BrowserTaskSpace | runWithEgoBrowser | application/sdk/app-runtime.mjs |
| req_out | native inference REST | /v1/models/<name>/decide | NativeInferClient | decide structured payload | application/native-infer-client.mjs |
| req_in | public training entry | nnanything/training; cli-training; cli-goal | ModelProfile | explicit trainer and candidate save | lib/training.ts; lib/cli-goal.ts; package.json |

## Resources

| Resource | Owner | ConcurrencyRule | AcquireAt | ReleaseAt | Recovery | Source |
| --- | --- | --- | --- | --- | --- | --- |
| recursive controller trace/hooks | RecursiveGoalRun | one invocation-local stack | admitted recursive request | outer trace finally; normal report cleanup then collect | workflow fault keeps its existing synchronous projection; no extra hooks inferred | workflows/recursive-goal.workflow.json; lib/workflow/recursive-goal/contracts.ts |
| sandbox session/ref authority | CliSession | caller supplies session and granted effects | createCliFilesystemSandbox + session open | caller sandbox lifecycle | refs verified against current authority/revision | lib/adapters/cli/filesystem-sandbox.ts |
| app event queue | AppRun | FIFO; matched operators run in registration order | createEventDrivenApp; initial emit before try | run finally calls config.cleanup | operator exception rethrows; initial emit failure is outside finally | application/sdk/event-runtime.mjs |
| watcher state | AppWatcher | per configured instance; once retained in closure | app constructs watcher | owning app invocation ends | SDK does not schedule a timer service | application/sdk/event-runtime.mjs |
| launcher ego-browser child | application/sdk/app-runtime.mjs | one child per non-host launcher call | runWithEgoBrowser spawn | child error/exit unregister; process cleanup callback targets child | process hooks are best-effort | application/sdk/app-runtime.mjs |
| managed infer server | NativeInferClient | owner closes only server it started | openAppInferClient or collector bundle open | client.close / bundle.close; unregister cleanup | external HTTP connection does not acquire daemon ownership | application/sdk/app-runtime.mjs; application/browser-collector/native-model-bundle.mjs |
| collector browser task | application/browser-collector/collect.mjs | explicit taskSpace/profile and page | host callback after bundle open | pipeline try/finally bundle.close + task.finish | acquisition before try is recorded; no claim of complete exceptional cleanup | application/browser-collector/collect.mjs |
| monitor browser task | author/ticket monitor launcher | task/session per injected browser driver | launcher driver factory | app/driver cleanup and task.finish paths | verify each launcher failure path before changing ownership | application/browser-collector/author-monitor.mjs; application/ticket-app/ticket-monitor.mjs |
| xingchi browser task | signin/register launcher | explicit profile/account task | taskSpace + newPage | driver.closeAndRelease; outer finally closes infer client | signin cleanupOnError exists; do not infer every acquisition failure is covered | application/xingchi-app/signin-app.mjs; application/xingchi-app/register-app.mjs |
| extension presentation/capture session | DOMInspectorController | singleton per window | content injection/mount | controller lifecycle invalidates presentation and capture eligibility | UI does not own recursive controller or infer daemon | extension/content.ts; workflows/browser-visual-overlay.graph.json; workflows/browser-capture.graph.json |

## Runtime and design graph ownership

本节只作导航，不复制节点绑定、迁移行、模型 wire 或事件订阅。配置 `graphRef` 和实际 owner 优先于历史 README 中的版本说明。

| Module | Actual entry and owner | Graph source and execution boundary | Terminal and recovery evidence |
| --- | --- | --- | --- |
| core / workflow | lib/workflow/compiler.ts + runner.ts; lib/core/contracts.ts | workflows/*.workflow.json resolves graphRef; compile binds NodeDefinition/operator version/effects; Flowed schedules | one graph input/output; contract errors before node execution; runtime output/failure event |
| recursive-goal | lib/recursive-goal.ts → lib/workflow/recursive-goal/module.ts | recursive-goal.workflow.json → recursive-goal.graph.json, actual bind/run/report 3N2E | root evaluation, control, errors and effects remain separate; continuation contracts own recovery |
| bounded planning | recursive-goal controller; planning.ts and planning-contracts.ts | bounded-goal-planning.graph.json 6N5E is design responsibility only | real checkpoint, failure attribution, versions and budget live in controller/continuation; not a new scheduler |
| CLI entry/content/command | lib/cli-search.ts; lib/cli-content-search.ts; lib/cli-command-search.ts → domain recursive adapters → runRecursiveGoal | cli-entry/content/command-search.graph.json are responsibility diagrams, not registered 7/9/5 production node sets | sandbox.execute is command I/O boundary; separate EntrySearchCursor/ContentSearchCursor/CommandSearchCursor and coverage semantics |
| CLI read | lib/cli-read.ts → read-composition-recursive.ts | cli-read-composition.graph.json and cli-read-multi-source.graph.json describe responsibilities; runtime reuses recursive-goal | explicit regular-file ref/range; byte evidence is not content understanding |
| CLI property/training | lib/cli-goal.ts; CLI foundation/path entrypoints exported by package.json | cli-file-property.workflow.json and cli-filesystem-training.workflow.json bind actual nodes; path/foundation use their own configs | explicit command policy/profile; actual OS receipt differs from goal satisfaction; candidate not auto-applied |
| nn-code call-depth/value-flow | lib/cli-call-depth-bin.ts routes calls/symbols/value-flow; lib/cli-call-depth.ts and cli-value-flow.ts inject recursive adapters | existing recursive-goal runtime; no separate invented graph | source identity, bounded scope/depth and unresolved coverage retained; usage log owner nn-code-usage-log.ts |
| nn-code language verifiers | lib/cli-symbols.ts → tsjs/rust/kotlin/java/swift-symbol-table-adapter.ts; call-depth also has Rust adapter | explicit observed source list; adapter owns compiler/parser invocation; pure policies remain outside FSM | do not equate lexical discovery with verified declarations/references/calls; installed discover-verify release may contain newer routes than this checkout |
| BrowserSearch | lib/browser-search.ts → search-recursive.ts and lib/nodes/browser-search.ts | browser-search.workflow.json → operation-episode.graph.json 7N6E; composed through recursive-goal 3N2E | input/submitted/results are condition roles; post-observation verifies current submission; native action grants explicit |
| input host | lib/search-input-host.ts exports observation projection, binder, relation nodes | search-input-host-binding.graph.json is design responsibility; exports compose existing nodes | selected/none/ambiguous/insufficient observation remain explicit; no inferred universal page binding |
| DOM classify / Extension | lib/browser.ts + browser-classify.ts; extension/content.ts → controller.ts | DOM candidate/basic-kind configs; content imports browser-visual-overlay.graph.json 4N3E and browser-capture.graph.json 1N0E | live DOM → candidates → classify → present; capture separate; top document only, iframe/shadow unobserved coverage not claimed |
| browser collector | application/browser-collector/collect.mjs → runCollectorPipeline in nodes.mjs | SDK config.operators owns trigger relationships and pipeline stages; no extra workflow JSON | local delivery/storage; launcher owns bundle/task close; native .nnbin decisions stay outside JS training |
| author monitor | application/browser-collector/author-monitor.mjs → runAuthorMonitorCycle | own SDK operators plus diff/time watchers; actual configuration is sole trigger source | seenUrls and persisted cycle output; caller supplies driver/bundle/cleanup |
| ticket monitor | application/ticket-app/ticket-monitor.mjs | own SDK operators, control/time watchers, infer client and browser driver | per-run status/output; app cleanup owns resources; no conversion of receipt status into scheduler state |
| xingchi signin/register | application/xingchi-app/signin-app.mjs; register-app.mjs | signin uses SDK operator/watcher config; registration uses its existing imperative driver flow | real page/control snapshots and explicit infer calls; account credentials stay local; driver close and infer finally remain distinct |
| training / model evolution | lib/training.ts; cli-training.ts; cli-goal.ts; browser single-action/feedback/strategy exports | node-training and domain training workflow configs are executable; model-evolution.graph.json and model-conflict-design.graph.json remain design | candidate save/reload/evaluation is not adoption; no map-generated training, sample/gold/threshold changes or automatic upgrade |

## Executable rule owners

- 递归调用的停止和报告规则来自[运行迁移表](../../lib/workflow/recursive-goal/run-lifecycle.ts)。[递归控制器](../../lib/workflow/recursive-goal/module.ts)负责帧调度、续接、规划恢复以及调用清理和采集。
- CLI 各入口从各自的证据生成终点回执。规则见[目录项搜索](../../lib/filters/cli-entry-search.ts)、[内容搜索](../../lib/cli-content-search.ts)和[命令搜索](../../lib/filters/cli-command-search.ts)。
- 浏览器搜索的角色、动作和观测协议来自[阶段表](../../lib/filters/browser-search-phase.ts)。[搜索适配器](../../lib/adapters/browser/search-recursive.ts)调用决策模型，[执行节点](../../lib/nodes/browser-search.ts)根据当前观测核验和执行动作。
- SDK 的订阅来自各应用的 operator 和 watcher 配置。`stop(reason)` 会立即产生 `runtime.stop`，operator 返回 `stopped` 时只产生该 operator 的回执。[事件运行时](../../application/sdk/event-runtime.mjs)

运行 `table_tool.py context --root . --touch NNAnything` 查看模块关系，或用文件路径查询对应表。运行 `audit --root . --live --check-code --strict` 检查源码表与映射，用 `status --module production-map` 查看映射锚点是否有改动。公开入口验收见 [.appsdk/project.json](../../.appsdk/project.json) 和各消费端的现有黑盒套件。