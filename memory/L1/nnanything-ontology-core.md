<!-- project-memory:v1 {"category":"plan","created_at":"2026-11-27T14:29:31.502516+00:00","entry_kind":"fact","id":"nnanything-ontology-core","importance":0,"memory_level":1,"review_evidence":["docs/inference-training-ontology.md"],"review_status":"reviewed","rule_control":null,"source_refs":[],"tags":["architecture","governance","l1-anchor","ontology"],"updated_at":"2026-11-27T14:31:36.913221+00:00"} -->

# NNAnything Ontology Core (Objects, Behaviors, Relations)

Source of truth: docs/inference-training-ontology.md and docs/design.md §1.1.

Four top-level elements: Goal, satisfactionThreshold, State (progression state, separate from observation/judgment/prediction materials), Action.

Nine Objects: G (root goal), S (inference progression state), K (dynamic skills), C (legal candidates), W (explicit model package: 64-dim input, 2 hidden layers, unified format), A (action mapping), E (evaluation & evidence), D (samples with source split & independent supervision), T (isolated training candidate, uncalibrated/not_applied until adoption).

Seven Relations: R1 constrains (G->C), R2 supports (S->E), R3 selects (W+C->A), R4 observes (A->S), R5 decomposes (G->Condition), R6 derives (D->T), R7 compares (T->E).

Behaviors: B1 bind, B2 observation projection, B3 single-step model selection, B4 atomic execution & post-observation, B5 evaluation & completion, B6 sample admission, B7 isolated training/warmstart, B8 paired comparison & adoption.

Governance gate entrypoint: npm run gate:ontology -- --stage <design|delivery> --contract <markdown>.
<!-- project-memory:end -->
