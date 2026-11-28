<!-- project-memory:v1 {"category":"lesson","created_at":"2026-11-27T14:30:44.044830+00:00","entry_kind":"fact","id":"nnanything-audit-lessons-20261127","importance":0,"memory_level":3,"review_evidence":[],"review_status":"unreviewed","rule_control":null,"source_refs":[],"tags":["governance","lesson","ontology","verification"],"updated_at":"2026-11-27T14:30:44.044830+00:00"} -->

# NNAnything Evidence Separation & Governance Pitfalls

Verified project lessons:
1. Separate lifecycle stages strictly: design, source merge, data admission, fit/save/reload, semantic verification, live-site behavior, and adoption are independent gates. Never equate fit/reload or static merge with semantic PASS.
2. Preserve unknown and original failures: do not fill missing/unknown as false, do not drop failed cases from denominators, and do not reconstruct missing Node exit codes.
3. Avoid governance stall loops: external tracking dependencies (such as AppSDK historical receipt registration) must not stall independent semantic verification loops.
<!-- project-memory:end -->
