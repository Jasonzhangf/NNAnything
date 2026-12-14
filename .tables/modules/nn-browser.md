---
module: nn-browser
mode: extracted
updated_at: 2026-12-14T13:29:22Z
verified_commit: fb9572d
source_paths:
  - scripts/native/browser_tables.rs
initial_states: Created,Staged
terminal_states: Achieved,Adopted,HeldInsufficientEvidence,PausedHuman,Rejected,RetainedConflict,Unachievable
---

# Module: nn-browser

## Objects

| Object | IdField | AuthorityStore | DerivedViews | Owner | Stateful |
| --- | --- | --- | --- | --- | --- |
| BrowserTask | run_id | sqlite:episodes | trace_json | nn-browser | yes |
| ViewportFrame | frame_id | sqlite:viewport_frames | candidate_context | nn-browser | no |
| ViewportElement | elem_row_id | sqlite:viewport_elements | feature_vector_64 | nn-browser | no |
| GoalCondition | cond_row_id | sqlite:goal_ledger | goal_summary | nn-browser | no |
| ActionReceipt | receipt_id | sqlite:receipts | delta_audit | nn-browser | no |
| DecisionStep | decision_id | sqlite:decision_steps | flywheel_tuple | nn-browser | no |
| DecisionProgress | decision_id | sqlite:decision_progress | goal_progress | nn-browser | no |
| CycleMember | cycle_id+decision_id | sqlite:cycle_members | competitive_verification | nn-browser-flywheel | no |
| ExtractedItem | item_row_id | sqlite:extracted_items | batch_items_json | nn-browser | no |
| BrowserModelCandidate | cycle_id | sqlite:flywheel_cycles | nn-browser-policy.nnbin | nn-browser-flywheel | yes |
| FeatureConflict | conflict_id | sqlite:conflict_records | conflict_audit | nn-browser-flywheel | no |

## Relations

| From | Relation | To | Cardinality | Direction | Cascade |
| --- | --- | --- | --- | --- | --- |
| BrowserTask | captures | ViewportFrame | 1:N | directed | cascade_delete |
| ViewportFrame | exposes | ViewportElement | 1:N | directed | cascade_delete |
| BrowserTask | tracks | GoalCondition | 1:N | directed | cascade_delete |
| BrowserTask | evaluates | DecisionStep | 1:N | directed | cascade_delete |
| DecisionStep | measures | DecisionProgress | 1:1 | directed | cascade_delete |
| BrowserModelCandidate | evaluates | CycleMember | 1:N | directed | cascade_delete |
| BrowserTask | records | ActionReceipt | 1:N | directed | cascade_delete |
| BrowserTask | collects | ExtractedItem | 1:N | directed | cascade_delete |
| BrowserModelCandidate | audits | DecisionStep | 1:N | directed | restrict |
| BrowserModelCandidate | logs_conflict | FeatureConflict | 1:N | directed | cascade_delete |

## Transitions

| Object | From | Op | Guard | To | Emit | Source |
| --- | --- | --- | --- | --- | --- | --- |
| BrowserTask | Created | REJECT_PROFILE | profile_missing_or_default | Rejected | PROFILE_GATE_REFUSED | scripts/native/browser_tables.rs:545 |
| BrowserTask | Created | OPEN_ISOLATED_SESSION | isolated_profile_verified | Observing | SESSION_OPENED | scripts/native/browser_tables.rs:552 |
| BrowserTask | Observing | OBSERVE_VIEWPORT | viewport_frame_persisted | Deciding | VIEWPORT_OBSERVED | scripts/native/browser_tables.rs:559 |
| BrowserTask | Observing | STOP_UNACHIEVABLE | driver_transport_broken | Unachievable | OBSERVATION_INCOMPLETE | scripts/native/browser_tables.rs:566 |
| BrowserTask | Deciding | PAUSE_NEEDS_HUMAN | captcha_or_risk_prompt | PausedHuman | RISK_CONTROL_DETECTED | scripts/native/browser_tables.rs:573 |
| BrowserTask | Deciding | PAUSE_NEEDS_HUMAN | human_auth_or_payment_barrier | PausedHuman | HUMAN_HANDOFF_REQUIRED | scripts/native/browser_tables.rs:580 |
| BrowserTask | Deciding | STOP_ACHIEVED | all_required_conditions_satisfied_and_no_gap_or_barrier | Achieved | GOAL_ACHIEVED | scripts/native/browser_tables.rs:587 |
| BrowserTask | Deciding | STOP_UNACHIEVABLE | circuit_breaker_or_budget_exhausted | Unachievable | GOAL_UNACHIEVABLE | scripts/native/browser_tables.rs:594 |
| BrowserTask | Deciding | EXTRACT_VIEWPORT_BATCH | exposed_matching_items_available | Actuating | BATCH_EXTRACT_DISPATCHED | scripts/native/browser_tables.rs:601 |
| BrowserTask | Deciding | MOUSE_CLICK_AT | target_exposed_enabled_and_live_witnessed | Actuating | CLICK_DISPATCHED | scripts/native/browser_tables.rs:608 |
| BrowserTask | Deciding | MOUSE_HOVER_AT | target_exposed_and_live_witnessed | Actuating | HOVER_DISPATCHED | scripts/native/browser_tables.rs:615 |
| BrowserTask | Deciding | KEY_TYPE_TEXT | active_editable_focus_confirmed | Actuating | TYPE_DISPATCHED | scripts/native/browser_tables.rs:622 |
| BrowserTask | Deciding | KEY_PRESS_COMBO | combo_allowed_in_context | Actuating | KEY_COMBO_DISPATCHED | scripts/native/browser_tables.rs:629 |
| BrowserTask | Deciding | WHEEL_SCROLL | scroll_direction_has_remaining_range | Actuating | SCROLL_DISPATCHED | scripts/native/browser_tables.rs:636 |
| BrowserTask | Deciding | BROWSER_NAV_OP | navigation_op_permitted | Actuating | NAV_DISPATCHED | scripts/native/browser_tables.rs:643 |
| BrowserTask | Deciding | WAIT_VISUAL_SETTLE | visual_loading_or_inflight_mutation | Actuating | SETTLE_WAIT_DISPATCHED | scripts/native/browser_tables.rs:650 |
| BrowserTask | Actuating | OBSERVE_VIEWPORT | target_stale_at_actuation | Observing | TARGET_STALE_REOBSERVE | scripts/native/browser_tables.rs:657 |
| BrowserTask | Actuating | RECORD_DELTA_RECEIPT | post_action_frame_sampled | Evaluating | DELTA_RECEIPT_PERSISTED | scripts/native/browser_tables.rs:664 |
| BrowserTask | Evaluating | OBSERVE_VIEWPORT | continue_within_step_budget | Observing | NEXT_STEP_READY | scripts/native/browser_tables.rs:671 |
| BrowserTask | Evaluating | STOP_UNACHIEVABLE | step_budget_or_refusal_limit_reached | Unachievable | BUDGET_EXHAUSTED | scripts/native/browser_tables.rs:678 |
| BrowserModelCandidate | Staged | HOLD_EMPTY_VERIFICATION | missing_training_or_competitive_verification | HeldInsufficientEvidence | HELD_INSUFFICIENT_EVIDENCE | scripts/native/browser_tables.rs:690 |
| BrowserModelCandidate | Staged | REJECT_FEATURE_COLLISION | feature_collision_or_label_conflict_detected | RetainedConflict | RETAINED_FEATURE_CONFLICT | scripts/native/browser_tables.rs:697 |
| BrowserModelCandidate | Staged | REJECT_REGRESSION | anchor_regression_or_no_verification_gain | RetainedConflict | RETAINED_REGRESSION | scripts/native/browser_tables.rs:704 |
| BrowserModelCandidate | Staged | REJECT_CAS_OR_PARITY | reload_parity_or_cas_digest_mismatch | RetainedConflict | RETAINED_PARITY_FAILURE | scripts/native/browser_tables.rs:711 |
| BrowserModelCandidate | Staged | PROMOTE_ATOMIC_CAS | all_five_promotion_gates_passed | Adopted | MODEL_PROMOTED | scripts/native/browser_tables.rs:718 |

## Decisions

| Object | State | Fact | Op | Escalation | Source |
| --- | --- | --- | --- | --- | --- |
| BrowserTask | Created | profile_missing_or_default | REJECT_PROFILE | exit_code_4_fail_closed | scripts/native/browser_tables.rs:730 |
| BrowserTask | Created | isolated_profile_verified | OPEN_ISOLATED_SESSION | abort_on_driver_spawn_error | scripts/native/browser_tables.rs:736 |
| BrowserTask | Deciding | captcha_or_risk_prompt | PAUSE_NEEDS_HUMAN | stop_without_retry | scripts/native/browser_tables.rs:742 |
| BrowserTask | Deciding | human_auth_or_payment_barrier | PAUSE_NEEDS_HUMAN | preserve_isolated_profile_for_user | scripts/native/browser_tables.rs:748 |
| BrowserTask | Deciding | all_required_conditions_satisfied_and_no_gap_or_barrier | STOP_ACHIEVED | refuse_stop_if_ledger_incomplete | scripts/native/browser_tables.rs:754 |
| BrowserTask | Deciding | circuit_breaker_or_budget_exhausted | STOP_UNACHIEVABLE | emit_structured_refusal_trace | scripts/native/browser_tables.rs:760 |
| BrowserTask | Deciding | blocking_modal_dismiss_exposed | MOUSE_CLICK_AT | refuse_occluded_background_targets | scripts/native/browser_tables.rs:766 |
| BrowserTask | Deciding | exposed_matching_items_available | EXTRACT_VIEWPORT_BATCH | dedupe_by_stable_item_key | scripts/native/browser_tables.rs:772 |
| BrowserTask | Deciding | pending_text_slot_and_focus_active | KEY_TYPE_TEXT | refuse_if_focus_not_confirmed | scripts/native/browser_tables.rs:778 |
| BrowserTask | Deciding | pending_text_slot_and_input_unfocused_exposed | MOUSE_CLICK_AT | click_to_acquire_focus_first | scripts/native/browser_tables.rs:784 |
| BrowserTask | Deciding | confirmed_container_action_exposed | MOUSE_CLICK_AT | forbid_excluded_or_unresolved_sibling_cards | scripts/native/browser_tables.rs:790 |
| BrowserTask | Deciding | target_not_in_viewport_and_scroll_remaining | WHEEL_SCROLL | stop_unachievable_at_scroll_boundary | scripts/native/browser_tables.rs:796 |
| BrowserTask | Deciding | visual_loading_or_inflight_mutation | WAIT_VISUAL_SETTLE | cap_consecutive_waits_to_two | scripts/native/browser_tables.rs:802 |
| BrowserTask | Actuating | target_stale_at_actuation | OBSERVE_VIEWPORT | increment_refusal_counter_and_reobserve | scripts/native/browser_tables.rs:808 |
| BrowserModelCandidate | Staged | missing_training_or_competitive_verification | HOLD_EMPTY_VERIFICATION | keep_active_model_until_independent_family_arrives | scripts/native/browser_tables.rs:819 |
| BrowserModelCandidate | Staged | feature_collision_or_label_conflict_detected | REJECT_FEATURE_COLLISION | write_conflict_records_and_halt_promotion | scripts/native/browser_tables.rs:825 |
| BrowserModelCandidate | Staged | anchor_regression_or_no_verification_gain | REJECT_REGRESSION | retain_active_model_and_record_metrics | scripts/native/browser_tables.rs:831 |
| BrowserModelCandidate | Staged | reload_parity_or_cas_digest_mismatch | REJECT_CAS_OR_PARITY | delete_temp_nnbin_and_abort_swap | scripts/native/browser_tables.rs:837 |
| BrowserModelCandidate | Staged | all_five_promotion_gates_passed | PROMOTE_ATOMIC_CAS | atomic_rename_preserve_inflight_bound_digest | scripts/native/browser_tables.rs:843 |

## Resources

| Resource | Owner | ConcurrencyRule | AcquireAt | ReleaseAt | Recovery | Source |
| --- | --- | --- | --- | --- | --- | --- |
| ego_browser_task_space | browser-runner-driver | one_space_per_run_id_isolated_profile | OPEN_ISOLATED_SESSION | episode_terminal_or_stdin_eof | outer_try_finally_space_close_plus_sigterm_hook | scripts/native/browser_tables.rs:854 |
| driver_stdio_child_process | nn-browser | single_child_per_cli_invocation | nn_browser_run_start | BrowserDriverGuard_drop | close_stdin_wait_bounded_then_kill_child_pid | scripts/native/browser_tables.rs:862 |
| nn_browser_state_sqlite_wal | nn-browser | sqlite_wal_busy_timeout_5000ms | BrowserDb_open | BrowserDb_drop | sqlite3_wal_autocheckpoint_rollback_on_error | scripts/native/browser_tables.rs:870 |
| nn_browser_policy_nnbin | nn-browser-flywheel | episode_binds_digest_at_start_cas_on_promote | episode_start_or_flywheel_tick | episode_end_or_atomic_rename | temp_file_unlink_on_cas_or_parity_mismatch | scripts/native/browser_tables.rs:878 |

## Config

| Key | Type | SourcePriority | Default | HotReload | Sensitive | Source |
| --- | --- | --- | --- | --- | --- | --- |
| NN_BROWSER_HOME | path | cli_flag > env > ~/.nn-node | ~/.nn-node | no | no | scripts/native/browser_tables.rs:891 |
| NN_BROWSER_DB_PATH | path | cli_flag > env > $NN_BROWSER_HOME/nn_browser_state.sqlite3 | ~/.nn-node/nn_browser_state.sqlite3 | no | no | scripts/native/browser_tables.rs:899 |
| NN_BROWSER_MODEL_PATH | path | cli_flag > env > $NN_BROWSER_HOME/models/nn-browser-policy.nnbin | ~/.nn-node/models/nn-browser-policy.nnbin | no | no | scripts/native/browser_tables.rs:907 |
| NN_BROWSER_DRIVER_PATH | path | cli_flag > env > canonical executable prefix | share/nn-browser/driver.mjs (repository dist: application/browser-runner/driver.mjs) | no | no | scripts/native/browser_tables.rs:915 |
| NN_BROWSER_FLYWHEEL_INTERVAL_SEC | u64 | launchd_plist > env > default | 7200 | no | no | scripts/native/browser_tables.rs:923 |

## State transitions

```mermaid
flowchart TD
    subgraph BrowserModelCandidate["BrowserModelCandidate"]
        BrowserModelCandidate_Staged["Staged"] -->|"HOLD_EMPTY_VERIFICATION [missing_training_or_competitive_verification] / HELD_INSUFFICIENT_EVIDENCE"| BrowserModelCandidate_HeldInsufficientEvidence["HeldInsufficientEvidence"]
        BrowserModelCandidate_Staged["Staged"] -->|"REJECT_FEATURE_COLLISION [feature_collision_or_label_conflict_detected] / RETAINED_FEATURE_CONFLICT"| BrowserModelCandidate_RetainedConflict["RetainedConflict"]
        BrowserModelCandidate_Staged["Staged"] -->|"REJECT_REGRESSION [anchor_regression_or_no_verification_gain] / RETAINED_REGRESSION"| BrowserModelCandidate_RetainedConflict["RetainedConflict"]
        BrowserModelCandidate_Staged["Staged"] -->|"REJECT_CAS_OR_PARITY [reload_parity_or_cas_digest_mismatch] / RETAINED_PARITY_FAILURE"| BrowserModelCandidate_RetainedConflict["RetainedConflict"]
        BrowserModelCandidate_Staged["Staged"] -->|"PROMOTE_ATOMIC_CAS [all_five_promotion_gates_passed] / MODEL_PROMOTED"| BrowserModelCandidate_Adopted["Adopted"]
    end
    subgraph BrowserTask["BrowserTask"]
        BrowserTask_Created["Created"] -->|"REJECT_PROFILE [profile_missing_or_default] / PROFILE_GATE_REFUSED"| BrowserTask_Rejected["Rejected"]
        BrowserTask_Created["Created"] -->|"OPEN_ISOLATED_SESSION [isolated_profile_verified] / SESSION_OPENED"| BrowserTask_Observing["Observing"]
        BrowserTask_Observing["Observing"] -->|"OBSERVE_VIEWPORT [viewport_frame_persisted] / VIEWPORT_OBSERVED"| BrowserTask_Deciding["Deciding"]
        BrowserTask_Observing["Observing"] -->|"STOP_UNACHIEVABLE [driver_transport_broken] / OBSERVATION_INCOMPLETE"| BrowserTask_Unachievable["Unachievable"]
        BrowserTask_Deciding["Deciding"] -->|"PAUSE_NEEDS_HUMAN [captcha_or_risk_prompt] / RISK_CONTROL_DETECTED"| BrowserTask_PausedHuman["PausedHuman"]
        BrowserTask_Deciding["Deciding"] -->|"PAUSE_NEEDS_HUMAN [human_auth_or_payment_barrier] / HUMAN_HANDOFF_REQUIRED"| BrowserTask_PausedHuman["PausedHuman"]
        BrowserTask_Deciding["Deciding"] -->|"STOP_ACHIEVED [all_required_conditions_satisfied_and_no_gap_or_barrier] / GOAL_ACHIEVED"| BrowserTask_Achieved["Achieved"]
        BrowserTask_Deciding["Deciding"] -->|"STOP_UNACHIEVABLE [circuit_breaker_or_budget_exhausted] / GOAL_UNACHIEVABLE"| BrowserTask_Unachievable["Unachievable"]
        BrowserTask_Deciding["Deciding"] -->|"EXTRACT_VIEWPORT_BATCH [exposed_matching_items_available] / BATCH_EXTRACT_DISPATCHED"| BrowserTask_Actuating["Actuating"]
        BrowserTask_Deciding["Deciding"] -->|"MOUSE_CLICK_AT [target_exposed_enabled_and_live_witnessed] / CLICK_DISPATCHED"| BrowserTask_Actuating["Actuating"]
        BrowserTask_Deciding["Deciding"] -->|"MOUSE_HOVER_AT [target_exposed_and_live_witnessed] / HOVER_DISPATCHED"| BrowserTask_Actuating["Actuating"]
        BrowserTask_Deciding["Deciding"] -->|"KEY_TYPE_TEXT [active_editable_focus_confirmed] / TYPE_DISPATCHED"| BrowserTask_Actuating["Actuating"]
        BrowserTask_Deciding["Deciding"] -->|"KEY_PRESS_COMBO [combo_allowed_in_context] / KEY_COMBO_DISPATCHED"| BrowserTask_Actuating["Actuating"]
        BrowserTask_Deciding["Deciding"] -->|"WHEEL_SCROLL [scroll_direction_has_remaining_range] / SCROLL_DISPATCHED"| BrowserTask_Actuating["Actuating"]
        BrowserTask_Deciding["Deciding"] -->|"BROWSER_NAV_OP [navigation_op_permitted] / NAV_DISPATCHED"| BrowserTask_Actuating["Actuating"]
        BrowserTask_Deciding["Deciding"] -->|"WAIT_VISUAL_SETTLE [visual_loading_or_inflight_mutation] / SETTLE_WAIT_DISPATCHED"| BrowserTask_Actuating["Actuating"]
        BrowserTask_Actuating["Actuating"] -->|"OBSERVE_VIEWPORT [target_stale_at_actuation] / TARGET_STALE_REOBSERVE"| BrowserTask_Observing["Observing"]
        BrowserTask_Actuating["Actuating"] -->|"RECORD_DELTA_RECEIPT [post_action_frame_sampled] / DELTA_RECEIPT_PERSISTED"| BrowserTask_Evaluating["Evaluating"]
        BrowserTask_Evaluating["Evaluating"] -->|"OBSERVE_VIEWPORT [continue_within_step_budget] / NEXT_STEP_READY"| BrowserTask_Observing["Observing"]
        BrowserTask_Evaluating["Evaluating"] -->|"STOP_UNACHIEVABLE [step_budget_or_refusal_limit_reached] / BUDGET_EXHAUSTED"| BrowserTask_Unachievable["Unachievable"]
    end
```
