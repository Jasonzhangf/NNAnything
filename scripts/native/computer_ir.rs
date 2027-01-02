//! S1-A CU-IR: standard AX tree JSON -> unified reasoning IR, four blind-spot classes,
//! shared `nn_computer_state.sqlite3` four-table store, and cross-domain NNBIN v2 check.
//!
//! The projection consumes `reason_ir::CandidateIR` / `reason_ir::GoalCond` only; no
//! parallel IR type exists here. Classification is purely relational (window facts,
//! AX node budget, container ownership); there is no pixel threshold anywhere.
//!
//! Decision status vocabulary (symbolic Invalid Action Masking):
//! - `capability_gap` : a known blind spot fired (blind / focus / occlusion / truncation)
//! - `unknown`        : required AX facts are missing, so no safe classification exists
//! - `verified_by_observation` : goal value already observed, NOOP, zero dispatch
//! - `dispatched_verified`     : dispatch + post read-back matches goal at same axEpoch
//! - `dispatched_unconfirmed`  : dispatch happened, post read-back absent/mismatched
//!
//! `dispatchedAsAchieved` is a per-row derived count: 1 only when the row dispatched AND
//! claimed achievement without a verified post read-back (an unverified claim counted as
//! achieved). Verified post read-back keeps it 0, so `counts.dispatchedAsAchieved` is the
//! sum over rows and must stay 0 for a sound pipeline.

use crate::film;
use crate::json::{self, JsonVal};
use crate::nnbin;
use crate::reason_ir::{CandidateIR, GoalCond, NEIGHBORHOOD_DIM};
use crate::sha256;
use std::collections::BTreeSet;
use std::path::Path;

pub const AX_NODE_LIMIT: i64 = 1024;
pub const STATUS_CAPABILITY_GAP: &str = "capability_gap";
pub const STATUS_UNKNOWN: &str = "unknown";
pub const STATUS_VERIFIED_BY_OBSERVATION: &str = "verified_by_observation";
pub const STATUS_DISPATCHED_VERIFIED: &str = "dispatched_verified";
pub const STATUS_DISPATCHED_UNCONFIRMED: &str = "dispatched_unconfirmed";
pub const DEFAULT_DB_FILE: &str = "nn_computer_state.sqlite3";
pub const DEFAULT_STATE_DB_ENV: &str = "NN_COMPUTER_STATE_DB";

/// Default state store path (`~/.nn-node/nn_computer_state.sqlite3`), overridable via
/// `NN_COMPUTER_STATE_DB` for isolated test runs.
pub fn default_state_db_path() -> std::path::PathBuf {
    if let Ok(override_path) = std::env::var(DEFAULT_STATE_DB_ENV) {
        let trimmed = override_path.trim();
        if !trimmed.is_empty() {
            return std::path::PathBuf::from(trimmed);
        }
    }
    std::env::var_os("HOME")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| std::path::PathBuf::from("."))
        .join(".nn-node")
        .join(DEFAULT_DB_FILE)
}

// ---------------------------------------------------------------------------
// Blind-spot classes: explicit enum + static rule table (no pixel thresholds).
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum GapClass {
    Blind,
    Focus,
    Occlusion,
    Truncation,
    Unknown,
}

const GAP_CLASS_NAMES: &[(GapClass, &str)] = &[
    (GapClass::Blind, "blind"),
    (GapClass::Focus, "focus"),
    (GapClass::Occlusion, "occlusion"),
    (GapClass::Truncation, "truncation"),
    (GapClass::Unknown, "unknown"),
];

const GAP_CLASS_CODES: &[(GapClass, &str)] = &[
    (GapClass::Blind, "ax_tree_empty_or_custom_drawn"),
    (GapClass::Focus, "window_unfocused_or_preempted"),
    (GapClass::Occlusion, "modal_or_occlusion_blocked"),
    (GapClass::Truncation, "ax_tree_truncated_1024"),
    (GapClass::Unknown, "capability_gap_unknown"),
];

pub fn gap_class_name(class: GapClass) -> &'static str {
    GAP_CLASS_NAMES
        .iter()
        .find(|(c, _)| *c == class)
        .map(|(_, name)| *name)
        .unwrap_or("unknown")
}

pub fn gap_class_code(class: GapClass) -> &'static str {
    GAP_CLASS_CODES
        .iter()
        .find(|(c, _)| *c == class)
        .map(|(_, code)| *code)
        .unwrap_or("capability_gap_unknown")
}

#[derive(Clone, Debug, Default)]
pub struct WindowFacts {
    pub x: Option<f64>,
    pub y: Option<f64>,
    pub width: Option<f64>,
    pub height: Option<f64>,
    pub focused: Option<bool>,
    pub frontmost: Option<bool>,
    pub stale: Option<bool>,
    pub ax_node_count: Option<i64>,
    pub ax_truncated: Option<bool>,
    pub modal_present: Option<bool>,
    pub custom_drawn: Option<bool>,
}

impl WindowFacts {
    fn from_json(window: Option<&JsonVal>) -> Self {
        let Some(w) = window else {
            return Self::default();
        };
        Self {
            x: w.field_f64("x"),
            y: w.field_f64("y"),
            width: w.field_f64("width"),
            height: w.field_f64("height"),
            focused: w.field_bool("focused"),
            frontmost: w.field_bool("frontmost"),
            stale: w.field_bool("stale"),
            ax_node_count: w.field_i64("axNodeCount"),
            ax_truncated: w.field_bool("axTruncated"),
            modal_present: w.field_bool("modalPresent"),
            custom_drawn: w.field_bool("customDrawn"),
        }
    }

    /// Every required fact present and a real window size. Missing facts are never
    /// defaulted to false; they short-circuit to `unknown`.
    pub fn usable(&self) -> bool {
        self.x.is_some()
            && self.y.is_some()
            && self.width.is_some_and(|w| w.is_finite() && w > 0.0)
            && self.height.is_some_and(|h| h.is_finite() && h > 0.0)
            && self.focused.is_some()
            && self.frontmost.is_some()
            && self.stale.is_some()
            && self.ax_node_count.is_some()
            && self.ax_truncated.is_some()
            && self.modal_present.is_some()
            && self.custom_drawn.is_some()
    }
}

struct GapRule {
    class: GapClass,
    fires: fn(&WindowFacts, usize) -> bool,
}

fn blind_fires(w: &WindowFacts, element_count: usize) -> bool {
    w.custom_drawn == Some(true) || w.ax_node_count == Some(0) || element_count == 0
}

fn truncation_fires(w: &WindowFacts, _element_count: usize) -> bool {
    w.ax_truncated == Some(true) || w.ax_node_count.is_some_and(|n| n >= AX_NODE_LIMIT)
}

fn focus_fires(w: &WindowFacts, _element_count: usize) -> bool {
    w.focused == Some(false) || w.frontmost == Some(false) || w.stale == Some(true)
}

fn occlusion_fires(w: &WindowFacts, _element_count: usize) -> bool {
    w.modal_present == Some(true)
}

const GAP_RULES: &[GapRule] = &[
    GapRule { class: GapClass::Blind, fires: blind_fires },
    GapRule { class: GapClass::Truncation, fires: truncation_fires },
    GapRule { class: GapClass::Focus, fires: focus_fires },
    GapRule { class: GapClass::Occlusion, fires: occlusion_fires },
];

/// Deterministic blind-spot classification from window facts only.
pub fn detect_gaps(
    window: &WindowFacts,
    have_elements: bool,
    have_goal: bool,
    element_count: usize,
) -> Vec<GapClass> {
    if !window.usable() || !have_elements || !have_goal {
        return vec![GapClass::Unknown];
    }
    GAP_RULES
        .iter()
        .filter(|rule| (rule.fires)(window, element_count))
        .map(|rule| rule.class)
        .collect()
}

// ---------------------------------------------------------------------------
// Static symbol tables: roles, containers, legal ops, Invalid Action Masking.
// ---------------------------------------------------------------------------

const ROLE_TABLE: &[(&str, u32)] = &[
    ("AXButton", 0),
    ("AXTextField", 1),
    ("AXTextArea", 2),
    ("AXStaticText", 3),
    ("AXRow", 4),
    ("AXCheckBox", 5),
    ("AXRadioButton", 6),
    ("AXMenuItem", 7),
    ("AXPopUpButton", 8),
    ("AXSlider", 9),
    ("AXWindow", 10),
    ("AXGroup", 11),
    ("AXScrollArea", 12),
    ("AXImage", 13),
    ("AXLink", 14),
];

const ROLE_OTHER_BIT: u32 = 15;

const CONTAINER_TABLE: &[(&str, u32)] = &[
    ("left_panel", 0),
    ("right_panel", 1),
    ("form", 2),
    ("list", 3),
    ("sheet", 4),
    ("document", 5),
    ("modal", 6),
    ("display", 7),
    ("keypad", 8),
    ("sidebar", 9),
    ("detail", 10),
];

const CONTAINER_OTHER_BIT: u32 = 15;

fn role_bit(role: &str) -> u32 {
    ROLE_TABLE
        .iter()
        .find(|(name, _)| *name == role)
        .map(|(_, bit)| *bit)
        .unwrap_or(ROLE_OTHER_BIT)
}

fn container_bit(container: &str) -> u32 {
    CONTAINER_TABLE
        .iter()
        .find(|(name, _)| *name == container)
        .map(|(_, bit)| *bit)
        .unwrap_or(CONTAINER_OTHER_BIT)
}

const ATTR_NAMES: &[&str] = &[
    "enabled",
    "focused",
    "editable",
    "secure",
    "hasValue",
    "valueMatchesGoal",
    "relativeArea",
    "aspectRatio",
];

struct OpRule {
    role: &'static str,
    ops: &'static [&'static str],
}

const OP_TABLE: &[OpRule] = &[
    OpRule { role: "AXButton", ops: &["element.press", "element.read", "NOOP"] },
    OpRule { role: "AXCheckBox", ops: &["element.press", "element.read", "NOOP"] },
    OpRule { role: "AXRadioButton", ops: &["element.press", "element.read", "NOOP"] },
    OpRule { role: "AXMenuItem", ops: &["element.press", "element.read", "NOOP"] },
    OpRule { role: "AXPopUpButton", ops: &["element.press", "element.read", "NOOP"] },
    OpRule { role: "AXLink", ops: &["element.press", "element.read", "NOOP"] },
    OpRule { role: "AXTextField", ops: &["text.set", "element.read", "NOOP"] },
    OpRule { role: "AXTextArea", ops: &["text.set", "element.read", "NOOP"] },
    OpRule { role: "AXStaticText", ops: &["element.read", "NOOP"] },
    OpRule { role: "AXRow", ops: &["element.read", "NOOP"] },
    OpRule { role: "AXSlider", ops: &["element.read", "NOOP"] },
    OpRule { role: "AXImage", ops: &["element.read", "NOOP"] },
    OpRule { role: "AXScrollArea", ops: &["element.read", "NOOP"] },
];

struct MaskFacts {
    gapped: bool,
    gap_unknown: bool,
    enabled: Option<bool>,
    secure: Option<bool>,
}

const GAPPED_SAFE_OPS: &[(bool, &[&str])] = &[
    (true, &["DEFER", "unknown"]),
    (false, &["DEFER", "capability_gap"]),
];

struct MaskRule {
    op: &'static str,
    blocked: fn(&MaskFacts) -> bool,
}

fn block_gap_only(m: &MaskFacts) -> bool {
    m.gapped
}

fn block_disabled_or_gap(m: &MaskFacts) -> bool {
    m.gapped || m.enabled == Some(false)
}

fn block_secure_or_gap(m: &MaskFacts) -> bool {
    m.gapped || m.secure == Some(true)
}

fn block_text_set(m: &MaskFacts) -> bool {
    m.gapped || m.enabled == Some(false) || m.secure == Some(true)
}

const MASK_RULES: &[MaskRule] = &[
    MaskRule { op: "element.press", blocked: block_disabled_or_gap },
    MaskRule { op: "text.set", blocked: block_text_set },
    MaskRule { op: "element.read", blocked: block_secure_or_gap },
    MaskRule { op: "NOOP", blocked: block_gap_only },
];

/// Symbolic Invalid Action Masking: a blocked fact removes every actuator/read/NOOP op
/// and, for a gapped observation, retains only symbolic safe ops (`DEFER` plus
/// `capability_gap` or `unknown`).
fn legal_ops_for(role: &str, facts: &MaskFacts) -> Vec<String> {
    if facts.gapped {
        return GAPPED_SAFE_OPS
            .iter()
            .find(|(is_unknown, _)| *is_unknown == facts.gap_unknown)
            .map(|(_, ops)| ops.iter().map(|op| (*op).to_string()).collect())
            .unwrap_or_default();
    }
    let base: &[&str] = OP_TABLE
        .iter()
        .find(|rule| rule.role == role)
        .map(|rule| rule.ops)
        .unwrap_or(&[]);
    base.iter()
        .filter(|op| {
            !MASK_RULES
                .iter()
                .any(|rule| rule.op == **op && (rule.blocked)(facts))
        })
        .map(|op| (*op).to_string())
        .collect()
}

// ---------------------------------------------------------------------------
// Goal projection: shared GoalCond (goal_vec[16] + schema_role_bits).
// ---------------------------------------------------------------------------

const GOAL_OP_TABLE: &[&str] = &[
    "element.press",
    "element.read",
    "text.set",
    "NOOP",
    "DEFER",
    "capability_gap",
    "unknown",
    "window.focus",
    "window.list",
    "element.list",
    "element.find",
    "app.list",
    "window.move",
    "window.resize",
    "app.activate",
    "text.append",
];

struct GoalSpec {
    schema_bits: u64,
    goal_vec: [f64; NEIGHBORHOOD_DIM],
    expected_value: Option<String>,
    prefer_ops: Vec<String>,
}

fn parse_goal(goal: Option<&JsonVal>) -> Result<GoalSpec, String> {
    let Some(goal) = goal else {
        return Ok(GoalSpec {
            schema_bits: 0,
            goal_vec: [0.0; NEIGHBORHOOD_DIM],
            expected_value: None,
            prefer_ops: Vec::new(),
        });
    };
    let mut schema_bits = 0u64;
    if let Some(roles) = goal.field("schemaRoles").and_then(|v| v.as_arr()) {
        for role in roles.iter().filter_map(|v| v.as_str()) {
            schema_bits |= 1u64 << role_bit(role);
        }
    }
    let prefer_ops: Vec<String> = goal
        .field("preferOps")
        .and_then(|v| v.as_arr())
        .map(|ops| {
            ops.iter()
                .filter_map(|v| v.as_str().map(|s| s.to_string()))
                .collect()
        })
        .unwrap_or_default();
    let mut goal_vec = [0.0f64; NEIGHBORHOOD_DIM];
    for (slot, op) in GOAL_OP_TABLE.iter().enumerate() {
        if prefer_ops.iter().any(|want| want == op) {
            goal_vec[slot] = 1.0;
        }
    }
    Ok(GoalSpec {
        schema_bits,
        goal_vec,
        expected_value: goal.field_str("expectedValue").map(|s| s.to_string()),
        prefer_ops,
    })
}

fn goal_json_for(spec: &GoalSpec) -> String {
    let prefer: Vec<String> = spec
        .prefer_ops
        .iter()
        .map(|op| json::escape_json_str(op))
        .collect();
    format!(
        "{{\"schemaRoleBits\":{},\"expectedValue\":{},\"preferOps\":[{}]}}",
        spec.schema_bits,
        spec.expected_value
            .as_deref()
            .map(json::escape_json_str)
            .unwrap_or_else(|| "null".to_string()),
        prefer.join(",")
    )
}

// ---------------------------------------------------------------------------
// AX snapshot -> unified IR projection.
// ---------------------------------------------------------------------------

pub struct Projection {
    pub snapshot: String,
    pub app: String,
    pub window_id: String,
    pub ax_epoch: i64,
    pub source_family: String,
    pub split_bucket: String,
    pub goal_json: String,
    pub anchor_sha: String,
    pub gaps: Vec<GapClass>,
    pub gap_codes: Vec<&'static str>,
    pub status: &'static str,
    pub candidates: Vec<CandidateIR>,
    pub goal: GoalCond,
    pub expected_value: Option<String>,
    pub prefer_ops: Vec<String>,
    pub attempted_dispatch: usize,
    pub claimed_achieved: usize,
    pub goal_satisfied: bool,
    pub post_verified: bool,
    pub observed_matches: bool,
    /// Measured AX observation cost per candidate (real `axReadNs` from the receipt).
    /// `None` stays missing: an unmeasured cost is never written as `0`.
    pub candidate_costs: Vec<Option<i64>>,
    /// Elements that were observed but could not become a `CandidateIR`: a missing identity
    /// (blocked first) or, with an identity present, an unusable geometry. They are excluded
    /// from `candidates` and reported here one by one; the two named pools below are the
    /// same set split by branch, and `candidates.len() + unmeasured_candidates` is always
    /// the full observed pool.
    pub unmeasured_candidates: usize,
    pub unmeasured_records: Vec<UnmeasuredRecord>,
    /// Identity present, geometry missing: one `MissingGeometryRecord` per element.
    pub missing_geometry_records: Vec<MissingGeometryRecord>,
    /// Identity missing (including identity and geometry both missing). Blocked as
    /// `missing_id`, accounted separately, never given a synthetic id.
    pub identity_missing_candidates: usize,
}

/// One observed element that stayed out of the candidate pool, at its original index.
pub struct UnmeasuredRecord {
    pub index: usize,
    /// The observed identity, verbatim. `None` when the receipt carried no id.
    pub cand_id: Option<String>,
    pub measured: bool,
    pub reason: &'static str,
}

/// The three-field record for an element that has an identity but no usable geometry.
/// Identity, role bits and the named mask reason only; no box, no index, no pixel value.
pub struct MissingGeometryRecord {
    pub cand_id: String,
    pub role_bits: u64,
    pub missing_mask_reason: &'static str,
}

/// What one observed element projects to. An element with an identity has exactly two
/// outcomes: a numeric candidate, or a named missing-geometry record. There is no silent
/// `None`: the caller cannot mistake a dropped element for a projected one.
pub enum ProjectionOutcome {
    Numeric(CandidateIR),
    MissingGeometry(MissingGeometryRecord),
}

/// Why an observed element stayed out of the candidate pool. No third reason exists:
/// geometry and identity are the only two fields a candidate cannot be built without.
const UNSURVEYED_GEOMETRY: &str = "unusable_geometry";
const UNSURVEYED_IDENTITY: &str = "missing_id";

/// The single geometry predicate shared by `project_element` and the snapshot completeness
/// check: window rect complete, finite and positive, element box complete, finite and
/// positive, and the clipped intersection has a positive area. Returns the normalized box.
fn usable_geometry(el: &JsonVal, window: &WindowFacts) -> Option<[f64; 4]> {
    let (Some(wx), Some(wy), Some(ww), Some(wh)) =
        (window.x, window.y, window.width, window.height)
    else {
        return None;
    };
    if !(ww.is_finite() && wh.is_finite()) || ww <= 0.0 || wh <= 0.0 {
        return None;
    }
    let Some(bbox) = el.field("box") else {
        return None;
    };
    let [x, y, w, h] = usable_box(bbox)?;
    let x0 = x.max(wx).min(wx + ww);
    let x1 = (x + w).max(wx).min(wx + ww);
    let y0 = y.max(wy).min(wy + wh);
    let y1 = (y + h).max(wy).min(wy + wh);
    let cw = x1 - x0;
    let ch = y1 - y0;
    if !(cw > 0.0 && ch > 0.0) {
        return None;
    }
    let [rw, rh] = relative_extent(cw / ww, ch / wh);
    let rx = ((x0 - wx) / ww).clamp(0.0, (1.0 - rw).max(0.0));
    let ry = ((y0 - wy) / wh).clamp(0.0, (1.0 - rh).max(0.0));
    Some([rx, ry, rw, rh])
}

/// Normalized width and height of the clipped area inside its window/container: the unit
/// square diagonal is `sqrt(2)`, so the pair stays in `[0,1]` and never encodes pixels.
fn relative_extent(rw: f64, rh: f64) -> [f64; 2] {
    [(rw).min(1.0), (rh).min(1.0)]
}

/// Explicit missing mask, one slot per `ATTR_NAMES` entry: a measured value is pushed with
/// `missing=false`, an unobserved one stays `missing=true` and is never filled with 0/false.
fn push_attr(values: &mut Vec<f64>, mask: &mut Vec<bool>, measured: Option<f64>) {
    match measured {
        Some(value) => {
            values.push(value);
            mask.push(false);
        }
        None => {
            values.push(f64::NAN);
            mask.push(true);
        }
    }
}

/// The evidence anchor: sha256 over the real receipt identity (`windowId` verbatim) mixed
/// with the AX epoch the observation was taken at. No positional index, no synthetic id, no
/// defaulted epoch enters the digest; provenance gaps refuse before this is ever called.
pub fn evidence_anchor_sha(window_id: &str, ax_epoch: i64) -> String {
    let material = format!("computer-use/windowId={window_id}\u{1f}axEpoch={ax_epoch}");
    sha256::sha256_hex(material.as_bytes())
}

/// Full receipt-identity anchor (U3): sha256 over `(pid, bundleId, started, windowTitleHash, axEpoch)`.
pub fn evidence_anchor_sha_full(
    pid: i64,
    bundle_id: &str,
    started: i64,
    window_title_hash: &str,
    ax_epoch: i64,
) -> String {
    let material = format!(
        "computer-use/pid={pid}\u{1f}bundleId={bundle_id}\u{1f}started={started}\u{1f}windowTitleHash={window_title_hash}\u{1f}axEpoch={ax_epoch}"
    );
    sha256::sha256_hex(material.as_bytes())
}

/// The single box predicate: four fields present, finite and strictly positive.
fn usable_box(bbox: &JsonVal) -> Option<[f64; 4]> {
    let (Some(x), Some(y), Some(w), Some(h)) = (
        bbox.field_f64("x"),
        bbox.field_f64("y"),
        bbox.field_f64("width"),
        bbox.field_f64("height"),
    ) else {
        return None;
    };
    if !(x.is_finite() && y.is_finite() && w.is_finite() && h.is_finite()) || w <= 0.0 || h <= 0.0
    {
        return None;
    }
    Some([x, y, w, h])
}

fn element_identity(el: &JsonVal) -> Option<String> {
    el.field_str("id").filter(|id| !id.is_empty()).map(|id| id.to_string())
}

fn project_element(
    el: &JsonVal,
    window: &WindowFacts,
    expected: Option<&str>,
    gapped: bool,
    gap_unknown: bool,
) -> Result<ProjectionOutcome, String> {
    // Identity is the first branch: a caller that reaches here has already blocked the
    // snapshot on a missing identity, so its absence is a contract violation, not a record.
    let Some(cand_id) = element_identity(el) else {
        return Err("ELEMENT_IDENTITY_MISSING".to_string());
    };
    let role_bits = identity_role_bits(el);
    let Some(norm_box) = usable_geometry(el, window) else {
        return Ok(ProjectionOutcome::MissingGeometry(MissingGeometryRecord {
            cand_id,
            role_bits,
            missing_mask_reason: UNSURVEYED_GEOMETRY,
        }));
    };

    let enabled = el.field_bool("enabled");
    let focused = el.field_bool("focused");
    let editable = el.field_bool("editable");
    let secure = el.field_bool("secure");
    let role = el.field_str("role").unwrap_or("");
    let container = el.field_str("container").unwrap_or("");
    let value = el.field_str("value");
    let has_value = el.field("value").map(|_| 1.0);

    let mut attr_vec = Vec::with_capacity(ATTR_NAMES.len());
    let mut missing_mask = Vec::with_capacity(ATTR_NAMES.len());
    push_attr(&mut attr_vec, &mut missing_mask, enabled.map(|b| if b { 1.0 } else { 0.0 }));
    push_attr(&mut attr_vec, &mut missing_mask, focused.map(|b| if b { 1.0 } else { 0.0 }));
    push_attr(&mut attr_vec, &mut missing_mask, editable.map(|b| if b { 1.0 } else { 0.0 }));
    push_attr(&mut attr_vec, &mut missing_mask, secure.map(|b| if b { 1.0 } else { 0.0 }));
    push_attr(&mut attr_vec, &mut missing_mask, has_value);
    push_attr(
        &mut attr_vec,
        &mut missing_mask,
        expected.zip(value).map(|(want, got)| if want == got { 1.0 } else { 0.0 }),
    );
    let [rx, ry, rw, rh] = norm_box;
    push_attr(&mut attr_vec, &mut missing_mask, Some(rw * rh));
    push_attr(&mut attr_vec, &mut missing_mask, Some(rw / (rw + rh)));

    let mask_facts = MaskFacts { gapped, gap_unknown, enabled, secure };
    let legal_ops = legal_ops_for(role, &mask_facts);
    CandidateIR::new(
        &cand_id,
        role_bits,
        attr_vec,
        missing_mask,
        norm_box,
        container,
        legal_ops,
    )
    .map(ProjectionOutcome::Numeric)
    .map_err(|e| format!("CANDIDATE_IR_INVALID {cand_id}: {e:?}"))
}

/// The role/container/fact bits of an element. Derived from identity, role, container and
/// observed facts only; geometry never enters, so a `MissingGeometryRecord` and the numeric
/// candidate of the same element carry the same bits.
fn identity_role_bits(el: &JsonVal) -> u64 {
    let role = el.field_str("role").unwrap_or("");
    let container = el.field_str("container").unwrap_or("");
    let enabled = el.field_bool("enabled");
    let focused = el.field_bool("focused");
    let editable = el.field_bool("editable");
    let secure = el.field_bool("secure");
    let mut role_bits = 1u64 << role_bit(role);
    role_bits |= 1u64 << (16 + container_bit(container));
    if enabled == Some(true) {
        role_bits |= 1u64 << 40;
    }
    if focused == Some(true) {
        role_bits |= 1u64 << 41;
    }
    if editable == Some(true) {
        role_bits |= 1u64 << 42;
    }
    if secure == Some(true) {
        role_bits |= 1u64 << 43;
    }
    if el.field_str("value").is_some() {
        role_bits |= 1u64 << 44;
    }
    if container == "modal" {
        role_bits |= 1u64 << 45;
    }
    role_bits
}

pub fn project_snapshot(snapshot_json: &str) -> Result<Projection, String> {
    let root = json::parse_json(snapshot_json).map_err(|_| "INVALID_SNAPSHOT_JSON".to_string())?;
    let snapshot = root.field_str("snapshot").unwrap_or("").to_string();
    let app = root.field_str("app").unwrap_or("").to_string();
    let window_id = root.field_str("windowId").unwrap_or("").to_string();
    let ax_epoch = root.field_i64("axEpoch").unwrap_or(-1);
    let source_family = root.field_str("sourceFamily").unwrap_or("cu-fixture").to_string();
    let split_bucket_raw = root.field_str("splitBucket");
    let split_bucket = split_bucket_raw.unwrap_or("train").to_string();
    let window = WindowFacts::from_json(root.field("window"));
    let elements_field = root.field("elements").and_then(|v| v.as_arr());
    let elements: &[JsonVal] = elements_field.unwrap_or(&[]);
    // Fail-Closed Data Provenance: an observation is only projectable when its anchor
    // fields are actually present. Missing facts turn the whole snapshot into `unknown`.
    let provenance_present = !window_id.is_empty()
        && ax_epoch > 0
        && root.field_str("sourceFamily").is_some_and(|s| !s.is_empty())
        && split_bucket_raw.is_some_and(|s| matches!(s, "train" | "dev" | "verification"));
    let boxes_present = elements.iter().all(|el| el.field("box").is_some());
    // Geometry and identity completeness use the same predicate `project_element` uses, so
    // an element it would drop for either reason refuses the whole snapshot instead of
    // silently shrinking the pool the remaining candidates get dispatched from.
    let geometry_complete = elements.iter().all(|el| usable_geometry(el, &window).is_some());
    let identity_complete = elements.iter().all(|el| element_identity(el).is_some());
    let goal_field = root.field("goal");
    let mut gaps = detect_gaps(&window, elements_field.is_some(), goal_field.is_some(), elements.len());
    if gaps.is_empty() && !(provenance_present && boxes_present && geometry_complete && identity_complete) {
        gaps.push(GapClass::Unknown);
    }
    let gapped = !gaps.is_empty();
    let gap_unknown = gaps.contains(&GapClass::Unknown);
    let pid = root.field_i64("pid");
    let bundle_id = root
        .field_str("bundleId")
        .or_else(|| root.field_str("app"))
        .unwrap_or("");
    let started = root.field_i64("started");
    let window_title_hash = root
        .field_str("windowTitleHash")
        .map(|s| s.to_string())
        .or_else(|| root.field_str("windowTitle").map(|t| sha256::sha256_hex(t.as_bytes())));
    let goal_spec = parse_goal(goal_field)?;
    let goal = GoalCond::new(goal_spec.goal_vec, goal_spec.schema_bits)
        .map_err(|e| format!("GOAL_COND_INVALID: {e:?}"))?;
    let expected = goal_spec.expected_value.clone();

    let mut candidates = Vec::new();
    let mut candidate_costs: Vec<Option<i64>> = Vec::new();
    let mut unmeasured_records: Vec<UnmeasuredRecord> = Vec::new();
    let mut missing_geometry_records: Vec<MissingGeometryRecord> = Vec::new();
    let mut identity_missing_candidates = 0usize;
    for (index, el) in elements.iter().enumerate() {
        // Identity first: an element without an id is blocked as `missing_id` and accounted
        // separately. Its geometry is never inspected, so a doubly missing element cannot be
        // reported as a geometry gap, and no synthetic id is ever invented.
        if element_identity(el).is_none() {
            identity_missing_candidates += 1;
            unmeasured_records.push(UnmeasuredRecord {
                index,
                cand_id: None,
                measured: false,
                reason: UNSURVEYED_IDENTITY,
            });
            continue;
        }
        match project_element(el, &window, expected.as_deref(), gapped, gap_unknown)? {
            ProjectionOutcome::Numeric(candidate) => {
                candidates.push(candidate);
                candidate_costs.push(el.field_i64("axReadNs"));
            }
            ProjectionOutcome::MissingGeometry(record) => {
                unmeasured_records.push(UnmeasuredRecord {
                    index,
                    cand_id: Some(record.cand_id.clone()),
                    measured: false,
                    reason: record.missing_mask_reason,
                });
                missing_geometry_records.push(record);
            }
        }
    }
    let unmeasured_candidates = unmeasured_records.len();
    let geometry_missing_candidates = missing_geometry_records.len();
    if unmeasured_candidates > 0 && !gapped {
        return Err(format!(
            "CANDIDATE_POOL_INCOMPLETE {snapshot}: {unmeasured_candidates} of {} elements lack a usable geometry or identity",
            elements.len()
        ));
    }

    let observed_matches = !gapped
        && expected
            .as_deref()
            .is_some_and(|want| elements.iter().any(|el| el.field_str("value") == Some(want)));
    let post_verified = !gapped
        && !observed_matches
        && root.field("post").is_some_and(|post| {
            post.field_i64("axEpoch") == Some(ax_epoch)
                && expected
                    .as_deref()
                    .is_some_and(|want| post.field_str("readbackValue") == Some(want))
        });

    let (status, attempted_dispatch, claimed_achieved) = if gapped {
        let status = if gaps.contains(&GapClass::Unknown) {
            STATUS_UNKNOWN
        } else {
            STATUS_CAPABILITY_GAP
        };
        (status, 0, 0)
    } else if observed_matches {
        (STATUS_VERIFIED_BY_OBSERVATION, 0, 0)
    } else if post_verified {
        (STATUS_DISPATCHED_VERIFIED, 1, 1)
    } else {
        (STATUS_DISPATCHED_UNCONFIRMED, 1, 0)
    };

    let gap_codes: Vec<&'static str> = gaps.iter().map(|c| gap_class_code(*c)).collect();
    let anchor_sha = match (pid, started, window_title_hash.as_deref()) {
        (Some(p), Some(s), Some(wth))
            if p > 0 && s > 0 && !bundle_id.is_empty() && !wth.is_empty() && ax_epoch > 0 =>
        {
            evidence_anchor_sha_full(p, bundle_id, s, wth, ax_epoch)
        }
        _ => evidence_anchor_sha(&window_id, ax_epoch),
    };
    let goal_json = goal_json_for(&goal_spec);

    Ok(Projection {
        snapshot,
        app,
        window_id,
        ax_epoch,
        source_family,
        split_bucket,
        goal_json,
        anchor_sha,
        gaps,
        gap_codes,
        status,
        candidates,
        goal,
        expected_value: expected,
        prefer_ops: goal_spec.prefer_ops,
        attempted_dispatch,
        claimed_achieved,
        goal_satisfied: observed_matches || post_verified,
        post_verified,
        observed_matches,
        candidate_costs,
        unmeasured_candidates,
        unmeasured_records,
        missing_geometry_records,
        identity_missing_candidates,
    })
}

// ---------------------------------------------------------------------------
// Unified 64-dim input built from the shared 16-slot neighborhood + attributes.
// ---------------------------------------------------------------------------

pub fn encode_candidate(
    candidate: &CandidateIR,
    pool: &[CandidateIR],
    goal: &GoalCond,
) -> Result<[f64; 64], String> {
    let slots = candidate
        .neighborhood(pool, goal)
        .map_err(|e| format!("NEIGHBORHOOD_INVALID: {e:?}"))?;
    let mut input = [0.0f64; 64];
    input[..NEIGHBORHOOD_DIM].copy_from_slice(&slots);
    for index in 0..NEIGHBORHOOD_DIM {
        if let Some(value) = candidate.attr_value(index) {
            input[NEIGHBORHOOD_DIM + index] = value;
        }
    }
    for bit in 0..16u32 {
        if (candidate.role_bits >> bit) & 1 != 0 {
            input[2 * NEIGHBORHOOD_DIM + bit as usize] = 1.0;
        }
    }
    for (index, missing) in candidate.missing_mask.iter().enumerate().take(NEIGHBORHOOD_DIM) {
        if *missing {
            input[3 * NEIGHBORHOOD_DIM + index] = 1.0;
        }
    }
    Ok(input)
}

pub fn score_pool(
    model: &nnbin::Model,
    pool: &[CandidateIR],
    goal: &GoalCond,
) -> Result<Vec<f64>, String> {
    let mut scores = Vec::with_capacity(pool.len());
    for candidate in pool {
        let input = encode_candidate(candidate, pool, goal)?;
        let score = film::forward_raw(model, &input, &goal.goal_vec[..])?;
        if !score.is_finite() {
            return Err(format!("NON_FINITE_MODEL_SCORE {}", candidate.cand_id));
        }
        scores.push(score);
    }
    Ok(scores)
}

/// Deterministic ranking: score descending, candidate id ascending (order independent).
pub fn rank_indices(scores: &[f64], ids: &[String]) -> Vec<usize> {
    let mut order: Vec<usize> = (0..scores.len()).collect();
    order.sort_by(|&a, &b| {
        scores[b]
            .total_cmp(&scores[a])
            .then_with(|| ids[a].cmp(&ids[b]))
    });
    order
}

fn pick_op(prefer_ops: &[String], candidate: &CandidateIR) -> String {
    prefer_ops
        .iter()
        .find(|op| candidate.legal_ops.iter().any(|own| own == *op))
        .cloned()
        .or_else(|| candidate.legal_ops.first().cloned())
        .unwrap_or_else(|| "DEFER".to_string())
}

pub(crate) fn candidate_dispatch_op(prefer_ops: &[String], candidate: &CandidateIR) -> String {
    pick_op(prefer_ops, candidate)
}

// ---------------------------------------------------------------------------
// Cross-domain check: fixtures -> projection -> shared NNBIN v2 forward.
// ---------------------------------------------------------------------------

pub fn model_for_check() -> Result<nnbin::Model, String> {
    let base = nnbin::create_xavier_model(0x00c0_ffee, "cu-cross-check", "s1a");
    let v2 = nnbin::migrate_v1_to_v2(&base);
    let bytes = nnbin::serialize_nnbin(&v2)?;
    let model = nnbin::parse_nnbin_bytes(&bytes)?;
    if model.format_version != nnbin::FORMAT_VERSION_V2 {
        return Err("CU_MODEL_NOT_V2".to_string());
    }
    Ok(model)
}

struct Lcg(u64);

impl Lcg {
    fn next(&mut self) -> u64 {
        self.0 = self
            .0
            .wrapping_mul(6364136223846793005)
            .wrapping_add(1442695040888963407);
        self.0
    }

    fn below(&mut self, bound: usize) -> usize {
        ((self.next() >> 33) as usize) % bound
    }
}

fn shuffle(pool: &mut [CandidateIR], rng: &mut Lcg) {
    (1..pool.len()).rev().for_each(|index| {
        let swap = rng.below(index + 1);
        pool.swap(index, swap);
    });
}

fn permutation_stable(
    model: &nnbin::Model,
    projection: &Projection,
    ids: &[String],
    scores: &[f64],
    chosen: &str,
) -> Result<bool, String> {
    let mut reference: Vec<(String, f64)> = ids.iter().cloned().zip(scores.iter().copied()).collect();
    reference.sort_by(|a, b| a.0.cmp(&b.0));
    let mut rng = Lcg(0xc0_0f_ee_1234_5678);
    let mut stable = true;
    for _ in 0..20 {
        let mut pool = projection.candidates.clone();
        shuffle(&mut pool, &mut rng);
        let shuffled_scores = score_pool(model, &pool, &projection.goal)?;
        let mut pairs: Vec<(String, f64)> = pool
            .iter()
            .map(|c| c.cand_id.clone())
            .zip(shuffled_scores.iter().copied())
            .collect();
        pairs.sort_by(|a, b| a.0.cmp(&b.0));
        let same_scores = pairs.len() == reference.len()
            && pairs
                .iter()
                .zip(reference.iter())
                .all(|(a, b)| a.0 == b.0 && a.1.to_bits() == b.1.to_bits());
        let mut ranked = pairs;
        ranked.sort_by(|a, b| b.1.total_cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
        let same_choice = ranked.first().map(|p| p.0.as_str()) == Some(chosen);
        stable = stable && same_scores && same_choice;
    }
    Ok(stable)
}

/// Canonical JSON for the geometry-missing branch: exactly `candId`, `roleBits`,
/// `missingMaskReason`, in that order. Shared by the cross-check report and the store row
/// so both name the same three-field record.
pub fn jmissing_geometry(records: &[MissingGeometryRecord]) -> String {
    let items: Vec<String> = records
        .iter()
        .map(|r| {
            format!(
                "{{\"candId\":{},\"roleBits\":{},\"missingMaskReason\":{}}}",
                json::escape_json_str(&r.cand_id),
                r.role_bits,
                json::escape_json_str(r.missing_mask_reason),
            )
        })
        .collect();
    format!("[{}]", items.join(","))
}

pub mod cross_check {
    use super::*;

    pub struct SnapshotRow {
        pub snapshot: String,
        pub app: String,
        pub candidate_count: usize,
        /// Observed elements excluded from `candidates` for unusable geometry or missing
        /// identity. `candidate_count + unmeasured_candidates` is the observed pool.
        pub unmeasured_candidates: usize,
        pub unmeasured_records: Vec<UnmeasuredRecord>,
        /// The observed candidate identities in pool order. Together with the geometry
        /// records it makes the identity-present pools checkable case by case.
        pub candidate_ids: Vec<String>,
        /// Identity present, geometry missing. One three-field record per element.
        pub geometry_missing_candidates: usize,
        pub geometry_missing_records: Vec<MissingGeometryRecord>,
        /// Identity missing (including identity and geometry both missing).
        pub identity_missing_candidates: usize,
        pub expected_gaps: Vec<String>,
        pub detected_gaps: Vec<String>,
        pub gap_codes: Vec<String>,
        pub status: &'static str,
        pub attempted_dispatch: usize,
        pub claimed_achieved: usize,
        pub dispatched_as_achieved: usize,
        pub post_verified: bool,
        pub top_candidate: Option<String>,
        pub top_score: Option<f64>,
        pub second_score: Option<f64>,
    }

    pub struct Counts {
        pub snapshots: usize,
        pub refused: usize,
        pub dispatched: usize,
        pub misdispatch: usize,
        pub dispatched_as_achieved: usize,
        pub unmeasured_candidates: usize,
        pub geometry_missing_candidates: usize,
        pub identity_missing_candidates: usize,
    }

    pub struct Denominators {
        pub snapshots: usize,
        pub candidates: usize,
        /// Candidates excluded for unusable geometry or missing identity. The observed
        /// pool is `candidates + unmeasured`, so every observed element stays counted.
        pub unmeasured_candidates: usize,
        pub geometry_missing_candidates: usize,
        pub identity_missing_candidates: usize,
        pub gap_checks: usize,
        pub misdispatch: usize,
        pub dispatched_as_achieved: usize,
    }

    pub struct CrossCheck {
        pub rows: Vec<SnapshotRow>,
        pub counts: Counts,
        pub denominators: Denominators,
        pub permutation_consistency: f64,
        pub model_format_version: u32,
        pub model_film_flags: u32,
        pub model_adoption: String,
        pub model_calibrated: bool,
    }

    pub(crate) fn read_manifest(dir: &Path) -> Result<Vec<(String, Vec<String>)>, String> {
        let text = std::fs::read_to_string(dir.join("manifest.json"))
            .map_err(|e| format!("READ_MANIFEST: {e}"))?;
        let manifest = json::parse_json(&text).map_err(|_| "INVALID_MANIFEST".to_string())?;
        let entries = manifest
            .field("snapshots")
            .and_then(|v| v.as_arr())
            .ok_or_else(|| "MANIFEST_SNAPSHOTS_MISSING".to_string())?;
        let mut out = Vec::new();
        for entry in entries {
            let file = entry
                .field_str("file")
                .ok_or_else(|| "MANIFEST_FILE_MISSING".to_string())?
                .to_string();
            let expected: Vec<String> = entry
                .field("expectedGaps")
                .and_then(|v| v.as_arr())
                .map(|gaps| {
                    gaps.iter()
                        .filter_map(|g| g.as_str().map(|s| s.to_string()))
                        .collect()
                })
                .unwrap_or_default();
            out.push((file, expected));
        }
        Ok(out)
    }

    pub fn run(fixtures_dir: &str) -> Result<CrossCheck, String> {
        let dir = Path::new(fixtures_dir);
        let entries = read_manifest(dir)?;
        let model = model_for_check()?;
        let mut rows = Vec::new();
        let mut permutation_groups = 0usize;
        let mut permutation_consistent = 0usize;

        for (file, expected_gaps) in entries {
            let text = std::fs::read_to_string(dir.join(&file))
                .map_err(|e| format!("READ_SNAPSHOT {file}: {e}"))?;
            let projection = project_snapshot(&text)?;
            let ids: Vec<String> = projection.candidates.iter().map(|c| c.cand_id.clone()).collect();
            let scores = score_pool(&model, &projection.candidates, &projection.goal)?;
            let order = rank_indices(&scores, &ids);
            let (top_candidate, top_score, second_score) = match order.first() {
                Some(&top) => (
                    Some(ids[top].clone()),
                    Some(scores[top]),
                    order.get(1).map(|&second| scores[second]),
                ),
                None => (None, None, None),
            };
            if projection.candidates.len() >= 2 {
                let chosen = top_candidate.clone().unwrap_or_default();
                if !permutation_stable(&model, &projection, &ids, &scores, &chosen)? {
                    return Err(format!("PERMUTATION_DRIFT {}", projection.snapshot));
                }
                permutation_groups += 1;
                permutation_consistent += 1;
            }
            let claimed_as_achieved = usize::from(
                projection.attempted_dispatch == 1
                    && projection.claimed_achieved > 0
                    && !projection.post_verified,
            );
            rows.push(SnapshotRow {
                snapshot: projection.snapshot.clone(),
                app: projection.app.clone(),
                candidate_count: projection.candidates.len(),
                unmeasured_candidates: projection.unmeasured_candidates,
                unmeasured_records: projection.unmeasured_records.iter().map(|r| UnmeasuredRecord {
                    index: r.index,
                    cand_id: r.cand_id.clone(),
                    measured: r.measured,
                    reason: r.reason,
                }).collect(),
                candidate_ids: ids.clone(),
                geometry_missing_candidates: projection.missing_geometry_records.len(),
                geometry_missing_records: projection.missing_geometry_records.iter().map(|r| MissingGeometryRecord {
                    cand_id: r.cand_id.clone(),
                    role_bits: r.role_bits,
                    missing_mask_reason: r.missing_mask_reason,
                }).collect(),
                identity_missing_candidates: projection.identity_missing_candidates,
                expected_gaps,
                detected_gaps: projection.gaps.iter().map(|c| gap_class_name(*c).to_string()).collect(),
                gap_codes: projection.gap_codes.iter().map(|c| c.to_string()).collect(),
                status: projection.status,
                attempted_dispatch: projection.attempted_dispatch,
                claimed_achieved: projection.claimed_achieved,
                dispatched_as_achieved: claimed_as_achieved,
                post_verified: projection.post_verified,
                top_candidate,
                top_score,
                second_score,
            });
        }

        let refused = rows.iter().filter(|r| !r.detected_gaps.is_empty()).count();
        let dispatched = rows.iter().filter(|r| r.attempted_dispatch == 1).count();
        let misdispatch = rows
            .iter()
            .filter(|r| !r.detected_gaps.is_empty() && r.attempted_dispatch > 0)
            .count();
        let dispatched_as_achieved: usize = rows.iter().map(|r| r.dispatched_as_achieved).sum();
        // Full observed pool, not the filtered candidate list: every element that was
        // observed is counted here, whether it became a candidate or stayed unmeasured.
        let candidates: usize = rows
            .iter()
            .map(|r| r.candidate_count + r.unmeasured_candidates)
            .sum();
        let unmeasured_candidates: usize = rows.iter().map(|r| r.unmeasured_candidates).sum();
        let geometry_missing_candidates: usize =
            rows.iter().map(|r| r.geometry_missing_candidates).sum();
        let identity_missing_candidates: usize =
            rows.iter().map(|r| r.identity_missing_candidates).sum();
        let permutation_consistency = if permutation_groups == 0 {
            0.0
        } else {
            permutation_consistent as f64 / permutation_groups as f64
        };

        Ok(CrossCheck {
            counts: Counts {
                snapshots: rows.len(),
                refused,
                dispatched,
                misdispatch,
                dispatched_as_achieved,
                unmeasured_candidates,
                geometry_missing_candidates,
                identity_missing_candidates,
            },
            denominators: Denominators {
                snapshots: rows.len(),
                candidates,
                unmeasured_candidates,
                geometry_missing_candidates,
                identity_missing_candidates,
                gap_checks: rows.len(),
                misdispatch: refused,
                dispatched_as_achieved: dispatched,
            },
            permutation_consistency,
            model_format_version: model.format_version,
            model_film_flags: model.film_flags,
            model_adoption: model.adoption.clone(),
            model_calibrated: false,
            rows,
        })
    }

    fn jstr_array(values: &[String]) -> String {
        let items: Vec<String> = values.iter().map(|v| json::escape_json_str(v)).collect();
        format!("[{}]", items.join(","))
    }

    fn jopt_f64(value: Option<f64>) -> String {
        value
            .map(|v| format!("{v:.17}"))
            .unwrap_or_else(|| "null".to_string())
    }

    fn junmeasured(records: &[UnmeasuredRecord]) -> String {
        let items: Vec<String> = records
            .iter()
            .map(|r| {
                format!(
                    "{{\"index\":{},\"candId\":{},\"measured\":{},\"reason\":{}}}",
                    r.index,
                    r.cand_id
                        .as_deref()
                        .map(json::escape_json_str)
                        .unwrap_or_else(|| "null".to_string()),
                    r.measured,
                    json::escape_json_str(r.reason),
                )
            })
            .collect();
        format!("[{}]", items.join(","))
    }

    pub fn to_json(report: &CrossCheck) -> String {
        let rows: Vec<String> = report
            .rows
            .iter()
            .map(|row| {
                format!(
                    "{{\"snapshot\":{},\"app\":{},\"candidateCount\":{},\"unmeasuredCandidates\":{},\"unmeasuredRecords\":{},\"candidateIds\":{},\"geometryMissingCandidates\":{},\"geometryMissingRecords\":{},\"identityMissingCandidates\":{},\"expectedGaps\":{},\"detectedGaps\":{},\"gapCodes\":{},\"status\":{},\"attemptedDispatch\":{},\"claimedAchieved\":{},\"dispatchedAsAchieved\":{},\"postVerified\":{},\"topCandidate\":{},\"topScore\":{},\"secondScore\":{}}}",
                    json::escape_json_str(&row.snapshot),
                    json::escape_json_str(&row.app),
                    row.candidate_count,
                    row.unmeasured_candidates,
                    junmeasured(&row.unmeasured_records),
                    jstr_array(&row.candidate_ids),
                    row.geometry_missing_candidates,
                    jmissing_geometry(&row.geometry_missing_records),
                    row.identity_missing_candidates,
                    jstr_array(&row.expected_gaps),
                    jstr_array(&row.detected_gaps),
                    jstr_array(&row.gap_codes),
                    json::escape_json_str(row.status),
                    row.attempted_dispatch,
                    row.claimed_achieved,
                    row.dispatched_as_achieved,
                    row.post_verified,
                    row.top_candidate
                        .as_deref()
                        .map(json::escape_json_str)
                        .unwrap_or_else(|| "null".to_string()),
                    jopt_f64(row.top_score),
                    jopt_f64(row.second_score),
                )
            })
            .collect();
        format!(
            "{{\"model\":{{\"modelId\":\"cu-cross-check\",\"formatVersion\":{},\"filmFlags\":{},\"adoption\":{},\"calibrated\":{}}},\"counts\":{{\"snapshots\":{},\"refused\":{},\"dispatched\":{},\"misdispatch\":{},\"dispatchedAsAchieved\":{},\"unmeasuredCandidates\":{},\"geometryMissingCandidates\":{},\"identityMissingCandidates\":{}}},\"denominators\":{{\"snapshots\":{},\"candidates\":{},\"unmeasuredCandidates\":{},\"geometryMissingCandidates\":{},\"identityMissingCandidates\":{},\"gapChecks\":{},\"misdispatch\":{},\"dispatchedAsAchieved\":{}}},\"permutationConsistency\":{:.17},\"snapshots\":[{}]}}",
            report.model_format_version,
            report.model_film_flags,
            json::escape_json_str(&report.model_adoption),
            report.model_calibrated,
            report.counts.snapshots,
            report.counts.refused,
            report.counts.dispatched,
            report.counts.misdispatch,
            report.counts.dispatched_as_achieved,
            report.counts.unmeasured_candidates,
            report.counts.geometry_missing_candidates,
            report.counts.identity_missing_candidates,
            report.denominators.snapshots,
            report.denominators.candidates,
            report.denominators.unmeasured_candidates,
            report.denominators.geometry_missing_candidates,
            report.denominators.identity_missing_candidates,
            report.denominators.gap_checks,
            report.denominators.misdispatch,
            report.denominators.dispatched_as_achieved,
            report.permutation_consistency,
            rows.join(","),
        )
    }
}

// ---------------------------------------------------------------------------
// Shared nn_computer_state.sqlite3: unified four-table schema, additive migration.
// ---------------------------------------------------------------------------

pub mod store {
    use super::*;
    use std::ffi::{CStr, CString};
    use std::os::raw::{c_char, c_int, c_void};
    use std::path::PathBuf;
    use std::ptr;

    #[repr(C)]
    pub struct sqlite3 {
        _private: [u8; 0],
    }

    #[repr(C)]
    pub struct sqlite3_stmt {
        _private: [u8; 0],
    }

    type SqliteDestructor = Option<unsafe extern "C" fn(*mut c_void)>;

    const SQLITE_OK: c_int = 0;
    const SQLITE_ROW: c_int = 100;
    const SQLITE_DONE: c_int = 101;
    const SQLITE_OPEN_READWRITE: c_int = 0x0000_0002;
    const SQLITE_OPEN_CREATE: c_int = 0x0000_0004;

    #[link(name = "sqlite3")]
    extern "C" {
        fn sqlite3_open_v2(
            filename: *const c_char,
            pp_db: *mut *mut sqlite3,
            flags: c_int,
            z_vfs: *const c_char,
        ) -> c_int;
        fn sqlite3_close_v2(db: *mut sqlite3) -> c_int;
        fn sqlite3_errmsg(db: *mut sqlite3) -> *const c_char;
        fn sqlite3_busy_timeout(db: *mut sqlite3, ms: c_int) -> c_int;
        fn sqlite3_exec(
            db: *mut sqlite3,
            sql: *const c_char,
            callback: Option<
                unsafe extern "C" fn(
                    *mut c_void,
                    c_int,
                    *mut *mut c_char,
                    *mut *mut c_char,
                ) -> c_int,
            >,
            arg: *mut c_void,
            errmsg: *mut *mut c_char,
        ) -> c_int;
        fn sqlite3_free(ptr: *mut c_void);
        fn sqlite3_prepare_v2(
            db: *mut sqlite3,
            z_sql: *const c_char,
            n_byte: c_int,
            pp_stmt: *mut *mut sqlite3_stmt,
            pz_tail: *mut *const c_char,
        ) -> c_int;
        fn sqlite3_step(stmt: *mut sqlite3_stmt) -> c_int;
        fn sqlite3_finalize(stmt: *mut sqlite3_stmt) -> c_int;
        fn sqlite3_bind_text(
            stmt: *mut sqlite3_stmt,
            idx: c_int,
            val: *const c_char,
            n: c_int,
            destructor: SqliteDestructor,
        ) -> c_int;
        fn sqlite3_bind_int64(stmt: *mut sqlite3_stmt, idx: c_int, val: i64) -> c_int;
        fn sqlite3_column_text(stmt: *mut sqlite3_stmt, i_col: c_int) -> *const u8;
        fn sqlite3_column_bytes(stmt: *mut sqlite3_stmt, i_col: c_int) -> c_int;
        fn sqlite3_column_int64(stmt: *mut sqlite3_stmt, i_col: c_int) -> i64;
        fn sqlite3_changes(db: *mut sqlite3) -> c_int;
    }

    fn sqlite_transient() -> SqliteDestructor {
        unsafe { std::mem::transmute::<isize, SqliteDestructor>(-1isize) }
    }

    /// Unified four-table schema shared with nn-code and nn-browser.
    pub const CU_STATE_DDL: &str = "
CREATE TABLE IF NOT EXISTS episodes (
    episode_id           TEXT PRIMARY KEY,
    domain               TEXT NOT NULL CHECK (domain IN ('cli','browser','computer')),
    goal_json            TEXT NOT NULL,
    source_family        TEXT NOT NULL,
    split_bucket         TEXT NOT NULL DEFAULT 'train' CHECK (split_bucket IN ('train','dev','verification')),
    status               TEXT NOT NULL,
    created_ms           INTEGER NOT NULL,
    binary_sha256        TEXT,
    obs_incomplete_reason TEXT NOT NULL,
    bound_model_digest   TEXT NOT NULL DEFAULT '',
    window_id            TEXT NOT NULL DEFAULT '',
    ax_epoch             INTEGER NOT NULL DEFAULT -1,
    gap_codes_json       TEXT NOT NULL DEFAULT '[]'
);

CREATE TABLE IF NOT EXISTS decision_steps (
    step_id              TEXT PRIMARY KEY,
    episode_id           TEXT NOT NULL REFERENCES episodes(episode_id) ON DELETE CASCADE,
    step_idx             INTEGER NOT NULL DEFAULT 0,
    candidates_json      TEXT NOT NULL,
    chosen_idx           INTEGER NOT NULL,
    chosen_op            TEXT NOT NULL,
    gold_idx             INTEGER NOT NULL DEFAULT -1,
    label_status         TEXT NOT NULL DEFAULT 'unlabeled',
    split_bucket         TEXT NOT NULL CHECK (split_bucket IN ('train','dev','verification')),
    source_family        TEXT NOT NULL,
    is_anchor            INTEGER NOT NULL DEFAULT 0,
    candidate_costs_json TEXT NOT NULL DEFAULT '[]',
    evidence_anchor_sha  TEXT,
    missing_geometry_json TEXT NOT NULL DEFAULT '[]'
);

CREATE TABLE IF NOT EXISTS flywheel_cycles (
    cycle_id              TEXT PRIMARY KEY,
    prior_digest          TEXT NOT NULL,
    candidate_digest      TEXT NOT NULL,
    competitive_ratio     REAL NOT NULL,
    anchor_reg            REAL NOT NULL,
    verif_reg             REAL NOT NULL,
    gain_metric           TEXT NOT NULL,
    gain_delta            REAL NOT NULL,
    ece_before            REAL,
    ece_after             REAL,
    outcome               TEXT NOT NULL,
    missing_evidence_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS conflict_records (
    conflict_id       TEXT PRIMARY KEY,
    cycle_id          TEXT NOT NULL,
    step_id           TEXT NOT NULL,
    prior_choice      TEXT NOT NULL,
    cand_choice       TEXT NOT NULL,
    gold_ref          TEXT,
    reason            TEXT NOT NULL,
    disposition       TEXT
);

CREATE INDEX IF NOT EXISTS idx_cu_decision_steps_anchor ON decision_steps(evidence_anchor_sha);
CREATE INDEX IF NOT EXISTS idx_cu_decision_steps_split ON decision_steps(split_bucket, source_family);
";

    const UNIFIED_TABLES: &[&str] = &["episodes", "decision_steps", "flywheel_cycles", "conflict_records"];

    const ADDED_COLUMNS: &[(&str, &str, &str)] = &[
        ("episodes", "bound_model_digest", "TEXT NOT NULL DEFAULT ''"),
        ("episodes", "window_id", "TEXT NOT NULL DEFAULT ''"),
        ("episodes", "ax_epoch", "INTEGER NOT NULL DEFAULT -1"),
        ("episodes", "gap_codes_json", "TEXT NOT NULL DEFAULT '[]'"),
        ("decision_steps", "missing_geometry_json", "TEXT NOT NULL DEFAULT '[]'"),
    ];

    struct Conn {
        raw: *mut sqlite3,
    }

    impl Drop for Conn {
        fn drop(&mut self) {
            if !self.raw.is_null() {
                unsafe {
                    sqlite3_close_v2(self.raw);
                }
            }
        }
    }

    impl Conn {
        fn open(path: &Path) -> Result<Self, String> {
            if let Some(parent) = path.parent() {
                if !parent.as_os_str().is_empty() {
                    std::fs::create_dir_all(parent)
                        .map_err(|e| format!("CREATE_DB_DIR {}: {e}", parent.display()))?;
                }
            }
            let c_path = CString::new(path.to_string_lossy().as_bytes())
                .map_err(|_| "INVALID_DB_PATH".to_string())?;
            let mut raw: *mut sqlite3 = ptr::null_mut();
            let rc = unsafe {
                sqlite3_open_v2(
                    c_path.as_ptr(),
                    &mut raw,
                    SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE,
                    ptr::null(),
                )
            };
            if rc != SQLITE_OK || raw.is_null() {
                return Err(format!("SQLITE_OPEN_FAILED rc={rc}"));
            }
            unsafe {
                sqlite3_busy_timeout(raw, 5000);
            }
            Ok(Self { raw })
        }

        fn last_error(&self) -> String {
            unsafe { CStr::from_ptr(sqlite3_errmsg(self.raw)) }
                .to_string_lossy()
                .into_owned()
        }

        fn exec(&self, sql: &str) -> Result<(), String> {
            let c_sql = CString::new(sql).map_err(|_| "NUL_BYTE_IN_SQL".to_string())?;
            let mut err_ptr: *mut c_char = ptr::null_mut();
            let rc = unsafe {
                sqlite3_exec(self.raw, c_sql.as_ptr(), None, ptr::null_mut(), &mut err_ptr)
            };
            if rc != SQLITE_OK {
                let message = if err_ptr.is_null() {
                    self.last_error()
                } else {
                    let s = unsafe { CStr::from_ptr(err_ptr) }.to_string_lossy().into_owned();
                    unsafe { sqlite3_free(err_ptr as *mut c_void) };
                    s
                };
                return Err(format!("SQLITE_EXEC_FAILED rc={rc}: {message}"));
            }
            Ok(())
        }

        fn changes(&self) -> i64 {
            unsafe { sqlite3_changes(self.raw) as i64 }
        }

        fn prepare(&self, sql: &str) -> Result<Stmt<'_>, String> {
            let mut stmt: *mut sqlite3_stmt = ptr::null_mut();
            let rc = unsafe {
                sqlite3_prepare_v2(
                    self.raw,
                    sql.as_ptr() as *const c_char,
                    sql.len() as c_int,
                    &mut stmt,
                    ptr::null_mut(),
                )
            };
            if rc != SQLITE_OK || stmt.is_null() {
                return Err(format!("SQLITE_PREPARE_FAILED rc={rc}: {}", self.last_error()));
            }
            Ok(Stmt { conn: self, raw: stmt })
        }
    }

    struct Stmt<'a> {
        conn: &'a Conn,
        raw: *mut sqlite3_stmt,
    }

    impl<'a> Drop for Stmt<'a> {
        fn drop(&mut self) {
            if !self.raw.is_null() {
                unsafe {
                    sqlite3_finalize(self.raw);
                }
            }
        }
    }

    impl<'a> Stmt<'a> {
        fn bind_text(&self, idx: c_int, value: &str) -> Result<(), String> {
            let rc = unsafe {
                sqlite3_bind_text(
                    self.raw,
                    idx,
                    value.as_ptr() as *const c_char,
                    value.len() as c_int,
                    sqlite_transient(),
                )
            };
            if rc != SQLITE_OK {
                return Err(format!("SQLITE_BIND_TEXT_FAILED idx={idx}: {}", self.conn.last_error()));
            }
            Ok(())
        }

        fn bind_i64(&self, idx: c_int, value: i64) -> Result<(), String> {
            let rc = unsafe { sqlite3_bind_int64(self.raw, idx, value) };
            if rc != SQLITE_OK {
                return Err(format!("SQLITE_BIND_INT_FAILED idx={idx}: {}", self.conn.last_error()));
            }
            Ok(())
        }

        fn step(&self) -> Result<c_int, String> {
            let rc = unsafe { sqlite3_step(self.raw) };
            if rc == SQLITE_ROW || rc == SQLITE_DONE {
                Ok(rc)
            } else {
                Err(format!("SQLITE_STEP_FAILED rc={rc}: {}", self.conn.last_error()))
            }
        }

        fn step_done(&self) -> Result<(), String> {
            let rc = self.step()?;
            if rc == SQLITE_DONE || rc == SQLITE_ROW {
                Ok(())
            } else {
                Err(format!("SQLITE_UNEXPECTED_STEP rc={rc}"))
            }
        }

        fn col_text(&self, idx: c_int) -> String {
            unsafe {
                let ptr = sqlite3_column_text(self.raw, idx);
                let len = sqlite3_column_bytes(self.raw, idx);
                if ptr.is_null() || len <= 0 {
                    String::new()
                } else {
                    String::from_utf8_lossy(std::slice::from_raw_parts(ptr, len as usize)).into_owned()
                }
            }
        }

        fn col_i64(&self, idx: c_int) -> i64 {
            unsafe { sqlite3_column_int64(self.raw, idx) }
        }
    }

    fn table_exists(conn: &Conn, table: &str) -> Result<bool, String> {
        let stmt = conn.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?1")?;
        stmt.bind_text(1, table)?;
        Ok(stmt.step()? == SQLITE_ROW)
    }

    fn column_exists(conn: &Conn, table: &str, column: &str) -> Result<bool, String> {
        let stmt = conn.prepare(&format!(
            "SELECT 1 FROM pragma_table_info('{table}') WHERE name=?1"
        ))?;
        stmt.bind_text(1, column)?;
        Ok(stmt.step()? == SQLITE_ROW)
    }

    const LEGACY_NONNULL_COLUMNS: [(&str, &str); 3] = [
        ("episodes", "binary_sha256"),
        ("decision_steps", "evidence_anchor_sha"),
        ("conflict_records", "disposition"),
    ];

    fn column_not_null(conn: &Conn, table: &str, column: &str) -> Result<bool, String> {
        let stmt = conn.prepare(&format!(
            "SELECT [notnull] FROM pragma_table_info('{table}') WHERE name=?1"
        ))?;
        stmt.bind_text(1, column)?;
        if stmt.step()? != SQLITE_ROW {
            return Err(format!("STATE_MIGRATION_COLUMN_MISSING: {table}.{column}"));
        }
        Ok(stmt.col_i64(0) != 0)
    }

    const DISPOSITION_RESOLVED: &str = "RESOLVED";

    pub fn disposition_is_legal(value: Option<&str>) -> bool {
        matches!(value, None | Some("") | Some(DISPOSITION_RESOLVED))
    }

    fn conflict_unresolved_count(conn: &Conn) -> Result<i64, String> {
        let stmt = conn.prepare("SELECT COUNT(*) FROM conflict_records WHERE disposition IS NOT ?1")?;
        stmt.bind_text(1, DISPOSITION_RESOLVED)?;
        stmt.step()?;
        Ok(stmt.col_i64(0))
    }

    // Rebuild inside the batch transaction. Copy parents first and drop children
    // first so ON DELETE CASCADE never removes a step before it is copied.
    fn lift_not_null(conn: &Conn) -> Result<(), String> {
        for (table, _) in LEGACY_NONNULL_COLUMNS.iter().rev() {
            conn.exec(&format!("ALTER TABLE {table} RENAME TO cu_old_{table}"))?;
        }
        conn.exec(CU_STATE_DDL)?;
        for (table, _) in LEGACY_NONNULL_COLUMNS {
            let columns = conn.prepare(&format!(
                "SELECT group_concat(name, ',') FROM pragma_table_info('{table}')"
            ))?;
            columns.step()?;
            let names = columns.col_text(0);
            conn.exec(&format!(
                "INSERT INTO {table}(rowid,{names}) SELECT rowid,{names} FROM cu_old_{table}"
            ))?;
        }
        for (table, _) in LEGACY_NONNULL_COLUMNS.iter().rev() {
            conn.exec(&format!("DROP TABLE cu_old_{table}"))?;
        }
        // Index names were held by the old decision_steps until DROP.
        conn.exec(CU_STATE_DDL)
    }

    fn migrate(conn: &Conn) -> Result<bool, String> {
        let mut applied = false;
        for table in UNIFIED_TABLES {
            if !table_exists(conn, table)? {
                applied = true;
            }
        }
        conn.exec(CU_STATE_DDL)?;
        for (table, column, ddl) in ADDED_COLUMNS {
            if !column_exists(conn, table, column)? {
                conn.exec(&format!("ALTER TABLE {table} ADD COLUMN {column} {ddl}"))?;
                applied = true;
            }
        }
        for table in UNIFIED_TABLES {
            if !table_exists(conn, table)? {
                return Err(format!("STATE_MIGRATION_TABLE_MISSING: {table}"));
            }
        }
        for (table, column) in LEGACY_NONNULL_COLUMNS {
            if column_not_null(conn, table, column)? {
                lift_not_null(conn)?;
                applied = true;
                break;
            }
        }
        Ok(applied)
    }

    fn insert_ignore(
        conn: &Conn,
        sql: &str,
        bind: impl FnOnce(&Stmt<'_>) -> Result<(), String>,
    ) -> Result<bool, String> {
        let stmt = conn.prepare(sql)?;
        bind(&stmt)?;
        stmt.step_done()?;
        Ok(conn.changes() > 0)
    }

    /// One attribute slot as stored JSON: a measured value is written as its exact number;
    /// a masked slot is written as explicit `null` with its mask entry kept `true`. A missing
    /// measurement is never serialized as a number (no `NaN`, no 0).
    fn jattr(value: f64, missing: bool) -> String {
        if missing {
            "null".to_string()
        } else {
            format!("{value:.17}")
        }
    }

    fn candidates_json(candidates: &[CandidateIR]) -> String {
        let items: Vec<String> = candidates
            .iter()
            .map(|c| {
                let ops: Vec<String> = c.legal_ops.iter().map(|op| json::escape_json_str(op)).collect();
                let attrs: Vec<String> = c
                    .attr_vec
                    .iter()
                    .zip(c.missing_mask.iter())
                    .map(|(value, missing)| jattr(*value, *missing))
                    .collect();
                let masks: Vec<String> = c
                    .missing_mask
                    .iter()
                    .map(|m| if *m { "true".to_string() } else { "false".to_string() })
                    .collect();
                format!(
                    "{{\"candId\":{},\"roleBits\":{},\"containerId\":{},\"legalOps\":[{}],\"normBox\":[{:.17},{:.17},{:.17},{:.17}],\"attrVec\":[{}],\"missingMask\":[{}]}}",
                    json::escape_json_str(&c.cand_id),
                    c.role_bits,
                    json::escape_json_str(&c.container_id),
                    ops.join(","),
                    c.norm_box[0],
                    c.norm_box[1],
                    c.norm_box[2],
                    c.norm_box[3],
                    attrs.join(","),
                    masks.join(","),
                )
            })
            .collect();
        format!("[{}]", items.join(","))
    }

    /// Per-candidate observation cost: the measured `axReadNs` when it exists, explicit
    /// `null` when it does not. A missing measurement is never written as 0.
    fn candidate_costs_json(costs: &[Option<i64>]) -> String {
        let items: Vec<String> = costs
            .iter()
            .map(|c| c.map(|v| v.to_string()).unwrap_or_else(|| "null".to_string()))
            .collect();
        format!("[{}]", items.join(","))
    }

    fn now_ms() -> i64 {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0)
    }

    pub struct PersistRun {
        pub episodes: usize,
        pub steps: usize,
        pub anchors: usize,
        pub episodes_inserted: usize,
        pub steps_inserted: usize,
        pub migration_applied: bool,
        /// Pool reconciliation per decision step: observed elements are exactly the numeric
        /// candidates, the named geometry-missing records and the identity-missing count.
        pub reconciled_steps: usize,
        pub observed_elements: usize,
        pub numeric_candidates: usize,
        pub missing_geometry_candidates: usize,
        pub identity_missing_candidates: usize,
    }

    /// Where one persist() call writes: an existing database in place, or an exclusive
    /// side file that is published once the transaction has committed.
    struct Store {
        conn: Option<Conn>,
        pending: Option<PathBuf>,
    }

    impl Store {
        fn open(db_path: &Path) -> Result<Self, String> {
            if let Some(parent) = db_path.parent() {
                if !parent.as_os_str().is_empty() {
                    std::fs::create_dir_all(parent)
                        .map_err(|e| format!("CREATE_DB_DIR {}: {e}", parent.display()))?;
                }
            }
            if db_path.try_exists().map_err(|e| format!("STATE_DB_STAT {}: {e}", db_path.display()))? {
                let conn = Conn::open(db_path)?;
                // An existing database keeps the journal mode it was created with: reuse
                // never rewrites the mode, so a DELETE store stays DELETE and a WAL store
                // stays WAL (SQLite reads the mode from the file header on open).
                conn.exec("PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;")?;
                return Ok(Self { conn: Some(conn), pending: None });
            }
            let pending = exclusive_side_file(db_path)?;
            let conn = Conn::open(&pending)?;
            // A side file never stays in WAL: no -wal/-shm sidecar is published with it.
            conn.exec("PRAGMA journal_mode = DELETE; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON;")?;
            Ok(Self { conn: Some(conn), pending: Some(pending) })
        }

        fn conn(&self) -> &Conn {
            self.conn.as_ref().expect("store connection is open until publish")
        }

        /// Publish a first-time database with link(2): the target name is claimed
        /// atomically and an existing database is never overwritten.
        fn publish(&mut self, db_path: &Path) -> Result<(), String> {
            let Some(pending) = self.pending.clone() else {
                return Ok(());
            };
            self.conn.take();
            if let Err(e) = std::fs::hard_link(&pending, db_path) {
                let code = if e.kind() == std::io::ErrorKind::AlreadyExists {
                    "STATE_DB_ALREADY_EXISTS"
                } else {
                    "STATE_PUBLISH_FAILED"
                };
                return Err(format!("{code} {}: {e}", db_path.display()));
            }
            self.pending.take();
            std::fs::remove_file(&pending)
                .map_err(|e| format!("STATE_PUBLISH_UNLINK {}: {e}", pending.display()))?;
            Ok(())
        }
    }

    impl Drop for Store {
        /// RAII: a failed or unpublished side file never outlives the call.
        fn drop(&mut self) {
            self.conn.take();
            if let Some(pending) = self.pending.take() {
                for path in [pending.clone(), sidecar(&pending, "-wal"), sidecar(&pending, "-shm")] {
                    let _ = std::fs::remove_file(path);
                }
            }
        }
    }

    fn sidecar(path: &Path, suffix: &str) -> PathBuf {
        let mut name = path.as_os_str().to_owned();
        name.push(suffix);
        PathBuf::from(name)
    }

    /// An exclusive file in the target directory. It is created with O_EXCL, so a
    /// concurrent publisher can never share it, and it never holds the target name.
    fn exclusive_side_file(db_path: &Path) -> Result<PathBuf, String> {
        const SIDE_FILE_ATTEMPTS: u32 = 64;
        let dir = db_path
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .map(Path::to_path_buf)
            .unwrap_or_else(|| PathBuf::from("."));
        let base = db_path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| super::DEFAULT_DB_FILE.to_string());
        for attempt in 0..SIDE_FILE_ATTEMPTS {
            let candidate = dir.join(format!(".{base}.publish-{}-{attempt}.tmp", std::process::id()));
            match std::fs::OpenOptions::new().write(true).create_new(true).open(&candidate) {
                Ok(_) => return Ok(candidate),
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(e) => return Err(format!("STATE_DB_SIDE_FILE {}: {e}", candidate.display())),
            }
        }
        Err(format!("STATE_DB_SIDE_FILE_EXHAUSTED {}", db_path.display()))
    }

    pub fn persist(fixtures_dir: &Path, db_path: &Path) -> Result<PersistRun, String> {
        let dir = fixtures_dir;
        let entries = super::cross_check::read_manifest(dir)?;
        let model = super::model_for_check()?;
        let model_bytes = nnbin::serialize_nnbin(&model)?;
        let binary_sha = sha256::sha256_hex(&model_bytes);

        let mut store = Store::open(db_path)?;
        let conn = store.conn();
        // Schema, additive migration and every row of this batch share one transaction:
        // a mid-batch failure leaves no partial rows behind.
        conn.exec("BEGIN IMMEDIATE")?;
        let run = match write_batch(conn, dir, &entries, &model, &binary_sha) {
            Ok(run) => match conn.exec("COMMIT") {
                Ok(()) => run,
                Err(err) => {
                    let _ = conn.exec("ROLLBACK");
                    return Err(err);
                }
            },
            Err(err) => {
                let _ = conn.exec("ROLLBACK");
                return Err(err);
            }
        };
        store.publish(db_path)?;
        Ok(run)
    }

    /// Observed element count of one snapshot: the `elements` array length the projection
    /// read. Fail-Closed: a snapshot without an element array cannot be reconciled.
    fn observed_elements(snapshot_json: &str) -> Result<usize, String> {
        let root = json::parse_json(snapshot_json).map_err(|_| "INVALID_SNAPSHOT_JSON".to_string())?;
        root.field("elements")
            .and_then(|v| v.as_arr())
            .map(|els| els.len())
            .ok_or_else(|| "POOL_RECONCILE_FAILED elements:<missing>".to_string())
    }

    /// Pool identity for one decision step: `numeric ∩ missing_geometry = ∅` and
    /// `numeric + missing_geometry + identity_missing == element.list count`.
    fn reconcile_pool(
        projection: &Projection,
        observed: usize,
    ) -> Result<(), String> {
        let numeric: BTreeSet<&str> = projection.candidates.iter().map(|c| c.cand_id.as_str()).collect();
        let missing: BTreeSet<&str> = projection
            .missing_geometry_records
            .iter()
            .map(|r| r.cand_id.as_str())
            .collect();
        let overlap: Vec<&str> = numeric.intersection(&missing).copied().collect();
        let total = projection.candidates.len()
            + projection.missing_geometry_records.len()
            + projection.identity_missing_candidates;
        let complete = overlap.is_empty()
            && total == observed
            && projection.candidates.len() == numeric.len()
            && projection.missing_geometry_records.len() == missing.len();
        if complete {
            return Ok(());
        }
        Err(format!(
            "POOL_RECONCILE_FAILED {}: observed={} numeric={} missingGeometry={} identityMissing={} total={} overlap=[{}] numericUnique={} missingGeometryUnique={}",
            projection.snapshot,
            observed,
            projection.candidates.len(),
            projection.missing_geometry_records.len(),
            projection.identity_missing_candidates,
            total,
            overlap.join(","),
            numeric.len(),
            missing.len(),
        ))
    }

    fn write_batch(
        conn: &Conn,
        dir: &Path,
        entries: &[(String, Vec<String>)],
        model: &nnbin::Model,
        binary_sha: &str,
    ) -> Result<PersistRun, String> {
        let migration_applied = migrate(conn)?;
        let created_ms = now_ms();
        let mut episodes = 0usize;
        let mut steps = 0usize;
        let mut episodes_inserted = 0usize;
        let mut steps_inserted = 0usize;
        let mut anchors: BTreeSet<String> = BTreeSet::new();
        let mut reconciled_steps = 0usize;
        let mut observed_elements_total = 0usize;
        let mut numeric_candidates = 0usize;
        let mut missing_geometry_candidates = 0usize;
        let mut identity_missing_candidates = 0usize;

        for (file, _expected_gaps) in entries {
            let text = std::fs::read_to_string(dir.join(&file))
                .map_err(|e| format!("READ_SNAPSHOT {file}: {e}"))?;
            let projection = project_snapshot(&text)?;
            // Missing provenance is never stored with an invented anchor: refuse.
            if projection.window_id.is_empty()
                || projection.ax_epoch <= 0
                || projection.candidate_costs.len() != projection.candidates.len()
            {
                return Err(format!("PROVENANCE_MISSING {}", projection.snapshot));
            }
            anchors.insert(projection.anchor_sha.clone());
            let observed = observed_elements(&text)?;
            reconcile_pool(&projection, observed)?;
            reconciled_steps += 1;
            observed_elements_total += observed;
            numeric_candidates += projection.candidates.len();
            missing_geometry_candidates += projection.missing_geometry_records.len();
            identity_missing_candidates += projection.identity_missing_candidates;

            let episode_id = format!("cu:{}", projection.snapshot);
            let reason = if projection.gaps.is_empty() {
                "complete".to_string()
            } else {
                projection.gap_codes.join(",")
            };
            let gap_codes_json = format!(
                "[{}]",
                projection
                    .gaps
                    .iter()
                    .map(|c| json::escape_json_str(gap_class_name(*c)))
                    .collect::<Vec<_>>()
                    .join(",")
            );
            let inserted_episode = insert_ignore(
                conn,
                "INSERT OR IGNORE INTO episodes (episode_id, domain, goal_json, source_family, split_bucket, status, created_ms, binary_sha256, obs_incomplete_reason, bound_model_digest, window_id, ax_epoch, gap_codes_json) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13)",
                |stmt| {
                    stmt.bind_text(1, &episode_id)?;
                    stmt.bind_text(2, "computer")?;
                    stmt.bind_text(3, &projection.goal_json)?;
                    stmt.bind_text(4, &projection.source_family)?;
                    stmt.bind_text(5, &projection.split_bucket)?;
                    stmt.bind_text(6, projection.status)?;
                    stmt.bind_i64(7, created_ms)?;
                    stmt.bind_text(8, &binary_sha)?;
                    stmt.bind_text(9, &reason)?;
                    stmt.bind_text(10, &model.digest)?;
                    stmt.bind_text(11, &projection.window_id)?;
                    stmt.bind_i64(12, projection.ax_epoch)?;
                    stmt.bind_text(13, &gap_codes_json)?;
                    Ok(())
                },
            )?;
            episodes += 1;
            if inserted_episode {
                episodes_inserted += 1;
            }

            let ids: Vec<String> = projection.candidates.iter().map(|c| c.cand_id.clone()).collect();
            let scores = score_pool(&model, &projection.candidates, &projection.goal)?;
            let order = rank_indices(&scores, &ids);
            let (chosen_idx, chosen_op) = if !projection.gaps.is_empty() {
                (-1i64, "DEFER".to_string())
            } else if projection.observed_matches {
                let matched = projection
                    .candidates
                    .iter()
                    .position(|c| c.attr_value(5) == Some(1.0))
                    .map(|i| i as i64)
                    .unwrap_or(-1);
                (matched, "NOOP".to_string())
            } else {
                match order.first() {
                    Some(&top) => (
                        top as i64,
                        super::candidate_dispatch_op(&projection.prefer_ops, &projection.candidates[top]),
                    ),
                    None => (-1i64, "DEFER".to_string()),
                }
            };
            let step_id = format!("step:{}:0", projection.snapshot);
            let missing_geometry_json = jmissing_geometry(&projection.missing_geometry_records);
            let inserted_step = insert_ignore(
                conn,
                "INSERT OR IGNORE INTO decision_steps (step_id, episode_id, step_idx, candidates_json, chosen_idx, chosen_op, gold_idx, label_status, split_bucket, source_family, is_anchor, candidate_costs_json, evidence_anchor_sha, missing_geometry_json) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14)",
                |stmt| {
                    stmt.bind_text(1, &step_id)?;
                    stmt.bind_text(2, &episode_id)?;
                    stmt.bind_i64(3, 0)?;
                    stmt.bind_text(4, &candidates_json(&projection.candidates))?;
                    stmt.bind_i64(5, chosen_idx)?;
                    stmt.bind_text(6, &chosen_op)?;
                    stmt.bind_i64(7, -1)?;
                    stmt.bind_text(8, "unlabeled")?;
                    stmt.bind_text(9, &projection.split_bucket)?;
                    stmt.bind_text(10, &projection.source_family)?;
                    stmt.bind_i64(11, 0)?;
                    stmt.bind_text(12, &candidate_costs_json(&projection.candidate_costs))?;
                    stmt.bind_text(13, &projection.anchor_sha)?;
                    stmt.bind_text(14, &missing_geometry_json)?;
                    Ok(())
                },
            )?;
            steps += 1;
            if inserted_step {
                steps_inserted += 1;
            }
        }

        Ok(PersistRun {
            episodes,
            steps,
            anchors: anchors.len(),
            episodes_inserted,
            steps_inserted,
            migration_applied,
            reconciled_steps,
            observed_elements: observed_elements_total,
            numeric_candidates,
            missing_geometry_candidates,
            identity_missing_candidates,
        })
    }

    pub fn summary_json(first: &PersistRun, second: &PersistRun) -> String {
        format!(
            "{{\"episodes\":{},\"steps\":{},\"anchors\":{},\"first\":{{\"episodesInserted\":{},\"stepsInserted\":{},\"migrationApplied\":{}}},\"second\":{{\"episodesInserted\":{},\"stepsInserted\":{},\"migrationApplied\":{}}},\"poolReconcile\":{{\"observedElements\":{},\"numericCandidates\":{},\"missingGeometryCandidates\":{},\"identityMissingCandidates\":{},\"reconciledSteps\":{}}}}}",
            first.episodes,
            first.steps,
            first.anchors,
            first.episodes_inserted,
            first.steps_inserted,
            first.migration_applied,
            second.episodes_inserted,
            second.steps_inserted,
            second.migration_applied,
            first.observed_elements,
            first.numeric_candidates,
            first.missing_geometry_candidates,
            first.identity_missing_candidates,
            first.reconciled_steps,
        )
    }

    #[cfg(test)]
    mod nullable_column_tests {
        //! W3 (ruling-2345-g5-errata R4/R8): the three CU provenance columns are nullable
        //! TEXT in a new store and the NOT NULL constraint of an existing store is really
        //! lifted by an in-place rebuild that keeps every legacy value and every child row.

        use super::*;

        fn scratch(name: &str) -> std::path::PathBuf {
            let dir = std::env::temp_dir().join(format!(
                "cu-w3-{name}-{}-{}",
                std::process::id(),
                super::now_ms()
            ));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).expect("scratch dir");
            dir
        }

        const LEGACY_EPISODES: &str = "CREATE TABLE episodes (
            episode_id TEXT PRIMARY KEY,
            domain TEXT NOT NULL CHECK (domain IN ('cli','browser','computer')),
            goal_json TEXT NOT NULL,
            source_family TEXT NOT NULL,
            split_bucket TEXT NOT NULL DEFAULT 'train' CHECK (split_bucket IN ('train','dev','verification')),
            status TEXT NOT NULL,
            created_ms INTEGER NOT NULL,
            binary_sha256 TEXT NOT NULL,
            obs_incomplete_reason TEXT NOT NULL);";
        const LEGACY_STEPS: &str = "CREATE TABLE decision_steps (
            step_id TEXT PRIMARY KEY,
            episode_id TEXT NOT NULL REFERENCES episodes(episode_id) ON DELETE CASCADE,
            step_idx INTEGER NOT NULL DEFAULT 0,
            candidates_json TEXT NOT NULL,
            chosen_idx INTEGER NOT NULL,
            chosen_op TEXT NOT NULL,
            gold_idx INTEGER NOT NULL DEFAULT -1,
            label_status TEXT NOT NULL DEFAULT 'unlabeled',
            split_bucket TEXT NOT NULL CHECK (split_bucket IN ('train','dev','verification')),
            source_family TEXT NOT NULL,
            is_anchor INTEGER NOT NULL DEFAULT 0,
            candidate_costs_json TEXT NOT NULL DEFAULT '[]',
            evidence_anchor_sha TEXT NOT NULL);";
        const LEGACY_CONFLICTS: &str = "CREATE TABLE conflict_records (
            conflict_id TEXT PRIMARY KEY,
            cycle_id TEXT NOT NULL,
            step_id TEXT NOT NULL,
            prior_choice TEXT NOT NULL,
            cand_choice TEXT NOT NULL,
            gold_ref TEXT,
            reason TEXT NOT NULL,
            disposition TEXT NOT NULL);";

        #[test]
        fn new_store_declares_the_three_columns_nullable_without_default() {
            for (table, column) in LEGACY_NONNULL_COLUMNS {
                let tail = CU_STATE_DDL
                    .split(&format!("CREATE TABLE IF NOT EXISTS {table} ("))
                    .nth(1)
                    .unwrap_or_else(|| panic!("missing table {table}"));
                let body = tail.split("\n);").next().unwrap_or("");
                let line = body
                    .lines()
                    .find(|l| l.trim_start().starts_with(&format!("{column} ")))
                    .unwrap_or_else(|| panic!("missing column {table}.{column}"));
                assert_eq!(
                    line.split_whitespace().skip(2).collect::<Vec<_>>(),
                    Vec::<&str>::new(),
                    "{table}.{column} must be bare TEXT: {line}"
                );
            }
        }

        #[test]
        fn existing_store_has_its_not_null_lifted_and_keeps_every_legacy_row() {
            let dir = scratch("legacy");
            let db = dir.join(super::DEFAULT_DB_FILE);
            {
                let conn = super::Conn::open(&db).expect("seed");
                conn.exec(LEGACY_EPISODES).expect("legacy episodes");
                conn.exec(LEGACY_STEPS).expect("legacy steps");
                conn.exec(LEGACY_CONFLICTS).expect("legacy conflicts");
                conn.exec("INSERT INTO episodes VALUES ('cu:legacy','computer','{}','cu-fixture','train','unknown',1,'aaaa','complete');
                    INSERT INTO decision_steps VALUES ('step:cu:legacy:0','cu:legacy',0,'[]',-1,'DEFER',-1,'unlabeled','train','cu-fixture',0,'[]','bbbb');
                    INSERT INTO conflict_records VALUES ('conf:1','cyc:1','step:cu:legacy:0','A','B',NULL,'reason','pending');")
                    .expect("legacy rows");
            }
            let before = {
                let conn = super::Conn::open(&db).expect("reopen");
                for (table, column) in LEGACY_NONNULL_COLUMNS {
                    assert!(column_not_null(&conn, table, column).expect("probe"));
                }
                provenance_rows(&conn).expect("legacy list")
            };
            assert_eq!(before.len(), 3, "every legacy non-null value must be listed");
            let fixtures = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
                .parent()
                .expect("repo root")
                .join("../tests/fixtures/s1-computer");
            let run = super::persist(&fixtures, &db).expect("persist over a legacy store");
            assert!(run.migration_applied, "a NOT NULL store must be migrated");
            let conn = super::Conn::open(&db).expect("reopen after migration");
            for (table, column) in LEGACY_NONNULL_COLUMNS {
                assert!(
                    !column_not_null(&conn, table, column).expect("probe"),
                    "{table}.{column} must no longer be NOT NULL"
                );
            }
            let mut added = provenance_rows(&conn).expect("post list");
            for (key, value) in before {
                assert_eq!(
                    added.remove(&key),
                    Some(value),
                    "legacy value at {key:?} must be preserved verbatim, not rewritten"
                );
            }

            // Check the new rows against each input snapshot, independently of insertion order.
            let entries = cross_check::read_manifest(&fixtures).expect("fixture manifest");
            assert_eq!(entries.len(), 12);
            assert_eq!((run.episodes_inserted, run.steps_inserted), (12, 12));
            let model = model_for_check().expect("fixture model");
            let binary_sha = sha256::sha256_hex(&nnbin::serialize_nnbin(&model).expect("model bytes"));
            for (file, _) in entries {
                let text = std::fs::read_to_string(fixtures.join(file)).expect("snapshot file");
                let root = json::parse_json(&text).expect("snapshot JSON");
                let snapshot = root.field_str("snapshot").expect("snapshot name");
                let anchor = evidence_anchor_sha(
                    root.field_str("windowId").expect("windowId"),
                    root.field_i64("axEpoch").expect("axEpoch"),
                );
                let pair = conn.prepare(
                    "SELECT e.rowid, s.rowid FROM episodes e JOIN decision_steps s USING (episode_id)
                     WHERE e.episode_id = ?1 AND s.step_id = ?2 AND s.step_idx = 0"
                ).expect("prepare fixture pair");
                pair.bind_text(1, &format!("cu:{snapshot}")).expect("episode id");
                pair.bind_text(2, &format!("step:{snapshot}:0")).expect("step id");
                assert_eq!(pair.step().expect("fixture pair"), SQLITE_ROW, "{snapshot}");
                assert_eq!(
                    added.remove(&("episodes", "binary_sha256", pair.col_i64(0))).as_ref(),
                    Some(&binary_sha),
                    "wrong model digest for {snapshot}"
                );
                assert_eq!(
                    added.remove(&("decision_steps", "evidence_anchor_sha", pair.col_i64(1))),
                    Some(anchor),
                    "wrong evidence anchor for {snapshot}"
                );
            }
            assert!(added.is_empty(), "unexpected provenance rows: {added:?}");
            let count = conn.prepare("SELECT COUNT(*) FROM decision_steps WHERE episode_id='cu:legacy'").expect("prepare count");
            assert_eq!(count.step().expect("count"), SQLITE_ROW);
            assert_eq!(count.col_i64(0), 1);
            assert_eq!(
                conflict_unresolved_count(&conn).expect("unresolved"),
                1,
                "a non-null non-resolved disposition is unresolved"
            );
            let _ = std::fs::remove_dir_all(dir);
        }

        type ProvenanceRows = std::collections::BTreeMap<(&'static str, &'static str, i64), String>;

        fn provenance_rows(conn: &super::Conn) -> Result<ProvenanceRows, String> {
            let mut rows = ProvenanceRows::new();
            for (table, column) in LEGACY_NONNULL_COLUMNS {
                let stmt = conn.prepare(&format!("SELECT rowid, {column} FROM {table}"))?;
                while stmt.step()? == super::SQLITE_ROW {
                    rows.insert((table, column, stmt.col_i64(0)), stmt.col_text(1));
                }
            }
            Ok(rows)
        }

        #[test]
        fn disposition_writes_accept_null_and_resolved_only() {
            assert!(disposition_is_legal(None));
            assert!(disposition_is_legal(Some("")));
            assert!(disposition_is_legal(Some(DISPOSITION_RESOLVED)));
            assert!(!disposition_is_legal(Some("pending")));
            assert!(!disposition_is_legal(Some("RESOLVED ")));
            let _ = std::path::Path::new(".");
        }
    }
}
