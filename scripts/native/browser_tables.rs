// Source-of-truth single-table declarations for nn-browser.
// All domain objects, relations, state transitions, decision tables, resource lifecycles,
// and runtime config keys live in this file and are audited via table_tool.py.

// Shared with the physical WAIT_VISUAL_SETTLE gate.
pub const MAX_CONSECUTIVE_WAITS: i64 = 2;
pub const MAX_FEED_CRUISE_STEPS: i64 = 300;
pub const MAX_FEED_DETAIL_SCROLLS: usize = 3;
pub const MAX_STREAM_STALL_WINDOWS: i64 = 3;
pub const MAX_ARMED_EDGE_WAITS: i64 = 12;

// WHEN event -> required first observation. No implicit time budget.
pub const TRIGGER_BASELINES: &[(&str,&str)] = &[
    ("appeared","absent"), ("enabled","disabled"), ("timer","enabled"),
    ("statusAppeared","statusAbsent"),
];
pub const MAX_TRIGGER_MS: u64 = 30_000;

// Only protocol codes may enter persistent diagnostics, never driver text or URLs.
pub const DRIVER_ERROR_CODES: &[&str] = &[
    "BAD_JSON", "INVALID_PROFILE_IDENTIFIER", "INVALID_PROFILE_TIER", "OPEN_FAILED", "SESSION_OPEN_ERROR",
    "EGO_PROFILE_IS_DEFAULT", "INVALID_EGO_PROFILE", "EGO_PROFILE_NOT_FOUND",
    "INVALID_WEB_SEARCH", "INVALID_MEDIA_SEARCH", "EGO_RUNTIME_REQUIRED",
    "NO_ACTIVE_SESSION", "OBSERVATION_INCOMPLETE", "UNKNOWN_CMD",
    "VAULT_HANDLE_UNRESOLVED", "CONTEXT_STACK_OVERFLOW",
    "UNAUTHORIZED_ATTACHMENT", "ATTACHMENT_FILE_MISSING",
];

#[derive(Clone, Debug, PartialEq)]
pub struct ElementRelation {
    pub kind: &'static str,
    pub operation: &'static str,
}

pub const ELEMENT_RELATIONS: &[ElementRelation] = &[
    ElementRelation { kind:"sameOwner", operation:"BIND_UNIQUE_OWNER" },
];

// The public form and the OPEN observation plan project the same rows.
#[derive(Debug, Eq, PartialEq, Hash)]
pub struct ElementProperty {
    pub property: &'static str,
    pub operation: &'static str,
    pub selector: &'static str,
    pub attribute: Option<&'static str>,
}

const BUTTONS: &str = r#"button,[role="button"]"#;
pub const ELEMENT_PROPERTIES: &[ElementProperty] = &[
    ElementProperty { property:"visible", operation:"READ_EXPOSURE", selector:"*", attribute:None },
    ElementProperty { property:"enabled", operation:"READ_ENABLED", selector:"button,input,textarea,select", attribute:None },
    ElementProperty { property:"checked", operation:"READ_CHECKED", selector:r#"input[type="checkbox"],input[type="radio"]"#, attribute:None },
    ElementProperty { property:"selected", operation:"READ_ARIA_BOOL", selector:r#"[role="tab"],[role="option"]"#, attribute:Some("aria-selected") },
    ElementProperty { property:"expanded", operation:"READ_ARIA_BOOL", selector:BUTTONS, attribute:Some("aria-expanded") },
    ElementProperty { property:"pressed", operation:"READ_ARIA_BOOL", selector:BUTTONS, attribute:Some("aria-pressed") },
    ElementProperty { property:"focused", operation:"READ_FOCUS", selector:"*", attribute:None },
];

pub const RECOVERY_STABLE_MS: u64 = 300;
pub const RECOVERY_MAX_MS: u64 = 120_000;

#[derive(Clone, Copy, PartialEq)]
pub enum RiskObservation { Active, Unconfirmed, Cleared }

impl RiskObservation {
    pub fn reason(self) -> &'static str {
        match self {
            Self::Active => "RISK_CONTROL_DETECTED",
            Self::Unconfirmed => "RISK_CONTROL_UNCONFIRMED",
            Self::Cleared => "RISK_CONTROL_CLEARED",
        }
    }
}

// Strong Kleene order. AND takes the minimum, OR the maximum.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Ord, PartialOrd)]
pub enum Truth { False, Unknown, True }

impl Truth {
    pub fn invert(self) -> Self {
        match self {
            Self::False => Self::True,
            Self::Unknown => Self::Unknown,
            Self::True => Self::False,
        }
    }
}

#[derive(Clone, Copy)]
pub enum StatusDecision { Wait, Click, Unknown, Unchanged, Mismatch, Blocked, Expired, Preexisting, NoProof, Limit, NoSource, Timeout }

impl StatusDecision {
    pub fn rule(self) -> (BrowserOp, &'static str) {
        use BrowserOp::*;
        match self {
            Self::Wait => (WaitVisualSettle, "EDGE_WAIT"),
            Self::Timeout => (StopUnachievable, "TRIGGER_TIMEOUT"),
            Self::Limit => (StopUnachievable, "WAIT_LIMIT_REACHED"),
            Self::NoSource => (StopUnachievable, "WAIT_SOURCE_MISSING"),
            Self::Click => (MouseClickAt, "EDGE_CONFIRMED"),
            Self::Unknown => (StopUnachievable, "EDGE_UNKNOWN"),
            Self::Unchanged => (StopUnachievable, "EDGE_NOT_OBSERVED"),
            Self::Mismatch => (StopUnachievable, "STATUS_NOT_MATCHED"),
            Self::Blocked => (StopUnachievable, "EDGE_TARGET_UNAVAILABLE"),
            Self::Expired => (StopUnachievable, "EDGE_EXPIRED"),
            Self::Preexisting => (StopUnachievable, "EDGE_PROOF_PREEXISTING"),
            Self::NoProof => (StopUnachievable, "EDGE_POSTCONDITION_MISSING"),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum BrowserOp {
    ObserveViewport,
    ExtractViewportBatch,
    MouseClickAt,
    MouseHoverAt,
    KeyTypeText,
    KeyPressCombo,
    WheelScroll,
    BrowserNavOp,
    WaitVisualSettle,
    StopAchieved,
    PauseNeedsHuman,
    StopUnachievable,
}

impl BrowserOp {
    pub const ALL: [BrowserOp; 12] = [
        BrowserOp::ObserveViewport,
        BrowserOp::ExtractViewportBatch,
        BrowserOp::MouseClickAt,
        BrowserOp::MouseHoverAt,
        BrowserOp::KeyTypeText,
        BrowserOp::KeyPressCombo,
        BrowserOp::WheelScroll,
        BrowserOp::BrowserNavOp,
        BrowserOp::WaitVisualSettle,
        BrowserOp::StopAchieved,
        BrowserOp::PauseNeedsHuman,
        BrowserOp::StopUnachievable,
    ];

    pub fn as_str(&self) -> &'static str {
        match self {
            BrowserOp::ObserveViewport => "OBSERVE_VIEWPORT",
            BrowserOp::ExtractViewportBatch => "EXTRACT_VIEWPORT_BATCH",
            BrowserOp::MouseClickAt => "MOUSE_CLICK_AT",
            BrowserOp::MouseHoverAt => "MOUSE_HOVER_AT",
            BrowserOp::KeyTypeText => "KEY_TYPE_TEXT",
            BrowserOp::KeyPressCombo => "KEY_PRESS_COMBO",
            BrowserOp::WheelScroll => "WHEEL_SCROLL",
            BrowserOp::BrowserNavOp => "BROWSER_NAV_OP",
            BrowserOp::WaitVisualSettle => "WAIT_VISUAL_SETTLE",
            BrowserOp::StopAchieved => "STOP_ACHIEVED",
            BrowserOp::PauseNeedsHuman => "PAUSE_NEEDS_HUMAN",
            BrowserOp::StopUnachievable => "STOP_UNACHIEVABLE",
        }
    }

    pub fn from_str(raw: &str) -> Option<BrowserOp> {
        match raw {
            "OBSERVE_VIEWPORT" => Some(BrowserOp::ObserveViewport),
            "EXTRACT_VIEWPORT_BATCH" => Some(BrowserOp::ExtractViewportBatch),
            "MOUSE_CLICK_AT" => Some(BrowserOp::MouseClickAt),
            "MOUSE_HOVER_AT" => Some(BrowserOp::MouseHoverAt),
            "KEY_TYPE_TEXT" => Some(BrowserOp::KeyTypeText),
            "KEY_PRESS_COMBO" => Some(BrowserOp::KeyPressCombo),
            "WHEEL_SCROLL" => Some(BrowserOp::WheelScroll),
            "BROWSER_NAV_OP" => Some(BrowserOp::BrowserNavOp),
            "WAIT_VISUAL_SETTLE" => Some(BrowserOp::WaitVisualSettle),
            "STOP_ACHIEVED" => Some(BrowserOp::StopAchieved),
            "PAUSE_NEEDS_HUMAN" => Some(BrowserOp::PauseNeedsHuman),
            "STOP_UNACHIEVABLE" => Some(BrowserOp::StopUnachievable),
            _ => None,
        }
    }

    pub fn index(&self) -> usize {
        match self {
            BrowserOp::ObserveViewport => 0,
            BrowserOp::ExtractViewportBatch => 1,
            BrowserOp::MouseClickAt => 2,
            BrowserOp::MouseHoverAt => 3,
            BrowserOp::KeyTypeText => 4,
            BrowserOp::KeyPressCombo => 5,
            BrowserOp::WheelScroll => 6,
            BrowserOp::BrowserNavOp => 7,
            BrowserOp::WaitVisualSettle => 8,
            BrowserOp::StopAchieved => 9,
            BrowserOp::PauseNeedsHuman => 10,
            BrowserOp::StopUnachievable => 11,
        }
    }

    pub fn is_terminal(&self) -> bool {
        matches!(
            self,
            BrowserOp::StopAchieved | BrowserOp::PauseNeedsHuman | BrowserOp::StopUnachievable
        )
    }

    pub fn requires_target_element(&self) -> bool {
        matches!(self, BrowserOp::MouseClickAt | BrowserOp::MouseHoverAt)
    }
}

pub const CIRCUIT_BREAKER_MAX_REFUSALS: i64 = 4;
pub const DEFAULT_MAX_STEPS: i64 = 48;
pub const MAX_PAGED_SEARCH_STEPS: i64 = 480;

// Goal effects and possible semantic links. Links do not authorize or order actions.
// Training coverage comes only from the matching curriculum rows in behavior-report.
pub const BROWSER_BEHAVIORS: &[(&str, &str, &str, &[&str])] = &[
    ("read", "interaction", "目标对象的内容或状态已取得", &[]),
    ("click", "interaction", "指定对象收到激活事件", &[]),
    ("hover", "interaction", "指定区域悬停后出现预期内容", &[]),
    ("input", "interaction", "同一编辑宿主聚焦后内容与目标一致", &["click"]),
    ("select", "interaction", "单选、多选或开关状态符合要求", &["click", "read"]),
    ("scroll", "interaction", "指定滚动容器推进或到达边界", &[]),
    ("drag", "interaction", "滑块读数、拖放位置或排列已改变", &["read"]),
    ("dismiss", "interaction", "指定浮层消失且目标区域恢复可用", &["click"]),
    ("expand", "interaction", "菜单、折叠区或详情处于要求状态", &["click", "hover", "read"]),
    ("navigate", "navigation", "打开链接、返回、前进或刷新后目标页面就绪", &["click", "read"]),
    ("switch_context", "navigation", "新建、切换或关闭后活动标签、窗口和页面正确", &["navigate"]),
    ("find", "information", "页内查找定位到当前匹配项或确认范围内无匹配", &["input", "scroll", "read"]),
    ("search", "information", "结果区与当前查询及范围绑定", &["input", "click", "read"]),
    ("refine", "information", "筛选和排序条件在更新后的结果中生效", &["select", "input", "read"]),
    ("paginate", "information", "页码、游标或可见条目发生预期推进", &["click", "scroll", "read"]),
    ("collect", "information", "同一范围内去重条目达到要求并可追溯来源", &["read", "paginate"]),
    ("clipboard", "editing", "选择、复制或粘贴的授权内容与目标一致", &["select", "input", "read"]),
    ("edit", "editing", "插入、替换、删除、撤销或重做后的内容符合要求", &["input", "read"]),
    ("form", "editing", "各字段及校验状态符合要求，提交需另行授权", &["input", "select", "read"]),
    ("upload", "transfer", "指定附件归属正确且页面确认接收", &["click", "read"]),
    ("download", "transfer", "指定资源下载完成并有产物证据", &["click", "read"]),
    ("media", "content", "播放、暂停、进度、音量或全屏状态符合要求", &["click", "drag", "read"]),
    ("view", "content", "缩放、阅读模式或页面显示状态符合要求", &["read"]),
    ("organize", "content", "书签、历史或阅读列表中的指定条目状态符合要求", &["read", "click"]),
    ("submit", "effect", "已获授权的保存、提交、发送或发布获得对应回执", &["click", "read"]),
    ("social", "effect", "已获授权的收藏、关注或互动状态经重观测确认", &["click", "read"]),
    ("transaction", "effect", "购物车或订单草稿符合要求，支付前停止", &["select", "form", "read"]),
    ("access", "boundary", "遇登录、验证、敏感授权或风控停止并记录原因", &["control"]),
    ("control", "control", "等待、重观测、达成、人工交接或不可达", &[]),
];
pub const MIN_EXPOSED_SIDE_PX: f64 = 4.0;
pub const MIN_EFFECTIVE_OPACITY: f64 = 0.05;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ProfileTier {
    Ephemeral,
    ScopedAccount,
}

impl ProfileTier {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Ephemeral => "Tier0_Ephemeral",
            Self::ScopedAccount => "Tier1_ScopedAccount",
        }
    }

    pub fn allows_scoped_auth(self) -> bool {
        matches!(self, Self::ScopedAccount)
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ProfileGateError {
    MissingProfileId,
    ForbiddenDefaultProfile(String),
    InvalidProfileCharacters(String),
    InvalidProfileTier(String),
}

impl ProfileGateError {
    pub fn code(&self) -> &'static str {
        match self {
            ProfileGateError::MissingProfileId => "MISSING_ISOLATED_PROFILE",
            ProfileGateError::ForbiddenDefaultProfile(_) => "FORBIDDEN_DEFAULT_PROFILE",
            ProfileGateError::InvalidProfileCharacters(_) => "INVALID_PROFILE_IDENTIFIER",
            ProfileGateError::InvalidProfileTier(_) => "INVALID_PROFILE_TIER",
        }
    }

    pub fn message(&self) -> String {
        match self {
            ProfileGateError::MissingProfileId => {
                "BrowserGoalSpec requires an explicit isolated profileId; empty profileId is refused."
                    .to_string()
            }
            ProfileGateError::ForbiddenDefaultProfile(raw) => format!(
                "profileId '{}' is forbidden; nn-browser never opens Default or personal profiles.",
                raw
            ),
            ProfileGateError::InvalidProfileCharacters(raw) => format!(
                "profileId '{}' contains unsafe characters; use [A-Za-z0-9._-]+ only.",
                raw
            ),
            ProfileGateError::InvalidProfileTier(raw) => format!(
                "profileTier '{}' is invalid; expected Tier0_Ephemeral or Tier1_ScopedAccount.",
                raw
            ),
        }
    }
}

pub fn validate_isolated_profile_id(raw: &str) -> Result<String, ProfileGateError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(ProfileGateError::MissingProfileId);
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower == "default"
        || lower == "profile 1"
        || lower == "profile_1"
        || lower == "personal"
        || lower == "system"
        || lower == "user"
    {
        return Err(ProfileGateError::ForbiddenDefaultProfile(
            trimmed.to_string(),
        ));
    }
    if !trimmed
        .chars()
        .all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' || ch == '.')
    {
        return Err(ProfileGateError::InvalidProfileCharacters(
            trimmed.to_string(),
        ));
    }
    Ok(trimmed.to_string())
}

pub fn classify_isolated_profile(
    raw: &str,
    explicit_tier: Option<&str>,
) -> Result<(String, ProfileTier), ProfileGateError> {
    let id = validate_isolated_profile_id(raw)?;
    let lower = id.to_ascii_lowercase();
    if lower == "media-default" {
        if matches!(explicit_tier, Some("scoped_account" | "Tier1_ScopedAccount")) {
            return Err(ProfileGateError::InvalidProfileTier(
                "media-default cannot be elevated to Tier1_ScopedAccount".to_string(),
            ));
        }
        return Ok((id, ProfileTier::Ephemeral));
    }
    let tier = match explicit_tier {
        Some("scoped_account" | "Tier1_ScopedAccount") => ProfileTier::ScopedAccount,
        Some("ephemeral" | "Tier0_Ephemeral") => ProfileTier::Ephemeral,
        Some(other) => return Err(ProfileGateError::InvalidProfileTier(other.to_string())),
        None if (lower.starts_with("scoped-") || lower.starts_with("acct-")) && id.len() >= 8 => {
            ProfileTier::ScopedAccount
        }
        None => ProfileTier::Ephemeral,
    };
    Ok((id, tier))
}

pub fn is_vault_handle(raw: &str) -> bool {
    let Some(rest) = raw.strip_prefix("vault://") else {
        return false;
    };
    !rest.is_empty()
        && !rest.starts_with('/')
        && !rest.chars().any(|c| c.is_whitespace() || c.is_control())
}

pub fn is_secret_slot_name(slot: &str) -> bool {
    let s = slot.trim().to_ascii_lowercase();
    matches!(
        s.as_str(),
        "password"
            | "passwd"
            | "pwd"
            | "secret"
            | "passcode"
            | "api_key"
            | "apikey"
            | "access_token"
            | "otp"
            | "otp_code"
    )
}

#[allow(dead_code)]
#[derive(Clone, Copy, Debug)]
pub struct ObjectRow {
    pub object: &'static str,
    pub idfield: &'static str,
    pub authoritystore: &'static str,
    pub derivedviews: &'static str,
    pub owner: &'static str,
    pub stateful: &'static str,
}

#[allow(dead_code)]
#[derive(Clone, Copy, Debug)]
pub struct RelationRow {
    pub from: &'static str,
    pub relation: &'static str,
    pub to: &'static str,
    pub cardinality: &'static str,
    pub direction: &'static str,
    pub cascade: &'static str,
}

#[allow(dead_code)]
#[derive(Clone, Copy, Debug)]
pub struct TransitionRow {
    pub from: &'static str,
    pub op: &'static str,
    pub guard: &'static str,
    pub to: &'static str,
    pub emit: &'static str,
}

#[allow(dead_code)]
#[derive(Clone, Copy, Debug)]
pub struct DecisionRow {
    pub state: &'static str,
    pub fact: &'static str,
    pub op: &'static str,
    pub escalation: &'static str,
}

#[allow(dead_code)]
#[derive(Clone, Copy, Debug)]
pub struct ResourceRow {
    pub resource: &'static str,
    pub owner: &'static str,
    pub concurrencyrule: &'static str,
    pub acquireat: &'static str,
    pub releaseat: &'static str,
    pub recovery: &'static str,
}

pub type ConfigRow = (
    &'static str,
    &'static str,
    &'static str,
    &'static str,
    &'static str,
    &'static str,
);

// @table:objects module=nn-browser
pub const BROWSER_OBJECTS: &[ObjectRow] = &[
    ObjectRow {
        object: "BrowserTask",
        idfield: "run_id",
        authoritystore: "sqlite:episodes",
        derivedviews: "trace_json",
        owner: "nn-browser",
        stateful: "yes",
    },
    ObjectRow {
        object: "ViewportFrame",
        idfield: "frame_id",
        authoritystore: "sqlite:viewport_frames",
        derivedviews: "candidate_context",
        owner: "nn-browser",
        stateful: "no",
    },
    ObjectRow {
        object: "ViewportElement",
        idfield: "elem_row_id",
        authoritystore: "sqlite:viewport_elements",
        derivedviews: "feature_vector_64",
        owner: "nn-browser",
        stateful: "no",
    },
    ObjectRow {
        object: "GoalCondition",
        idfield: "cond_row_id",
        authoritystore: "sqlite:goal_ledger",
        derivedviews: "goal_summary",
        owner: "nn-browser",
        stateful: "no",
    },
    ObjectRow {
        object: "ActionReceipt",
        idfield: "receipt_id",
        authoritystore: "sqlite:receipts",
        derivedviews: "delta_audit",
        owner: "nn-browser",
        stateful: "no",
    },
    ObjectRow {
        object: "DecisionStep",
        idfield: "decision_id",
        authoritystore: "sqlite:decision_steps",
        derivedviews: "flywheel_tuple",
        owner: "nn-browser",
        stateful: "no",
    },
    ObjectRow {
        object: "DecisionProgress",
        idfield: "decision_id",
        authoritystore: "sqlite:decision_progress",
        derivedviews: "goal_progress",
        owner: "nn-browser",
        stateful: "no",
    },
    ObjectRow {
        object: "CycleMember",
        idfield: "cycle_id+decision_id",
        authoritystore: "sqlite:cycle_members",
        derivedviews: "competitive_verification",
        owner: "nn-browser-flywheel",
        stateful: "no",
    },
    ObjectRow {
        object: "ExtractedItem",
        idfield: "item_row_id",
        authoritystore: "sqlite:extracted_items",
        derivedviews: "batch_items_json",
        owner: "nn-browser",
        stateful: "no",
    },
    ObjectRow {
        object: "BrowserModelCandidate",
        idfield: "cycle_id",
        authoritystore: "sqlite:flywheel_cycles",
        derivedviews: "nn-browser-policy.nnbin",
        owner: "nn-browser-flywheel",
        stateful: "yes",
    },
    ObjectRow {
        object: "FeatureConflict",
        idfield: "conflict_id",
        authoritystore: "sqlite:conflict_records",
        derivedviews: "conflict_audit",
        owner: "nn-browser-flywheel",
        stateful: "no",
    },
];
// @endtable

// @table:relations module=nn-browser
pub const BROWSER_RELATIONS: &[RelationRow] = &[
    RelationRow {
        from: "BrowserTask",
        relation: "captures",
        to: "ViewportFrame",
        cardinality: "1:N",
        direction: "directed",
        cascade: "cascade_delete",
    },
    RelationRow {
        from: "ViewportFrame",
        relation: "exposes",
        to: "ViewportElement",
        cardinality: "1:N",
        direction: "directed",
        cascade: "cascade_delete",
    },
    RelationRow {
        from: "BrowserTask",
        relation: "tracks",
        to: "GoalCondition",
        cardinality: "1:N",
        direction: "directed",
        cascade: "cascade_delete",
    },
    RelationRow {
        from: "BrowserTask",
        relation: "evaluates",
        to: "DecisionStep",
        cardinality: "1:N",
        direction: "directed",
        cascade: "cascade_delete",
    },
    RelationRow {
        from: "DecisionStep",
        relation: "measures",
        to: "DecisionProgress",
        cardinality: "1:1",
        direction: "directed",
        cascade: "cascade_delete",
    },
    RelationRow {
        from: "BrowserModelCandidate",
        relation: "evaluates",
        to: "CycleMember",
        cardinality: "1:N",
        direction: "directed",
        cascade: "cascade_delete",
    },
    RelationRow {
        from: "BrowserTask",
        relation: "records",
        to: "ActionReceipt",
        cardinality: "1:N",
        direction: "directed",
        cascade: "cascade_delete",
    },
    RelationRow {
        from: "BrowserTask",
        relation: "collects",
        to: "ExtractedItem",
        cardinality: "1:N",
        direction: "directed",
        cascade: "cascade_delete",
    },
    RelationRow {
        from: "BrowserModelCandidate",
        relation: "audits",
        to: "DecisionStep",
        cardinality: "1:N",
        direction: "directed",
        cascade: "restrict",
    },
    RelationRow {
        from: "BrowserModelCandidate",
        relation: "logs_conflict",
        to: "FeatureConflict",
        cardinality: "1:N",
        direction: "directed",
        cascade: "cascade_delete",
    },
];
// @endtable

// @table:transitions object=BrowserTask module=nn-browser initial=Created terminal=Achieved,PausedHuman,Unachievable,Rejected
pub const BROWSER_TASK_TRANSITIONS: &[TransitionRow] = &[
    TransitionRow {
        from: "Created",
        op: "REJECT_PROFILE",
        guard: "profile_missing_or_default",
        to: "Rejected",
        emit: "PROFILE_GATE_REFUSED",
    },
    TransitionRow {
        from: "Created",
        op: "OPEN_ISOLATED_SESSION",
        guard: "isolated_profile_verified",
        to: "Observing",
        emit: "SESSION_OPENED",
    },
    TransitionRow {
        from: "Observing",
        op: "OBSERVE_VIEWPORT",
        guard: "viewport_frame_persisted",
        to: "Deciding",
        emit: "VIEWPORT_OBSERVED",
    },
    TransitionRow {
        from: "Observing",
        op: "STOP_UNACHIEVABLE",
        guard: "driver_transport_broken",
        to: "Unachievable",
        emit: "OBSERVATION_INCOMPLETE",
    },
    TransitionRow {
        from: "Deciding",
        op: "PAUSE_NEEDS_HUMAN",
        guard: "captcha_or_risk_prompt",
        to: "PausedHuman",
        emit: "RISK_CONTROL_DETECTED",
    },
    TransitionRow {
        from: "Deciding",
        op: "PAUSE_NEEDS_HUMAN",
        guard: "human_auth_or_payment_barrier",
        to: "PausedHuman",
        emit: "HUMAN_HANDOFF_REQUIRED",
    },
    TransitionRow {
        from: "Deciding",
        op: "STOP_ACHIEVED",
        guard: "all_required_conditions_satisfied_and_no_gap_or_barrier",
        to: "Achieved",
        emit: "GOAL_ACHIEVED",
    },
    TransitionRow {
        from: "Deciding",
        op: "STOP_UNACHIEVABLE",
        guard: "circuit_breaker_or_budget_exhausted",
        to: "Unachievable",
        emit: "GOAL_UNACHIEVABLE",
    },
    TransitionRow {
        from: "Deciding",
        op: "EXTRACT_VIEWPORT_BATCH",
        guard: "exposed_matching_items_available",
        to: "Actuating",
        emit: "BATCH_EXTRACT_DISPATCHED",
    },
    TransitionRow {
        from: "Deciding",
        op: "MOUSE_CLICK_AT",
        guard: "target_exposed_enabled_and_live_witnessed",
        to: "Actuating",
        emit: "CLICK_DISPATCHED",
    },
    TransitionRow {
        from: "Deciding",
        op: "MOUSE_HOVER_AT",
        guard: "target_exposed_and_live_witnessed",
        to: "Actuating",
        emit: "HOVER_DISPATCHED",
    },
    TransitionRow {
        from: "Deciding",
        op: "KEY_TYPE_TEXT",
        guard: "active_editable_focus_confirmed",
        to: "Actuating",
        emit: "TYPE_DISPATCHED",
    },
    TransitionRow {
        from: "Deciding",
        op: "KEY_PRESS_COMBO",
        guard: "combo_allowed_in_context",
        to: "Actuating",
        emit: "KEY_COMBO_DISPATCHED",
    },
    TransitionRow {
        from: "Deciding",
        op: "WHEEL_SCROLL",
        guard: "scroll_direction_has_remaining_range",
        to: "Actuating",
        emit: "SCROLL_DISPATCHED",
    },
    TransitionRow {
        from: "Deciding",
        op: "BROWSER_NAV_OP",
        guard: "navigation_op_permitted",
        to: "Actuating",
        emit: "NAV_DISPATCHED",
    },
    TransitionRow {
        from: "Deciding",
        op: "WAIT_VISUAL_SETTLE",
        guard: "visual_loading_or_inflight_mutation",
        to: "Actuating",
        emit: "SETTLE_WAIT_DISPATCHED",
    },
    TransitionRow {
        from: "Actuating",
        op: "OBSERVE_VIEWPORT",
        guard: "target_stale_at_actuation",
        to: "Observing",
        emit: "TARGET_STALE_REOBSERVE",
    },
    TransitionRow {
        from: "Actuating",
        op: "RECORD_DELTA_RECEIPT",
        guard: "post_action_frame_sampled",
        to: "Evaluating",
        emit: "DELTA_RECEIPT_PERSISTED",
    },
    TransitionRow {
        from: "Evaluating",
        op: "OBSERVE_VIEWPORT",
        guard: "continue_within_step_budget",
        to: "Observing",
        emit: "NEXT_STEP_READY",
    },
    TransitionRow {
        from: "Evaluating",
        op: "STOP_UNACHIEVABLE",
        guard: "step_budget_or_refusal_limit_reached",
        to: "Unachievable",
        emit: "BUDGET_EXHAUSTED",
    },
];
// @endtable

// @table:transitions object=BrowserModelCandidate module=nn-browser initial=Staged terminal=Adopted,HeldInsufficientEvidence,RetainedConflict
pub const BROWSER_ADOPTION_TRANSITIONS: &[TransitionRow] = &[
    TransitionRow {
        from: "Staged",
        op: "HOLD_EMPTY_VERIFICATION",
        guard: "missing_training_or_competitive_verification",
        to: "HeldInsufficientEvidence",
        emit: "HELD_INSUFFICIENT_EVIDENCE",
    },
    TransitionRow {
        from: "Staged",
        op: "REJECT_FEATURE_COLLISION",
        guard: "feature_collision_or_label_conflict_detected",
        to: "RetainedConflict",
        emit: "RETAINED_FEATURE_CONFLICT",
    },
    TransitionRow {
        from: "Staged",
        op: "REJECT_REGRESSION",
        guard: "anchor_regression_or_no_verification_gain",
        to: "RetainedConflict",
        emit: "RETAINED_REGRESSION",
    },
    TransitionRow {
        from: "Staged",
        op: "REJECT_CAS_OR_PARITY",
        guard: "reload_parity_or_cas_digest_mismatch",
        to: "RetainedConflict",
        emit: "RETAINED_PARITY_FAILURE",
    },
    TransitionRow {
        from: "Staged",
        op: "PROMOTE_ATOMIC_CAS",
        guard: "all_five_promotion_gates_passed",
        to: "Adopted",
        emit: "MODEL_PROMOTED",
    },
];
// @endtable

// @table:decisions object=BrowserTask module=nn-browser
pub const BROWSER_TASK_DECISIONS: &[DecisionRow] = &[
    DecisionRow {
        state: "Created",
        fact: "profile_missing_or_default",
        op: "REJECT_PROFILE",
        escalation: "exit_code_4_fail_closed",
    },
    DecisionRow {
        state: "Created",
        fact: "isolated_profile_verified",
        op: "OPEN_ISOLATED_SESSION",
        escalation: "abort_on_driver_spawn_error",
    },
    DecisionRow {
        state: "Deciding",
        fact: "captcha_or_risk_prompt",
        op: "PAUSE_NEEDS_HUMAN",
        escalation: "stop_without_retry",
    },
    DecisionRow {
        state: "Deciding",
        fact: "human_auth_or_payment_barrier",
        op: "PAUSE_NEEDS_HUMAN",
        escalation: "preserve_isolated_profile_for_user",
    },
    DecisionRow {
        state: "Deciding",
        fact: "all_required_conditions_satisfied_and_no_gap_or_barrier",
        op: "STOP_ACHIEVED",
        escalation: "refuse_stop_if_ledger_incomplete",
    },
    DecisionRow {
        state: "Deciding",
        fact: "circuit_breaker_or_budget_exhausted",
        op: "STOP_UNACHIEVABLE",
        escalation: "emit_structured_refusal_trace",
    },
    DecisionRow {
        state: "Deciding",
        fact: "blocking_modal_dismiss_exposed",
        op: "MOUSE_CLICK_AT",
        escalation: "refuse_occluded_background_targets",
    },
    DecisionRow {
        state: "Deciding",
        fact: "exposed_matching_items_available",
        op: "EXTRACT_VIEWPORT_BATCH",
        escalation: "dedupe_by_stable_item_key",
    },
    DecisionRow {
        state: "Deciding",
        fact: "pending_text_slot_and_focus_active",
        op: "KEY_TYPE_TEXT",
        escalation: "refuse_if_focus_not_confirmed",
    },
    DecisionRow {
        state: "Deciding",
        fact: "pending_text_slot_and_input_unfocused_exposed",
        op: "MOUSE_CLICK_AT",
        escalation: "click_to_acquire_focus_first",
    },
    DecisionRow {
        state: "Deciding",
        fact: "confirmed_container_action_exposed",
        op: "MOUSE_CLICK_AT",
        escalation: "forbid_excluded_or_unresolved_sibling_cards",
    },
    DecisionRow {
        state: "Deciding",
        fact: "target_not_in_viewport_and_scroll_remaining",
        op: "WHEEL_SCROLL",
        escalation: "stop_unachievable_at_scroll_boundary",
    },
    DecisionRow {
        state: "Deciding",
        fact: "visual_loading_or_inflight_mutation",
        op: "WAIT_VISUAL_SETTLE",
        escalation: "cap_consecutive_waits_to_two",
    },
    DecisionRow {
        state: "Actuating",
        fact: "target_stale_at_actuation",
        op: "OBSERVE_VIEWPORT",
        escalation: "increment_refusal_counter_and_reobserve",
    },
];
// @endtable

// @table:decisions object=BrowserModelCandidate module=nn-browser
pub const BROWSER_ADOPTION_DECISIONS: &[DecisionRow] = &[
    DecisionRow {
        state: "Staged",
        fact: "missing_training_or_competitive_verification",
        op: "HOLD_EMPTY_VERIFICATION",
        escalation: "keep_active_model_until_independent_family_arrives",
    },
    DecisionRow {
        state: "Staged",
        fact: "feature_collision_or_label_conflict_detected",
        op: "REJECT_FEATURE_COLLISION",
        escalation: "write_conflict_records_and_halt_promotion",
    },
    DecisionRow {
        state: "Staged",
        fact: "anchor_regression_or_no_verification_gain",
        op: "REJECT_REGRESSION",
        escalation: "retain_active_model_and_record_metrics",
    },
    DecisionRow {
        state: "Staged",
        fact: "reload_parity_or_cas_digest_mismatch",
        op: "REJECT_CAS_OR_PARITY",
        escalation: "delete_temp_nnbin_and_abort_swap",
    },
    DecisionRow {
        state: "Staged",
        fact: "all_five_promotion_gates_passed",
        op: "PROMOTE_ATOMIC_CAS",
        escalation: "atomic_rename_preserve_inflight_bound_digest",
    },
];
// @endtable

// @table:resources module=nn-browser
pub const BROWSER_RESOURCES: &[ResourceRow] = &[
    ResourceRow {
        resource: "ego_browser_task_space",
        owner: "browser-runner-driver",
        concurrencyrule: "one_space_per_run_id_isolated_profile",
        acquireat: "OPEN_ISOLATED_SESSION",
        releaseat: "episode_terminal_or_stdin_eof",
        recovery: "outer_try_finally_space_close_plus_sigterm_hook",
    },
    ResourceRow {
        resource: "driver_stdio_child_process",
        owner: "nn-browser",
        concurrencyrule: "single_child_per_cli_invocation",
        acquireat: "nn_browser_run_start",
        releaseat: "BrowserDriverGuard_drop",
        recovery: "close_stdin_wait_bounded_then_kill_child_pid",
    },
    ResourceRow {
        resource: "nn_browser_state_sqlite_wal",
        owner: "nn-browser",
        concurrencyrule: "sqlite_wal_busy_timeout_5000ms",
        acquireat: "BrowserDb_open",
        releaseat: "BrowserDb_drop",
        recovery: "sqlite3_wal_autocheckpoint_rollback_on_error",
    },
    ResourceRow {
        resource: "nn_browser_policy_nnbin",
        owner: "nn-browser-flywheel",
        concurrencyrule: "episode_binds_digest_at_start_cas_on_promote",
        acquireat: "episode_start_or_flywheel_tick",
        releaseat: "episode_end_or_atomic_rename",
        recovery: "temp_file_unlink_on_cas_or_parity_mismatch",
    },
];
// @endtable

// @table:config module=nn-browser
pub const BROWSER_CONFIG: &[ConfigRow] = &[
    (
        "NN_BROWSER_HOME",
        "path",
        "cli_flag > env > ~/.nn-node",
        "~/.nn-node",
        "no",
        "no",
    ),
    (
        "NN_BROWSER_DB_PATH",
        "path",
        "cli_flag > env > $NN_BROWSER_HOME/nn_browser_state.sqlite3",
        "~/.nn-node/nn_browser_state.sqlite3",
        "no",
        "no",
    ),
    (
        "NN_BROWSER_MODEL_PATH",
        "path",
        "cli_flag > env > $NN_BROWSER_HOME/models/nn-browser-policy.nnbin",
        "~/.nn-node/models/nn-browser-policy.nnbin",
        "no",
        "no",
    ),
    (
        "NN_BROWSER_DRIVER_PATH",
        "path",
        "cli_flag > env > canonical executable prefix",
        "share/nn-browser/driver.mjs (repository dist: application/browser-runner/driver.mjs)",
        "no",
        "no",
    ),
    (
        "NN_BROWSER_FLYWHEEL_INTERVAL_SEC",
        "u64",
        "launchd_plist > env > default",
        "7200",
        "no",
        "no",
    ),
    (
        "NN_BROWSER_CHIPS_DIR",
        "path",
        "cli_flag > env > $NN_BROWSER_HOME/chips/nn-browser",
        "~/.nn-node/chips/nn-browser",
        "no",
        "no",
    ),
    (
        "NN_BROWSER_FOUNDRY_DIR",
        "path",
        "cli_flag > env > /Volumes/Intel/nn-browser-foundry",
        "/Volumes/Intel/nn-browser-foundry",
        "no",
        "no",
    ),
];
// @endtable

// Empty foreground without a barrier or a progress signal needs new evidence.
const OBSERVATION_RULES: &[(bool,Option<bool>,&str)] = &[
    (false,None,"use"), (true,Some(false),"watch"), (true,Some(true),"unknown"),
];
pub fn observation_plan(empty:bool, exhausted:bool)->Result<&'static str,String> {
    let plans=appsdk_table_engine::decide(OBSERVATION_RULES,appsdk_table_engine::Mode::Unique,
        |r|r.0==empty && r.1.is_none_or(|v|v==exhausted),|r|Ok(r.2))?;
    Ok(plans[0])
}

// A foreground prompt can itself be the requested evidence. A named target
// inside a dialog reserves the interaction even while disabled.
#[derive(Clone,Copy)]
pub struct ModalPolicy {
    pub blocks_completion: bool,
    pub reserve_target: bool,
}
const MODAL_RULES: &[(bool,Option<bool>,Option<bool>,ModalPolicy)]=&[
    (false,None,None,ModalPolicy{blocks_completion:false,reserve_target:false}),
    (true,Some(true),None,ModalPolicy{blocks_completion:true,reserve_target:true}),
    (true,Some(false),Some(true),ModalPolicy{blocks_completion:false,reserve_target:false}),
    (true,Some(false),Some(false),ModalPolicy{blocks_completion:true,reserve_target:false}),
];
pub fn modal_policy(blocking:bool, named:bool, witnessed:bool)->ModalPolicy {
    decide_modal(blocking, named, witnessed).expect("validated static modal policy")
}
fn decide_modal(blocking:bool, named:bool, witnessed:bool)->Result<ModalPolicy,String> {
    Ok(appsdk_table_engine::decide(MODAL_RULES,appsdk_table_engine::Mode::Unique,
        |r| r.0==blocking && r.1.is_none_or(|v|v==named) && r.2.is_none_or(|v|v==witnessed),
        |r|Ok(r.3))?[0])
}

// Check the complete, finite policy domains before opening a store or driver.
pub fn validate_policies() -> Result<(), String> {
    for [empty, exhausted] in boolean_inputs() {
        observation_plan(empty, exhausted)?;
    }
    for [opened, navigated] in boolean_inputs() {
        reveal_progress(opened, navigated)?;
    }
    for [blocking, named, witnessed] in boolean_inputs() {
        decide_modal(blocking, named, witnessed)?;
    }
    for [legal, achieved, progressed, executed] in boolean_inputs() {
        supervise(legal, achieved, progressed, executed)?;
    }
    for [armed_edge, is_page_read, has_pending_fill] in boolean_inputs() {
        decide_pacing_profile(armed_edge, is_page_read, has_pending_fill)?;
    }
    for [in_cooldown, over_1m, over_15m, risk_elevated] in boolean_inputs() {
        decide_origin_pacing(in_cooldown, over_1m, over_15m, risk_elevated)?;
    }
    for [captcha, pay, auth, scoped_ok] in boolean_inputs() {
        decide_authority_barrier(captcha, pay, auth, scoped_ok)?;
    }
    for [in_child, blocking_modal, has_open, allow_pop] in boolean_inputs() {
        decide_context_stack(in_child, blocking_modal, has_open, allow_pop)?;
    }
    for [in_detail, uncollected, advance_click, drillable, scroll_rem, quota_ok] in boolean_inputs() {
        decide_feed_cruise_phase(
            in_detail,
            uncollected,
            advance_click,
            drillable,
            scroll_rem,
            quota_ok,
        )?;
    }
    for role in SlotRole::ALL {
        lookup_slot_role_spec(role)?;
    }
    for witness in PostWitnessKind::ALL {
        lookup_post_witness_spec(witness)?;
    }
    for [pre_sat, armed_edge, cascade_req, validation_dirty] in boolean_inputs() {
        decide_state_gate(pre_sat, armed_edge, cascade_req, validation_dirty)?;
    }
    for [handoff, armed_active, stream_active, deep_dwell] in boolean_inputs() {
        decide_settle_and_authority(handoff, armed_active, stream_active, deep_dwell)?;
    }
    for [flip_seen, post_active, err_alert] in boolean_inputs() {
        decide_optimistic_witness(flip_seen, post_active, err_alert)?;
    }
    for [is_protected, in_active_run, within_budget] in boolean_inputs() {
        decide_flywheel_incomplete_retention(is_protected, in_active_run, within_budget)?;
    }
    Ok(())
}

fn boolean_inputs<const N: usize>() -> impl Iterator<Item = [bool; N]> {
    (0..1usize << N).map(|bits| std::array::from_fn(move |i| bits & (1 << i) != 0))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PacingProfile {
    SkimCruise,
    DeepRead,
    CarefulForm,
    FocusedEdge,
}

impl PacingProfile {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::SkimCruise => "SkimCruise",
            Self::DeepRead => "DeepRead",
            Self::CarefulForm => "CarefulForm",
            Self::FocusedEdge => "FocusedEdge",
        }
    }

    pub fn from_str(raw: &str) -> Option<Self> {
        match raw {
            "SkimCruise" => Some(Self::SkimCruise),
            "DeepRead" => Some(Self::DeepRead),
            "CarefulForm" => Some(Self::CarefulForm),
            "FocusedEdge" => Some(Self::FocusedEdge),
            _ => None,
        }
    }
}

#[derive(Clone, Copy, Debug)]
pub struct KinematicsProfileSpec {
    pub profile: PacingProfile,
    pub fitts_a_ms: i64,
    pub fitts_b_ms: i64,
    pub dwell_min_ms: i64,
    pub dwell_max_ms: i64,
    pub max_actions_1m: i64,
    pub max_actions_15m: i64,
    pub max_navs_1h: i64,
}

// @table:protocols
pub const KINEMATICS_PROFILES: &[KinematicsProfileSpec] = &[
    KinematicsProfileSpec {
        profile: PacingProfile::SkimCruise,
        fitts_a_ms: 110,
        fitts_b_ms: 85,
        dwell_min_ms: 650,
        dwell_max_ms: 1800,
        max_actions_1m: 28,
        max_actions_15m: 220,
        max_navs_1h: 180,
    },
    KinematicsProfileSpec {
        profile: PacingProfile::DeepRead,
        fitts_a_ms: 145,
        fitts_b_ms: 105,
        dwell_min_ms: 2200,
        dwell_max_ms: 8500,
        max_actions_1m: 18,
        max_actions_15m: 150,
        max_navs_1h: 120,
    },
    KinematicsProfileSpec {
        profile: PacingProfile::CarefulForm,
        fitts_a_ms: 160,
        fitts_b_ms: 115,
        dwell_min_ms: 450,
        dwell_max_ms: 1500,
        max_actions_1m: 24,
        max_actions_15m: 180,
        max_navs_1h: 90,
    },
    KinematicsProfileSpec {
        profile: PacingProfile::FocusedEdge,
        fitts_a_ms: 55,
        fitts_b_ms: 42,
        dwell_min_ms: 110,
        dwell_max_ms: 175,
        max_actions_1m: 36,
        max_actions_15m: 240,
        max_navs_1h: 120,
    },
];

pub fn kinematics_spec(profile: PacingProfile) -> &'static KinematicsProfileSpec {
    KINEMATICS_PROFILES
        .iter()
        .find(|row| row.profile == profile)
        .unwrap_or(&KINEMATICS_PROFILES[0])
}

// @table:decisions object=BrowserDecision module=nn-browser
const PACING_PROFILE_RULES: &[([Option<bool>; 3], PacingProfile)] = &[
    ([Some(true), None, None], PacingProfile::FocusedEdge),
    ([Some(false), Some(true), None], PacingProfile::DeepRead),
    ([Some(false), Some(false), Some(true)], PacingProfile::CarefulForm),
    ([Some(false), Some(false), Some(false)], PacingProfile::SkimCruise),
];

pub fn decide_pacing_profile(
    armed_edge: bool,
    is_page_read: bool,
    has_pending_fill: bool,
) -> Result<PacingProfile, String> {
    let facts = [armed_edge, is_page_read, has_pending_fill];
    let rows = appsdk_table_engine::decide(
        PACING_PROFILE_RULES,
        appsdk_table_engine::Mode::Unique,
        |row| {
            row.0
                .iter()
                .zip(facts)
                .all(|(need, val)| need.is_none_or(|v| v == val))
        },
        |row| Ok(row.1),
    )?;
    Ok(rows[0])
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum OriginPacingDecision {
    AllowNormal,
    ThrottleDwell2x,
    ThrottleDwell4x,
    RefuseCooldown,
}

impl OriginPacingDecision {
    pub fn dwell_multiplier(self) -> f64 {
        match self {
            Self::AllowNormal => 1.0,
            Self::ThrottleDwell2x => 2.0,
            Self::ThrottleDwell4x => 4.0,
            Self::RefuseCooldown => 6.0,
        }
    }
}

// @table:decisions object=BrowserDecision module=nn-browser
const ORIGIN_PACING_RULES: &[([Option<bool>; 4], OriginPacingDecision)] = &[
    ([Some(true), None, None, None], OriginPacingDecision::RefuseCooldown),
    ([Some(false), Some(true), None, None], OriginPacingDecision::ThrottleDwell4x),
    ([Some(false), Some(false), Some(true), None], OriginPacingDecision::ThrottleDwell4x),
    ([Some(false), Some(false), Some(false), Some(true)], OriginPacingDecision::ThrottleDwell2x),
    ([Some(false), Some(false), Some(false), Some(false)], OriginPacingDecision::AllowNormal),
];

pub fn decide_origin_pacing(
    in_cooldown: bool,
    over_1m_budget: bool,
    over_15m_budget: bool,
    soft_risk_elevated: bool,
) -> Result<OriginPacingDecision, String> {
    let facts = [in_cooldown, over_1m_budget, over_15m_budget, soft_risk_elevated];
    let rows = appsdk_table_engine::decide(
        ORIGIN_PACING_RULES,
        appsdk_table_engine::Mode::Unique,
        |row| {
            row.0
                .iter()
                .zip(facts)
                .all(|(need, val)| need.is_none_or(|v| v == val))
        },
        |row| Ok(row.1),
    )?;
    Ok(rows[0])
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BarrierAuthorityDecision {
    PauseCaptcha,
    PauseBeforePay,
    PauseAuthHandoff,
    AllowExecution,
}

impl BarrierAuthorityDecision {
    pub fn requires_human_pause(self) -> bool {
        !matches!(self, Self::AllowExecution)
    }
}

// @table:decisions object=BrowserDecision module=nn-browser
const AUTHORITY_BARRIER_RULES: &[([Option<bool>; 4], BarrierAuthorityDecision)] = &[
    ([Some(true), None, None, None], BarrierAuthorityDecision::PauseCaptcha),
    ([Some(false), Some(true), None, None], BarrierAuthorityDecision::PauseBeforePay),
    ([Some(false), Some(false), Some(true), Some(false)], BarrierAuthorityDecision::PauseAuthHandoff),
    ([Some(false), Some(false), Some(true), Some(true)], BarrierAuthorityDecision::AllowExecution),
    ([Some(false), Some(false), Some(false), None], BarrierAuthorityDecision::AllowExecution),
];

pub fn decide_authority_barrier(
    has_captcha_barrier: bool,
    stop_before_pay_barrier: bool,
    has_auth_barrier: bool,
    scoped_auth_allowed: bool,
) -> Result<BarrierAuthorityDecision, String> {
    let facts = [
        has_captcha_barrier,
        stop_before_pay_barrier,
        has_auth_barrier,
        scoped_auth_allowed,
    ];
    let rows = appsdk_table_engine::decide(
        AUTHORITY_BARRIER_RULES,
        appsdk_table_engine::Mode::Unique,
        |row| {
            row.0
                .iter()
                .zip(facts)
                .all(|(need, val)| need.is_none_or(|v| v == val))
        },
        |row| Ok(row.1),
    )?;
    Ok(rows[0])
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ContextStackDecision {
    StayRoot,
    WorkInModal,
    WorkInChildWindow,
    PopChildWindow,
    BlockedChildWindow,
}

// @table:decisions object=BrowserDecision module=nn-browser
const CONTEXT_STACK_RULES: &[([Option<bool>; 4], ContextStackDecision)] = &[
    ([Some(false), Some(false), None, None], ContextStackDecision::StayRoot),
    ([Some(false), Some(true), None, None], ContextStackDecision::WorkInModal),
    ([Some(true), None, Some(true), None], ContextStackDecision::WorkInChildWindow),
    ([Some(true), None, Some(false), Some(true)], ContextStackDecision::PopChildWindow),
    ([Some(true), None, Some(false), Some(false)], ContextStackDecision::BlockedChildWindow),
];

pub fn decide_context_stack(
    in_child_window: bool,
    has_blocking_modal: bool,
    layer_has_open_action: bool,
    allow_stack_pop: bool,
) -> Result<ContextStackDecision, String> {
    let facts = [
        in_child_window,
        has_blocking_modal,
        layer_has_open_action,
        allow_stack_pop,
    ];
    let rows = appsdk_table_engine::decide(
        CONTEXT_STACK_RULES,
        appsdk_table_engine::Mode::Unique,
        |row| {
            row.0
                .iter()
                .zip(facts)
                .all(|(need, val)| need.is_none_or(|v| v == val))
        },
        |row| Ok(row.1),
    )?;
    Ok(rows[0])
}

#[derive(Clone, Copy)]
pub struct RevealProgress {
    pub no_effect: bool,
    pub label_reason: Option<&'static str>,
}

// @table:decisions object=BrowserDecision module=nn-browser
const REVEAL_PROGRESS_RULES: &[(bool, Option<bool>, RevealProgress)] = &[
    (false, None, RevealProgress { no_effect: true, label_reason: None }),
    (true, Some(false), RevealProgress { no_effect: false, label_reason: Some("reveal_trigger_opened_slot") }),
    (true, Some(true), RevealProgress { no_effect: false, label_reason: Some("reveal_slot_via_navigation") }),
];

pub fn reveal_progress(slot_revealed: bool, navigated: bool) -> Result<RevealProgress, String> {
    let rows = appsdk_table_engine::decide(
        REVEAL_PROGRESS_RULES, appsdk_table_engine::Mode::Unique,
        |row| row.0 == slot_revealed && row.1.is_none_or(|value| value == navigated),
        |row| Ok(row.2),
    )?;
    Ok(rows[0])
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FeedCruiseDecision {
    ExtractLayerItems,
    AdvanceDetailCarouselClick,
    ScrollActiveLayer,
    PopDetailToFeedAnchor,
    DrillIntoFeedCard,
    CompleteFeedCruise,
    ExhaustedFeedUnachievable,
}

// @table:decisions object=BrowserDecision module=nn-browser
const FEED_CRUISE_RULES: &[([Option<bool>; 6], FeedCruiseDecision)] = &[
    ([Some(true), Some(true), None, None, None, None], FeedCruiseDecision::ExtractLayerItems),
    ([Some(true), Some(false), Some(true), None, None, None], FeedCruiseDecision::AdvanceDetailCarouselClick),
    ([Some(true), Some(false), Some(false), None, Some(true), None], FeedCruiseDecision::ScrollActiveLayer),
    ([Some(true), Some(false), Some(false), None, Some(false), None], FeedCruiseDecision::PopDetailToFeedAnchor),
    ([Some(false), Some(true), None, None, None, None], FeedCruiseDecision::ExtractLayerItems),
    ([Some(false), Some(false), None, Some(true), None, None], FeedCruiseDecision::DrillIntoFeedCard),
    ([Some(false), Some(false), None, Some(false), None, Some(true)], FeedCruiseDecision::CompleteFeedCruise),
    ([Some(false), Some(false), None, Some(false), Some(true), Some(false)], FeedCruiseDecision::ScrollActiveLayer),
    ([Some(false), Some(false), None, Some(false), Some(false), Some(false)], FeedCruiseDecision::ExhaustedFeedUnachievable),
];

pub fn decide_feed_cruise_phase(
    in_detail_layer: bool,
    has_uncollected_items: bool,
    has_detail_advance_click: bool,
    has_drillable_feed_card: bool,
    has_layer_scroll_remaining: bool,
    root_quota_satisfied: bool,
) -> Result<FeedCruiseDecision, String> {
    let facts = [
        in_detail_layer,
        has_uncollected_items,
        has_detail_advance_click,
        has_drillable_feed_card,
        has_layer_scroll_remaining,
        root_quota_satisfied,
    ];
    let rows = appsdk_table_engine::decide(
        FEED_CRUISE_RULES,
        appsdk_table_engine::Mode::Unique,
        |row| {
            row.0
                .iter()
                .zip(facts)
                .all(|(need, val)| need.is_none_or(|v| v == val))
        },
        |row| Ok(row.1),
    )?;
    Ok(rows[0])
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SlotRole {
    Query,
    Principal,
    SecretVaultRef,
    OtpChannelRef,
    ProfileAttr,
    ConsentToggle,
    CascadeOption,
    RichContent,
    AttachmentTrigger,
    CommitTrigger,
}

impl SlotRole {
    pub const ALL: [Self; 10] = [
        Self::Query,
        Self::Principal,
        Self::SecretVaultRef,
        Self::OtpChannelRef,
        Self::ProfileAttr,
        Self::ConsentToggle,
        Self::CascadeOption,
        Self::RichContent,
        Self::AttachmentTrigger,
        Self::CommitTrigger,
    ];

    pub fn from_str(raw: &str) -> Option<Self> {
        match raw.trim() {
            "query" => Some(Self::Query),
            "principal" => Some(Self::Principal),
            "secret_vault_ref" => Some(Self::SecretVaultRef),
            "otp_channel_ref" => Some(Self::OtpChannelRef),
            "profile_attr" => Some(Self::ProfileAttr),
            "consent_toggle" => Some(Self::ConsentToggle),
            "cascade_option" => Some(Self::CascadeOption),
            "rich_content" => Some(Self::RichContent),
            "attachment_trigger" => Some(Self::AttachmentTrigger),
            "commit_trigger" => Some(Self::CommitTrigger),
            _ => None,
        }
    }
}

#[derive(Clone, Copy, Debug)]
pub struct SlotRoleSpec {
    pub role: SlotRole,
    pub role_id: &'static str,
    pub requires_vault_mask: bool,
    pub supports_clear_then_type: bool,
    pub requires_attachment_whitelist: bool,
}

// @table:protocols
pub const SLOT_ROLE_SPECS: &[SlotRoleSpec] = &[
    SlotRoleSpec { role: SlotRole::Query, role_id: "query", requires_vault_mask: false, supports_clear_then_type: true, requires_attachment_whitelist: false },
    SlotRoleSpec { role: SlotRole::Principal, role_id: "principal", requires_vault_mask: false, supports_clear_then_type: true, requires_attachment_whitelist: false },
    SlotRoleSpec { role: SlotRole::SecretVaultRef, role_id: "secret_vault_ref", requires_vault_mask: true, supports_clear_then_type: true, requires_attachment_whitelist: false },
    SlotRoleSpec { role: SlotRole::OtpChannelRef, role_id: "otp_channel_ref", requires_vault_mask: true, supports_clear_then_type: true, requires_attachment_whitelist: false },
    SlotRoleSpec { role: SlotRole::ProfileAttr, role_id: "profile_attr", requires_vault_mask: false, supports_clear_then_type: true, requires_attachment_whitelist: false },
    SlotRoleSpec { role: SlotRole::ConsentToggle, role_id: "consent_toggle", requires_vault_mask: false, supports_clear_then_type: false, requires_attachment_whitelist: false },
    SlotRoleSpec { role: SlotRole::CascadeOption, role_id: "cascade_option", requires_vault_mask: false, supports_clear_then_type: false, requires_attachment_whitelist: false },
    SlotRoleSpec { role: SlotRole::RichContent, role_id: "rich_content", requires_vault_mask: false, supports_clear_then_type: true, requires_attachment_whitelist: false },
    SlotRoleSpec { role: SlotRole::AttachmentTrigger, role_id: "attachment_trigger", requires_vault_mask: false, supports_clear_then_type: false, requires_attachment_whitelist: true },
    SlotRoleSpec { role: SlotRole::CommitTrigger, role_id: "commit_trigger", requires_vault_mask: false, supports_clear_then_type: false, requires_attachment_whitelist: false },
];

pub fn lookup_slot_role_spec(role: SlotRole) -> Result<SlotRoleSpec, String> {
    let rows = appsdk_table_engine::decide(
        SLOT_ROLE_SPECS,
        appsdk_table_engine::Mode::Unique,
        |row| row.role == role,
        |row| Ok(*row),
    )?;
    Ok(rows[0])
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StateGateDecision {
    PreSatisfiedShortCircuit,
    ArmedEdgeWatch,
    CascadePrerequisite,
    InlineValidationRepair,
    DirectActuate,
}

// @table:decisions object=BrowserDecision module=nn-browser
const STATE_GATE_RULES: &[([Option<bool>; 4], StateGateDecision)] = &[
    ([Some(true), None, None, None], StateGateDecision::PreSatisfiedShortCircuit),
    ([Some(false), Some(true), None, None], StateGateDecision::ArmedEdgeWatch),
    ([Some(false), Some(false), Some(true), None], StateGateDecision::CascadePrerequisite),
    ([Some(false), Some(false), Some(false), Some(true)], StateGateDecision::InlineValidationRepair),
    ([Some(false), Some(false), Some(false), Some(false)], StateGateDecision::DirectActuate),
];

pub fn decide_state_gate(
    already_witnessed_in_dom: bool,
    armed_edge_waiting: bool,
    missing_prerequisite_reveal: bool,
    inline_validation_dirty: bool,
) -> Result<StateGateDecision, String> {
    let facts = [
        already_witnessed_in_dom,
        armed_edge_waiting,
        missing_prerequisite_reveal,
        inline_validation_dirty,
    ];
    let rows = appsdk_table_engine::decide(
        STATE_GATE_RULES,
        appsdk_table_engine::Mode::Unique,
        |row| {
            row.0
                .iter()
                .zip(facts)
                .all(|(need, val)| need.is_none_or(|v| v == val))
        },
        |row| Ok(row.1),
    )?;
    Ok(rows[0])
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SettleContract {
    HumanHandoffPause,
    ArmedEdgeWatch,
    MonotonicStreamWait,
    CognitiveReadDwell,
    MicroDomSettle,
}

// @table:decisions object=BrowserDecision module=nn-browser
const SETTLE_AND_AUTHORITY_RULES: &[([Option<bool>; 4], SettleContract)] = &[
    ([Some(true), None, None, None], SettleContract::HumanHandoffPause),
    ([Some(false), Some(true), None, None], SettleContract::ArmedEdgeWatch),
    ([Some(false), Some(false), Some(true), None], SettleContract::MonotonicStreamWait),
    ([Some(false), Some(false), Some(false), Some(true)], SettleContract::CognitiveReadDwell),
    ([Some(false), Some(false), Some(false), Some(false)], SettleContract::MicroDomSettle),
];

pub fn decide_settle_and_authority(
    requires_human_handoff: bool,
    armed_edge_active: bool,
    monotonic_stream_active: bool,
    deep_or_cruise_dwell: bool,
) -> Result<SettleContract, String> {
    let facts = [
        requires_human_handoff,
        armed_edge_active,
        monotonic_stream_active,
        deep_or_cruise_dwell,
    ];
    let rows = appsdk_table_engine::decide(
        SETTLE_AND_AUTHORITY_RULES,
        appsdk_table_engine::Mode::Unique,
        |row| {
            row.0
                .iter()
                .zip(facts)
                .all(|(need, val)| need.is_none_or(|v| v == val))
        },
        |row| Ok(row.1),
    )?;
    Ok(rows[0])
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum OptimisticWitnessDecision {
    NoFlip,
    RolledBackOrError,
    SustainedConfirmed,
}

// @table:decisions object=BrowserDecision module=nn-browser
const OPTIMISTIC_ROLLBACK_RULES: &[([Option<bool>; 3], OptimisticWitnessDecision)] = &[
    ([Some(false), None, None], OptimisticWitnessDecision::NoFlip),
    ([Some(true), None, Some(true)], OptimisticWitnessDecision::RolledBackOrError),
    ([Some(true), Some(false), Some(false)], OptimisticWitnessDecision::RolledBackOrError),
    ([Some(true), Some(true), Some(false)], OptimisticWitnessDecision::SustainedConfirmed),
];

pub fn decide_optimistic_witness(
    initial_flip_seen: bool,
    post_window_still_active: bool,
    error_alert_detected: bool,
) -> Result<OptimisticWitnessDecision, String> {
    let facts = [initial_flip_seen, post_window_still_active, error_alert_detected];
    let rows = appsdk_table_engine::decide(
        OPTIMISTIC_ROLLBACK_RULES,
        appsdk_table_engine::Mode::Unique,
        |row| {
            row.0
                .iter()
                .zip(facts)
                .all(|(need, val)| need.is_none_or(|v| v == val))
        },
        |row| Ok(row.1),
    )?;
    Ok(rows[0])
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PostWitnessKind {
    IdempotentOrSessionAnchored,
    ValidationErrorsCleared,
    SustainedStateFlipNoRollback,
    CascadeFilterRefreshedResults,
    OrderDraftLockedBeforePay,
    MonotonicArtifactOrStreamConverged,
}

impl PostWitnessKind {
    pub const ALL: [Self; 6] = [
        Self::IdempotentOrSessionAnchored,
        Self::ValidationErrorsCleared,
        Self::SustainedStateFlipNoRollback,
        Self::CascadeFilterRefreshedResults,
        Self::OrderDraftLockedBeforePay,
        Self::MonotonicArtifactOrStreamConverged,
    ];
}

#[derive(Clone, Copy, Debug)]
pub struct PostWitnessSpec {
    pub kind: PostWitnessKind,
    pub witness_id: &'static str,
    pub requires_sustained_settle: bool,
    pub fails_closed_on_alert: bool,
}

// @table:protocols
pub const POST_WITNESS_SPECS: &[PostWitnessSpec] = &[
    PostWitnessSpec { kind: PostWitnessKind::IdempotentOrSessionAnchored, witness_id: "idempotent_or_session_anchored", requires_sustained_settle: false, fails_closed_on_alert: false },
    PostWitnessSpec { kind: PostWitnessKind::ValidationErrorsCleared, witness_id: "validation_errors_cleared", requires_sustained_settle: false, fails_closed_on_alert: true },
    PostWitnessSpec { kind: PostWitnessKind::SustainedStateFlipNoRollback, witness_id: "sustained_state_flip_no_rollback", requires_sustained_settle: true, fails_closed_on_alert: true },
    PostWitnessSpec { kind: PostWitnessKind::CascadeFilterRefreshedResults, witness_id: "cascade_filter_refreshed_results", requires_sustained_settle: false, fails_closed_on_alert: false },
    PostWitnessSpec { kind: PostWitnessKind::OrderDraftLockedBeforePay, witness_id: "order_draft_locked_before_pay", requires_sustained_settle: false, fails_closed_on_alert: true },
    PostWitnessSpec { kind: PostWitnessKind::MonotonicArtifactOrStreamConverged, witness_id: "monotonic_artifact_or_stream_converged", requires_sustained_settle: false, fails_closed_on_alert: true },
];

pub fn lookup_post_witness_spec(kind: PostWitnessKind) -> Result<PostWitnessSpec, String> {
    let rows = appsdk_table_engine::decide(
        POST_WITNESS_SPECS,
        appsdk_table_engine::Mode::Unique,
        |row| row.kind == kind,
        |row| Ok(*row),
    )?;
    Ok(rows[0])
}

// Only the matching required condition can supervise a successful actuation.
pub const FILL_PREREQUISITE_CLICKS: &[&str] = &["reveal_trigger", "open_focus_pending_input", "open_ambiguous_slot_input", "open_feed_card_drill", "open_detail_carousel_next", "open_cascade_prerequisite"];

pub const PROGRESS_LINKS:&[(BrowserOp,&str)]=&[
    (BrowserOp::MouseClickAt,"click_target"),
    (BrowserOp::MouseClickAt,"dismiss_modal"),
    (BrowserOp::KeyPressCombo,"dismiss_modal"),
    (BrowserOp::MouseClickAt,"drill_cards"),
    (BrowserOp::KeyPressCombo,"drill_cards"),
    (BrowserOp::BrowserNavOp,"drill_cards"),
    (BrowserOp::KeyTypeText,"fill_slot"),
    (BrowserOp::ExtractViewportBatch,"extract_items"),
    (BrowserOp::WaitVisualSettle,"await_stream"),
];

// Only a complete causal witness admits automatic supervision.
const SUPERVISION: &[([Option<bool>;4],bool)]=&[
    ([Some(false),None,None,None],false),
    ([Some(true),Some(false),None,None],false),
    ([Some(true),Some(true),Some(false),None],false),
    ([Some(true),Some(true),Some(true),Some(false)],false),
    ([Some(true),Some(true),Some(true),Some(true)],true),
];
pub fn supervise(legal:bool, achieved:bool, progressed:bool, executed:bool)->Result<bool,String>{
    let facts=[legal,achieved,progressed,executed];
    let plans=appsdk_table_engine::decide(SUPERVISION,appsdk_table_engine::Mode::Unique,
        |r|r.0.iter().zip(facts).all(|(need,value)|need.is_none_or(|v|v==value)),|r|Ok(r.1))?;
    Ok(plans[0])
}

// The publisher policy consumes only top-document foreground link facts.
pub const LISTING_OPS: &[&str] = &[
    "OBSERVE_VIEWPORT", "EXTRACT_VIEWPORT_BATCH", "WHEEL_SCROLL", "WAIT_VISUAL_SETTLE",
];
pub const LISTING_BLOCKERS: &[&str] = &[
    "hasCaptchaBarrier", "hasAuthBarrier", "hasPaymentBarrier", "hasBlockingModal", "unassessedBlockingGap",
];
pub struct ListingRoute {
    home: String,
    path: regex::Regex,
}

pub fn listing_route(home: &str, goal_kind: &str, condition: Option<&str>, special: bool)
    -> Result<Option<ListingRoute>, String>
{
    let rows: Vec<(String, String)> = serde_json::from_str(include_str!("publisher-routes.json"))
        .map_err(|e| e.to_string())?;
    appsdk_table_engine::decide(&rows, appsdk_table_engine::Mode::Unique,
        |row| row.0 == home && goal_kind == "browser_goal" && condition == Some("extract_items") && !special,
        |row| Ok(ListingRoute { home: row.0.clone(), path: regex::Regex::new(&row.1).map_err(|_| "invalid publisher path")? }))
        .map(|plans| plans.into_iter().next())
        .or_else(|error| if error == "TABLE_NO_MATCH" { Ok(None) } else { Err(error.into()) })
}

const LISTING_IDENTITY: &[([Option<bool>; 3], bool)] = &[
    ([Some(false), None, None], false),
    ([Some(true), Some(false), None], false),
    ([Some(true), Some(true), Some(false)], false),
    ([Some(true), Some(true), Some(true)], true),
];
impl ListingRoute {
    pub fn identity<'a>(&self, page: Option<&str>, blocked: bool, exposed_control: bool,
        href: Option<&'a str>) -> Result<Option<&'a str>, String> {
        let path = href.and_then(|url| url.strip_prefix(self.home.trim_end_matches('/')));
        let facts = [page == Some(self.home.as_str()) && !blocked, exposed_control,
            path.is_some_and(|p| self.path.is_match(p))];
        let plans = appsdk_table_engine::decide(LISTING_IDENTITY, appsdk_table_engine::Mode::Unique,
            |row| row.0.iter().zip(facts).all(|(need, value)| need.is_none_or(|v| v == value)),
            |row| Ok(row.1))?;
        Ok(href.filter(|_| plans[0]))
    }
}

// Exact publisher article read region. Selectors never leave this declarative table, and
// only the exact landed origin plus article path grammar may select a row.
pub struct ReadRegion {
    pub region: String,
    pub timestamp: Option<String>,
}

fn split_origin_path(url: &str) -> Option<(&str, &str)> {
    let (scheme, rest) = url.split_once("://")?;
    let authority_end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let (authority, tail) = rest.split_at(authority_end);
    if authority.is_empty() || authority.contains(['@', '\\']) || authority.contains(char::is_whitespace) {
        return None;
    }
    // A query or fragment makes the landed address ambiguous; it never selects a region.
    if tail.contains(['?', '#']) {
        return None;
    }
    let origin_end = scheme.len() + 3 + authority_end;
    Some((&url[..origin_end], if tail.is_empty() { "/" } else { tail }))
}

pub fn read_region(url: &str) -> Result<Option<ReadRegion>, String> {
    let rows: Vec<(String, String, String, Option<String>)> =
        serde_json::from_str(include_str!("publisher-read-regions.json")).map_err(|e| e.to_string())?;
    let rows = rows
        .into_iter()
        .map(|(origin, path, region, timestamp)| {
            Ok((origin, regex::Regex::new(&path).map_err(|_| "invalid publisher read path")?, region, timestamp))
        })
        .collect::<Result<Vec<_>, &'static str>>()?;
    let Some((origin, path)) = split_origin_path(url) else { return Ok(None) };
    appsdk_table_engine::decide(&rows, appsdk_table_engine::Mode::Unique,
        |row| row.0 == origin && row.1.is_match(path),
        |row| Ok(ReadRegion { region: row.2.clone(), timestamp: row.3.clone() }))
        .map(|plans| plans.into_iter().next())
        .or_else(|error| if error == "TABLE_NO_MATCH" { Ok(None) } else { Err(error.into()) })
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FlywheelIncompleteDisposition {
    RetainProtectedStep,
    RetainActiveRunTrace,
    RetainWithinIncompleteBudget,
    PruneExcessIncompleteStep,
}

// @table:decisions — Bounded retention for incomplete flywheel supervision steps.
const FLYWHEEL_INCOMPLETE_RETENTION_RULES: &[(
    Option<bool>,
    Option<bool>,
    Option<bool>,
    FlywheelIncompleteDisposition,
)] = &[
    (Some(true), None, None, FlywheelIncompleteDisposition::RetainProtectedStep),
    (Some(false), Some(true), Some(true), FlywheelIncompleteDisposition::RetainActiveRunTrace),
    (Some(false), Some(true), Some(false), FlywheelIncompleteDisposition::PruneExcessIncompleteStep),
    (Some(false), Some(false), Some(true), FlywheelIncompleteDisposition::RetainWithinIncompleteBudget),
    (Some(false), Some(false), Some(false), FlywheelIncompleteDisposition::PruneExcessIncompleteStep),
];

pub fn decide_flywheel_incomplete_retention(
    is_protected: bool,
    in_active_run: bool,
    within_budget: bool,
) -> Result<FlywheelIncompleteDisposition, String> {
    let rows = appsdk_table_engine::decide(
        FLYWHEEL_INCOMPLETE_RETENTION_RULES,
        appsdk_table_engine::Mode::Unique,
        |row| {
            row.0.is_none_or(|v| v == is_protected)
                && row.1.is_none_or(|v| v == in_active_run)
                && row.2.is_none_or(|v| v == within_budget)
        },
        |row| Ok(row.3),
    )?;
    Ok(rows[0])
}

#[cfg(test)]
mod read_region_tests {
    use super::read_region;

    #[test]
    fn declared_region_requires_exact_origin_and_article_path() {
        let region = read_region("https://www.ithome.com/1/050/753.htm").unwrap().unwrap();
        assert_eq!(region.region, "#dt > .content");
        assert_eq!(region.timestamp.as_deref(), Some("#pubtime_baidu"));
        for rejected in [
            "https://www.ithome.com/1/050/753.htm?utm_source=x",
            "https://www.ithome.com/1/050/753.htm#top",
            "https://www.ithome.com/1/050/753",
            "https://www.ithome.com/1/050/753.html",
            "https://news.ithome.com/1/050/753.htm",
            "https://www.ithome.com/1/05/753.htm",
            "https://www.ithome.com/",
            "https://user@www.ithome.com/1/050/753.htm",
            "http://www.ithome.com/1/050/753.htm",
        ] {
            assert!(read_region(rejected).unwrap().is_none(), "{rejected}");
        }
    }

    #[test]
    fn undeclared_origin_has_no_region() {
        for url in [
            "https://www.theverge.com/tech/123456/alpha-beta",
            "https://techcrunch.com/2027/01/01/alpha-beta/",
        ] {
            assert!(read_region(url).unwrap().is_none(), "{url}");
        }
    }
}

#[cfg(test)]
mod listing_tests {
    use super::listing_route;

    #[test]
    fn listing_requires_exact_home_and_single_extraction() {
        let home = "https://techcrunch.com/";
        for (url, kind, condition, special) in [
            ("https://techcrunch.com/?q=x", "browser_goal", Some("extract_items"), false),
            (home, "page_read", Some("extract_items"), false),
            (home, "browser_goal", None, false),
            (home, "browser_goal", Some("extract_items"), true),
        ] {
            assert!(listing_route(url, kind, condition, special).unwrap().is_none());
        }
    }

    #[test]
    fn listing_identity_is_canonical_and_requires_clear_foreground() {
        for (home, path) in [
            ("https://techcrunch.com/", "2027/01/01/alpha-beta/"),
            ("https://www.ithome.com/", "1/050/753.htm"),
            ("https://www.theverge.com/", "tech/123456/alpha-beta"),
        ] {
            let route = listing_route(home, "browser_goal", Some("extract_items"), false).unwrap().unwrap();
            let article = format!("{home}{path}");
            assert_eq!(route.identity(Some(home), false, true, Some(&article)).unwrap(), Some(article.as_str()));
            for bad in [format!("{article}?"), format!("{article}#"), format!("https://other.example/{path}"),
                format!("{home}category/alpha/"), article.replace("https://", "https://user@"),
            ] {
                assert_eq!(route.identity(Some(home), false, true, Some(&bad)).unwrap(), None);
            }
            assert_eq!(route.identity(Some(home), true, true, Some(&article)).unwrap(), None);
            assert_eq!(route.identity(Some(home), false, false, Some(&article)).unwrap(), None);
            assert_eq!(route.identity(Some(&article), false, true, Some(&article)).unwrap(), None);
        }
    }
}
