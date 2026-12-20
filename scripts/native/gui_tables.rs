//! Single authoritative table-driven policy module for Computer Use (`nn-gui`).
//!
//! Consolidates all active runtime rules from `playground/computer-use/tables/`:
//! - `nn_gui_service_table.json`
//! - `nn_gui_ops_table.json`
//! - `nn_hier_policy_table.json`
//! - `nn_hier_policy_v4_table.json`
//! - `nn_item2_policy_table.json`
//! - `nn_layout_table.json`
//! - `nn_extract_table.json`
//! - `nn_slider_policy_v1_table.json`
//! - `nn_relay_table.json`
//!
//! Every discrete evaluator delegates directly to `appsdk_table_engine`
//! (`decide`, `eval_deny_guards`, `find_rule`, `DenyGuard`, `Mode`) with zero
//! hand-written policy `if/match` chains and zero post-engine adjudication.

use appsdk_table_engine::{decide, eval_deny_guards, find_rule, DenyGuard, Mode};

// =====================================================================
// Shared Row Types for `@table:*` Extraction & Table-Engine Evaluation
// =====================================================================

#[allow(dead_code)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ObjectRow {
    pub object: &'static str,
    pub idfield: &'static str,
    pub authoritystore: &'static str,
    pub derivedviews: &'static str,
    pub owner: &'static str,
    pub stateful: &'static str,
}

#[allow(dead_code)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RelationRow {
    pub from: &'static str,
    pub relation: &'static str,
    pub to: &'static str,
    pub cardinality: &'static str,
    pub direction: &'static str,
    pub cascade: &'static str,
}

#[allow(dead_code)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct TransitionRow {
    pub from: &'static str,
    pub op: &'static str,
    pub guard: &'static str,
    pub to: &'static str,
    pub emit: &'static str,
}

#[allow(dead_code)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PermissionRow {
    pub actor: &'static str,
    pub channel: &'static str,
    pub target: &'static str,
    pub effect: &'static str,
    pub guard: &'static str,
}

#[allow(dead_code)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct DecisionRow {
    pub state: &'static str,
    pub fact: &'static str,
    pub op: &'static str,
    pub escalation: &'static str,
}

#[allow(dead_code)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ProtocolRow {
    pub wire: &'static str,
    pub canonical: &'static str,
    pub op: &'static str,
}

// =====================================================================
// 1. `@table:objects` & `@table:relations` (Ontology)
// =====================================================================

// @table:objects module=nn-gui
pub const GUI_OBJECTS: &[ObjectRow] = &[
    ObjectRow {
        object: "GuiFrame",
        idfield: "frame_seq",
        authoritystore: "capture:frame_buffer",
        derivedviews: "layout_regions;ocr_lines;pixel_diff",
        owner: "nn-gui",
        stateful: "no",
    },
    ObjectRow {
        object: "GuiWindow",
        idfield: "window_id",
        authoritystore: "layout:detected_windows",
        derivedviews: "z_order;modal_overlay;regions",
        owner: "nn-gui",
        stateful: "no",
    },
    ObjectRow {
        object: "GuiControl",
        idfield: "control_id",
        authoritystore: "perceive:controls",
        derivedviews: "feature_vector_64;widget_state",
        owner: "nn-gui",
        stateful: "no",
    },
    ObjectRow {
        object: "GuiSlider",
        idfield: "slider_id",
        authoritystore: "perceive:sliders",
        derivedviews: "track_geometry;thumb_ratios",
        owner: "nn-gui",
        stateful: "no",
    },
    ObjectRow {
        object: "GuiCopyIcon",
        idfield: "icon_id",
        authoritystore: "perceive:copy_icons",
        derivedviews: "copy_state_class",
        owner: "nn-gui",
        stateful: "no",
    },
    ObjectRow {
        object: "GuiActionPlan",
        idfield: "plan_id",
        authoritystore: "plan:emitted_primitives",
        derivedviews: "action_json_receipt",
        owner: "nn-gui",
        stateful: "no",
    },
    ObjectRow {
        object: "WechatSession",
        idfield: "chat_title+frame_seq",
        authoritystore: "wechat:session_snapshot",
        derivedviews: "writable_status;mention_summary;cursor",
        owner: "nn-gui",
        stateful: "yes",
    },
];
// @endtable

// @table:relations module=nn-gui
pub const GUI_RELATIONS: &[RelationRow] = &[
    RelationRow {
        from: "GuiFrame",
        relation: "contains",
        to: "GuiWindow",
        cardinality: "1:N",
        direction: "directed",
        cascade: "cascade_delete",
    },
    RelationRow {
        from: "GuiWindow",
        relation: "exposes",
        to: "GuiControl",
        cardinality: "1:N",
        direction: "directed",
        cascade: "cascade_delete",
    },
    RelationRow {
        from: "GuiWindow",
        relation: "exposes",
        to: "GuiSlider",
        cardinality: "1:N",
        direction: "directed",
        cascade: "cascade_delete",
    },
    RelationRow {
        from: "GuiWindow",
        relation: "exposes",
        to: "GuiCopyIcon",
        cardinality: "1:N",
        direction: "directed",
        cascade: "cascade_delete",
    },
    RelationRow {
        from: "GuiWindow",
        relation: "binds",
        to: "WechatSession",
        cardinality: "1:0..1",
        direction: "directed",
        cascade: "restrict",
    },
    RelationRow {
        from: "GuiControl",
        relation: "produces",
        to: "GuiActionPlan",
        cardinality: "N:1",
        direction: "forward",
        cascade: "none",
    },
    RelationRow {
        from: "GuiSlider",
        relation: "produces",
        to: "GuiActionPlan",
        cardinality: "1:0..N",
        direction: "forward",
        cascade: "none",
    },
    RelationRow {
        from: "GuiCopyIcon",
        relation: "triggers",
        to: "GuiActionPlan",
        cardinality: "1:0..1",
        direction: "forward",
        cascade: "none",
    },
    RelationRow {
        from: "WechatSession",
        relation: "guards",
        to: "GuiActionPlan",
        cardinality: "1:N",
        direction: "forward",
        cascade: "restrict",
    },
];
// @endtable

// =====================================================================
// 2. `@table:transitions` (WechatLoginFsm & RelayFsm)
// =====================================================================

// @table:transitions object=WechatLoginFsm module=nn-gui initial=LoggedOut terminal=Ready
pub const WECHAT_LOGIN_TRANSITIONS: &[TransitionRow] = &[
    TransitionRow {
        from: "LoggedOut",
        op: "OBSERVE_NOT_FRONT",
        guard: "target_app_not_front",
        to: "NotFront",
        emit: "NOT_FRONT",
    },
    TransitionRow {
        from: "NotFront",
        op: "BRING_TO_FRONT",
        guard: "bring_to_front_requested",
        to: "LoggedOut",
        emit: "BRING_TO_FRONT",
    },
    TransitionRow {
        from: "LoggedOut",
        op: "OBSERVE_CLICK_LOGIN",
        guard: "login_button_visible_without_sole_qr",
        to: "ClickLoginRequired",
        emit: "CLICK_LOGIN_REQUIRED",
    },
    TransitionRow {
        from: "ClickLoginRequired",
        op: "CLICK_LOGIN",
        guard: "click_login_enabled",
        to: "WaitingPhoneConfirm",
        emit: "CLICK_LOGIN_DISPATCHED",
    },
    TransitionRow {
        from: "ClickLoginRequired",
        op: "PAUSE_CLICK_LOGIN",
        guard: "click_login_disabled",
        to: "LoggedOut",
        emit: "CLICK_LOGIN_REQUIRED",
    },
    TransitionRow {
        from: "LoggedOut",
        op: "OBSERVE_WAITING_PHONE",
        guard: "phone_confirm_cue_present",
        to: "WaitingPhoneConfirm",
        emit: "WAITING_PHONE_CONFIRM",
    },
    TransitionRow {
        from: "WaitingPhoneConfirm",
        op: "REOBSERVE_AFTER_PHONE",
        guard: "human_phone_confirm_pending",
        to: "LoggedOut",
        emit: "WAITING_PHONE_CONFIRM",
    },
    TransitionRow {
        from: "WaitingPhoneConfirm",
        op: "OBSERVE_MAIN_READY",
        guard: "main_ui_verified",
        to: "Ready",
        emit: "MAIN_READY",
    },
    TransitionRow {
        from: "LoggedOut",
        op: "OBSERVE_QR_LOGIN",
        guard: "qr_login_cue_present",
        to: "QrLoginRequired",
        emit: "QR_LOGIN_REQUIRED",
    },
    TransitionRow {
        from: "QrLoginRequired",
        op: "REOBSERVE_AFTER_QR",
        guard: "human_qr_scan_pending",
        to: "LoggedOut",
        emit: "QR_LOGIN_REQUIRED",
    },
    TransitionRow {
        from: "LoggedOut",
        op: "OBSERVE_DIALOG_BLOCKED",
        guard: "blocking_dialog_visible",
        to: "DialogBlocked",
        emit: "DIALOG_BLOCKED",
    },
    TransitionRow {
        from: "DialogBlocked",
        op: "REOBSERVE_AFTER_DIALOG",
        guard: "human_dialog_dismissed",
        to: "LoggedOut",
        emit: "DIALOG_BLOCKED",
    },
    TransitionRow {
        from: "LoggedOut",
        op: "OBSERVE_MAIN_READY",
        guard: "main_ready_chat_open_or_no_chat",
        to: "Ready",
        emit: "MAIN_READY",
    },
];
// @endtable

// @table:transitions object=RelayFsm module=nn-gui initial=Idle terminal=Sent
pub const RELAY_TRANSITIONS: &[TransitionRow] = &[
    TransitionRow {
        from: "Idle",
        op: "CLICK_COPY_ICON",
        guard: "copy_icon_idle_located",
        to: "CopyClicked",
        emit: "COPY_ICON_CLICKED",
    },
    TransitionRow {
        from: "CopyClicked",
        op: "VERIFY_COPY_SUCCESS",
        guard: "visual_checkmark_or_clipboard_nonempty",
        to: "CopyVerified",
        emit: "COPY_VERIFIED",
    },
    TransitionRow {
        from: "CopyClicked",
        op: "ABORT_COPY_TIMEOUT",
        guard: "poll_retries_exhausted",
        to: "Idle",
        emit: "EMPTY_COPIED_TEXT",
    },
    TransitionRow {
        from: "CopyVerified",
        op: "COMPOSE_PAYLOAD",
        guard: "target_allowlisted_and_input_located",
        to: "Composed",
        emit: "RELAY_COMPOSED",
    },
    TransitionRow {
        from: "CopyVerified",
        op: "ABORT_TARGET_BLOCKED",
        guard: "target_readonly_or_missing_input",
        to: "Idle",
        emit: "BLOCKED_READ_ONLY_CHAT",
    },
    TransitionRow {
        from: "Composed",
        op: "CLICK_SEND_BUTTON",
        guard: "send_button_enabled_and_allowlisted",
        to: "Sent",
        emit: "RELAY_SENT",
    },
    TransitionRow {
        from: "Composed",
        op: "ABORT_SEND_MISSING",
        guard: "send_button_not_found",
        to: "Idle",
        emit: "TARGET_SEND_NOT_FOUND",
    },
];
// @endtable

// =====================================================================
// 3. `@table:permissions` (WechatWriteAllowlist, SliderWriteGuard, PrivacyRedactionPolicy)
// =====================================================================

// @table:permissions module=nn-gui
pub const GUI_PERMISSIONS: &[PermissionRow] = &[
    PermissionRow {
        actor: "WechatWriteAllowlist",
        channel: "wechat",
        target: "file_helper_allowlisted",
        effect: "allow",
        guard: "header_writable_and_title_in_allowlist",
    },
    PermissionRow {
        actor: "WechatWriteAllowlist",
        channel: "wechat",
        target: "non_allowlisted_chat",
        effect: "deny",
        guard: "BLOCKED_READ_ONLY_CHAT",
    },
    PermissionRow {
        actor: "WechatWriteAllowlist",
        channel: "wechat",
        target: "unverified_header",
        effect: "deny",
        guard: "BLOCKED_READ_ONLY_CHAT",
    },
    PermissionRow {
        actor: "SliderWriteGuard",
        channel: "generic",
        target: "enabled_standard_slider",
        effect: "allow",
        guard: "slider_found_and_not_disabled",
    },
    PermissionRow {
        actor: "SliderWriteGuard",
        channel: "generic",
        target: "disabled_slider",
        effect: "deny",
        guard: "BLOCKED_DISABLED_SLIDER",
    },
    PermissionRow {
        actor: "SliderWriteGuard",
        channel: "generic",
        target: "missing_slider",
        effect: "deny",
        guard: "SLIDER_NOT_FOUND",
    },
    PermissionRow {
        actor: "PrivacyRedactionPolicy",
        channel: "extract",
        target: "private_app_default",
        effect: "require_human",
        guard: "default_redact_private_true",
    },
    PermissionRow {
        actor: "PrivacyRedactionPolicy",
        channel: "extract",
        target: "file_helper_header_band",
        effect: "allow",
        guard: "title_in_allowlist_and_in_header_band",
    },
    PermissionRow {
        actor: "GuiServiceClient",
        channel: "http",
        target: "service.*",
        effect: "allow",
        guard: "loopback_127_0_0_1_readonly_default",
    },
];
// @endtable

// =====================================================================
// 4. `@table:decisions` (IntentDispatch, HierBacktrack, ComposerRouting, DualThumbOrder, WechatLoginDispatch)
// =====================================================================

// @table:decisions object=IntentDispatch module=nn-gui
pub const INTENT_DISPATCH_DECISIONS: &[DecisionRow] = &[
    DecisionRow {
        state: "Ready",
        fact: "click_xy",
        op: "mouse.click",
        escalation: "generic:readonly",
    },
    DecisionRow {
        state: "Ready",
        fact: "click_text",
        op: "mouse.click",
        escalation: "generic:readonly",
    },
    DecisionRow {
        state: "Ready",
        fact: "click_role",
        op: "mouse.click",
        escalation: "generic:readonly",
    },
    DecisionRow {
        state: "Ready",
        fact: "wechat.open_mentioned_session",
        op: "mouse.click",
        escalation: "plugin:wechat:readonly",
    },
    DecisionRow {
        state: "Ready",
        fact: "wechat.select_search_candidate",
        op: "mouse.click",
        escalation: "plugin:wechat:readonly",
    },
    DecisionRow {
        state: "Ready",
        fact: "wechat.reply_message",
        op: "mouse.click,key.combo,key.tap,text.input",
        escalation: "plugin:wechat:require_writable",
    },
    DecisionRow {
        state: "Ready",
        fact: "wechat.copy_latest_bubble",
        op: "mouse.click",
        escalation: "plugin:wechat:readonly",
    },
    DecisionRow {
        state: "Ready",
        fact: "slider.set_value",
        op: "mouse.drag",
        escalation: "generic:mutates_target",
    },
    DecisionRow {
        state: "Ready",
        fact: "relay.click_copy",
        op: "mouse.click",
        escalation: "generic:readonly",
    },
    DecisionRow {
        state: "Ready",
        fact: "relay.verify_copy_success",
        op: "none",
        escalation: "generic:readonly",
    },
    DecisionRow {
        state: "Ready",
        fact: "relay.compose_and_send",
        op: "mouse.click,key.combo,key.tap,text.input",
        escalation: "generic:require_writable",
    },
];
// @endtable

// @table:decisions object=HierBacktrack module=nn-gui
pub const HIER_BACKTRACK_DECISIONS: &[DecisionRow] = &[
    DecisionRow {
        state: "Pass1",
        fact: "PASS1_FINE_REJECTED",
        op: "BACKTRACK_COARSE_ALTERNATIVE",
        escalation: "max_passes_1_joint_sum_0.5",
    },
    DecisionRow {
        state: "Pass1",
        fact: "PASS1_COARSE_EMPTY",
        op: "BACKTRACK_COARSE_ALTERNATIVE",
        escalation: "max_passes_1_margin_0.5",
    },
    DecisionRow {
        state: "Pass1",
        fact: "CALLER_ERROR_FEEDBACK",
        op: "BACKTRACK_BUTTON_PARTNER",
        escalation: "max_passes_1_positive_required",
    },
    DecisionRow {
        state: "Pass2",
        fact: "PASS1_FINE_REJECTED",
        op: "STOP_REJECTED",
        escalation: "backtrack_budget_exhausted",
    },
    DecisionRow {
        state: "Pass2",
        fact: "PASS1_COARSE_EMPTY",
        op: "STOP_EMPTY",
        escalation: "backtrack_budget_exhausted",
    },
];
// @endtable

// @table:decisions object=ComposerRouting module=nn-gui
pub const COMPOSER_ROUTING_DECISIONS: &[DecisionRow] = &[
    DecisionRow {
        state: "PrimaryHier",
        fact: "input_within_height_ratio",
        op: "USE_PRIMARY_HIER_V4",
        escalation: "max_input_height_ratio_0.45",
    },
    DecisionRow {
        state: "PrimaryHier",
        fact: "input_exceeds_height_ratio",
        op: "FALLBACK_FLAT_WECHAT_V2",
        escalation: "track1_flat/mac-base-wechat-v2.nnbin",
    },
    DecisionRow {
        state: "PrimaryHier",
        fact: "primary_input_missing",
        op: "FALLBACK_FLAT_WECHAT_V2",
        escalation: "track1_flat/mac-base-wechat-v2.nnbin",
    },
];
// @endtable

// @table:decisions object=DualThumbOrder module=nn-gui
pub const DUAL_THUMB_ORDER_DECISIONS: &[DecisionRow] = &[
    DecisionRow {
        state: "DualThumb",
        fact: "low_below_high",
        op: "KEEP_ORDER",
        escalation: "non_crossing_ok",
    },
    DecisionRow {
        state: "DualThumb",
        fact: "low_equals_high",
        op: "CLAMP_NON_CROSSING",
        escalation: "prevent_thumb_overlap",
    },
    DecisionRow {
        state: "DualThumb",
        fact: "low_above_high",
        op: "SWAP_OR_REJECT_CROSSING",
        escalation: "enforce_low_lt_high",
    },
];
// @endtable

// @table:decisions object=WechatLoginDispatch module=nn-gui
pub const WECHAT_LOGIN_DISPATCH_DECISIONS: &[DecisionRow] = &[
    DecisionRow { state: "NOT_FRONT", fact: "click_login_true", op: "bring_to_front", escalation: "non_terminal" },
    DecisionRow { state: "NOT_FRONT", fact: "click_login_false", op: "bring_to_front", escalation: "non_terminal" },
    DecisionRow { state: "MAIN_READY_CHAT_OPEN", fact: "click_login_true", op: "none", escalation: "ok:MAIN_READY" },
    DecisionRow { state: "MAIN_READY_CHAT_OPEN", fact: "click_login_false", op: "none", escalation: "ok:MAIN_READY" },
    DecisionRow { state: "MAIN_READY_NO_CHAT", fact: "click_login_true", op: "none", escalation: "ok:MAIN_READY" },
    DecisionRow { state: "MAIN_READY_NO_CHAT", fact: "click_login_false", op: "none", escalation: "ok:MAIN_READY" },
    DecisionRow { state: "CLICK_LOGIN_REQUIRED", fact: "click_login_true", op: "click_login", escalation: "non_terminal" },
    DecisionRow { state: "CLICK_LOGIN_REQUIRED", fact: "click_login_false", op: "stop", escalation: "err:CLICK_LOGIN_REQUIRED" },
    DecisionRow { state: "WAITING_PHONE_CONFIRM", fact: "click_login_true", op: "stop", escalation: "err:WAITING_PHONE_CONFIRM" },
    DecisionRow { state: "WAITING_PHONE_CONFIRM", fact: "click_login_false", op: "stop", escalation: "err:WAITING_PHONE_CONFIRM" },
    DecisionRow { state: "QR_LOGIN_REQUIRED", fact: "click_login_true", op: "stop", escalation: "err:QR_LOGIN_REQUIRED" },
    DecisionRow { state: "QR_LOGIN_REQUIRED", fact: "click_login_false", op: "stop", escalation: "err:QR_LOGIN_REQUIRED" },
    DecisionRow { state: "DIALOG_BLOCKED", fact: "click_login_true", op: "stop", escalation: "err:DIALOG_BLOCKED" },
    DecisionRow { state: "DIALOG_BLOCKED", fact: "click_login_false", op: "stop", escalation: "err:DIALOG_BLOCKED" },
    DecisionRow { state: "UNKNOWN", fact: "click_login_true", op: "stop", escalation: "err:UNKNOWN_UI_STATE" },
    DecisionRow { state: "UNKNOWN", fact: "click_login_false", op: "stop", escalation: "err:UNKNOWN_UI_STATE" },
];
// @endtable

// =====================================================================
// 5. `@table:protocols` (GuiHttpRoutes & Feature64Protocol)
// =====================================================================

// @table:protocols dir=route protocol=GuiHttpRoutes module=nn-gui
pub const GUI_HTTP_ROUTES: &[ProtocolRow] = &[
    ProtocolRow {
        wire: "GET /health",
        canonical: "GuiHealthRequest",
        op: "service.health",
    },
    ProtocolRow {
        wire: "POST /v1/perceive",
        canonical: "GuiPerceiveRequest",
        op: "service.perceive",
    },
    ProtocolRow {
        wire: "POST /v1/extract",
        canonical: "GuiExtractRequest",
        op: "service.extract",
    },
    ProtocolRow {
        wire: "POST /v1/plan",
        canonical: "GuiPlanRequest",
        op: "service.plan",
    },
    ProtocolRow {
        wire: "GET /v1/health",
        canonical: "GuiHealthRequest",
        op: "service.health",
    },
    ProtocolRow {
        wire: "GET /v1/snapshot",
        canonical: "GuiSnapshotRequest",
        op: "service.snapshot",
    },
    ProtocolRow {
        wire: "GET /v1/events",
        canonical: "GuiEventsRequest",
        op: "service.events",
    },
    ProtocolRow {
        wire: "GET /v1/subscriptions",
        canonical: "GuiSubscriptionsListRequest",
        op: "service.subscriptions.list",
    },
    ProtocolRow {
        wire: "POST /v1/subscriptions",
        canonical: "GuiSubscriptionCreateRequest",
        op: "service.subscriptions.create",
    },
    ProtocolRow {
        wire: "DELETE /v1/subscriptions/:id",
        canonical: "GuiSubscriptionDeleteRequest",
        op: "service.subscriptions.delete",
    },
    ProtocolRow {
        wire: "POST /v1/cadence",
        canonical: "GuiCadenceRequest",
        op: "service.cadence",
    },
    ProtocolRow {
        wire: "POST /v1/tick",
        canonical: "GuiTickRequest",
        op: "service.tick",
    },
];
// @endtable

// @table:protocols dir=wire protocol=Feature64Protocol module=nn-gui
pub const FEATURE64_PROTOCOLS: &[ProtocolRow] = &[
    ProtocolRow {
        wire: "NNBIN001.f64",
        canonical: "Feature64Vector",
        op: "nn_infer.forward",
    },
    ProtocolRow {
        wire: "vit-pca-20d-v6",
        canonical: "DinoV2Pca20",
        op: "feature64.encode_pca20",
    },
    ProtocolRow {
        wire: "hier.relational.slot5_7",
        canonical: "ButtonGroupRelationalSlots",
        op: "feature64.encode_group_rel",
    },
    ProtocolRow {
        wire: "nn-gui-service-table.v2",
        canonical: "GuiServicePolicySnapshot",
        op: "gui_tables.export",
    },
];
// @endtable

// =====================================================================
// 6. Authoritative Numeric & Policy Constants (Exact JSON Values)
// =====================================================================

// --- Service defaults (`nn_gui_service_table.json`) ---
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ServiceDefaults {
    pub host: &'static str,
    pub cadence_ms: u64,
    pub diff_mad_threshold: f64,
    pub max_events: usize,
    pub vit_workers: usize,
    pub read_only_no_actuation: bool,
    pub default_redact_private: bool,
}

pub const SERVICE_DEFAULTS: ServiceDefaults = ServiceDefaults {
    host: "127.0.0.1",
    cadence_ms: 1000,
    diff_mad_threshold: 1.5,
    max_events: 500,
    vit_workers: 1,
    read_only_no_actuation: true,
    default_redact_private: true,
};

pub const ACTION_PRIMITIVES: &[(&str, &[&str], &[&str])] = &[
    ("mouse.click", &["type", "button", "clicks", "x", "y", "targetApp", "frameSeq"], &["left", "right", "middle"]),
    ("mouse.move", &["type", "x", "y", "targetApp", "frameSeq"], &[]),
    ("mouse.drag", &["type", "button", "startX", "startY", "endX", "endY", "steps", "targetApp", "frameSeq"], &["left"]),
    ("mouse.scroll", &["type", "x", "y", "dx", "dy", "targetApp", "frameSeq"], &[]),
    ("key.tap", &["type", "key", "targetApp", "frameSeq"], &[]),
    ("key.combo", &["type", "keys", "targetApp", "frameSeq"], &[]),
    ("text.input", &["type", "text", "mode", "targetApp", "frameSeq"], &["paste_or_type", "clipboard_paste", "keystrokes"]),
];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ParserSpec {
    pub name: &'static str,
    pub scope: &'static str,
    pub requires_ocr: bool,
    pub requires_vit: bool,
}

pub const GUI_PARSERS: &[ParserSpec] = &[
    ParserSpec { name: "pixel_change", scope: "generic", requires_ocr: false, requires_vit: false },
    ParserSpec { name: "ocr_region", scope: "generic", requires_ocr: true, requires_vit: false },
    ParserSpec { name: "layout", scope: "generic", requires_ocr: true, requires_vit: false },
    ParserSpec { name: "base_controls", scope: "generic", requires_ocr: true, requires_vit: true },
    ParserSpec { name: "ext_widgets", scope: "generic", requires_ocr: true, requires_vit: true },
    ParserSpec { name: "widget_state", scope: "generic", requires_ocr: true, requires_vit: true },
    ParserSpec { name: "wechat_state", scope: "plugin:wechat", requires_ocr: true, requires_vit: true },
    ParserSpec { name: "wechat_mentions", scope: "plugin:wechat", requires_ocr: true, requires_vit: true },
    ParserSpec { name: "wechat_messages", scope: "plugin:wechat", requires_ocr: true, requires_vit: true },
    ParserSpec { name: "wechat_search", scope: "plugin:wechat", requires_ocr: true, requires_vit: true },
    ParserSpec { name: "data_extract", scope: "generic", requires_ocr: true, requires_vit: true },
    ParserSpec { name: "sliders", scope: "generic", requires_ocr: true, requires_vit: true },
    ParserSpec { name: "copy_icons", scope: "generic", requires_ocr: true, requires_vit: true },
];

pub const EVENT_TYPES: &[&str] = &[
    "SUBSCRIPTION_INITIALIZED",
    "WINDOW_CHANGED",
    "DATA_CHANGED",
    "NEW_MESSAGE",
    "MENTION_DETECTED",
];

// --- Safety policy (shared across service, ops, extract, relay) ---
pub const WRITABLE_ALLOWLIST: &[&str] = &["文件传输助手", "文件助手"];
pub const BLOCKED_READ_ONLY_CHAT: &str = "BLOCKED_READ_ONLY_CHAT";
pub const ALLOW_FILE_HELPER: &str = "ALLOW_FILE_HELPER";
pub const REDACTED_APPS: &[&str] = &["微信", "WeChat"];
pub const PRIVACY_HEADER_BAND_MIN_REL_X: f64 = 0.30;
pub const PRIVACY_HEADER_BAND_MAX_REL_Y: u32 = 68;
pub const READONLY_BLOCKED_OPS: &[&str] = &["input.type", "input.send"];

// --- Ops defaults (`nn_gui_ops_table.json`) ---
pub const WECHAT_DISPLAY_NAME: &str = "微信";
pub const WECHAT_WIN_FRAME: [u32; 4] = [200, 80, 880, 640];
pub const WECHAT_MENU_BAR_REGION: [u32; 4] = [30, 0, 320, 34];
pub const WECHAT_LOGIN_CARD_REGION: [u32; 4] = [400, 140, 480, 490];
pub const GROUP_TITLE_COUNT_REGEX: &str = r"[（(]\d+[）)]$";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct OpSpec {
    pub name: &'static str,
    pub category: &'static str,
    pub requires_main_ready: bool,
    pub requires_writable: bool,
    pub mutates_ui: bool,
}

pub const GUI_OPS: &[OpSpec] = &[
    OpSpec { name: "app.state", category: "perception", requires_main_ready: false, requires_writable: false, mutates_ui: false },
    OpSpec { name: "app.bring_to_front", category: "action", requires_main_ready: false, requires_writable: false, mutates_ui: true },
    OpSpec { name: "wechat.ensure_ready", category: "action", requires_main_ready: false, requires_writable: false, mutates_ui: true },
    OpSpec { name: "search.open", category: "search", requires_main_ready: true, requires_writable: false, mutates_ui: true },
    OpSpec { name: "search.query", category: "search", requires_main_ready: true, requires_writable: false, mutates_ui: true },
    OpSpec { name: "search.list_candidates", category: "search", requires_main_ready: true, requires_writable: false, mutates_ui: false },
    OpSpec { name: "search.select_candidate", category: "search", requires_main_ready: true, requires_writable: false, mutates_ui: true },
    OpSpec { name: "search.close", category: "search", requires_main_ready: true, requires_writable: false, mutates_ui: true },
    OpSpec { name: "input.inspect", category: "perception", requires_main_ready: true, requires_writable: false, mutates_ui: false },
    OpSpec { name: "input.type", category: "action", requires_main_ready: true, requires_writable: true, mutates_ui: true },
    OpSpec { name: "input.send", category: "action", requires_main_ready: true, requires_writable: true, mutates_ui: true },
    OpSpec { name: "chat.read_dm_latest", category: "perception", requires_main_ready: true, requires_writable: false, mutates_ui: false },
    OpSpec { name: "chat.read_group_latest", category: "perception", requires_main_ready: true, requires_writable: false, mutates_ui: false },
    OpSpec { name: "mention.scan_sessions", category: "perception", requires_main_ready: true, requires_writable: false, mutates_ui: false },
    OpSpec { name: "mention.detect_in_chat", category: "perception", requires_main_ready: true, requires_writable: false, mutates_ui: false },
];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SearchSectionRule {
    pub name: &'static str,
    pub is_web_search: bool,
    pub is_local_chat: bool,
    pub default_selectable: bool,
    pub is_group_section: bool,
}

pub const SEARCH_SECTIONS: &[SearchSectionRule] = &[
    SearchSectionRule { name: "搜索网络结果", is_web_search: true, is_local_chat: false, default_selectable: false, is_group_section: false },
    SearchSectionRule { name: "最常使用", is_web_search: false, is_local_chat: true, default_selectable: true, is_group_section: false },
    SearchSectionRule { name: "联系人", is_web_search: false, is_local_chat: true, default_selectable: true, is_group_section: false },
    SearchSectionRule { name: "群聊", is_web_search: false, is_local_chat: true, default_selectable: true, is_group_section: true },
    SearchSectionRule { name: "功能", is_web_search: false, is_local_chat: true, default_selectable: true, is_group_section: false },
    SearchSectionRule { name: "聊天记录", is_web_search: false, is_local_chat: false, default_selectable: true, is_group_section: false },
    SearchSectionRule { name: "收藏", is_web_search: false, is_local_chat: false, default_selectable: true, is_group_section: false },
    SearchSectionRule { name: "公众号", is_web_search: false, is_local_chat: true, default_selectable: true, is_group_section: false },
    SearchSectionRule { name: "服务号", is_web_search: false, is_local_chat: true, default_selectable: true, is_group_section: false },
    SearchSectionRule { name: "小程序", is_web_search: false, is_local_chat: false, default_selectable: true, is_group_section: false },
    SearchSectionRule { name: "视频号", is_web_search: true, is_local_chat: false, default_selectable: false, is_group_section: false },
];

pub const SEARCH_HEADER_ALIASES: &[(&str, &str)] = &[
    ("最常使用", "最常使用"),
    ("最近使用", "最常使用"),
    ("搜索网络结果", "搜索网络结果"),
    ("网络搜索", "搜索网络结果"),
];

pub const SUBTITLE_PREFIXES: &[&str] = &[
    "来自:", "来自：", "包含:", "包含：", "微信号:", "微信号：", "昵称:", "昵称：", "备注:", "备注：",
];

pub const ACTION_LINK_PATTERNS: &[&str] = &[
    r"^查?看全部(?:\(\d+\)|（\d+）)?$",
    r"^更多联系人$",
    r"^更多群聊$",
    r"^更多聊天记录$",
    r"^更多收藏$",
    r"^查看更多$",
];

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct FocusCueRules {
    pub search_green_hsv_min: [u8; 3],
    pub search_green_hsv_max: [u8; 3],
    pub search_border_green_ratio_min: f64,
    pub input_caret_green_hsv_min: [u8; 3],
    pub input_caret_green_hsv_max: [u8; 3],
}

pub const FOCUS_CUE_RULES: FocusCueRules = FocusCueRules {
    search_green_hsv_min: [38, 60, 140],
    search_green_hsv_max: [88, 255, 255],
    search_border_green_ratio_min: 0.04,
    input_caret_green_hsv_min: [40, 80, 140],
    input_caret_green_hsv_max: [88, 255, 255],
};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct WechatUiStateSpec {
    pub state: &'static str,
    pub priority: u32,
    pub is_main_ready: bool,
    pub requires_human_action: bool,
}

pub const WECHAT_UI_STATES: &[WechatUiStateSpec] = &[
    WechatUiStateSpec { state: "WAITING_PHONE_CONFIRM", priority: 10, is_main_ready: false, requires_human_action: true },
    WechatUiStateSpec { state: "CLICK_LOGIN_REQUIRED", priority: 20, is_main_ready: false, requires_human_action: false },
    WechatUiStateSpec { state: "QR_LOGIN_REQUIRED", priority: 30, is_main_ready: false, requires_human_action: true },
    WechatUiStateSpec { state: "DIALOG_BLOCKED", priority: 40, is_main_ready: false, requires_human_action: true },
    WechatUiStateSpec { state: "MAIN_READY_CHAT_OPEN", priority: 50, is_main_ready: true, requires_human_action: false },
    WechatUiStateSpec { state: "MAIN_READY_NO_CHAT", priority: 60, is_main_ready: true, requires_human_action: false },
    WechatUiStateSpec { state: "NOT_FRONT", priority: 90, is_main_ready: false, requires_human_action: false },
    WechatUiStateSpec { state: "UNKNOWN", priority: 100, is_main_ready: false, requires_human_action: true },
];

pub const WAITING_PHONE_CUES: &[&str] = &[
    "请在手机上确认", "需在手机上完成登录", "在手机上完成登录", "取消登录", "在手机上点击确认",
];
pub const CLICK_LOGIN_BUTTON_TEXTS: &[&str] = &["进入微信", "登录"];
pub const CLICK_LOGIN_ANY_CUES: &[&str] = &["进入微信", "切换账号", "仅传输文件"];
pub const CLICK_LOGIN_FORBID_SOLE: &[&str] = &["扫码登录"];
pub const QR_LOGIN_CUES: &[&str] = &["扫码登录", "使用微信扫码", "二维码已失效"];
pub const DIALOG_BLOCKED_BUTTONS: &[&str] = &["允许", "拒绝", "打开", "好", "取消", "仍然打开", "移到废纸篓"];

// --- Hierarchical policies (`nn_hier_policy_table.json` v1 & `nn_hier_policy_v4_table.json` active) ---
pub const COARSE_CLASSES: &[&str] = &["input_field", "button", "list_item"];
pub const FINE_TO_COARSE: &[(&str, &str)] = &[
    ("search_box", "input_field"),
    ("text_input", "input_field"),
    ("btn_confirm_agree", "button"),
    ("btn_cancel", "button"),
    ("btn_deny_reject", "button"),
    ("btn_send", "button"),
    ("btn_close", "button"),
    ("list_item", "list_item"),
];
pub const HIER_RELATIONAL_SLOTS: &[(usize, &str)] = &[
    (5, "group_size_norm"),
    (6, "rel_accent_vs_group"),
    (7, "rel_pos_in_group"),
];

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct HierPolicySpec {
    pub schema_version: &'static str,
    pub route: &'static str,
    pub button_group_relational: bool,
    pub button_group_coarse_thr: f64,
    pub max_backtrack_passes: u32,
    pub mutual_exclusion_margin: f64,
    pub backtrack_mutual_exclusion_margin: f64,
    pub require_positive_backtrack: bool,
    pub joint_backtrack_min_sum: f64,
    pub button_partner_backtrack: bool,
    pub pca_path: &'static str,
    pub coarse_model: &'static str,
    pub fine_input_model: &'static str,
    pub fine_button_model: &'static str,
    pub thresholds_path: &'static str,
}

pub const HIER_POLICY_V1: HierPolicySpec = HierPolicySpec {
    schema_version: "nn-hier-policy-v1",
    route: "computer-use-hierarchical-base-elements",
    button_group_relational: false,
    button_group_coarse_thr: 0.0,
    max_backtrack_passes: 1,
    mutual_exclusion_margin: 1.0,
    backtrack_mutual_exclusion_margin: 0.5,
    require_positive_backtrack: false,
    joint_backtrack_min_sum: 0.0,
    button_partner_backtrack: false,
    pca_path: "track1_flat/vit-pca-20d-v3.json",
    coarse_model: "track2_hierarchical/v1/mac-coarse-v1.nnbin",
    fine_input_model: "track2_hierarchical/v1/mac-fine-input-v1.nnbin",
    fine_button_model: "track2_hierarchical/v1/mac-fine-button-v1.nnbin",
    thresholds_path: "track2_hierarchical/v1/mac-hier-v1-thresholds.json",
};

pub const HIER_POLICY_V4: HierPolicySpec = HierPolicySpec {
    schema_version: "hierarchical-v4",
    route: "computer-use-hierarchical-base-elements-v4",
    button_group_relational: true,
    button_group_coarse_thr: -0.5,
    max_backtrack_passes: 1,
    mutual_exclusion_margin: 1.0,
    backtrack_mutual_exclusion_margin: 0.5,
    require_positive_backtrack: true,
    joint_backtrack_min_sum: 0.5,
    button_partner_backtrack: true,
    pca_path: "track2_hierarchical/pca/vit-pca-20d-v6.json",
    coarse_model: "track2_hierarchical/v4/mac-coarse-v4.nnbin",
    fine_input_model: "track2_hierarchical/v4/mac-fine-input-v4.nnbin",
    fine_button_model: "track2_hierarchical/v4/mac-fine-button-v4.nnbin",
    thresholds_path: "track2_hierarchical/v4/mac-hier-v4-thresholds.json",
};

pub const DEFAULT_MODEL_ENGINE: &str = "hierarchical-v4";
pub const FLAT_WECHAT_ENGINE: &str = "flat-wechat-v2";
pub const FLAT_DEFAULT_MODEL: &str = "track1_flat/mac-base-universal-v2.nnbin";
pub const FLAT_DEFAULT_PCA: &str = "track1_flat/vit-pca-20d-v2.json";
pub const FLAT_DEFAULT_THRESHOLDS: &str = "track1_flat/mac-base-v2-thresholds.json";
pub const FLAT_WECHAT_MODEL: &str = "track1_flat/mac-base-wechat-v2.nnbin";
pub const FLAT_APP_OVERRIDES: &[(&str, &str)] = &[
    ("微信", FLAT_WECHAT_MODEL),
    ("WeChat", FLAT_WECHAT_MODEL),
];
pub const FLAT_BASE_CLASSES: &[&str] = &[
    "search_box",
    "text_input",
    "btn_confirm_agree",
    "btn_cancel",
    "btn_deny_reject",
    "btn_send",
    "btn_close",
    "list_item",
];

// --- Item2 extended widgets & states (`nn_item2_policy_v2_table.json`) ---
pub const EXT_WIDGET_CLASSES: &[&str] = &["dropdown_select", "toggle_checkbox", "tab_item", "menu_item"];
pub const WIDGET_STATES: &[&str] = &["focused", "disabled", "selected", "checked"];
pub const DERIVED_WIDGET_STATES: &[(&str, &str)] = &[
    ("enabled", "not disabled"),
    ("unfocused", "not focused"),
    ("unselected", "not selected"),
    ("unchecked", "not checked"),
];
pub const ITEM2_V1_PCA_PATH: &str = "track2_hierarchical/pca/vit-pca-20d-v6.json";
pub const ITEM2_V1_EXT_WIDGETS_MODEL: &str = "track4_item2/mac-ext-widgets-v1.nnbin";
pub const ITEM2_V1_EXT_WIDGETS_THRESHOLDS: &str = "track4_item2/mac-ext-widgets-v1-thresholds.json";
pub const ITEM2_V1_WIDGET_STATE_MODEL: &str = "track4_item2/mac-widget-state-v1.nnbin";
pub const ITEM2_V1_WIDGET_STATE_THRESHOLDS: &str = "track4_item2/mac-widget-state-v1-thresholds.json";
pub const ITEM2_V2_PCA_PATH: &str = "track2_hierarchical/pca/vit-pca-20d-v6.json";
pub const ITEM2_V2_EXT_WIDGETS_MODEL: &str = "track4_item2/mac-ext-widgets-v2.nnbin";
pub const ITEM2_V2_EXT_WIDGETS_THRESHOLDS: &str = "track4_item2/mac-ext-widgets-v2-thresholds.json";
pub const ITEM2_V2_WIDGET_STATE_MODEL: &str = "track4_item2/mac-widget-state-v2.nnbin";
pub const ITEM2_V2_WIDGET_STATE_THRESHOLDS: &str = "track4_item2/mac-widget-state-v2-thresholds.json";

// --- Layout constants (`nn_layout_table.json`) ---
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct LayoutPolicy {
    pub menu_bar_height: u32,
    pub dock_exclusion_bottom: u32,
    pub active_red_hue_ranges: [[u8; 2]; 2],
    pub active_red_min_sat: u8,
    pub active_red_min_val: u8,
    pub active_yellow_hue_range: [u8; 2],
    pub active_yellow_min_sat: u8,
    pub active_yellow_min_val: u8,
    pub active_green_hue_range: [u8; 2],
    pub active_green_min_sat: u8,
    pub active_green_min_val: u8,
    pub active_dot_size_min: u32,
    pub active_dot_size_max: u32,
    pub active_dot_aspect_min: f64,
    pub active_dot_aspect_max: f64,
    pub active_spacing_min: u32,
    pub active_spacing_max: u32,
    pub active_max_dy: u32,
    pub active_spacing_tol: u32,
    pub active_max_anchor_y: u32,
    pub inactive_max_sat: u8,
    pub inactive_gray_min: u8,
    pub inactive_gray_max: u8,
    pub inactive_min_ring_contrast: f64,
    pub inactive_min_radius: u32,
    pub inactive_max_radius: u32,
    pub inactive_spacing_min: u32,
    pub inactive_spacing_max: u32,
    pub inactive_max_dy: u32,
    pub inactive_spacing_tol: u32,
    pub inactive_max_anchor_y: u32,
    pub win_left_offset_min: u32,
    pub win_left_offset_max: u32,
    pub win_top_offset_min: u32,
    pub win_top_offset_max: u32,
    pub win_min_width: u32,
    pub win_min_height: u32,
    pub win_min_edge_line_grad: f64,
    pub win_min_edge_coverage: f64,
    pub win_shadow_band_width: u32,
    pub win_dedup_iou_threshold: f64,
    pub win_min_anchor_sep_px: u32,
    pub modal_min_width: u32,
    pub modal_max_width: u32,
    pub modal_min_height: u32,
    pub modal_max_height: u32,
    pub modal_min_center_x_ratio: f64,
    pub modal_max_center_x_ratio: f64,
    pub modal_min_white_ratio: f64,
    pub modal_min_border_coverage: f64,
    pub modal_min_action_buttons: u32,
    pub toolbar_height_min: u32,
    pub toolbar_height_max: u32,
    pub sidebar_scan_min_ratio: f64,
    pub sidebar_scan_max_ratio: f64,
    pub sidebar_min_vert_grad: f64,
    pub sidebar_min_coverage: f64,
    pub sidebar_min_tone_diff: f64,
    pub tab_bar_height_min: u32,
    pub tab_bar_height_max: u32,
    pub tab_bar_min_peers: u32,
    pub scroll_area_min_height: u32,
    pub scroll_bar_right_width: u32,
}

pub const LAYOUT_POLICY: LayoutPolicy = LayoutPolicy {
    menu_bar_height: 28,
    dock_exclusion_bottom: 56,
    active_red_hue_ranges: [[0, 12], [168, 180]],
    active_red_min_sat: 120,
    active_red_min_val: 140,
    active_yellow_hue_range: [14, 38],
    active_yellow_min_sat: 120,
    active_yellow_min_val: 155,
    active_green_hue_range: [44, 88],
    active_green_min_sat: 100,
    active_green_min_val: 115,
    active_dot_size_min: 7,
    active_dot_size_max: 19,
    active_dot_aspect_min: 0.65,
    active_dot_aspect_max: 1.45,
    active_spacing_min: 14,
    active_spacing_max: 28,
    active_max_dy: 4,
    active_spacing_tol: 5,
    active_max_anchor_y: 420,
    inactive_max_sat: 34,
    inactive_gray_min: 145,
    inactive_gray_max: 240,
    inactive_min_ring_contrast: 6.0,
    inactive_min_radius: 4,
    inactive_max_radius: 9,
    inactive_spacing_min: 15,
    inactive_spacing_max: 28,
    inactive_max_dy: 3,
    inactive_spacing_tol: 4,
    inactive_max_anchor_y: 380,
    win_left_offset_min: 8,
    win_left_offset_max: 40,
    win_top_offset_min: 10,
    win_top_offset_max: 28,
    win_min_width: 220,
    win_min_height: 160,
    win_min_edge_line_grad: 2.4,
    win_min_edge_coverage: 0.3,
    win_shadow_band_width: 6,
    win_dedup_iou_threshold: 0.72,
    win_min_anchor_sep_px: 25,
    modal_min_width: 200,
    modal_max_width: 580,
    modal_min_height: 180,
    modal_max_height: 640,
    modal_min_center_x_ratio: 0.4,
    modal_max_center_x_ratio: 0.6,
    modal_min_white_ratio: 0.55,
    modal_min_border_coverage: 0.45,
    modal_min_action_buttons: 1,
    toolbar_height_min: 34,
    toolbar_height_max: 68,
    sidebar_scan_min_ratio: 0.14,
    sidebar_scan_max_ratio: 0.4,
    sidebar_min_vert_grad: 1.6,
    sidebar_min_coverage: 0.42,
    sidebar_min_tone_diff: 2.5,
    tab_bar_height_min: 26,
    tab_bar_height_max: 48,
    tab_bar_min_peers: 2,
    scroll_area_min_height: 120,
    scroll_bar_right_width: 14,
};

// --- Extract policy (`nn_extract_table.json`) ---
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ExtractPolicy {
    pub read_only_no_actuation: bool,
    pub kv_max_row_dy: u32,
    pub kv_min_label_width: u32,
    pub kv_max_label_len: usize,
    pub kv_max_horizontal_gap: u32,
    pub kv_value_dedup_iou: f64,
    pub tabs_row_group_tol_px: u32,
    pub tabs_min_peers: usize,
    pub tabs_min_top_score: f64,
    pub tabs_min_margin_over_second: f64,
    pub grid_min_columns: usize,
    pub grid_min_rows: usize,
    pub grid_row_height_min: u32,
    pub grid_row_height_max: u32,
    pub grid_column_align_tol_px: u32,
    pub list_row_height_min: u32,
    pub list_row_height_max: u32,
    pub text_line_group_tol_px: u32,
    pub text_max_lines_per_region: usize,
    pub submenu_marker: &'static str,
}

pub const EXTRACT_POLICY: ExtractPolicy = ExtractPolicy {
    read_only_no_actuation: true,
    kv_max_row_dy: 16,
    kv_min_label_width: 12,
    kv_max_label_len: 32,
    kv_max_horizontal_gap: 540,
    kv_value_dedup_iou: 0.40,
    tabs_row_group_tol_px: 12,
    tabs_min_peers: 2,
    tabs_min_top_score: 0.25,
    tabs_min_margin_over_second: 0.75,
    grid_min_columns: 2,
    grid_min_rows: 3,
    grid_row_height_min: 16,
    grid_row_height_max: 38,
    grid_column_align_tol_px: 48,
    list_row_height_min: 18,
    list_row_height_max: 42,
    text_line_group_tol_px: 10,
    text_max_lines_per_region: 60,
    submenu_marker: ">",
};

pub const MENU_SHORTCUT_SYMBOLS: &[&str] = &["⌘", "⌥", "⌃", "⇧", "fn"];
pub const EXTRACT_KV_REGIONS: &[&str] = &["main_content", "modal_sheet", "toolbar"];
pub const EXTRACT_GRID_REGIONS: &[&str] = &["main_content"];
pub const EXTRACT_LIST_REGIONS: &[&str] = &["sidebar", "main_content"];
pub const EXTRACT_MENU_REGIONS: &[&str] = &["main_content", "toolbar", "sidebar"];
pub const EXTRACT_TEXT_REGIONS: &[&str] = &["modal_sheet", "toolbar", "main_content", "sidebar"];

// --- Slider policy (`nn_slider_policy_v1_table.json`) ---
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct SliderPolicy {
    pub schema_version: &'static str,
    pub pca_path: &'static str,
    pub model_path: &'static str,
    pub thresholds_path: &'static str,
    pub drag_button: &'static str,
    pub drag_steps: u32,
    pub default_tolerance: f64,
    pub max_correction_retries: u32,
    pub disabled_blocked_code: &'static str,
    pub not_found_code: &'static str,
}

pub const SLIDER_POLICY_V1: SliderPolicy = SliderPolicy {
    schema_version: "nn-slider-policy-v1",
    pca_path: "track2_hierarchical/pca/vit-pca-20d-v6.json",
    model_path: "track6_sliders/mac-slider-v1.nnbin",
    thresholds_path: "track6_sliders/mac-slider-v1-thresholds.json",
    drag_button: "left",
    drag_steps: 12,
    default_tolerance: 0.05,
    max_correction_retries: 2,
    disabled_blocked_code: "BLOCKED_DISABLED_SLIDER",
    not_found_code: "SLIDER_NOT_FOUND",
};

// --- Relay policy (`nn_relay_table.json`) ---
pub const COPY_ICON_CLASSES: &[&str] = &["copy_idle", "copy_success"];

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct RelayPolicy {
    pub schema_version: &'static str,
    pub pca_path: &'static str,
    pub copy_icon_model: &'static str,
    pub copy_icon_thresholds: &'static str,
    pub fallback_model: &'static str,
    pub fallback_pca: &'static str,
    pub fallback_thresholds: &'static str,
    pub max_input_height_ratio: f64,
    pub default_separator: &'static str,
    pub space_after_sep: bool,
    pub wait_after_click_ms: u64,
    pub poll_retries: u32,
    pub poll_interval_ms: u64,
    pub require_visual_or_clipboard: bool,
    pub default_submit_mode: &'static str,
    pub empty_text_code: &'static str,
    pub copy_not_found_code: &'static str,
    pub target_input_not_found_code: &'static str,
    pub target_send_not_found_code: &'static str,
}

pub const RELAY_POLICY_V1: RelayPolicy = RelayPolicy {
    schema_version: "nn-relay-policy-v1",
    pca_path: "track2_hierarchical/pca/vit-pca-20d-v6.json",
    copy_icon_model: "track7_relay/mac-copy-icon-v1.nnbin",
    copy_icon_thresholds: "track7_relay/mac-copy-icon-v1-thresholds.json",
    fallback_model: "track1_flat/mac-base-wechat-v2.nnbin",
    fallback_pca: "track1_flat/vit-pca-20d-v2.json",
    fallback_thresholds: "track1_flat/mac-base-v2-thresholds.json",
    max_input_height_ratio: 0.45,
    default_separator: ":",
    space_after_sep: false,
    wait_after_click_ms: 450,
    poll_retries: 3,
    poll_interval_ms: 300,
    require_visual_or_clipboard: true,
    default_submit_mode: "click_send_button",
    empty_text_code: "EMPTY_COPIED_TEXT",
    copy_not_found_code: "COPY_ICON_NOT_FOUND",
    target_input_not_found_code: "TARGET_INPUT_NOT_FOUND",
    target_send_not_found_code: "TARGET_SEND_NOT_FOUND",
};

pub const RELAY_QUOTE_MODES: &[(&str, &str)] = &[
    ("inline", "{prefix}{sep}{space}{text}"),
    ("newline", "{prefix}{sep}\n{text}"),
    ("blockquote", "{prefix}{sep}\n> {text}"),
];

// =====================================================================
// 7. Table-Engine Evaluators (Zero Hand-Written Policy Branches)
// =====================================================================

#[derive(Clone, Copy, Debug)]
pub struct WriteGuardInput<'a> {
    pub header_writable: bool,
    pub chat_title: &'a str,
    pub allowlist: &'a [&'a str],
}

fn deny_not_writable(input: &WriteGuardInput<'_>) -> bool {
    !input.header_writable
}

fn deny_not_allowlisted(input: &WriteGuardInput<'_>) -> bool {
    !input
        .allowlist
        .iter()
        .any(|needle| input.chat_title.contains(needle))
}

pub const fn wechat_write_guards<'a>() -> [DenyGuard<WriteGuardInput<'a>>; 2] {
    [
        (deny_not_writable, BLOCKED_READ_ONLY_CHAT),
        (deny_not_allowlisted, BLOCKED_READ_ONLY_CHAT),
    ]
}

/// Evaluate WeChat write safety strictly through `appsdk_table_engine::eval_deny_guards`.
pub fn eval_wechat_write_guard(
    header_writable: bool,
    chat_title: &str,
    allowlist: &[&str],
) -> Result<&'static str, String> {
    let ctx = WriteGuardInput {
        header_writable,
        chat_title,
        allowlist,
    };
    let guards = wechat_write_guards();
    eval_deny_guards(&ctx, &guards)?;
    Ok(ALLOW_FILE_HELPER)
}

#[derive(Clone, Copy, Debug)]
pub struct SliderGuardRow {
    pub found: bool,
    pub disabled: bool,
    pub allow: bool,
    pub code: &'static str,
}

pub const SLIDER_WRITE_RULES: &[SliderGuardRow] = &[
    SliderGuardRow { found: false, disabled: false, allow: false, code: "SLIDER_NOT_FOUND" },
    SliderGuardRow { found: false, disabled: true, allow: false, code: "SLIDER_NOT_FOUND" },
    SliderGuardRow { found: true, disabled: true, allow: false, code: "BLOCKED_DISABLED_SLIDER" },
    SliderGuardRow { found: true, disabled: false, allow: true, code: "ALLOW_SLIDER_DRAG" },
];

/// Evaluate slider write permission strictly through `appsdk_table_engine::decide`.
pub fn eval_slider_guard_with_table(
    rules: &[SliderGuardRow],
    found: bool,
    disabled: bool,
) -> Result<&'static str, &'static str> {
    let plans = decide(
        rules,
        Mode::Unique,
        |r| r.found == found && r.disabled == disabled,
        |r| if r.allow { Ok(r.code) } else { Err(r.code) },
    )?;
    Ok(plans[0])
}

pub fn eval_slider_guard(found: bool, disabled: bool) -> Result<&'static str, &'static str> {
    eval_slider_guard_with_table(SLIDER_WRITE_RULES, found, disabled)
}

/// Dispatch an intent name strictly through `appsdk_table_engine::decide`.
pub fn dispatch_intent_with_table(
    rules: &[DecisionRow],
    intent: &str,
) -> Result<DecisionRow, &'static str> {
    let plans = decide(
        rules,
        Mode::Unique,
        |r| r.state == "Ready" && r.fact == intent,
        |r| Ok(*r),
    )?;
    Ok(plans[0])
}

pub fn dispatch_intent(intent: &str) -> Result<DecisionRow, &'static str> {
    dispatch_intent_with_table(INTENT_DISPATCH_DECISIONS, intent)
}

/// Look up a single HTTP route protocol row strictly through `appsdk_table_engine::find_rule`.
pub fn lookup_http_route(wire_key: &str) -> Result<Option<&'static ProtocolRow>, &'static str> {
    find_rule(GUI_HTTP_ROUTES, |r| r.wire == wire_key)
}

/// Look up whether an app routes to a flat model override strictly through `appsdk_table_engine::find_rule`.
pub fn lookup_flat_app_override(
    app: &str,
) -> Result<Option<&'static (&'static str, &'static str)>, &'static str> {
    let key = app.trim();
    find_rule(FLAT_APP_OVERRIDES, |r| r.0 == key)
}

/// True when `app` matches `FLAT_APP_OVERRIDES`.
pub fn is_flat_override_app(app: &str) -> bool {
    matches!(lookup_flat_app_override(app), Ok(Some(_)))
}

/// True when `app` matches `REDACTED_APPS` strictly through `appsdk_table_engine::find_rule`.
pub fn is_redacted_app(app: &str) -> bool {
    let key = app.trim();
    matches!(find_rule(REDACTED_APPS, |r| *r == key), Ok(Some(_)))
}

/// Look up a WeChat login dispatch row strictly through `appsdk_table_engine::decide`.
pub fn lookup_wechat_login_dispatch(
    state: &str,
    click_login: bool,
) -> Result<DecisionRow, &'static str> {
    let click_fact = if click_login {
        "click_login_true"
    } else {
        "click_login_false"
    };
    let plans = decide(
        WECHAT_LOGIN_DISPATCH_DECISIONS,
        Mode::Unique,
        |r| r.state == state && r.fact == click_fact,
        |r| Ok(*r),
    )?;
    Ok(plans[0])
}

/// Resolve hierarchical backtrack decision strictly through `appsdk_table_engine::decide`.
pub fn eval_hier_backtrack(pass_state: &str, trigger: &str) -> Result<DecisionRow, &'static str> {
    let plans = decide(
        HIER_BACKTRACK_DECISIONS,
        Mode::Unique,
        |r| r.state == pass_state && r.fact == trigger,
        |r| Ok(*r),
    )?;
    Ok(plans[0])
}

/// Resolve composer routing strictly through `appsdk_table_engine::decide`.
pub fn eval_composer_routing_with_table(
    rules: &[DecisionRow],
    primary_found: bool,
    input_height_ratio: f64,
    max_ratio: f64,
) -> Result<DecisionRow, &'static str> {
    let fact = if !primary_found {
        "primary_input_missing"
    } else if input_height_ratio > max_ratio {
        "input_exceeds_height_ratio"
    } else {
        "input_within_height_ratio"
    };
    let plans = decide(
        rules,
        Mode::Unique,
        |r| r.state == "PrimaryHier" && r.fact == fact,
        |r| Ok(*r),
    )?;
    Ok(plans[0])
}

pub fn eval_composer_routing(
    primary_found: bool,
    input_height_ratio: f64,
) -> Result<DecisionRow, &'static str> {
    eval_composer_routing_with_table(
        COMPOSER_ROUTING_DECISIONS,
        primary_found,
        input_height_ratio,
        RELAY_POLICY_V1.max_input_height_ratio,
    )
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DualThumbOrderOp {
    Keep,
    Clamp,
    Swap,
}

#[derive(Clone, Copy, Debug)]
pub struct DualThumbOrderRule {
    pub relation: &'static str,
    pub op: DualThumbOrderOp,
    pub action: &'static str,
}

pub const DUAL_THUMB_ORDER_RULES: &[DualThumbOrderRule] = &[
    DualThumbOrderRule { relation: "low_below_high", op: DualThumbOrderOp::Keep, action: "KEEP_ORDER" },
    DualThumbOrderRule { relation: "low_equals_high", op: DualThumbOrderOp::Clamp, action: "CLAMP_NON_CROSSING" },
    DualThumbOrderRule { relation: "low_above_high", op: DualThumbOrderOp::Swap, action: "SWAP_OR_REJECT_CROSSING" },
];

/// Evaluate dual-thumb non-crossing order strictly through `appsdk_table_engine::decide`.
pub fn eval_dual_thumb_order_with_table(
    rules: &[DualThumbOrderRule],
    low: f64,
    high: f64,
) -> Result<(f64, f64, &'static str), &'static str> {
    let relation = if low < high {
        "low_below_high"
    } else if low == high {
        "low_equals_high"
    } else {
        "low_above_high"
    };
    let plans = decide(
        rules,
        Mode::Unique,
        |r| r.relation == relation,
        |r| Ok((r.op, r.action)),
    )?;
    let (op, action) = plans[0];
    let (out_low, out_high) = match op {
        DualThumbOrderOp::Keep | DualThumbOrderOp::Clamp => (low, high),
        DualThumbOrderOp::Swap => (high, low),
    };
    Ok((out_low, out_high, action))
}

pub fn eval_dual_thumb_order(low: f64, high: f64) -> Result<(f64, f64, &'static str), &'static str> {
    eval_dual_thumb_order_with_table(DUAL_THUMB_ORDER_RULES, low, high)
}

#[derive(Clone, Copy, Debug)]
pub struct ThresholdGateRow {
    pub passes_score: bool,
    pub passes_margin: bool,
    pub admit: bool,
    pub code: &'static str,
}

pub const THRESHOLD_GATE_RULES: &[ThresholdGateRow] = &[
    ThresholdGateRow { passes_score: false, passes_margin: false, admit: false, code: "REJECT_BELOW_THRESHOLD" },
    ThresholdGateRow { passes_score: false, passes_margin: true, admit: false, code: "REJECT_BELOW_THRESHOLD" },
    ThresholdGateRow { passes_score: true, passes_margin: false, admit: false, code: "REJECT_BELOW_MARGIN" },
    ThresholdGateRow { passes_score: true, passes_margin: true, admit: true, code: "ADMIT_ABOVE_GATE" },
];

/// Evaluate a continuous score + margin against a cold threshold gate table.
pub fn eval_threshold_gate_with_table(
    rules: &[ThresholdGateRow],
    score: f64,
    min_score: f64,
    margin: f64,
    min_margin: f64,
) -> Result<&'static str, &'static str> {
    let passes_score = score >= min_score;
    let passes_margin = margin >= min_margin;
    let plans = decide(
        rules,
        Mode::Unique,
        |r| r.passes_score == passes_score && r.passes_margin == passes_margin,
        |r| if r.admit { Ok(r.code) } else { Err(r.code) },
    )?;
    Ok(plans[0])
}

pub fn eval_threshold_gate(
    score: f64,
    min_score: f64,
    margin: f64,
    min_margin: f64,
) -> Result<&'static str, &'static str> {
    eval_threshold_gate_with_table(THRESHOLD_GATE_RULES, score, min_score, margin, min_margin)
}

/// Validate complete finite policy domains at startup before opening capture or HTTP handles.
pub fn validate_policies() -> Result<(), String> {
    for found in [false, true] {
        for disabled in [false, true] {
            let _ = eval_slider_guard(found, disabled);
        }
    }
    for row in INTENT_DISPATCH_DECISIONS {
        dispatch_intent(row.fact).map_err(|e| format!("{}: {e}", row.fact))?;
    }
    for row in WECHAT_LOGIN_DISPATCH_DECISIONS {
        let click = row.fact == "click_login_true";
        lookup_wechat_login_dispatch(row.state, click)
            .map_err(|e| format!("{} {click}: {e}", row.state))?;
    }
    for row in GUI_HTTP_ROUTES {
        lookup_http_route(row.wire)
            .map_err(|e| format!("{}: {e}", row.wire))?
            .ok_or_else(|| format!("missing route {}", row.wire))?;
    }
    Ok(())
}

// =====================================================================
// 8. Cold-Table Mutation Verification Tests
// =====================================================================

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mutating_allowlist_flips_wechat_write_outcome() {
        assert_eq!(
            eval_wechat_write_guard(true, "文件传输助手", WRITABLE_ALLOWLIST),
            Ok(ALLOW_FILE_HELPER)
        );
        assert_eq!(
            eval_wechat_write_guard(true, "测试群聊(5)", WRITABLE_ALLOWLIST),
            Err(BLOCKED_READ_ONLY_CHAT.to_string())
        );
        // Mutating only the cold allowlist flips admit <-> block with zero code changes.
        let mutated_allow = &["测试群聊"];
        assert_eq!(
            eval_wechat_write_guard(true, "文件传输助手", mutated_allow),
            Err(BLOCKED_READ_ONLY_CHAT.to_string())
        );
        assert_eq!(
            eval_wechat_write_guard(true, "测试群聊(5)", mutated_allow),
            Ok(ALLOW_FILE_HELPER)
        );
        assert_eq!(
            eval_wechat_write_guard(false, "测试群聊(5)", mutated_allow),
            Err(BLOCKED_READ_ONLY_CHAT.to_string())
        );
    }

    #[test]
    fn mutating_slider_guard_row_flips_disabled_block_vs_allow() {
        assert_eq!(eval_slider_guard(true, true), Err("BLOCKED_DISABLED_SLIDER"));
        assert_eq!(eval_slider_guard(true, false), Ok("ALLOW_SLIDER_DRAG"));
        assert_eq!(eval_slider_guard(false, false), Err("SLIDER_NOT_FOUND"));

        let mut mutated = SLIDER_WRITE_RULES.to_vec();
        for row in &mut mutated {
            if row.found && row.disabled {
                row.allow = true;
                row.code = "ALLOW_OVERRIDE_DISABLED";
            }
        }
        assert_eq!(
            eval_slider_guard_with_table(&mutated, true, true),
            Ok("ALLOW_OVERRIDE_DISABLED")
        );
    }

    #[test]
    fn mutating_dual_thumb_order_row_flips_crossing_outcome() {
        assert_eq!(eval_dual_thumb_order(0.2, 0.8), Ok((0.2, 0.8, "KEEP_ORDER")));
        assert_eq!(eval_dual_thumb_order(0.5, 0.5), Ok((0.5, 0.5, "CLAMP_NON_CROSSING")));
        assert_eq!(
            eval_dual_thumb_order(0.9, 0.3),
            Ok((0.3, 0.9, "SWAP_OR_REJECT_CROSSING"))
        );

        let mut mutated = DUAL_THUMB_ORDER_RULES.to_vec();
        for row in &mut mutated {
            if row.relation == "low_above_high" {
                row.op = DualThumbOrderOp::Keep;
                row.action = "KEEP_RAW_FOR_TEST";
            }
        }
        assert_eq!(
            eval_dual_thumb_order_with_table(&mutated, 0.9, 0.3),
            Ok((0.9, 0.3, "KEEP_RAW_FOR_TEST"))
        );
    }

    #[test]
    fn intent_dispatch_lookup_and_table_mutation_and_ambiguity() {
        let slider = dispatch_intent("slider.set_value").expect("slider intent");
        assert_eq!(slider.op, "mouse.drag");
        let reply = dispatch_intent("wechat.reply_message").expect("wechat reply intent");
        assert_eq!(reply.op, "mouse.click,key.combo,key.tap,text.input");
        assert_eq!(dispatch_intent("no.such.intent"), Err("TABLE_NO_MATCH"));

        let mut mutated = INTENT_DISPATCH_DECISIONS.to_vec();
        for row in &mut mutated {
            if row.fact == "slider.set_value" {
                row.op = "mouse.click";
            }
        }
        assert_eq!(
            dispatch_intent_with_table(&mutated, "slider.set_value").unwrap().op,
            "mouse.click"
        );

        mutated.push(DecisionRow {
            state: "Ready",
            fact: "slider.set_value",
            op: "mouse.drag",
            escalation: "dup",
        });
        assert_eq!(
            dispatch_intent_with_table(&mutated, "slider.set_value"),
            Err("TABLE_RULE_AMBIGUOUS")
        );
    }

    #[test]
    fn mutating_threshold_gate_row_flips_accept_vs_reject() {
        assert_eq!(
            eval_threshold_gate(0.30, 0.25, 0.80, 0.75),
            Ok("ADMIT_ABOVE_GATE")
        );
        assert_eq!(
            eval_threshold_gate(0.20, 0.25, 0.80, 0.75),
            Err("REJECT_BELOW_THRESHOLD")
        );
        assert_eq!(
            eval_threshold_gate(0.30, 0.25, 0.40, 0.75),
            Err("REJECT_BELOW_MARGIN")
        );

        let mut mutated = THRESHOLD_GATE_RULES.to_vec();
        for row in &mut mutated {
            if row.passes_score && !row.passes_margin {
                row.admit = true;
                row.code = "ADMIT_SCORE_ONLY";
            }
        }
        assert_eq!(
            eval_threshold_gate_with_table(&mutated, 0.30, 0.25, 0.40, 0.75),
            Ok("ADMIT_SCORE_ONLY")
        );
    }

    #[test]
    fn composer_routing_and_policies_validate() {
        validate_policies().expect("static policy domains valid");
        assert_eq!(
            eval_composer_routing(true, 0.30).unwrap().op,
            "USE_PRIMARY_HIER_V4"
        );
        assert_eq!(
            eval_composer_routing(true, 0.50).unwrap().op,
            "FALLBACK_FLAT_WECHAT_V2"
        );
        assert_eq!(
            eval_composer_routing(false, 0.10).unwrap().op,
            "FALLBACK_FLAT_WECHAT_V2"
        );
        assert_eq!(
            lookup_http_route("POST /v1/plan").unwrap().unwrap().op,
            "service.plan"
        );
        assert_eq!(HIER_POLICY_V4.schema_version, "hierarchical-v4");
        assert!(is_flat_override_app("微信"));
        assert!(is_flat_override_app("WeChat"));
        assert!(!is_flat_override_app("Safari"));
        assert!(is_redacted_app("微信"));
        assert!(!is_redacted_app("Safari"));
        assert_eq!(
            lookup_flat_app_override("WeChat").unwrap().unwrap().1,
            FLAT_WECHAT_MODEL
        );
    }
}
