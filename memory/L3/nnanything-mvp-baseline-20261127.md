<!-- project-memory:v1 {"category":"plan","created_at":"2026-11-27T14:30:43.404248+00:00","entry_kind":"fact","id":"nnanything-mvp-baseline-20261127","importance":0,"memory_level":3,"review_evidence":[],"review_status":"unreviewed","rule_control":null,"source_refs":[],"tags":["audit","baseline","browser","cli","mvp","tsjs"],"updated_at":"2026-11-27T14:30:43.404248+00:00"} -->

# NNAnything MVP Baseline Status (2026-11-27)

Verified status as of 2026-11-27 (reconciled from 2026-11-24 Architect evidence and repo audit):

1. CLI / TSJS (nn-code MVP):
- Legacy CLI L1 Stage 0 (cli.command-policy.v1 10x31=310 params + path stack + head/tail) has offline fit/reload, uncalibrated/not_applied, fullyVerified=false (5 UNVERIFIED). Stages 1-5 and native recursive search neural policy are NOT_READY.
- TS/JS L2 R-head candidate 0.1.3-computed-observe-a1-r1 (64-dim 2-layer MLP, 8385 params) completed fit/save/reload (loss 0.309 -> 0.053), uncalibrated/not_applied. D/E/A heads are not trained.
- TS/JS semantic status is INCOMPLETE: old holdout 3/4 per-step correct, dynamic unknown misclassified as false (unknown recall 0), root 2/4 satisfied; KNOWN consumer continuation ran with queryCompletion=incomplete and positiveRootSatisfied=false; replacement independent VERIFICATION is sealed pending wrapper amendment.

2. Browser MVP:
- L1 basic DOM kinds, SetExpanded (50p), F1 (36p), F2 (20p) have offline fit/reload, all uncalibrated/not_applied; F2 retains 22/24 FAIL on original independent oracle.
- B-R (negative-tabindex focus retention) failed all four release gates (counterexample 112: control=ignore, treatment=unknown:other with old capability regression); post-failure diagnosis not started.
- B-A1 (autonomous goal-to-object search) has public training entry merged in main, but downstream fit/reload, autonomous real-page behavior, and adoption have not started.

3. General Engine:
- recursive-goal (3N2E bind->run->report) delivered decision payload binding and causal trace sink, but lacks local missing-skill recovery and mixed-error isolation.
<!-- project-memory:end -->
