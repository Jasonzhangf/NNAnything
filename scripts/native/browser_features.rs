// Pure-viewport 64-dimensional feature encoder, physical soundness gate,
// candidate enumerator, and feature-collision verifier for nn-browser.
// Zero URL strings, zero CSS selectors, and zero source_family strings enter [0..63].

use std::collections::{HashMap, HashSet};

use crate::browser_tables::{BrowserOp, CIRCUIT_BREAKER_MAX_REFUSALS};
use crate::sha256::sha256_hex;

pub const NN_BROWSER_POLICY_ENCODER_VERSION: &str =
    "nnanything.browser.single-table-policy.encoder.v1";
pub const BROWSER_FEATURE_DIM: usize = 64;

#[repr(usize)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Slot {
    OpObserveViewport = 0,
    OpExtractViewportBatch = 1,
    OpMouseClickAt = 2,
    OpMouseHoverAt = 3,
    OpKeyTypeText = 4,
    OpKeyPressCombo = 5,
    OpWheelScroll = 6,
    OpBrowserNavOp = 7,
    OpWaitVisualSettle = 8,
    OpStopAchieved = 9,
    OpPauseNeedsHuman = 10,
    OpStopUnachievable = 11,
    HasTargetElement = 12,
    TargetIsControl = 13,
    TargetIsInput = 14,
    TargetIsDismiss = 15,
    TargetIsItem = 16,
    TargetIsPayment = 17,
    TargetIsAuth = 18,
    TargetIsContent = 19,
    TargetExposed = 20,
    TargetOccluded = 21,
    TargetEnabled = 22,
    TargetEditable = 23,
    TargetFocused = 24,
    TargetInModal = 25,
    ContainerConfirmed = 26,
    ContainerExcluded = 27,
    ContainerUnresolved = 28,
    ContainerUnbound = 29,
    TargetNormHitX = 30,
    TargetNormHitY = 31,
    TargetAreaRatio = 32,
    TargetEffectiveOpacity = 33,
    TargetGoalMatchScore = 34,
    TargetMatchesPendingFillSlot = 35,
    TargetFillSlotAlreadyEchoed = 36,
    TargetMatchesPendingClickCond = 37,
    TargetIsUncollectedItem = 38,
    TargetPriorAttempted = 39,
    TargetLastAttemptNoEffect = 40,
    TargetLastAttemptRefusedStale = 41,
    FrameActiveEditableFocus = 42,
    FrameActiveFocusMatchesPendingSlot = 43,
    FrameHasBlockingModal = 44,
    FrameExposedModalDismissAvailable = 45,
    FrameHasHumanBarrier = 46,
    FrameVisualLoadingOrMutation = 47,
    FrameUnassessedBlockingGap = 48,
    FrameUnassessedRatio = 49,
    FrameScrollRemainingDown = 50,
    FrameScrollAtBottom = 51,
    FrameExposedUncollectedItemRatio = 52,
    LedgerAllRequiredSatisfied = 53,
    LedgerPendingFillRatio = 54,
    LedgerPendingClickRatio = 55,
    LedgerPendingExtractRatio = 56,
    LedgerSatisfiedRatio = 57,
    StepBudgetRemainingRatio = 58,
    RefusalRatioToBreaker = 59,
    CircuitBreakerTriggered = 60,
    ConsecutiveWaitCapReached = 61,
    PhysicalSoundnessGateOpen = 62,
    ActionCausalUtilityPrior = 63,
}

pub const BROWSER_FEATURE_SLOT_NAMES: [&str; BROWSER_FEATURE_DIM] = [
    "op_observe_viewport",
    "op_extract_viewport_batch",
    "op_mouse_click_at",
    "op_mouse_hover_at",
    "op_key_type_text",
    "op_key_press_combo",
    "op_wheel_scroll",
    "op_browser_nav_op",
    "op_wait_visual_settle",
    "op_stop_achieved",
    "op_pause_needs_human",
    "op_stop_unachievable",
    "has_target_element",
    "target_is_control",
    "target_is_input",
    "target_is_dismiss",
    "target_is_item",
    "target_is_payment",
    "target_is_auth",
    "target_is_content",
    "target_exposed",
    "target_occluded",
    "target_enabled",
    "target_editable",
    "target_focused",
    "target_in_modal",
    "container_confirmed",
    "container_excluded",
    "container_unresolved",
    "container_unbound",
    "target_norm_hit_x",
    "target_norm_hit_y",
    "target_area_ratio",
    "target_effective_opacity",
    "target_goal_match_score",
    "target_matches_pending_fill_slot",
    "target_fill_slot_already_echoed",
    "target_matches_pending_click_cond",
    "target_is_uncollected_item",
    "target_prior_attempted",
    "target_last_attempt_no_effect",
    "target_last_attempt_refused_stale",
    "frame_active_editable_focus",
    "frame_active_focus_matches_pending_slot",
    "frame_has_blocking_modal",
    "frame_exposed_modal_dismiss_available",
    "frame_has_human_barrier",
    "frame_visual_loading_or_mutation",
    "frame_unassessed_blocking_gap",
    "frame_unassessed_ratio",
    "frame_scroll_remaining_down",
    "frame_scroll_at_bottom",
    "frame_exposed_uncollected_item_ratio",
    "ledger_all_required_satisfied",
    "ledger_pending_fill_ratio",
    "ledger_pending_click_ratio",
    "ledger_pending_extract_ratio",
    "ledger_satisfied_ratio",
    "step_budget_remaining_ratio",
    "refusal_ratio_to_breaker",
    "circuit_breaker_triggered",
    "consecutive_wait_cap_reached",
    "physical_soundness_gate_open",
    "action_causal_utility_prior",
];

#[derive(Clone, Debug)]
pub struct FrameSnapshot {
    pub doc_epoch: i64,
    pub frame_rev: i64,
    pub vw: f64,
    pub vh: f64,
    pub scroll_x: f64,
    pub scroll_y: f64,
    pub max_scroll_y: f64,
    pub stack_depth: i64,
    pub surface_layer_kind: String,
    pub anchor_scroll_y: f64,
    pub scoped_auth_allowed: bool,
    pub active_elem_key: String,
    pub active_editable: bool,
    pub has_blocking_modal: bool,
    pub has_auth_barrier: bool,
    pub has_captcha_barrier: bool,
    pub has_payment_barrier: bool,
    pub visual_loading: bool,
    pub inflight_mutations: i64,
    pub unassessed_count: i64,
    pub unassessed_blocking_gap: bool,
    pub unassessed_json: String,
}

#[derive(Clone, Debug)]
pub struct ElementSnapshot {
    pub elem_key: String,
    pub container_elem_key: String,
    pub container_match_state: String,
    pub tag: String,
    pub role: String,
    pub input_type: String,
    pub surface_kind: String,
    pub exposure_state: String,
    pub enabled: bool,
    pub editable: bool,
    pub focused: bool,
    pub in_modal: bool,
    pub clipped_x: f64,
    pub clipped_y: f64,
    pub clipped_w: f64,
    pub clipped_h: f64,
    pub hit_x: f64,
    pub hit_y: f64,
    pub effective_opacity: f64,
    pub visible_label: String,
    pub aria_expanded: Option<bool>,
    pub aria_controls: String,
    pub reveal_hint: bool,
    pub scrollable_axes: String,
    pub current_value: String,
    pub target_slot_name: String,
    pub goal_match_score: f64,
    pub item_key: String,
    pub item_fields_json: String,
}

pub struct RevealClues {
    pub dom_observation: Option<bool>,
    pub word: bool,
    pub risk_text: Option<bool>,
    pub allow_nav: bool,
    pub same_origin: bool,
    pub risk_path: Option<bool>,
}

// @table:decisions object=BrowserDecision module=nn-browser
// Each element belongs to exactly one row. Only anchors require navigation evidence.
const REVEAL_TRIGGER_RULES: &[(bool, fn(&ElementSnapshot, &RevealClues) -> bool)] = &[
    (true, |_, c| c.allow_nav && c.same_origin && c.risk_path == Some(false)),
    (false, |e, c| ["button", "summary"].contains(&e.tag.as_str()) || e.role == "button"
        || (c.dom_observation == Some(true) && ["link", "menuitem"].contains(&e.role.as_str()))),
];

impl ElementSnapshot {
    pub fn with_reveal_clues(mut self, clues: RevealClues) -> Result<Self, String> {
        let rows = appsdk_table_engine::decide(
            REVEAL_TRIGGER_RULES, appsdk_table_engine::Mode::Unique,
            |row| row.0 == (self.tag == "a"),
            |row| Ok(row.1(&self, &clues)),
        )?;
        self.reveal_hint = rows[0] && clues.dom_observation.is_some() && !self.editable
            && !["auth", "payment", "dismiss"].contains(&self.surface_kind.as_str())
            && clues.risk_text == Some(false) && self.aria_expanded != Some(true)
            && (self.aria_expanded == Some(false) || !self.aria_controls.is_empty() || clues.word);
        Ok(self)
    }
}

#[derive(Clone, Debug)]
pub struct LedgerCondition {
    pub cond_id: String,
    pub cond_kind: String,
    pub slot_name: String,
    pub expected_value: String,
    pub target_count: i64,
    pub current_count: i64,
    pub required: bool,
    pub status: String,
    pub evidence: String,
}

#[derive(Clone, Debug, Default)]
pub struct TargetAttemptHistory {
    pub attempted_ops: HashSet<String>,
    pub last_op_no_effect: HashSet<String>,
    pub last_refused_stale: bool,
}

#[derive(Clone, Debug, Default)]
pub struct FeedCruiseContext {
    pub max_slides: usize,
    pub comments_top: usize,
    pub drilled_card_keys: HashSet<String>,
    pub in_same_tab_detail: bool,
    pub active_post_slides: usize,
    pub active_post_comments: usize,
    pub detail_scroll_count: usize,
    pub last_carousel_click_slides: Option<usize>,
}

#[derive(Clone, Debug, Default)]
pub struct LifecycleContext {
    pub validation_error_count: i64,
    pub require_zero_validation_errors: bool,
    pub block_extract_until_prereqs: bool,
    pub armed_edge_waiting: bool,
    pub armed_wait_budget_open: bool,
    pub monotonic_stream_active: bool,
    pub stream_stall_cap_reached: bool,
    pub cascade_click_missing: bool,
    pub deferred_commit_targets: Vec<String>,
    pub active_slot_role: Option<crate::browser_tables::SlotRole>,
    pub active_click_attachment: bool,
    pub active_click_artifact: bool,
    pub active_click_sustained: bool,
    pub active_click_armed: bool,
    pub prefer_media_card: bool,
    pub prefer_compact_card: bool,
}

#[derive(Clone, Debug)]
pub struct DecisionContext {
    pub step_idx: i64,
    pub max_steps: i64,
    pub refusal_count: i64,
    pub consecutive_waits: i64,
    pub stop_before_pay: bool,
    pub allow_nav_back: bool,
    pub submit_on_enter: bool,
    pub frame: FrameSnapshot,
    pub elements: Vec<ElementSnapshot>,
    pub ledger: Vec<LedgerCondition>,
    pub collected_item_keys: HashSet<String>,
    pub history_by_elem: HashMap<String, TargetAttemptHistory>,
    pub global_no_effect_ops: HashSet<String>,
    pub cruise: Option<FeedCruiseContext>,
    pub lifecycle: Option<LifecycleContext>,
}

#[derive(Clone, Debug)]
pub struct ActionCandidate {
    pub op: BrowserOp,
    pub target_elem_key: String,
    pub hit_x: f64,
    pub hit_y: f64,
    pub text_payload: String,
    pub combo_payload: String,
    pub scroll_dx: f64,
    pub scroll_dy: f64,
    pub input_mode: String,
    pub nav_kind: String,
    pub expected_tag: String,
    pub expected_role: String,
    pub expected_label: String,
    pub gate_allowed: bool,
    pub gate_reason: String,
    pub features: [f64; BROWSER_FEATURE_DIM],
}

fn set_slot(vec: &mut [f64; BROWSER_FEATURE_DIM], slot: Slot, val: f64) {
    vec[slot as usize] = if val.is_finite() { val } else { 0.0 };
}

fn bool_f64(flag: bool) -> f64 {
    if flag {
        1.0
    } else {
        0.0
    }
}

pub fn quantize_feature_hash(features: &[f64; BROWSER_FEATURE_DIM]) -> String {
    let mut buf = String::with_capacity(BROWSER_FEATURE_DIM * 8);
    for (idx, val) in features.iter().enumerate() {
        if idx > 0 {
            buf.push(',');
        }
        let q = (val * 10_000.0).round() as i64;
        buf.push_str(&q.to_string());
    }
    sha256_hex(buf.as_bytes())
}

// A condition can only narrow physical operations. Preserve mandatory terminal gates.
pub fn restrict_status(candidates: &mut [ActionCandidate], decision: crate::browser_tables::StatusDecision, target: &str) {
    use crate::browser_tables::StatusDecision;
    if candidates.iter().any(|c| c.gate_allowed && matches!(c.op, BrowserOp::PauseNeedsHuman | BrowserOp::StopAchieved)) {
        return;
    }
    let (op, reason) = decision.rule();
    let eligible = |c: &ActionCandidate| c.op == op && c.gate_allowed &&
        (op != BrowserOp::MouseClickAt || c.target_elem_key == target);
    let (allowed, reason) = if op.is_terminal() || candidates.iter().any(eligible) {
        (op, reason)
    } else {
        StatusDecision::Blocked.rule()
    };
    for c in candidates {
        let open = c.op == allowed && (allowed.is_terminal() || eligible(c));
        if open || c.gate_allowed {
            c.gate_reason = reason.to_string();
            c.gate_allowed = open;
            set_slot(&mut c.features, Slot::PhysicalSoundnessGateOpen, bool_f64(open));
            if !open || allowed.is_terminal() {
                set_slot(&mut c.features, Slot::ActionCausalUtilityPrior, if open { 0.97 } else { 0.0 });
            }
        }
    }
}

pub fn click_matches(label:&str,expected:&str,exact:bool)->bool {
    if exact { return !expected.trim().is_empty() && label.trim().eq_ignore_ascii_case(expected.trim()); }
    label.to_ascii_lowercase().contains(&expected.trim().to_ascii_lowercase())
}

pub fn enumerate_candidates(ctx: &DecisionContext) -> Vec<ActionCandidate> {
    candidates_with_timer(ctx,false)
}

pub fn missing_required_slots<'a>(ledger: &'a [LedgerCondition], elements: &[ElementSnapshot]) -> HashSet<&'a str> {
    ledger.iter().filter(|c| c.required && c.cond_kind == "fill_slot" && c.status != "satisfied")
        .map(|c| c.slot_name.as_str()).filter(|slot| !elements.iter().any(|e|
            e.editable && e.exposure_state == "exposed" && e.target_slot_name == *slot)).collect()
}

pub fn candidates_with_timer(ctx: &DecisionContext, armed: bool) -> Vec<ActionCandidate> {
    let vw = ctx.frame.vw.max(1.0);
    let vh = ctx.frame.vh.max(1.0);

    let needs_reveal = !missing_required_slots(&ctx.ledger, &ctx.elements).is_empty();
    let mut pending_fill_by_slot: HashMap<String, String> = HashMap::new();
    let mut named_fill_slots: HashSet<String> = HashSet::new();
    let mut first_pending_fill_expected: Option<String> = None;
    let mut echoed_fill_slots: HashSet<String> = HashSet::new();
    let mut satisfied_fill_values: HashSet<String> = HashSet::new();
    let mut total_required = 0usize;
    let mut satisfied_required = 0usize;
    let mut pending_fill_count = 0usize;
    let mut pending_click_count = 0usize;
    let mut pending_click_targets: Vec<String> = Vec::new();
    let mut satisfied_click_targets: Vec<String> = Vec::new();
    let mut extract_target_total = 0i64;
    let mut extract_current_total = 0i64;
    let mut pending_drill_count = 0usize;

    for cond in &ctx.ledger {
        if cond.required {
            total_required += 1;
            if matches!(cond.status.as_str(), "satisfied" | "satisfied_at_bottom") {
                satisfied_required += 1;
            }
        }
        match cond.cond_kind.as_str() {
            "fill_slot" => {
                if !cond.slot_name.is_empty() {
                    named_fill_slots.insert(cond.slot_name.clone());
                }
                if cond.status != "satisfied" {
                    pending_fill_count += 1;
                    if first_pending_fill_expected.is_none() && !cond.expected_value.is_empty() {
                        first_pending_fill_expected = Some(cond.expected_value.clone());
                    }
                    pending_fill_by_slot
                        .insert(cond.slot_name.clone(), cond.expected_value.clone());
                } else {
                    if !cond.slot_name.is_empty() {
                        echoed_fill_slots.insert(cond.slot_name.clone());
                    }
                    if !cond.expected_value.is_empty() {
                        satisfied_fill_values.insert(cond.expected_value.clone());
                    }
                }
            }
            "click_target" => {
                if cond.status != "satisfied" {
                    pending_click_count += 1;
                    if !cond.expected_value.trim().is_empty() {
                        pending_click_targets.push(cond.expected_value.clone());
                    }
                } else if !cond.expected_value.trim().is_empty() {
                    satisfied_click_targets.push(cond.expected_value.clone());
                }
            }
            "extract_items" => {
                extract_target_total += cond.target_count.max(0);
                extract_current_total += cond.current_count.max(0);
            }
            "drill_cards" => {
                if cond.status != "satisfied" {
                    pending_drill_count += (cond.target_count - cond.current_count).max(0) as usize;
                }
            }
            _ => {}
        }
    }

    let validation_blocked = ctx
        .lifecycle
        .as_ref()
        .is_some_and(|lc| lc.require_zero_validation_errors && lc.validation_error_count > 0);
    let all_required_satisfied =
        total_required > 0 && satisfied_required == total_required && !validation_blocked;
    let pending_extract_needed = !all_required_satisfied && extract_target_total > extract_current_total;

    let named_target=|el:&ElementSnapshot,exact| el.in_modal && el.exposure_state=="exposed"
        && ctx.ledger.iter().any(|c|c.required && c.cond_kind=="click_target"
            && c.status!="satisfied" && !c.expected_value.trim().is_empty()
            && click_matches(&el.visible_label,&c.expected_value,exact));
    let mut matches=ctx.elements.iter().filter(|e|named_target(e,true)
        && !matches!(e.container_match_state.as_str(),"excluded"|"unresolved"));
    let target=matches.next().filter(|_|matches.next().is_none()).map(|e|&e.elem_key);
    // A remaining observation alone grants no authority to dismiss or submit.
    let pending_read_only=!all_required_satisfied && ctx.ledger.iter()
        .filter(|c| c.required && c.status!="satisfied").all(|c|c.cond_kind=="reach_text");
    let modal=crate::browser_tables::modal_policy(ctx.frame.has_blocking_modal,
        pending_read_only || ctx.elements.iter().any(|e|named_target(e,false)),
        ctx.ledger.iter().any(|c|c.required && c.cond_kind=="reach_text"
            && c.status=="satisfied" && c.evidence.starts_with("modal_text_matched:")));
    let mut exposed_modal_dismiss = false;
    let mut uncollected_exposed_items = 0usize;
    let mut active_focus_slot_payload: Option<(String, String, &'static str)> = None;
    let mut local_scrollable: Option<(String, f64, f64, f64, f64, bool)> = None;

    let cruise_in_detail = ctx.cruise.as_ref().is_some_and(|cr| {
        ctx.frame.stack_depth > 1 || ctx.frame.has_blocking_modal || cr.in_same_tab_detail
    });
    let any_exposed_password_input = ctx.elements.iter().any(|e| {
        e.editable
            && e.exposure_state == "exposed"
            && e.input_type.eq_ignore_ascii_case("password")
    });
    let active_role_requires_pwd = ctx.lifecycle.as_ref().is_some_and(|lc| {
        lc.active_slot_role == Some(crate::browser_tables::SlotRole::SecretVaultRef)
    }) && any_exposed_password_input;
    let has_unnamed_pending_fill = pending_fill_by_slot.contains_key("");
    let any_exact_pending_fill_exposed = ctx.elements.iter().any(|e| {
        e.editable
            && e.exposure_state == "exposed"
            && !e.target_slot_name.is_empty()
            && pending_fill_by_slot.contains_key(&e.target_slot_name)
    });
    let is_role_bindable_input = |e: &ElementSnapshot| -> bool {
        e.editable
            && !named_fill_slots.contains(&e.target_slot_name)
            && !matches!(
                e.input_type.to_ascii_lowercase().as_str(),
                "time" | "date" | "datetime-local" | "month" | "week" | "range" | "color" | "file"
            )
    };
    for el in &ctx.elements {
        let is_exposed = el.exposure_state == "exposed";
        let fg_ok = !ctx.frame.has_blocking_modal || el.in_modal;
        if is_exposed && el.in_modal && el.surface_kind == "dismiss" && el.enabled {
            exposed_modal_dismiss = true;
        }
        if is_exposed
            && el.surface_kind == "item"
            && !el.item_key.is_empty()
            && !ctx.collected_item_keys.contains(&el.item_key)
        {
            let item_wanted = match ctx.cruise.as_ref() {
                None => true,
                Some(_) if !fg_ok => false,
                Some(cr) if cruise_in_detail => {
                    el.item_key.starts_with("detail:")
                        || (el.item_key.starts_with("slide:") && cr.active_post_slides < cr.max_slides)
                        || (el.item_key.starts_with("comment:") && cr.active_post_comments < cr.comments_top)
                }
                Some(_) => el.item_key.starts_with("card:"),
            };
            if item_wanted {
                uncollected_exposed_items += 1;
            }
        }
        if is_exposed
            && matches!(el.scrollable_axes.as_str(), "x" | "y" | "xy")
            && !ctx
                .history_by_elem
                .get(&el.elem_key)
                .is_some_and(|h| h.last_op_no_effect.contains("WHEEL_SCROLL"))
        {
            if let Some(ref cr) = ctx.cruise {
                if fg_ok {
                    let want_x = el.scrollable_axes.contains('x')
                        && (!cruise_in_detail || cr.active_post_slides < cr.max_slides);
                    let want_y = el.scrollable_axes.contains('y')
                        && (!cruise_in_detail || cr.active_post_comments < cr.comments_top);
                    let replace = want_x && local_scrollable.as_ref().is_none_or(|(_, _, _, sdx, _, _)| *sdx == 0.0)
                        || (want_y && local_scrollable.is_none());
                    if replace {
                        let (sdx, sdy) = if want_x {
                            ((el.clipped_w * 0.72).clamp(160.0, 520.0), 0.0)
                        } else {
                            (0.0, (el.clipped_h * 0.72).clamp(160.0, 480.0))
                        };
                        local_scrollable = Some((el.elem_key.clone(), el.hit_x, el.hit_y, sdx, sdy, el.in_modal));
                    }
                }
            } else if local_scrollable.is_none() {
                let (sdx, sdy) = if el.scrollable_axes == "x" {
                    ((el.clipped_w * 0.72).clamp(160.0, 520.0), 0.0)
                } else {
                    (0.0, (el.clipped_h * 0.72).clamp(160.0, 480.0))
                };
                local_scrollable = Some((el.elem_key.clone(), el.hit_x, el.hit_y, sdx, sdy, el.in_modal));
            }
        }
        if (el.focused || (!ctx.frame.active_elem_key.is_empty() && el.elem_key == ctx.frame.active_elem_key))
            && el.editable
        {
            let unbound_holds_satisfied =
                !el.current_value.is_empty() && satisfied_fill_values.contains(&el.current_value);
            let unbound_pwd_type_ok =
                !active_role_requires_pwd || el.input_type.eq_ignore_ascii_case("password");
            let exact_slot = (!el.target_slot_name.is_empty())
                .then(|| pending_fill_by_slot.get(&el.target_slot_name))
                .flatten();
            let resolved_expected = exact_slot.or_else(|| {
                let eligible_unbound = el.target_slot_name.is_empty()
                    || (has_unnamed_pending_fill && is_role_bindable_input(el));
                (eligible_unbound
                    && !unbound_holds_satisfied
                    && unbound_pwd_type_ok
                    && !any_exact_pending_fill_exposed)
                    .then_some(first_pending_fill_expected.as_ref())
                    .flatten()
            });
            if let Some(expected) = resolved_expected {
                if el.current_value != *expected {
                    let mode = if el.current_value.is_empty() {
                        "append_or_fill"
                    } else {
                        "clear_then_type"
                    };
                    active_focus_slot_payload =
                        Some((el.elem_key.clone(), expected.clone(), mode));
                }
            }
        }
    }
    let any_reveal_trigger_exposed = needs_reveal
        && ctx.elements.iter().any(|e| {
            e.exposure_state == "exposed"
                && e.enabled
                && e.reveal_hint
                && !ctx
                    .history_by_elem
                    .get(&e.elem_key)
                    .is_some_and(|h| h.attempted_ops.contains("MOUSE_CLICK_AT"))
        });

    let has_human_barrier = crate::browser_tables::decide_authority_barrier(
        ctx.frame.has_captcha_barrier,
        ctx.frame.has_payment_barrier && ctx.stop_before_pay,
        ctx.frame.has_auth_barrier,
        ctx.frame.scoped_auth_allowed,
    )
    .map_or(true, |d| d.requires_human_pause());
    let visual_loading_or_mutation =
        ctx.frame.visual_loading || ctx.frame.inflight_mutations > 0;
    let scroll_remaining_down = if ctx.frame.max_scroll_y <= 1.0 {
        0.0
    } else {
        ((ctx.frame.max_scroll_y - ctx.frame.scroll_y) / ctx.frame.max_scroll_y).clamp(0.0, 1.0)
    };
    let scroll_at_bottom =
        ctx.frame.max_scroll_y <= 1.0 || ctx.frame.scroll_y >= ctx.frame.max_scroll_y - 2.0;

    let denom_req = (total_required.max(1)) as f64;
    let pending_fill_ratio = (pending_fill_count as f64 / denom_req).clamp(0.0, 1.0);
    let pending_click_ratio = (pending_click_count as f64 / denom_req).clamp(0.0, 1.0);
    let pending_extract_ratio = if extract_target_total <= 0 {
        0.0
    } else {
        ((extract_target_total - extract_current_total).max(0) as f64
            / extract_target_total as f64)
            .clamp(0.0, 1.0)
    };
    let satisfied_ratio = (satisfied_required as f64 / denom_req).clamp(0.0, 1.0);
    let budget_remaining_ratio = ((ctx.max_steps - ctx.step_idx).max(0) as f64
        / ctx.max_steps.max(1) as f64)
        .clamp(0.0, 1.0);
    let refusal_ratio = (ctx.refusal_count as f64 / CIRCUIT_BREAKER_MAX_REFUSALS as f64)
        .clamp(0.0, 1.0);
    let breaker_by_refusal = ctx.refusal_count >= CIRCUIT_BREAKER_MAX_REFUSALS
        || ctx.step_idx >= ctx.max_steps;
    let wait_cap_reached = ctx.consecutive_waits >= crate::browser_tables::MAX_CONSECUTIVE_WAITS;

    let stamp_frame_slots = |f: &mut [f64; BROWSER_FEATURE_DIM], breaker_flag: bool| {
        set_slot(
            f,
            Slot::FrameActiveEditableFocus,
            bool_f64(ctx.frame.active_editable),
        );
        set_slot(
            f,
            Slot::FrameActiveFocusMatchesPendingSlot,
            bool_f64(active_focus_slot_payload.is_some()),
        );
        set_slot(
            f,
            Slot::FrameHasBlockingModal,
            bool_f64(ctx.frame.has_blocking_modal),
        );
        set_slot(
            f,
            Slot::FrameExposedModalDismissAvailable,
            bool_f64(exposed_modal_dismiss),
        );
        set_slot(f, Slot::FrameHasHumanBarrier, bool_f64(has_human_barrier));
        set_slot(
            f,
            Slot::FrameVisualLoadingOrMutation,
            bool_f64(visual_loading_or_mutation),
        );
        set_slot(
            f,
            Slot::FrameUnassessedBlockingGap,
            bool_f64(ctx.frame.unassessed_blocking_gap),
        );
        set_slot(
            f,
            Slot::FrameUnassessedRatio,
            (ctx.frame.unassessed_count as f64 / 4.0).clamp(0.0, 1.0),
        );
        set_slot(f, Slot::FrameScrollRemainingDown, scroll_remaining_down);
        set_slot(f, Slot::FrameScrollAtBottom, bool_f64(scroll_at_bottom));
        set_slot(
            f,
            Slot::FrameExposedUncollectedItemRatio,
            (uncollected_exposed_items as f64 / 10.0).clamp(0.0, 1.0),
        );
        set_slot(
            f,
            Slot::LedgerAllRequiredSatisfied,
            bool_f64(all_required_satisfied),
        );
        set_slot(f, Slot::LedgerPendingFillRatio, pending_fill_ratio);
        set_slot(f, Slot::LedgerPendingClickRatio, pending_click_ratio);
        set_slot(f, Slot::LedgerPendingExtractRatio, pending_extract_ratio);
        set_slot(f, Slot::LedgerSatisfiedRatio, satisfied_ratio);
        set_slot(f, Slot::StepBudgetRemainingRatio, budget_remaining_ratio);
        set_slot(f, Slot::RefusalRatioToBreaker, refusal_ratio);
        set_slot(f, Slot::CircuitBreakerTriggered, bool_f64(breaker_flag));
        set_slot(f, Slot::ConsecutiveWaitCapReached, bool_f64(wait_cap_reached));
    };

    let mut candidates: Vec<ActionCandidate> = Vec::new();
    let mut any_non_terminal_open = false;

    // 1. Element-targeted candidates (MOUSE_CLICK_AT and MOUSE_HOVER_AT).
    // Strictly viewport elements only; off-viewport elements are already excluded at Layer 1,
    // and we double-enforce clipped geometry inside [0, vw] x [0, vh] >= 4px x 4px.
    for el in &ctx.elements {
        if el.clipped_w < 4.0 || el.clipped_h < 4.0 || el.effective_opacity <= 0.05 {
            continue;
        }
        if el.clipped_x + el.clipped_w <= 0.0
            || el.clipped_y + el.clipped_h <= 0.0
            || el.clipped_x >= vw
            || el.clipped_y >= vh
        {
            continue;
        }
        // Pure content or item blocks without interactive control semantics do not receive click candidates
        // unless they carry a positive goal match or interactive surface_kind.
        let interactive_surface = matches!(
            el.surface_kind.as_str(),
            "control" | "input" | "dismiss" | "payment" | "auth" | "load_more"
        ) || el.editable
            || matches!(
                el.role.as_str(),
                "button" | "link" | "textbox" | "menuitem_trigger" | "checkbox" | "radio" | "switch"
            );
        if !interactive_surface {
            continue;
        }

        let is_exposed = el.exposure_state == "exposed";
        let is_occluded = el.exposure_state == "occluded";
        let hist = ctx.history_by_elem.get(&el.elem_key);
        let eligible_unbound_input = el.editable
            && (el.target_slot_name.is_empty()
                || (has_unnamed_pending_fill && is_role_bindable_input(el)));
        let unbound_already_echoed = eligible_unbound_input
            && !el.current_value.is_empty()
            && (satisfied_fill_values.contains(&el.current_value)
                || first_pending_fill_expected
                    .as_ref()
                    .is_some_and(|exp| el.current_value == *exp));
        let matches_pending_fill = !el.target_slot_name.is_empty()
            && pending_fill_by_slot
                .get(&el.target_slot_name)
                .map(|exp| el.current_value != *exp)
                .unwrap_or(false);
        let fill_already_echoed = (!el.target_slot_name.is_empty()
            && (echoed_fill_slots.contains(&el.target_slot_name)
                || pending_fill_by_slot
                    .get(&el.target_slot_name)
                    .map(|exp| !exp.is_empty() && el.current_value == *exp)
                    .unwrap_or(false)))
            || unbound_already_echoed;
        let container_confirmed = el.container_match_state == "confirmed";
        let container_excluded = el.container_match_state == "excluded";
        let container_unresolved = el.container_match_state == "unresolved";
        let container_unbound =
            !container_confirmed && !container_excluded && !container_unresolved;

        let click_already_satisfied = !satisfied_click_targets.is_empty()
            && satisfied_click_targets
                .iter()
                .any(|exp| click_matches(&el.visible_label, exp, false))
            && !pending_click_targets
                .iter()
                .any(|exp| click_matches(&el.visible_label, exp, false));
        let commit_deferred = ctx.lifecycle.as_ref().is_some_and(|lc| {
            lc.deferred_commit_targets
                .iter()
                .any(|exp| !exp.trim().is_empty() && click_matches(&el.visible_label, exp, el.in_modal))
        });
        let matches_pending_click = pending_click_count > 0
            && el.goal_match_score >= 0.5
            && !click_already_satisfied
            && !commit_deferred
            && !container_excluded
            && !container_unresolved;
        let is_uncollected_item = el.surface_kind == "item"
            && !el.item_key.is_empty()
            && !ctx.collected_item_keys.contains(&el.item_key);

        let populate_elem_slots =
            |f: &mut [f64; BROWSER_FEATURE_DIM], op: BrowserOp| {
                f[op.index()] = 1.0;
                set_slot(f, Slot::HasTargetElement, 1.0);
                let auth_as_control =
                    ctx.frame.scoped_auth_allowed && el.surface_kind == "auth" && !el.editable;
                set_slot(
                    f,
                    Slot::TargetIsControl,
                    bool_f64(el.surface_kind == "control" || auth_as_control),
                );
                set_slot(
                    f,
                    Slot::TargetIsInput,
                    bool_f64(el.surface_kind == "input" || el.editable),
                );
                set_slot(
                    f,
                    Slot::TargetIsDismiss,
                    bool_f64(el.surface_kind == "dismiss"),
                );
                set_slot(f, Slot::TargetIsItem, bool_f64(el.surface_kind == "item"));
                set_slot(
                    f,
                    Slot::TargetIsPayment,
                    bool_f64(el.surface_kind == "payment"),
                );
                set_slot(
                    f,
                    Slot::TargetIsAuth,
                    bool_f64(el.surface_kind == "auth" && !ctx.frame.scoped_auth_allowed),
                );
                set_slot(
                    f,
                    Slot::TargetIsContent,
                    bool_f64(el.surface_kind == "content"),
                );
                set_slot(f, Slot::TargetExposed, bool_f64(is_exposed));
                set_slot(f, Slot::TargetOccluded, bool_f64(is_occluded));
                set_slot(f, Slot::TargetEnabled, bool_f64(el.enabled));
                set_slot(f, Slot::TargetEditable, bool_f64(el.editable));
                set_slot(f, Slot::TargetFocused, bool_f64(el.focused));
                set_slot(f, Slot::TargetInModal, bool_f64(el.in_modal));
                set_slot(f, Slot::ContainerConfirmed, bool_f64(container_confirmed));
                set_slot(f, Slot::ContainerExcluded, bool_f64(container_excluded));
                set_slot(f, Slot::ContainerUnresolved, bool_f64(container_unresolved));
                set_slot(f, Slot::ContainerUnbound, bool_f64(container_unbound));
                set_slot(f, Slot::TargetNormHitX, (el.hit_x / vw).clamp(0.0, 1.0));
                set_slot(f, Slot::TargetNormHitY, (el.hit_y / vh).clamp(0.0, 1.0));
                set_slot(
                    f,
                    Slot::TargetAreaRatio,
                    ((el.clipped_w * el.clipped_h) / (vw * vh))
                        .sqrt()
                        .clamp(0.0, 1.0),
                );
                set_slot(
                    f,
                    Slot::TargetEffectiveOpacity,
                    el.effective_opacity.clamp(0.0, 1.0),
                );
                set_slot(
                    f,
                    Slot::TargetGoalMatchScore,
                    el.goal_match_score.clamp(0.0, 1.0),
                );
                set_slot(
                    f,
                    Slot::TargetMatchesPendingFillSlot,
                    bool_f64(matches_pending_fill),
                );
                set_slot(
                    f,
                    Slot::TargetFillSlotAlreadyEchoed,
                    bool_f64(fill_already_echoed),
                );
                set_slot(
                    f,
                    Slot::TargetMatchesPendingClickCond,
                    bool_f64(matches_pending_click),
                );
                set_slot(
                    f,
                    Slot::TargetIsUncollectedItem,
                    bool_f64(is_uncollected_item),
                );
                let prior_attempted = hist
                    .map(|h| h.attempted_ops.contains(op.as_str()))
                    .unwrap_or(false);
                let last_no_effect = hist
                    .map(|h| h.last_op_no_effect.contains(op.as_str()))
                    .unwrap_or(false);
                let last_stale = hist.map(|h| h.last_refused_stale).unwrap_or(false);
                set_slot(f, Slot::TargetPriorAttempted, bool_f64(prior_attempted));
                set_slot(f, Slot::TargetLastAttemptNoEffect, bool_f64(last_no_effect));
                set_slot(f, Slot::TargetLastAttemptRefusedStale, bool_f64(last_stale));
            };

        if el.role == "menuitem_trigger" {
            let mut f = [0.0; BROWSER_FEATURE_DIM];
            populate_elem_slots(&mut f, BrowserOp::MouseHoverAt);
            stamp_frame_slots(&mut f, breaker_by_refusal);
            let prior_hovered = f[Slot::TargetPriorAttempted as usize] > 0.5;
            let (gate_ok, gate_reason, utility) = if breaker_by_refusal || all_required_satisfied || has_human_barrier {
                (false, "terminal_preempts_hover", 0.0)
            } else if !is_exposed {
                (false, "target_occluded", 0.0)
            } else if ctx.frame.has_blocking_modal && !el.in_modal {
                (false, "blocked_by_modal", 0.0)
            } else if prior_hovered {
                (false, "already_hovered", 0.05)
            } else {
                (true, "open", (0.65 + 0.25 * el.goal_match_score).clamp(0.0, 1.0))
            };
            set_slot(&mut f, Slot::PhysicalSoundnessGateOpen, bool_f64(gate_ok));
            set_slot(&mut f, Slot::ActionCausalUtilityPrior, utility);
            if gate_ok {
                any_non_terminal_open = true;
            }
            candidates.push(ActionCandidate {
                op: BrowserOp::MouseHoverAt,
                target_elem_key: el.elem_key.clone(),
                hit_x: el.hit_x,
                hit_y: el.hit_y,
                text_payload: String::new(),
                combo_payload: String::new(),
                scroll_dx: 0.0,
                scroll_dy: 0.0,
                input_mode: String::new(),
                nav_kind: String::new(),
                expected_tag: el.tag.clone(),
                expected_role: el.role.clone(),
                expected_label: el.visible_label.clone(),
                gate_allowed: gate_ok,
                gate_reason: gate_reason.to_string(),
                features: f,
            });
        }

        let mut f = [0.0; BROWSER_FEATURE_DIM];
        populate_elem_slots(&mut f, BrowserOp::MouseClickAt);
        stamp_frame_slots(&mut f, breaker_by_refusal);
        let last_no_effect = f[Slot::TargetLastAttemptNoEffect as usize] > 0.5;
        let prior_clicked = f[Slot::TargetPriorAttempted as usize] > 0.5;

        let (gate_ok, gate_reason, utility) = if breaker_by_refusal || all_required_satisfied || has_human_barrier {
            (false, "terminal_preempts_click", 0.0)
        } else if !is_exposed {
            (false, "target_occluded", 0.0)
        } else if !el.enabled {
            (false, "target_disabled", 0.0)
        } else if el.surface_kind == "payment" && ctx.stop_before_pay {
            (false, "stop_before_pay_barrier", 0.0)
        } else if ctx.frame.has_blocking_modal && !el.in_modal {
            (false, "blocked_by_modal", 0.0)
        } else if modal.reserve_target && target!=Some(&el.elem_key) && !(el.editable && matches_pending_fill) {
            (false, "reserved_modal_target", 0.0)
        } else if container_excluded {
            (false, "container_excluded", 0.0)
        } else if container_unresolved {
            (false, "container_unresolved", 0.0)
        } else if last_no_effect {
            (false, "prior_click_no_effect", 0.0)
        } else if el.surface_kind == "load_more" {
            if pending_extract_needed && scroll_at_bottom && uncollected_exposed_items == 0
                && !ctx.collected_item_keys.is_empty() && !ctx.frame.has_blocking_modal
                && !ctx.frame.unassessed_blocking_gap && !visual_loading_or_mutation {
                (true, "open_load_more", 0.78)
            } else {
                (false, "load_more_not_ready", 0.0)
            }
        } else if el.editable && el.focused && (matches_pending_fill || active_focus_slot_payload.is_some()) {
            (false, "input_already_focused_use_key_type", 0.05)
        } else if el.editable && fill_already_echoed {
            (false, "fill_slot_already_satisfied", 0.05)
        } else if ctx.frame.has_blocking_modal && el.in_modal && el.surface_kind == "dismiss" {
            (true, "open_modal_dismiss", 0.96)
        } else if el.editable && matches_pending_fill && !el.focused {
            if active_focus_slot_payload.is_some() {
                (false, "active_pending_input_awaiting_type", 0.05)
            } else {
                (true, "open_focus_pending_input", 0.91)
            }
        } else if eligible_unbound_input
            && (!active_role_requires_pwd || el.input_type.eq_ignore_ascii_case("password"))
            && !el.focused
            && pending_fill_count > 0
            && !any_exact_pending_fill_exposed
            && !any_reveal_trigger_exposed
            && !prior_clicked
        {
            if active_focus_slot_payload.is_some() {
                (false, "active_pending_input_awaiting_type", 0.05)
            } else {
                (true, "open_ambiguous_slot_input", 0.88)
            }
        } else if commit_deferred {
            (false, "awaiting_commit_prerequisites", 0.02)
        } else if needs_reveal && !prior_clicked && el.reveal_hint {
            (true, "reveal_trigger", el.goal_match_score)
        } else if ctx.lifecycle.as_ref().is_some_and(|lc| {
            lc.cascade_click_missing
                && matches!(
                    crate::browser_tables::decide_state_gate(false, false, true, false),
                    Ok(crate::browser_tables::StateGateDecision::CascadePrerequisite)
                )
        }) && pending_fill_count == 0
            && !prior_clicked
            && (el.reveal_hint || el.aria_expanded == Some(false))
        {
            (true, "open_cascade_prerequisite", 0.90)
        } else if pending_fill_count == 0 && matches_pending_click && container_confirmed && !prior_clicked {
            (true, "open_confirmed_container_click", (0.82 + 0.15 * el.goal_match_score).clamp(0.0, 0.97))
        } else if pending_fill_count == 0 && matches_pending_click && container_unbound && !prior_clicked {
            (true, "open_goal_matched_click", (0.76 + 0.16 * el.goal_match_score).clamp(0.0, 0.94))
        } else if !prior_clicked && !click_already_satisfied && el.goal_match_score > 0.25 && pending_fill_count == 0 {
            (true, "open_exploratory_click", (0.35 + 0.35 * el.goal_match_score).clamp(0.0, 0.70))
        } else {
            (false, "no_causal_goal_alignment", 0.02)
        };

        set_slot(&mut f, Slot::PhysicalSoundnessGateOpen, bool_f64(gate_ok));
        set_slot(&mut f, Slot::ActionCausalUtilityPrior, utility);
        if gate_ok {
            any_non_terminal_open = true;
        }
        candidates.push(ActionCandidate {
            op: BrowserOp::MouseClickAt,
            target_elem_key: el.elem_key.clone(),
            hit_x: el.hit_x,
            hit_y: el.hit_y,
            text_payload: String::new(),
            combo_payload: String::new(),
            scroll_dx: 0.0,
            scroll_dy: 0.0,
            input_mode: String::new(),
            nav_kind: String::new(),
            expected_tag: el.tag.clone(),
            expected_role: el.role.clone(),
            expected_label: el.visible_label.clone(),
            gate_allowed: gate_ok,
            gate_reason: gate_reason.to_string(),
            features: f,
        });
    }

    // 2. Global candidate: EXTRACT_VIEWPORT_BATCH
    {
        let mut f = [0.0; BROWSER_FEATURE_DIM];
        f[BrowserOp::ExtractViewportBatch.index()] = 1.0;
        stamp_frame_slots(&mut f, breaker_by_refusal);
        let filter_prereq_blocked = ctx
            .lifecycle
            .as_ref()
            .is_some_and(|lc| lc.block_extract_until_prereqs);
        let gate_ok = !breaker_by_refusal
            && !all_required_satisfied
            && !has_human_barrier
            && !ctx.frame.has_blocking_modal
            && !filter_prereq_blocked
            && pending_extract_needed
            && uncollected_exposed_items > 0;
        let utility = if gate_ok { 0.95 } else { 0.0 };
        set_slot(&mut f, Slot::PhysicalSoundnessGateOpen, bool_f64(gate_ok));
        set_slot(&mut f, Slot::ActionCausalUtilityPrior, utility);
        if gate_ok {
            any_non_terminal_open = true;
        }
        candidates.push(ActionCandidate {
            op: BrowserOp::ExtractViewportBatch,
            target_elem_key: String::new(),
            hit_x: 0.0,
            hit_y: 0.0,
            text_payload: String::new(),
            combo_payload: String::new(),
            scroll_dx: 0.0,
            scroll_dy: 0.0,
            input_mode: String::new(),
            nav_kind: String::new(),
            expected_tag: String::new(),
            expected_role: String::new(),
            expected_label: String::new(),
            gate_allowed: gate_ok,
            gate_reason: if gate_ok {
                "open_batch_extract".to_string()
            } else if filter_prereq_blocked {
                "awaiting_filter_prerequisites".to_string()
            } else {
                "no_uncollected_exposed_items".to_string()
            },
            features: f,
        });
    }

    // 3. Global candidate: KEY_TYPE_TEXT (hard-gated on active editable focus)
    {
        let mut f = [0.0; BROWSER_FEATURE_DIM];
        f[BrowserOp::KeyTypeText.index()] = 1.0;
        stamp_frame_slots(&mut f, breaker_by_refusal);
        let (focus_elem, payload, input_mode) = active_focus_slot_payload
            .clone()
            .unwrap_or_else(|| (String::new(), String::new(), "append_or_fill"));
        let gate_ok = !breaker_by_refusal
            && !all_required_satisfied
            && !has_human_barrier
            && !ctx.frame.has_blocking_modal
            && ctx.frame.active_editable
            && !payload.is_empty();
        let utility = if gate_ok { 0.94 } else { 0.0 };
        set_slot(&mut f, Slot::PhysicalSoundnessGateOpen, bool_f64(gate_ok));
        set_slot(&mut f, Slot::ActionCausalUtilityPrior, utility);
        if gate_ok {
            any_non_terminal_open = true;
        }
        candidates.push(ActionCandidate {
            op: BrowserOp::KeyTypeText,
            target_elem_key: focus_elem,
            hit_x: 0.0,
            hit_y: 0.0,
            text_payload: payload,
            combo_payload: String::new(),
            scroll_dx: 0.0,
            scroll_dy: 0.0,
            input_mode: input_mode.to_string(),
            nav_kind: String::new(),
            expected_tag: String::new(),
            expected_role: String::new(),
            expected_label: String::new(),
            gate_allowed: gate_ok,
            gate_reason: if gate_ok {
                "open_active_focus_type".to_string()
            } else {
                "active_editable_focus_missing".to_string()
            },
            features: f,
        });
    }

    // 4. Global candidate: KEY_PRESS_COMBO (Escape for dismissless modal, or Enter for focused submit)
    {
        let mut f = [0.0; BROWSER_FEATURE_DIM];
        f[BrowserOp::KeyPressCombo.index()] = 1.0;
        stamp_frame_slots(&mut f, breaker_by_refusal);
        let modal_has_unscrolled_container = local_scrollable
            .as_ref()
            .is_some_and(|(_, _, _, _, _, in_modal)| *in_modal);
        let combo = if ctx.frame.has_blocking_modal
            && !exposed_modal_dismiss
            && !modal.reserve_target
            && !modal_has_unscrolled_container
        {
            "Escape"
        } else if ctx.submit_on_enter && !modal.reserve_target
            && ctx.frame.active_editable
            && pending_fill_count == 0
            && pending_click_count > 0
        {
            "Enter"
        } else {
            ""
        };
        let prior_no_effect = ctx.global_no_effect_ops.contains("KEY_PRESS_COMBO");
        let gate_ok = !breaker_by_refusal
            && !all_required_satisfied
            && !has_human_barrier
            && !combo.is_empty()
            && !prior_no_effect;
        let utility = if gate_ok { 0.84 } else { 0.0 };
        set_slot(&mut f, Slot::PhysicalSoundnessGateOpen, bool_f64(gate_ok));
        set_slot(&mut f, Slot::ActionCausalUtilityPrior, utility);
        if gate_ok {
            any_non_terminal_open = true;
        }
        candidates.push(ActionCandidate {
            op: BrowserOp::KeyPressCombo,
            target_elem_key: String::new(),
            hit_x: 0.0,
            hit_y: 0.0,
            text_payload: String::new(),
            combo_payload: combo.to_string(),
            scroll_dx: 0.0,
            scroll_dy: 0.0,
            input_mode: String::new(),
            nav_kind: String::new(),
            expected_tag: String::new(),
            expected_role: String::new(),
            expected_label: String::new(),
            gate_allowed: gate_ok,
            gate_reason: if gate_ok {
                "open_key_combo".to_string()
            } else {
                "combo_not_applicable".to_string()
            },
            features: f,
        });
    }

    let settle_contract = ctx.lifecycle.as_ref().and_then(|lc| {
        crate::browser_tables::decide_settle_and_authority(
            has_human_barrier,
            lc.armed_edge_waiting && lc.armed_wait_budget_open,
            lc.monotonic_stream_active && !lc.stream_stall_cap_reached,
            false,
        )
        .ok()
    });
    let special_wait_hold = matches!(
        settle_contract,
        Some(
            crate::browser_tables::SettleContract::ArmedEdgeWatch
                | crate::browser_tables::SettleContract::MonotonicStreamWait
        )
    ) && !any_non_terminal_open;

    // 5. Global candidate: WAIT_VISUAL_SETTLE
    {
        let mut f = [0.0; BROWSER_FEATURE_DIM];
        f[BrowserOp::WaitVisualSettle.index()] = 1.0;
        stamp_frame_slots(&mut f, breaker_by_refusal);
        let (gate_ok, wait_reason, utility) = if breaker_by_refusal
            || all_required_satisfied
            || has_human_barrier
        {
            (false, "visual_already_settled_or_capped", 0.0)
        } else if special_wait_hold {
            match settle_contract {
                Some(crate::browser_tables::SettleContract::ArmedEdgeWatch) => {
                    set_slot(&mut f, Slot::ConsecutiveWaitCapReached, 0.0);
                    (true, "open_armed_edge_watch", 0.91)
                }
                Some(crate::browser_tables::SettleContract::MonotonicStreamWait) => {
                    set_slot(&mut f, Slot::ConsecutiveWaitCapReached, 0.0);
                    (true, "open_monotonic_stream_wait", 0.91)
                }
                _ => (false, "visual_already_settled_or_capped", 0.0),
            }
        } else if (visual_loading_or_mutation || armed) && !wait_cap_reached {
            (true, "open_visual_settle", 0.88)
        } else {
            (false, "visual_already_settled_or_capped", 0.0)
        };
        set_slot(&mut f, Slot::PhysicalSoundnessGateOpen, bool_f64(gate_ok));
        set_slot(&mut f, Slot::ActionCausalUtilityPrior, utility);
        if gate_ok {
            any_non_terminal_open = true;
        }
        candidates.push(ActionCandidate {
            op: BrowserOp::WaitVisualSettle,
            target_elem_key: String::new(),
            hit_x: 0.0,
            hit_y: 0.0,
            text_payload: String::new(),
            combo_payload: String::new(),
            scroll_dx: 0.0,
            scroll_dy: 0.0,
            input_mode: String::new(),
            nav_kind: String::new(),
            expected_tag: String::new(),
            expected_role: String::new(),
            expected_label: String::new(),
            gate_allowed: gate_ok,
            gate_reason: wait_reason.to_string(),
            features: f,
        });
    }

    // 6. Global candidate: WHEEL_SCROLL (2D / local container or page wheel scroll when target/items remain off-screen)
    {
        let mut f = [0.0; BROWSER_FEATURE_DIM];
        f[BrowserOp::WheelScroll.index()] = 1.0;
        stamp_frame_slots(&mut f, breaker_by_refusal);
        let base_scroll_ready = !breaker_by_refusal
            && !all_required_satisfied
            && !has_human_barrier
            && !visual_loading_or_mutation
            && !special_wait_hold
            && (uncollected_exposed_items == 0
                || ctx.lifecycle.as_ref().is_some_and(|lc| lc.block_extract_until_prereqs));
        let page_scroll_ok = base_scroll_ready
            && !ctx.frame.has_blocking_modal
            && !scroll_at_bottom
            && scroll_remaining_down > 0.005;
        let container_choice = if !page_scroll_ok && base_scroll_ready {
            local_scrollable.clone().filter(|(_, _, _, _, _, in_modal)| !ctx.frame.has_blocking_modal || *in_modal)
        } else {
            None
        };
        let gate_ok = page_scroll_ok || container_choice.is_some();
        let step_dy = (vh * 0.72).clamp(240.0, 680.0);
        let (scroll_elem, hit_x, hit_y, scroll_dx, scroll_dy, reason) = if let Some((ek, hx, hy, sdx, sdy, _)) = container_choice {
            (ek, hx, hy, sdx, sdy, "open_container_wheel_scroll")
        } else {
            (
                String::new(),
                (vw * 0.5).round(),
                (vh * 0.5).round(),
                0.0,
                step_dy,
                if gate_ok { "open_wheel_scroll_down" } else { "scroll_at_bottom_or_preempted" },
            )
        };
        let utility = if gate_ok {
            if any_non_terminal_open {
                0.52
            } else {
                0.86
            }
        } else {
            0.0
        };
        set_slot(&mut f, Slot::PhysicalSoundnessGateOpen, bool_f64(gate_ok));
        set_slot(&mut f, Slot::ActionCausalUtilityPrior, utility);
        if gate_ok {
            any_non_terminal_open = true;
        }
        candidates.push(ActionCandidate {
            op: BrowserOp::WheelScroll,
            target_elem_key: scroll_elem,
            hit_x,
            hit_y,
            text_payload: String::new(),
            combo_payload: String::new(),
            scroll_dx,
            scroll_dy,
            input_mode: String::new(),
            nav_kind: String::new(),
            expected_tag: String::new(),
            expected_role: String::new(),
            expected_label: String::new(),
            gate_allowed: gate_ok,
            gate_reason: reason.to_string(),
            features: f,
        });
    }

    // 7. Navigation only after all useful actions on this viewport are exhausted.
    {
        let mut f = [0.0; BROWSER_FEATURE_DIM];
        f[BrowserOp::BrowserNavOp.index()] = 1.0;
        stamp_frame_slots(&mut f, breaker_by_refusal);
        let prior_nav_no_effect = ctx.global_no_effect_ops.contains("BROWSER_NAV_OP");
        let mut links = ctx.elements.iter().filter(|el| el.surface_kind == "next_page"
            && el.exposure_state == "exposed" && el.enabled && el.tag == "a");
        let next = links.next().filter(|_| links.next().is_none() && pending_extract_needed
            && scroll_at_bottom && uncollected_exposed_items == 0
            && !ctx.frame.has_blocking_modal && !ctx.frame.unassessed_blocking_gap
            && !visual_loading_or_mutation);
        let stack_decision = crate::browser_tables::decide_context_stack(
            ctx.frame.stack_depth > 1,
            ctx.frame.has_blocking_modal,
            any_non_terminal_open,
            ctx.frame.stack_depth > 1 && !prior_nav_no_effect,
        );
        let stack_pop_ready =
            matches!(stack_decision, Ok(crate::browser_tables::ContextStackDecision::PopChildWindow));
        let base_nav_ready = !breaker_by_refusal
            && !all_required_satisfied
            && !has_human_barrier
            && !any_non_terminal_open
            && !prior_nav_no_effect;
        let (gate_ok, nav_kind, gate_reason, utility) = if base_nav_ready && next.is_some() {
            (true, "next", "open_nav_next", 0.78)
        } else if base_nav_ready && stack_pop_ready {
            (true, "close_child_and_pop", "open_stack_pop_child_window", 0.86)
        } else if base_nav_ready && ctx.allow_nav_back {
            (true, "back", "open_nav_back", 0.78)
        } else {
            (false, if stack_pop_ready { "close_child_and_pop" } else { "back" }, "nav_op_disabled_or_unneeded", 0.0)
        };
        set_slot(&mut f, Slot::PhysicalSoundnessGateOpen, bool_f64(gate_ok));
        set_slot(&mut f, Slot::ActionCausalUtilityPrior, utility);
        if gate_ok {
            any_non_terminal_open = true;
        }
        candidates.push(ActionCandidate {
            op: BrowserOp::BrowserNavOp,
            target_elem_key: next.map(|el| el.elem_key.clone()).unwrap_or_default(),
            hit_x: 0.0,
            hit_y: 0.0,
            text_payload: String::new(),
            combo_payload: String::new(),
            scroll_dx: 0.0,
            scroll_dy: 0.0,
            input_mode: String::new(),
            nav_kind: nav_kind.to_string(),
            expected_tag: String::new(),
            expected_role: String::new(),
            expected_label: String::new(),
            gate_allowed: gate_ok,
            gate_reason: gate_reason.to_string(),
            features: f,
        });
    }

    // 8. Global candidate: OBSERVE_VIEWPORT (only open if wait cap reached while inflight mutations persist)
    {
        let mut f = [0.0; BROWSER_FEATURE_DIM];
        f[BrowserOp::ObserveViewport.index()] = 1.0;
        stamp_frame_slots(&mut f, breaker_by_refusal);
        let gate_ok = !breaker_by_refusal
            && !all_required_satisfied
            && !has_human_barrier
            && !any_non_terminal_open
            && visual_loading_or_mutation
            && wait_cap_reached
            && !ctx.global_no_effect_ops.contains("OBSERVE_VIEWPORT");
        let utility = if gate_ok { 0.70 } else { 0.0 };
        set_slot(&mut f, Slot::PhysicalSoundnessGateOpen, bool_f64(gate_ok));
        set_slot(&mut f, Slot::ActionCausalUtilityPrior, utility);
        if gate_ok {
            any_non_terminal_open = true;
        }
        candidates.push(ActionCandidate {
            op: BrowserOp::ObserveViewport,
            target_elem_key: String::new(),
            hit_x: 0.0,
            hit_y: 0.0,
            text_payload: String::new(),
            combo_payload: String::new(),
            scroll_dx: 0.0,
            scroll_dy: 0.0,
            input_mode: String::new(),
            nav_kind: String::new(),
            expected_tag: String::new(),
            expected_role: String::new(),
            expected_label: String::new(),
            gate_allowed: gate_ok,
            gate_reason: if gate_ok {
                "open_reobserve_after_wait_cap".to_string()
            } else {
                "already_observed_current_frame".to_string()
            },
            features: f,
        });
    }

    let mut cruise_exhausted_unachievable = false;
    let mut cruise_complete_ready = false;
    if let Some(ref cr) = ctx.cruise {
        if !breaker_by_refusal && !has_human_barrier {
            use crate::browser_tables::FeedCruiseDecision;
            let elem_by_key: HashMap<&str, &ElementSnapshot> =
                ctx.elements.iter().map(|e| (e.elem_key.as_str(), e)).collect();
            let click_usable = |el: &ElementSnapshot| -> bool {
                el.exposure_state == "exposed"
                    && el.enabled
                    && (!ctx.frame.has_blocking_modal || el.in_modal)
                    && !ctx
                        .history_by_elem
                        .get(&el.elem_key)
                        .is_some_and(|h| h.last_op_no_effect.contains("MOUSE_CLICK_AT"))
            };
            let has_detail_advance_click = cruise_in_detail
                && cr.active_post_slides < cr.max_slides
                && cr.last_carousel_click_slides != Some(cr.active_post_slides)
                && ctx
                    .elements
                    .iter()
                    .any(|el| click_usable(el) && el.target_slot_name == "carousel_next");
            let is_drillable_card = |el: &ElementSnapshot| -> bool {
                !cruise_in_detail
                    && pending_drill_count > 0
                    && click_usable(el)
                    && el.target_slot_name.starts_with("drill:card:")
                    && el.container_match_state != "excluded"
                    && !cr.drilled_card_keys.contains(&el.target_slot_name["drill:".len()..])
            };
            let has_drillable_feed_card = ctx.elements.iter().any(&is_drillable_card);
            let detail_page_scroll_ok = cruise_in_detail
                && !ctx.frame.has_blocking_modal
                && !scroll_at_bottom
                && scroll_remaining_down > 0.005
                && cr.active_post_comments < cr.comments_top
                && cr.detail_scroll_count < crate::browser_tables::MAX_FEED_DETAIL_SCROLLS;
            let root_page_scroll_ok = !cruise_in_detail
                && !ctx.frame.has_blocking_modal
                && !scroll_at_bottom
                && scroll_remaining_down > 0.005;
            let has_layer_scroll_remaining = if cruise_in_detail {
                local_scrollable.is_some() || detail_page_scroll_ok
            } else {
                root_page_scroll_ok || local_scrollable.is_some()
            };
            let phase = crate::browser_tables::decide_feed_cruise_phase(
                cruise_in_detail,
                uncollected_exposed_items > 0,
                has_detail_advance_click,
                has_drillable_feed_card,
                has_layer_scroll_remaining,
                all_required_satisfied,
            )
            .unwrap_or(FeedCruiseDecision::ExhaustedFeedUnachievable);

            let settle_first =
                visual_loading_or_mutation && !wait_cap_reached && uncollected_exposed_items == 0;
            any_non_terminal_open = false;
            let step_dy = (vh * 0.72).clamp(240.0, 680.0);

            for c in &mut candidates {
                let mut open = false;
                let mut utility = 0.0;
                let mut reason: Option<&'static str> = None;

                if settle_first {
                    if c.op == BrowserOp::WaitVisualSettle {
                        open = true;
                        utility = 0.90;
                        reason = Some("open_visual_settle");
                    }
                } else {
                    match phase {
                        FeedCruiseDecision::ExtractLayerItems => {
                            if c.op == BrowserOp::ExtractViewportBatch {
                                open = true;
                                utility = 0.95;
                                reason = Some("open_batch_extract");
                            }
                        }
                        FeedCruiseDecision::AdvanceDetailCarouselClick => {
                            if c.op == BrowserOp::MouseClickAt {
                                if let Some(el) = elem_by_key.get(c.target_elem_key.as_str()) {
                                    if click_usable(el) && el.target_slot_name == "carousel_next" {
                                        open = true;
                                        utility = 0.94;
                                        reason = Some("open_detail_carousel_next");
                                        set_slot(&mut c.features, Slot::TargetPriorAttempted, 0.0);
                                        set_slot(&mut c.features, Slot::TargetMatchesPendingClickCond, 1.0);
                                    }
                                }
                            }
                        }
                        FeedCruiseDecision::DrillIntoFeedCard => {
                            if c.op == BrowserOp::MouseClickAt {
                                if let Some(el) = elem_by_key.get(c.target_elem_key.as_str()) {
                                    if is_drillable_card(el) {
                                        open = true;
                                        utility = (0.82 + 0.15 * el.goal_match_score).clamp(0.82, 0.97);
                                        reason = Some("open_feed_card_drill");
                                        set_slot(&mut c.features, Slot::TargetMatchesPendingClickCond, 1.0);
                                        set_slot(&mut c.features, Slot::ContainerConfirmed, 1.0);
                                        set_slot(&mut c.features, Slot::ContainerUnbound, 0.0);
                                    }
                                }
                            }
                        }
                        FeedCruiseDecision::ScrollActiveLayer => {
                            if c.op == BrowserOp::WheelScroll {
                                open = true;
                                utility = 0.88;
                                if let Some((ref ek, hx, hy, sdx, sdy, _)) = local_scrollable {
                                    c.target_elem_key = ek.clone();
                                    c.hit_x = hx;
                                    c.hit_y = hy;
                                    c.scroll_dx = sdx;
                                    c.scroll_dy = sdy;
                                    reason = Some("open_container_wheel_scroll");
                                } else {
                                    c.target_elem_key.clear();
                                    c.hit_x = (vw * 0.5).round();
                                    c.hit_y = (vh * 0.5).round();
                                    c.scroll_dx = 0.0;
                                    c.scroll_dy = step_dy;
                                    reason = Some("open_wheel_scroll_down");
                                }
                            }
                        }
                        FeedCruiseDecision::PopDetailToFeedAnchor => {
                            if ctx.frame.has_blocking_modal && exposed_modal_dismiss {
                                if c.op == BrowserOp::MouseClickAt {
                                    if let Some(el) = elem_by_key.get(c.target_elem_key.as_str()) {
                                        if click_usable(el) && el.in_modal && el.surface_kind == "dismiss" {
                                            open = true;
                                            utility = 0.96;
                                            reason = Some("open_modal_dismiss");
                                        }
                                    }
                                }
                            } else if ctx.frame.has_blocking_modal {
                                if c.op == BrowserOp::KeyPressCombo
                                    && !ctx.global_no_effect_ops.contains("KEY_PRESS_COMBO")
                                {
                                    c.combo_payload = "Escape".to_string();
                                    open = true;
                                    utility = 0.94;
                                    reason = Some("open_key_combo");
                                }
                            } else if ctx.frame.stack_depth > 1 {
                                if c.op == BrowserOp::BrowserNavOp
                                    && !ctx.global_no_effect_ops.contains("BROWSER_NAV_OP")
                                {
                                    c.nav_kind = "close_child_and_pop".to_string();
                                    c.target_elem_key.clear();
                                    open = true;
                                    utility = 0.94;
                                    reason = Some("open_stack_pop_child_window");
                                }
                            } else if cr.in_same_tab_detail && ctx.allow_nav_back {
                                if c.op == BrowserOp::BrowserNavOp
                                    && !ctx.global_no_effect_ops.contains("BROWSER_NAV_OP")
                                {
                                    c.nav_kind = "back".to_string();
                                    c.target_elem_key.clear();
                                    open = true;
                                    utility = 0.92;
                                    reason = Some("open_nav_back");
                                }
                            }
                        }
                        FeedCruiseDecision::CompleteFeedCruise => {
                            cruise_complete_ready = true;
                        }
                        FeedCruiseDecision::ExhaustedFeedUnachievable => {
                            cruise_exhausted_unachievable = true;
                        }
                    }
                }

                c.gate_allowed = open;
                if let Some(r) = reason {
                    c.gate_reason = r.to_string();
                } else if !open && c.gate_reason.starts_with("open") {
                    c.gate_reason = "preempted_by_feed_cruise_phase".to_string();
                }
                set_slot(&mut c.features, Slot::PhysicalSoundnessGateOpen, bool_f64(open));
                set_slot(&mut c.features, Slot::ActionCausalUtilityPrior, utility);
                if open {
                    any_non_terminal_open = true;
                }
            }
        }
    }

    // 9. Terminal candidate: STOP_ACHIEVED
    let achieved_ok = if ctx.cruise.is_some() {
        cruise_complete_ready
            && !has_human_barrier
            && !ctx.frame.unassessed_blocking_gap
    } else {
        all_required_satisfied
            && !has_human_barrier
            && !ctx.frame.unassessed_blocking_gap
            && !modal.blocks_completion
    };
    {
        let mut f = [0.0; BROWSER_FEATURE_DIM];
        f[BrowserOp::StopAchieved.index()] = 1.0;
        stamp_frame_slots(&mut f, breaker_by_refusal);
        let utility = if achieved_ok { 0.99 } else { 0.0 };
        set_slot(&mut f, Slot::PhysicalSoundnessGateOpen, bool_f64(achieved_ok));
        set_slot(&mut f, Slot::ActionCausalUtilityPrior, utility);
        candidates.push(ActionCandidate {
            op: BrowserOp::StopAchieved,
            target_elem_key: String::new(),
            hit_x: 0.0,
            hit_y: 0.0,
            text_payload: String::new(),
            combo_payload: String::new(),
            scroll_dx: 0.0,
            scroll_dy: 0.0,
            input_mode: String::new(),
            nav_kind: String::new(),
            expected_tag: String::new(),
            expected_role: String::new(),
            expected_label: String::new(),
            gate_allowed: achieved_ok,
            gate_reason: if achieved_ok {
                "all_required_conditions_satisfied".to_string()
            } else {
                "required_ledger_conditions_pending".to_string()
            },
            features: f,
        });
    }

    // 10. Terminal candidate: PAUSE_NEEDS_HUMAN
    let pause_ok = has_human_barrier;
    {
        let mut f = [0.0; BROWSER_FEATURE_DIM];
        f[BrowserOp::PauseNeedsHuman.index()] = 1.0;
        stamp_frame_slots(&mut f, breaker_by_refusal);
        let utility = if pause_ok { 0.98 } else { 0.0 };
        set_slot(&mut f, Slot::PhysicalSoundnessGateOpen, bool_f64(pause_ok));
        set_slot(&mut f, Slot::ActionCausalUtilityPrior, utility);
        candidates.push(ActionCandidate {
            op: BrowserOp::PauseNeedsHuman,
            target_elem_key: String::new(),
            hit_x: 0.0,
            hit_y: 0.0,
            text_payload: String::new(),
            combo_payload: String::new(),
            scroll_dx: 0.0,
            scroll_dy: 0.0,
            input_mode: String::new(),
            nav_kind: String::new(),
            expected_tag: String::new(),
            expected_role: String::new(),
            expected_label: String::new(),
            gate_allowed: pause_ok,
            gate_reason: if pause_ok {
                "human_barrier_detected".to_string()
            } else {
                "no_human_barrier".to_string()
            },
            features: f,
        });
    }

    // 11. Terminal candidate: STOP_UNACHIEVABLE
    let effective_breaker =
        !achieved_ok && !pause_ok && (breaker_by_refusal || !any_non_terminal_open);
    if effective_breaker && !breaker_by_refusal {
        for cand in &mut candidates {
            set_slot(&mut cand.features, Slot::CircuitBreakerTriggered, 1.0);
        }
    }
    {
        let mut f = [0.0; BROWSER_FEATURE_DIM];
        f[BrowserOp::StopUnachievable.index()] = 1.0;
        stamp_frame_slots(&mut f, effective_breaker);
        let utility = if effective_breaker { 0.97 } else { 0.0 };
        set_slot(
            &mut f,
            Slot::PhysicalSoundnessGateOpen,
            bool_f64(effective_breaker),
        );
        set_slot(&mut f, Slot::ActionCausalUtilityPrior, utility);
        candidates.push(ActionCandidate {
            op: BrowserOp::StopUnachievable,
            target_elem_key: String::new(),
            hit_x: 0.0,
            hit_y: 0.0,
            text_payload: String::new(),
            combo_payload: String::new(),
            scroll_dx: 0.0,
            scroll_dy: 0.0,
            input_mode: String::new(),
            nav_kind: String::new(),
            expected_tag: String::new(),
            expected_role: String::new(),
            expected_label: String::new(),
            gate_allowed: effective_breaker,
            gate_reason: if breaker_by_refusal {
                "circuit_breaker_or_budget_exhausted".to_string()
            } else if cruise_exhausted_unachievable {
                "FEED_EXHAUSTED_QUOTA_UNMET".to_string()
            } else if effective_breaker
                && ctx
                    .lifecycle
                    .as_ref()
                    .is_some_and(|lc| lc.monotonic_stream_active && lc.stream_stall_cap_reached)
            {
                "STREAM_STALLED".to_string()
            } else if effective_breaker
                && ctx
                    .lifecycle
                    .as_ref()
                    .is_some_and(|lc| lc.armed_edge_waiting && !lc.armed_wait_budget_open)
            {
                "ARMED_EDGE_TIMEOUT".to_string()
            } else if effective_breaker && validation_blocked {
                "INLINE_VALIDATION_ERRORS_PRESENT".to_string()
            } else if effective_breaker {
                "no_sound_action_remaining".to_string()
            } else {
                "sound_actions_still_open".to_string()
            },
            features: f,
        });
    }

    candidates
}

#[derive(Clone, Debug)]
pub struct LabeledGroupForAudit {
    pub decision_id: i64,
    pub source_family: String,
    pub split_bucket: String,
    pub is_anchor: bool,
    pub gold_idx: usize,
    pub eligible: bool,
    pub legal: Vec<bool>,
    pub ops: Vec<String>,
    pub candidates: Vec<[f64; BROWSER_FEATURE_DIM]>,
}

#[derive(Clone, Debug)]
pub struct FeatureCollisionRecord {
    pub feature_hash: String,
    pub decision_id_a: i64,
    pub decision_id_b: i64,
    pub op_a: String,
    pub op_b: String,
    pub detail: String,
}

/// Checks two levels of feature collision across all labeled groups:
/// 1. Intra-group collision: the gold candidate shares an identical quantized 64-dim vector
///    with a non-gold candidate inside the same decision step.
/// 2. Cross-group collision: two decision groups share an identical multiset of quantized
///    candidate vectors, or an identical gold vector paired against an identical competing vector
///    where group A labels vector X > vector Y while group B labels vector Y > vector X.
pub fn detect_feature_collisions(groups: &[LabeledGroupForAudit]) -> Vec<FeatureCollisionRecord> {
    let mut conflicts = Vec::new();
    // Map canonical candidate-set signature -> (decision_id, gold_vector_hash, gold_op)
    let mut group_sig_map: HashMap<String, (i64, String, String)> = HashMap::new();
    // Map ordered pair (hash_lo, hash_hi) -> (decision_id, winner_hash, winner_op)
    let mut pairwise_pref: HashMap<(String, String), (i64, String, String)> = HashMap::new();

    for g in groups {
        if g.gold_idx >= g.candidates.len() || g.candidates.len() != g.ops.len() {
            continue;
        }
        let hashes: Vec<String> = g.candidates.iter().map(quantize_feature_hash).collect();
        let gold_hash = hashes[g.gold_idx].clone();
        let gold_op = g.ops[g.gold_idx].clone();

        for (idx, h) in hashes.iter().enumerate() {
            if idx != g.gold_idx && *h == gold_hash {
                conflicts.push(FeatureCollisionRecord {
                    feature_hash: gold_hash.clone(),
                    decision_id_a: g.decision_id,
                    decision_id_b: g.decision_id,
                    op_a: gold_op.clone(),
                    op_b: g.ops[idx].clone(),
                    detail: format!(
                        "intra_group_collision: gold candidate #{} ({}) collides with non-gold #{} ({})",
                        g.gold_idx, gold_op, idx, g.ops[idx]
                    ),
                });
            }
        }

        for (idx, h) in hashes.iter().enumerate() {
            if idx == g.gold_idx || *h == gold_hash {
                continue;
            }
            let key = if gold_hash < *h {
                (gold_hash.clone(), h.clone())
            } else {
                (h.clone(), gold_hash.clone())
            };
            if let Some((prev_id, prev_winner_hash, prev_winner_op)) = pairwise_pref.get(&key) {
                if *prev_winner_hash != gold_hash {
                    conflicts.push(FeatureCollisionRecord {
                        feature_hash: sha256_hex(
                            format!("{}:{}", key.0, key.1).as_bytes(),
                        ),
                        decision_id_a: *prev_id,
                        decision_id_b: g.decision_id,
                        op_a: prev_winner_op.clone(),
                        op_b: gold_op.clone(),
                        detail: format!(
                            "pairwise_preference_inversion between decision {} ({}) and decision {} ({})",
                            prev_id, prev_winner_op, g.decision_id, gold_op
                        ),
                    });
                }
            } else {
                pairwise_pref.insert(key, (g.decision_id, gold_hash.clone(), gold_op.clone()));
            }
        }

        let mut sorted_hashes = hashes.clone();
        sorted_hashes.sort();
        let group_sig = sha256_hex(sorted_hashes.join("|").as_bytes());
        if let Some((prev_id, prev_gold_hash, prev_gold_op)) = group_sig_map.get(&group_sig) {
            if *prev_gold_hash != gold_hash {
                conflicts.push(FeatureCollisionRecord {
                    feature_hash: group_sig,
                    decision_id_a: *prev_id,
                    decision_id_b: g.decision_id,
                    op_a: prev_gold_op.clone(),
                    op_b: gold_op.clone(),
                    detail: format!(
                        "identical_candidate_set_conflicting_gold between decision {} ({}) and decision {} ({})",
                        prev_id, prev_gold_op, g.decision_id, gold_op
                    ),
                });
            }
        } else {
            group_sig_map.insert(group_sig, (g.decision_id, gold_hash, gold_op));
        }
    }

    conflicts
}
