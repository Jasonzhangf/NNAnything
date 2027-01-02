// Modular per-operator NNBIN v2 FiLM micro-chip loader, split `16 + 64` feature projector,
// blessed cartridge synchronizer, and content-addressed Git-blob daily shard archiver.
//
// Architectural invariants:
// 1. Every operator owns an isolated ~102 KB NNBIN v2 FiLM cartridge (`cond_dim=16`, `input_dim=64`),
//    preventing 64-slot feature crowding and cross-operator catastrophic forgetting.
// 2. Missing slice observations remain explicitly masked (`x[62] = slice_unobserved = 1.0`,
//    never imputed as observed `false`), and unexecuted candidate costs remain `null` (never `0`).
// 3. Target repositories (`--repo`) are strictly read-only; blobs and daily shards are written
//    exclusively to the external foundry directory (`/Volumes/Intel/nn-code-foundry`).

use crate::encoder64::{AtomicOp, Lang, QueryKind, TableGlobalStats};
use crate::nnbin::{
    self, Model, COND_DIM, FILM_FLAG_L1, FILM_FLAG_L2, FORMAT_VERSION_V2, HEAD_KIND_POLICY,
};
use crate::rg_exec::{CandidateAction, EpisodeMeta};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use crate::json::escape_json_str;

#[path = "modular_chips_shell.rs"]
mod shell;
pub use shell::*;

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum OperatorId {
    SymbolDisambig,
    CallHopRank,
    ValueFlow,
    DiagnoseRank,
    Cg1Schema,
    RouteSelect,
}

#[derive(Debug)]
pub struct OperatorCartridgeSpec {
    pub id: OperatorId,
    pub wire: &'static str,
    pub encoder_prefix: &'static str,
    pub topology: &'static str,
    pub query_kinds: &'static [QueryKind],
}

// @table:protocols object=OperatorCartridge module=nn-code-modular-chips protocol=operator-cartridge
pub const OPERATOR_CARTRIDGES: &[OperatorCartridgeSpec] = &[
    OperatorCartridgeSpec {
        id: OperatorId::SymbolDisambig,
        wire: "op-symbol-disambig",
        encoder_prefix: "nnanything.nn-code.op-symbol-disambig.encoder.v",
        topology: "nncode-op-symbol-disambig-sese-0.1.0",
        query_kinds: &[QueryKind::Symbols],
    },
    OperatorCartridgeSpec {
        id: OperatorId::CallHopRank,
        wire: "op-call-hop-rank",
        encoder_prefix: "nnanything.nn-code.op-call-hop-rank.encoder.v",
        topology: "nncode-op-call-hop-rank-sese-0.1.0",
        query_kinds: &[QueryKind::Calls],
    },
    OperatorCartridgeSpec {
        id: OperatorId::ValueFlow,
        wire: "op-value-flow",
        encoder_prefix: "nnanything.nn-code.op-value-flow.encoder.v",
        topology: "nncode-op-value-flow-sese-0.1.0",
        query_kinds: &[QueryKind::ValueFlowOrigin, QueryKind::ValueFlowSink],
    },
    OperatorCartridgeSpec {
        id: OperatorId::DiagnoseRank,
        wire: "op-diagnose-rank",
        encoder_prefix: "nnanything.nn-code.op-diagnose-rank.encoder.v",
        topology: "nncode-op-diagnose-rank-sese-0.1.0",
        query_kinds: &[],
    },
    OperatorCartridgeSpec {
        id: OperatorId::Cg1Schema,
        wire: "op-cg1-schema",
        encoder_prefix: "nnanything.nn-code.op-cg1-schema.encoder.v",
        topology: "nncode-op-cg1-schema-sese-0.1.0",
        query_kinds: &[],
    },
    OperatorCartridgeSpec {
        id: OperatorId::RouteSelect,
        wire: "op-route-select",
        encoder_prefix: "nnanything.nn-code.op-route-select.encoder.v",
        topology: "nncode-op-route-select-sese-0.1.0",
        query_kinds: &[],
    },
];

#[allow(dead_code)]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct ModularChipPermissionRow {
    pub actor: &'static str,
    pub channel: &'static str,
    pub target: &'static str,
    pub effect: &'static str,
    pub guard: &'static str,
}

// @table:permissions module=nn-code-modular-chips
pub const MODULAR_CHIP_PERMISSIONS: &[ModularChipPermissionRow] = &[
    ModularChipPermissionRow {
        actor: "nn-code-cli",
        channel: "local-chips",
        target: "SymbolDisambig",
        effect: "Pure",
        guard: "verified_nnbin_v2_header",
    },
    ModularChipPermissionRow {
        actor: "nn-code-cli",
        channel: "local-chips",
        target: "CallHopRank",
        effect: "Pure",
        guard: "verified_nnbin_v2_header",
    },
    ModularChipPermissionRow {
        actor: "nn-code-cli",
        channel: "local-chips",
        target: "ValueFlow",
        effect: "Pure",
        guard: "verified_nnbin_v2_header",
    },
    ModularChipPermissionRow {
        actor: "nn-code-cli",
        channel: "local-chips",
        target: "DiagnoseRank",
        effect: "Pure",
        guard: "verified_nnbin_v2_header",
    },
    ModularChipPermissionRow {
        actor: "nn-code-cli",
        channel: "local-chips",
        target: "Cg1Schema",
        effect: "Pure",
        guard: "verified_nnbin_v2_header",
    },
    ModularChipPermissionRow {
        actor: "nn-code-cli",
        channel: "local-chips",
        target: "RouteSelect",
        effect: "Pure",
        guard: "verified_nnbin_v2_header",
    },
];
// @endtable

impl OperatorId {
    pub fn spec(self) -> &'static OperatorCartridgeSpec {
        OPERATOR_CARTRIDGES
            .iter()
            .find(|row| row.id == self)
            .expect("every OperatorId has a registered cartridge spec")
    }

    pub fn as_str(self) -> &'static str {
        self.spec().wire
    }

    pub fn from_query_kind(qk: QueryKind) -> Self {
        OPERATOR_CARTRIDGES
            .iter()
            .find(|row| row.query_kinds.contains(&qk))
            .map(|row| row.id)
            .unwrap_or(OperatorId::SymbolDisambig)
    }
}

#[derive(Clone, Debug)]
pub struct LoadedOperatorChip {
    pub spec: &'static OperatorCartridgeSpec,
    pub path: PathBuf,
    pub bytes_len: usize,
    pub model: Model,
}

#[derive(Clone, Debug, Default)]
pub struct OperatorChipBundle {
    pub chips_dir: PathBuf,
    pub explicit_dir: bool,
    pub chips: BTreeMap<OperatorId, LoadedOperatorChip>,
}

// @table:decisions object=ChipDirectoryPolicy module=nn-code-modular-chips
// (explicit_chips_dir_supplied, explicit_single_table_model_pinned) -> should_load_chips
const CHIP_DIRECTORY_POLICIES: &[((bool, bool), bool)] = &[
    ((true, true), true),
    ((true, false), true),
    ((false, true), false),
    ((false, false), true),
];

pub fn should_enable_modular_chips(
    explicit_chips_dir: bool,
    explicit_single_table_model: bool,
) -> Result<bool, String> {
    Ok(appsdk_table_engine::decide(
        CHIP_DIRECTORY_POLICIES,
        appsdk_table_engine::Mode::Unique,
        |r| r.0 == (explicit_chips_dir, explicit_single_table_model),
        |r| Ok(r.1),
    )?[0])
}

type CartridgeRejection = (
    fn(&OperatorCartridgeSpec, &Model) -> bool,
    fn(&OperatorCartridgeSpec, &Model) -> Result<(), String>,
);

// @table:decisions object=OperatorCartridgeValidation module=nn-code-modular-chips
// First rejection wins; the final row explicitly accepts the parsed cartridge.
const CARTRIDGE_REJECTIONS: &[CartridgeRejection] = &[
    (
        |_, model| model.format_version != FORMAT_VERSION_V2,
        |spec, model| {
            Err(format!(
                "CHIP_FORMAT_UNSUPPORTED ({}): expected NNBIN v2, got v{}",
                spec.wire, model.format_version
            ))
        },
    ),
    (
        |_, model| model.cond_dim != COND_DIM,
        |spec, model| {
            Err(format!(
                "CHIP_COND_DIM_MISMATCH ({}): expected {COND_DIM}, got {}",
                spec.wire, model.cond_dim
            ))
        },
    ),
    (
        |_, model| model.head_kind != HEAD_KIND_POLICY,
        |spec, model| {
            Err(format!(
                "CHIP_HEAD_KIND_MISMATCH ({}): expected policy head 0, got {}",
                spec.wire, model.head_kind
            ))
        },
    ),
    (
        |_, model| model.film_flags & (FILM_FLAG_L1 | FILM_FLAG_L2) == 0,
        |spec, _| {
            Err(format!(
                "CHIP_FILM_DISABLED ({}): v2 cartridge must enable FiLM modulation flags",
                spec.wire
            ))
        },
    ),
    (
        |spec, model| model.model_id != spec.wire,
        |spec, model| {
            Err(format!(
                "CHIP_IDENTITY_MISMATCH: expected modelId '{}', got '{}'",
                spec.wire, model.model_id
            ))
        },
    ),
    (
        |spec, model| !model.encoder_version.starts_with(spec.encoder_prefix),
        |spec, model| {
            Err(format!(
                "CHIP_ENCODER_MISMATCH ({}): expected prefix '{}', got '{}'",
                spec.wire, spec.encoder_prefix, model.encoder_version
            ))
        },
    ),
    (|_, _| true, |_, _| Ok(())),
];

pub fn validate_operator_cartridge_bytes(
    spec: &'static OperatorCartridgeSpec,
    bytes: &[u8],
) -> Result<Model, String> {
    let model = nnbin::parse_nnbin_bytes(bytes)
        .map_err(|e| format!("CHIP_MODEL_INVALID ({}): {e}", spec.wire))?;
    let rejection = appsdk_table_engine::decide(
        CARTRIDGE_REJECTIONS,
        appsdk_table_engine::Mode::Ordered,
        |r| r.0(spec, &model),
        |r| Ok(r.1(spec, &model)),
    )?
    .pop()
    .expect("cartridge validation has a final row");
    rejection.map(|()| model)
}

// @table:decisions object=EvaluatorAuthorization module=nn-code-modular-chips
const EVALUATOR_AUTHORIZATION: &[(Option<bool>, bool)] = &[
    (Some(true), true),
    (Some(false), false),
    (None, false),
];

pub fn authorize_evaluator_receipt(
    spec: &OperatorCartridgeSpec,
    allowed: Option<bool>,
) -> Result<(), String> {
    let authorized = appsdk_table_engine::decide(
        EVALUATOR_AUTHORIZATION,
        appsdk_table_engine::Mode::Unique,
        |r| r.0 == allowed,
        |r| Ok(r.1),
    )?[0];
    authorized.then_some(()).ok_or_else(|| format!(
        "UNBLESSED_CARTRIDGE_REFUSED ({}): receipt_evaluator.json has allowed != true",
        spec.wire
    ))
}

// @table:decisions object=HarvestOperatorRoute module=nn-code-modular-chips
// Maps every harvested episode query_kind to its owning NNBIN v2 operator micro-chip across all 6 operators.
// (query_kind_wire, operator_id, encoding_query_kind)
const HARVEST_QUERY_KIND_ROUTES: &[(&str, OperatorId, QueryKind)] = &[
    ("symbols", OperatorId::SymbolDisambig, QueryKind::Symbols),
    ("unused", OperatorId::SymbolDisambig, QueryKind::Symbols),
    ("calls", OperatorId::CallHopRank, QueryKind::Calls),
    ("value_flow_origin", OperatorId::ValueFlow, QueryKind::ValueFlowOrigin),
    ("value_flow_sink", OperatorId::ValueFlow, QueryKind::ValueFlowSink),
    ("check", OperatorId::DiagnoseRank, QueryKind::Symbols),
    ("diff-impact", OperatorId::DiagnoseRank, QueryKind::Symbols),
    ("locate-read", OperatorId::RouteSelect, QueryKind::Symbols),
    ("ast", OperatorId::RouteSelect, QueryKind::Symbols),
    ("files", OperatorId::RouteSelect, QueryKind::Symbols),
    ("struct", OperatorId::Cg1Schema, QueryKind::Symbols),
    ("git", OperatorId::Cg1Schema, QueryKind::Symbols),
];

pub const HARVEST_SQL_QUERY_KINDS: &str = "'symbols', 'unused', 'calls', 'value_flow_origin', 'value_flow_sink', 'check', 'diff-impact', 'locate-read', 'ast', 'files', 'struct', 'git'";

pub fn harvest_operator_route_by_kind(query_kind: &str) -> Result<Option<(OperatorId, QueryKind)>, String> {
    let matches = appsdk_table_engine::decide(
        HARVEST_QUERY_KIND_ROUTES,
        appsdk_table_engine::Mode::Ordered,
        |r| r.0 == query_kind,
        |r| Ok((r.1, r.2)),
    );
    match matches {
        Ok(mut rows) => Ok(rows.pop()),
        Err(_) => Ok(None),
    }
}

pub const CALIBRATION_ECE_LIMIT: f64 = 0.15;
pub const MIN_HOLDOUT_GROUPS_PER_OPERATOR: usize = 24;
pub const EXPECTED_GOLDEN_HOLDOUT_TOTAL: usize = 144; // 6 operators x 24 verification groups

#[derive(Clone, Debug)]
pub struct ChipPromotionFacts {
    pub contract_matches: bool,
    pub evaluator_allowed: bool,
    pub digest_matches: bool,
    pub calib_independent: bool,
    pub calib_temperature_valid: bool,
    pub calib_ece_within_limit: bool,
    pub calib_argmax_preserved: bool,
    pub holdout_groups_sufficient: bool,
}

// @table:decisions object=ChipPromotionGate module=nn-code-modular-chips
// First failing rule rejects promotion; empty rejection list authorizes atomic CAS sync.
const CHIP_PROMOTION_GATES: &[(&str, fn(&ChipPromotionFacts) -> bool)] = &[
    ("EVALUATOR_CONTRACT_MISMATCH", |f| !f.contract_matches),
    ("UNBLESSED_CARTRIDGE_REFUSED", |f| !f.evaluator_allowed),
    ("BLESSED_DIGEST_MISMATCH", |f| !f.digest_matches),
    ("CALIBRATION_NOT_INDEPENDENT", |f| !f.calib_independent),
    ("CALIBRATION_TEMPERATURE_INVALID", |f| !f.calib_temperature_valid),
    ("CALIBRATION_ECE_EXCEEDS_LIMIT", |f| !f.calib_ece_within_limit),
    ("CALIBRATION_ARGMAX_CHANGED", |f| !f.calib_argmax_preserved),
    ("GOLDEN_HOLDOUT_INSUFFICIENT", |f| !f.holdout_groups_sufficient),
];

// @chip:circuit-pure
pub fn validate_chip_promotion_facts(
    spec: &OperatorCartridgeSpec,
    facts: &ChipPromotionFacts,
) -> Result<(), String> {
    let failures: Vec<&str> = appsdk_table_engine::decide(
        CHIP_PROMOTION_GATES,
        appsdk_table_engine::Mode::All,
        |r| r.1(facts),
        |r| Ok(r.0),
    )
    .unwrap_or_default();
    if failures.is_empty() {
        Ok(())
    } else {
        Err(format!("{} ({})", failures.join(","), spec.wire))
    }
}

// @table:decisions object=DailyShardCompetition module=nn-code-modular-chips
// Check ranks diagnostics; other queries compete only on disambiguation actions.
// (is_check, index into [all candidates, disambiguation candidates])
const DAILY_SHARD_COMPETITION: &[(bool, usize)] = &[(true, 0), (false, 1)];

pub fn daily_shard_competing_count(
    is_check: bool,
    candidates: usize,
    disambiguation_candidates: usize,
) -> Result<usize, String> {
    let counts = [candidates, disambiguation_candidates];
    Ok(appsdk_table_engine::decide(
        DAILY_SHARD_COMPETITION,
        appsdk_table_engine::Mode::Unique,
        |r| r.0 == is_check,
        |r| Ok(counts[r.1]),
    )?[0])
}

// @table:decisions object=DailyShardEligibility module=nn-code-modular-chips
// (minimum candidate count met, competing or non-achieved, eligible)
const DAILY_SHARD_ELIGIBILITY: &[(bool, bool, bool)] = &[
    (false, false, false),
    (false, true, false),
    (true, false, false),
    (true, true, true),
];

pub fn daily_shard_eligible(
    candidates: usize,
    competing: usize,
    status: &str,
) -> Result<bool, String> {
    Ok(appsdk_table_engine::decide(
        DAILY_SHARD_ELIGIBILITY,
        appsdk_table_engine::Mode::Unique,
        |r| r.0 == (candidates >= 2) && r.1 == (competing >= 2 || status != "achieved"),
        |r| Ok(r.2),
    )?[0])
}

impl OperatorChipBundle {
    pub fn get(&self, op: OperatorId) -> Option<&LoadedOperatorChip> {
        self.chips.get(&op)
    }

    pub fn len(&self) -> usize {
        self.chips.len()
    }

    pub fn is_empty(&self) -> bool {
        self.chips.is_empty()
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ScoringBackend {
    SingleTableTrunk,
    ModularOperatorFilm,
}

// @table:decisions object=ModularScoringRoute module=nn-code-modular-chips
// (chip_loaded, is_competing_disambig_pool) -> backend
const SCORING_ROUTES: &[((bool, bool), ScoringBackend)] = &[
    ((false, false), ScoringBackend::SingleTableTrunk),
    ((false, true), ScoringBackend::SingleTableTrunk),
    ((true, false), ScoringBackend::SingleTableTrunk),
    ((true, true), ScoringBackend::ModularOperatorFilm),
];

fn is_disambig_action(op: AtomicOp) -> bool {
    !op.is_terminal() && op != AtomicOp::RgConfig
}

pub fn is_competing_disambig_boundary(
    facts: &TableGlobalStats,
    candidates: &[CandidateAction],
) -> bool {
    let open_work = facts.unverified_hits + facts.slice_observed_hits + facts.pending_dep_hops > 0
        || facts.latest_rg_truncated;
    let active_candidates = candidates
        .iter()
        .filter(|cand| is_disambig_action(cand.op))
        .count();
    open_work && active_candidates >= 2
}

#[inline]
fn b01(flag: bool) -> f64 {
    u8::from(flag).into()
}

#[inline]
fn clamp01(val: f64) -> f64 {
    Some(val)
        .filter(|v| v.is_finite())
        .unwrap_or(0.0)
        .clamp(0.0, 1.0)
}

// @table:decisions object=CandidateActionClass module=nn-code-modular-chips
// (operation, optional pending-dependency constraint, action slot), in priority order.
const ACTION_CLASSES: &[(AtomicOp, Option<bool>, usize)] = &[
    (AtomicOp::RgExact, Some(true), 3),
    (AtomicOp::ReadSlice, None, 0),
    (AtomicOp::VerifyDeclAt, None, 1),
    (AtomicOp::VerifyRefAt, None, 2),
    (AtomicOp::VerifyCallAt, None, 2),
    (AtomicOp::RgImportExport, None, 3),
    (AtomicOp::RgCallsite, None, 3),
    (AtomicOp::RgExact, None, 4),
    (AtomicOp::RgDeclPattern, None, 4),
    (AtomicOp::RgConfig, None, 4),
    (AtomicOp::StopAchieved, None, 5),
    (AtomicOp::StopNotFound, None, 6),
    (AtomicOp::StopIncomplete, None, 7),
];

fn action_class_slot(op: AtomicOp, matches_pending_dep: bool) -> usize {
    appsdk_table_engine::decide(
        ACTION_CLASSES,
        appsdk_table_engine::Mode::Ordered,
        |r| r.0 == op && r.1.unwrap_or(matches_pending_dep) == matches_pending_dep,
        |r| Ok(r.2),
    )
    .expect("candidate operation has an action class")[0]
}

const EXACT_SEARCH_OPS: &[AtomicOp] = &[AtomicOp::RgExact, AtomicOp::RgDeclPattern];
const VERIFY_OPS: &[AtomicOp] = &[
    AtomicOp::VerifyDeclAt,
    AtomicOp::VerifyRefAt,
    AtomicOp::VerifyCallAt,
];

type IoCostRow = (&'static [AtomicOp], fn(&CandidateAction) -> bool, f64);

// @table:decisions object=CandidateIoCost module=nn-code-modular-chips
// First matching rule wins. An empty operation set imposes no operation constraint.
const CANDIDATE_IO_COSTS: &[IoCostRow] = &[
    (&[], |c| c.op.is_terminal(), 0.05),
    (&[AtomicOp::RgConfig], |_| true, 0.72),
    (EXACT_SEARCH_OPS, |c| c.target_features.is_scope_dir, 0.78),
    (
        EXACT_SEARCH_OPS,
        |c| c.target_features.matches_pending_dep,
        0.18,
    ),
    (EXACT_SEARCH_OPS, |_| true, 0.24),
    (
        &[AtomicOp::RgImportExport, AtomicOp::RgCallsite],
        |_| true,
        0.19,
    ),
    (&[AtomicOp::ReadSlice], is_comment_or_test, 0.46),
    (VERIFY_OPS, is_comment_or_test, 0.50),
    (
        VERIFY_OPS,
        |c| c.target_features.file_is_module_entry && c.target_features.line_has_import_use,
        0.09,
    ),
    (VERIFY_OPS, |c| c.target_features.is_anchor_file, 0.11),
    (&[], |_| true, 0.14),
];

fn is_comment_or_test(cand: &CandidateAction) -> bool {
    cand.target_features.line_in_comment_or_str_hint || cand.target_features.file_is_test
}

fn estimate_candidate_io_norm(cand: &CandidateAction) -> f64 {
    appsdk_table_engine::decide(
        CANDIDATE_IO_COSTS,
        appsdk_table_engine::Mode::Ordered,
        |r| (r.0.is_empty() || r.0.contains(&cand.op)) && r.1(cand),
        |r| Ok(r.2),
    )
    .expect("candidate has an IO cost")[0]
}

fn target_is_dts_or_generated(target_arg: &str) -> bool {
    let low = target_arg.to_ascii_lowercase();
    low.contains(".d.ts") || low.contains(".pb.") || low.contains("generated")
}

#[derive(Clone, Copy)]
struct OperatorProjection {
    operator: OperatorId,
    goal: fn(&EpisodeMeta, bool, bool, bool) -> [f64; COND_DIM],
    features: fn(&mut [f64; 64], &CandidateAction, &EpisodeMeta, bool),
}

// @table:decisions object=OperatorProjection module=nn-code-modular-chips
const OPERATOR_PROJECTIONS: &[OperatorProjection] = &[
    OperatorProjection {
        operator: OperatorId::SymbolDisambig,
        goal: symbol_goal,
        features: symbol_features,
    },
    OperatorProjection {
        operator: OperatorId::CallHopRank,
        goal: call_hop_goal,
        features: call_hop_features,
    },
    OperatorProjection {
        operator: OperatorId::ValueFlow,
        goal: value_flow_goal,
        features: value_flow_features,
    },
    OperatorProjection {
        operator: OperatorId::DiagnoseRank,
        goal: generic_goal,
        features: generic_features,
    },
    OperatorProjection {
        operator: OperatorId::Cg1Schema,
        goal: generic_goal,
        features: generic_features,
    },
    OperatorProjection {
        operator: OperatorId::RouteSelect,
        goal: generic_goal,
        features: generic_features,
    },
];

fn symbol_goal(
    ep: &EpisodeMeta,
    declarations_only: bool,
    anchor_is_test: bool,
    budget_tight: bool,
) -> [f64; COND_DIM] {
    let mut goal = [0.0; COND_DIM];
    goal[0] = b01(declarations_only || ep.anchor_file.is_none());
    goal[1] = b01(ep.result_mode_all);
    goal[2] = b01(ep.anchor_file.is_none());
    goal[3] = b01(ep.anchor_file.is_some());
    goal[4] = b01(!anchor_is_test);
    goal[5] = b01(budget_tight);
    goal[6] = 1.0;
    goal
}

fn call_hop_goal(
    ep: &EpisodeMeta,
    _declarations_only: bool,
    anchor_is_test: bool,
    budget_tight: bool,
) -> [f64; COND_DIM] {
    let mut goal = [0.0; COND_DIM];
    goal[0] = b01(!budget_tight);
    goal[1] = b01(ep.result_mode_all);
    goal[2] = 1.0;
    goal[4] = b01(!anchor_is_test);
    goal[5] = b01(budget_tight);
    goal[6] = b01(ep.max_depth <= 1);
    goal[7] = b01(ep.max_depth >= 2);
    goal[8] = 1.0;
    goal[9] = 1.0;
    goal
}

fn value_flow_goal(
    ep: &EpisodeMeta,
    _declarations_only: bool,
    anchor_is_test: bool,
    budget_tight: bool,
) -> [f64; COND_DIM] {
    let mut goal = [0.0; COND_DIM];
    let is_origin = ep.query_kind == QueryKind::ValueFlowOrigin;
    goal[0] = b01(is_origin);
    goal[1] = b01(!is_origin);
    goal[2] = b01(ep.max_depth >= 2 && !budget_tight);
    goal[3] = b01(ep.max_depth <= 1 || budget_tight);
    goal[4] = b01(!anchor_is_test);
    goal[5] = b01(budget_tight);
    goal[7] = b01(ep.max_depth >= 2);
    goal
}

fn generic_goal(
    _ep: &EpisodeMeta,
    _declarations_only: bool,
    _anchor_is_test: bool,
    budget_tight: bool,
) -> [f64; COND_DIM] {
    let mut goal = [0.0; COND_DIM];
    goal[0] = 1.0;
    goal[4] = 1.0;
    goal[5] = b01(budget_tight);
    goal
}

fn symbol_features(x: &mut [f64; 64], cand: &CandidateAction, ep: &EpisodeMeta, observed: bool) {
    let tf = &cand.target_features;
    x[20] = b01(tf.line_exact_ident);
    x[21] = b01(tf.line_in_comment_or_str_hint);
    x[22] = b01(tf.line_has_decl_kw);
    x[25] = b01(tf.line_exact_ident && !tf.line_in_comment_or_str_hint);
    x[26] = b01(tf.line_has_export_pub);
    x[42] = b01(tf.slice_call_arity_compat);
    observed.then(|| {
        x[27] = b01(tf.file_is_module_entry && tf.line_has_import_use);
        x[28] = b01(tf.slice_reexport_star_hint);
        x[29] = b01(tf.file_is_module_entry);
        x[30] = b01(tf.file_is_test);
        x[31] = b01(target_is_dts_or_generated(&cand.target_arg));
        x[33] = b01(tf.matches_pending_dep);
        x[34] = b01(tf.is_anchor_file);
        x[35] = b01(tf.slice_local_shadow_hint);
        x[36] = b01(tf.line_has_import_use && !tf.slice_reexport_star_hint);
        x[38] = b01(tf.slice_enclosing_macro_or_cfg);
        x[41] = 0.5 * b01(tf.slice_local_shadow_hint);
        x[43] = b01(ep.lang != Lang::Cpp && ep.lang != Lang::ConfigOrOther);
    });
}

fn call_hop_features(x: &mut [f64; 64], cand: &CandidateAction, _ep: &EpisodeMeta, observed: bool) {
    let tf = &cand.target_features;
    x[20] = b01(tf.line_has_call_paren || tf.line_exact_ident);
    x[21] = b01(tf.line_in_comment_or_str_hint);
    x[24] = b01(tf.slice_enclosing_macro_or_cfg);
    x[26] = b01(tf.line_has_call_paren && !tf.slice_enclosing_macro_or_cfg);
    x[32] = b01(!tf.slice_reexport_star_hint);
    x[40] = 1.0;
    observed.then(|| {
        x[22] = b01(tf.slice_call_arity_compat);
        x[28] = 1.0;
        x[30] = b01(tf.file_is_test);
        x[33] = b01(tf.slice_reexport_star_hint);
        x[34] = b01(tf.file_hit_density <= 0.5);
        x[35] = b01(tf.file_hit_density > 0.5);
        x[38] = b01(tf.slice_call_arity_compat);
    });
}

fn value_flow_features(
    x: &mut [f64; 64],
    cand: &CandidateAction,
    _ep: &EpisodeMeta,
    observed: bool,
) {
    let tf = &cand.target_features;
    x[20] = b01(tf.line_exact_ident);
    x[21] = b01(tf.line_in_comment_or_str_hint);
    x[22] = b01(tf.line_has_assign_op);
    x[23] = b01(!tf.line_has_assign_op && tf.line_exact_ident);
    x[25] = b01(tf.line_has_call_paren);
    x[32] = b01(tf.matches_pending_dep);
    x[40] = b01(!tf.line_in_comment_or_str_hint);
    observed.then(|| {
        x[30] = b01(tf.line_exact_ident);
        x[33] = b01(tf.is_anchor_file);
        x[34] = b01(tf.file_is_test);
        x[36] = b01(tf.line_has_call_paren && !tf.line_has_assign_op);
        x[37] = b01(tf.line_has_assign_op);
    });
}

fn generic_features(x: &mut [f64; 64], cand: &CandidateAction, _ep: &EpisodeMeta, _observed: bool) {
    let tf = &cand.target_features;
    x[20] = b01(tf.line_exact_ident);
}

/// Projects one live `nn-code` decision boundary into the operator's `16 + 64` split-slot
/// tensor contract (`g[0..15]` FiLM condition + `x[0..63]` permutation-invariant vector).
/// Unobserved slice body facts are strictly masked (`x[62] = 1.0`) and never imputed as `false`.
// @chip:circuit-pure
pub fn project_live_boundary(
    op_id: OperatorId,
    ep: &EpisodeMeta,
    declarations_only: bool,
    facts: &TableGlobalStats,
    candidates: &[CandidateAction],
) -> ([f64; COND_DIM], Vec<[f64; 64]>) {
    let max_steps = facts.max_steps.max(1) as f64;
    let steps_ratio = clamp01(facts.steps_executed as f64 / max_steps);
    let budget_tight = (1.0 - steps_ratio) <= 0.25 || ep.max_steps <= 4;
    let anchor_is_test = ep
        .anchor_file
        .as_deref()
        .map(|f| {
            let l = f.to_ascii_lowercase();
            l.contains("test") || l.contains("spec")
        })
        .unwrap_or(false);

    let projection = appsdk_table_engine::decide(
        OPERATOR_PROJECTIONS,
        appsdk_table_engine::Mode::Unique,
        |r| r.operator == op_id,
        |r| Ok(*r),
    )
    .expect("operator has one projection")[0];
    let goal = (projection.goal)(ep, declarations_only, anchor_is_test, budget_tight);

    let n = candidates.len().max(1);
    let io_norms: Vec<f64> = candidates.iter().map(estimate_candidate_io_norm).collect();
    let mean_io = io_norms.iter().sum::<f64>() / (n as f64);
    let max_close = candidates
        .iter()
        .map(|c| clamp01(c.target_features.dir_distance_inv))
        .fold(0.0f64, f64::max);
    let any_exact = candidates
        .iter()
        .any(|c| !c.op.is_terminal() && c.target_features.line_exact_ident);
    let any_unobs = candidates
        .iter()
        .any(|c| !c.op.is_terminal() && c.target_features.slice_unobserved);

    let vectors = candidates
        .iter()
        .zip(io_norms)
        .map(|(cand, io_norm)| {
            let mut x = [0.0f64; 64];
            let tf = &cand.target_features;
            let closeness = clamp01(tf.dir_distance_inv);
            let unobs = !cand.op.is_terminal() && tf.slice_unobserved;

            // Slots 0..19: Universal CLI Meta-Core (with permutation-invariant pool contrasts 16..19)
            let act = action_class_slot(cand.op, cand.target_features.matches_pending_dep);
            x[act] = 1.0;
            x[8] = steps_ratio;
            x[9] = (candidates.len().min(8) as f64) / 8.0;
            x[10] = clamp01(((1.0 + facts.verified_matches as f64).ln()) / 4.0);
            x[11] = clamp01(((1.0 + facts.blocking_gaps as f64).ln()) / 4.0);
            x[12] = io_norm;
            x[13] = closeness;
            x[14] = 1.0;
            x[15] = b01(tf.slice_already_read || tf.site_already_verified);
            x[16] = clamp01(0.5 + 0.5 * (mean_io - io_norm));
            x[17] = clamp01(1.0 - (max_close - closeness));
            x[18] = b01(any_exact);
            x[19] = b01(any_unobs);

            // Slots 20..43: Operator-exclusive representational features (44..51 hard-zeroed)
            // Slots 20..43: Operator-exclusive representational features (44..51 hard-zeroed)
            (!cand.op.is_terminal()).then(|| (projection.features)(&mut x, cand, ep, !unobs));

            // Slots 52..62: Fail-closed missingness masks (62 = slice_unobserved)
            x[52] = b01(unobs && ep.anchor_file.is_none());
            x[55] = b01(unobs);
            x[56] = b01(unobs);
            x[62] = b01(unobs);
            // Slot 63: Constant bias 1.0
            x[63] = 1.0;
            x
        })
        .collect();

    (goal, vectors)
}

pub fn select_scoring_chip<'a>(
    bundle: Option<&'a OperatorChipBundle>,
    ep: &EpisodeMeta,
    declarations_only: bool,
    facts: &TableGlobalStats,
    candidates: &[CandidateAction],
) -> Result<Option<(&'a Model, [f64; COND_DIM], Vec<[f64; 64]>)>, String> {
    let op_id = OperatorId::from_query_kind(ep.query_kind);
    let loaded = bundle.and_then(|b| b.get(op_id));
    let competing = is_competing_disambig_boundary(facts, candidates);
    let backend = appsdk_table_engine::decide(
        SCORING_ROUTES,
        appsdk_table_engine::Mode::Unique,
        |r| r.0 == (loaded.is_some(), competing),
        |r| Ok(r.1),
    )?[0];
    Ok(loaded
        .filter(|_| backend == ScoringBackend::ModularOperatorFilm)
        .map(|chip| {
            let (goal, vectors) =
                project_live_boundary(op_id, ep, declarations_only, facts, candidates);
            (&chip.model, goal, vectors)
        }))
}

pub struct HarvestSummary {
    pub episodes_scanned: usize,
    pub shards_written: usize,
    pub duplicates_skipped: usize,
    pub stale_or_missing_skipped: usize,
    pub new_blobs_frozen: usize,
    pub by_operator: BTreeMap<&'static str, usize>,
}

impl HarvestSummary {
    pub fn to_json(&self, foundry_dir: &Path) -> String {
        let by_op = OPERATOR_CARTRIDGES
            .iter()
            .map(|spec| {
                let v = self.by_operator.get(spec.wire).copied().unwrap_or(0);
                format!("{}:{v}", escape_json_str(spec.wire))
            })
            .collect::<Vec<_>>()
            .join(",");
        format!(
            "{{\"schema\":\"nnanything.nn-code.foundry-harvest.v1\",\"status\":\"ok\",\"foundryDir\":{},\"episodesScanned\":{},\"shardsWritten\":{},\"duplicatesSkipped\":{},\"staleOrMissingSkipped\":{},\"newBlobsFrozen\":{},\"byOperator\":{{{by_op}}}}}",
            escape_json_str(&foundry_dir.to_string_lossy()),
            self.episodes_scanned,
            self.shards_written,
            self.duplicates_skipped,
            self.stale_or_missing_skipped,
            self.new_blobs_frozen,
        )
    }
}

pub const DEFAULT_EXTERNAL_FOUNDRY_DIR: &str = "/Volumes/Intel/nn-code-foundry";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum AutoFoundryDisposition {
    Disabled,
    ExplicitRequired,
    DefaultIfMounted,
}

// @table:decisions object=AutoFoundryPolicy module=nn-code-modular-chips
// (disabled, explicit_supplied, auto_target_enabled) -> disposition
const AUTO_FOUNDRY_POLICIES: &[((bool, bool, bool), AutoFoundryDisposition)] = &[
    ((true, false, false), AutoFoundryDisposition::Disabled),
    ((true, false, true), AutoFoundryDisposition::Disabled),
    ((true, true, false), AutoFoundryDisposition::Disabled),
    ((true, true, true), AutoFoundryDisposition::Disabled),
    ((false, true, false), AutoFoundryDisposition::ExplicitRequired),
    ((false, true, true), AutoFoundryDisposition::ExplicitRequired),
    ((false, false, true), AutoFoundryDisposition::DefaultIfMounted),
    ((false, false, false), AutoFoundryDisposition::Disabled),
];

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum AutoFoundryTarget {
    Disabled,
    Explicit(PathBuf),
    DefaultIfMounted(PathBuf),
}

fn resolve_auto_foundry_target_observed(
    explicit: Option<PathBuf>,
    disabled: bool,
    using_default_global_db: bool,
    auto_override: Option<PathBuf>,
) -> Result<AutoFoundryTarget, String> {
    let auto_enabled = using_default_global_db || auto_override.is_some();
    let disp = appsdk_table_engine::decide(
        AUTO_FOUNDRY_POLICIES,
        appsdk_table_engine::Mode::Unique,
        |r| r.0 == (disabled, explicit.is_some(), auto_enabled),
        |r| Ok(r.1),
    )?[0];
    let default_path = auto_override.unwrap_or_else(|| PathBuf::from(DEFAULT_EXTERNAL_FOUNDRY_DIR));
    let targets = [
        (AutoFoundryDisposition::Disabled, AutoFoundryTarget::Disabled),
        (AutoFoundryDisposition::ExplicitRequired, explicit.map(AutoFoundryTarget::Explicit).unwrap_or(AutoFoundryTarget::Disabled)),
        (AutoFoundryDisposition::DefaultIfMounted, AutoFoundryTarget::DefaultIfMounted(default_path)),
    ];
    Ok(appsdk_table_engine::decide(
        &targets, appsdk_table_engine::Mode::Unique,
        |r| r.0 == disp, |r| Ok(r.1.clone()),
    )?.remove(0))
}

#[derive(Clone, Debug)]
pub struct CheckCandidateFeatures {
    pub action_slot: usize,
    pub io_norm: f64,
    pub closeness: f64,
    pub exact_span_match: bool,
    pub is_vendor_or_generated: bool,
    pub is_production_module: bool,
    pub is_test_context: bool,
    pub touched_in_diff: bool,
    pub has_panic_or_swallow_pattern: bool,
    pub needs_flow_or_caller_check: bool,
    pub already_observed: bool,
    pub slice_unobserved: bool,
}

/// Projects competing adaptive `nn-code check` verification actions into `op-diagnose-rank`'s
/// `16 + 64` FiLM tensor profile (`nnanything.nn-code.op-diagnose-rank.encoder.v1`).
// @chip:circuit-pure
pub fn project_diagnose_check_boundary(
    prefer_diff_focus: bool,
    want_all_violations: bool,
    budget_tight: bool,
    steps_ratio: f64,
    verified_count: usize,
    gap_count: usize,
    candidates: &[CheckCandidateFeatures],
) -> ([f64; COND_DIM], Vec<[f64; 64]>) {
    let mut goal = [0.0f64; COND_DIM];
    goal[0] = b01(prefer_diff_focus);
    goal[1] = b01(want_all_violations);
    goal[4] = 1.0;
    goal[5] = b01(budget_tight);
    goal[6] = 1.0;
    goal[9] = b01(!budget_tight);

    let n = candidates.len().max(1);
    let mean_io = candidates.iter().map(|c| c.io_norm).sum::<f64>() / (n as f64);
    let max_close = candidates
        .iter()
        .map(|c| clamp01(c.closeness))
        .fold(0.0f64, f64::max);
    let any_exact = candidates.iter().any(|c| c.exact_span_match);
    let any_unobs = candidates.iter().any(|c| c.slice_unobserved);

    let vectors = candidates.iter().map(|c| {
        let mut x = [0.0f64; 64];
        let act = c.action_slot.min(7);
        let close = clamp01(c.closeness);
        let io = clamp01(c.io_norm);
        x[act] = 1.0;
        x[8] = clamp01(steps_ratio);
        x[9] = (candidates.len().min(8) as f64) / 8.0;
        x[10] = clamp01(((1.0 + verified_count as f64).ln()) / 4.0);
        x[11] = clamp01(((1.0 + gap_count as f64).ln()) / 4.0);
        x[12] = io;
        x[13] = close;
        x[14] = 1.0;
        x[15] = b01(c.already_observed);
        x[16] = clamp01(0.5 + 0.5 * (mean_io - io));
        x[17] = clamp01(1.0 - (max_close - close));
        x[18] = b01(any_exact);
        x[19] = b01(any_unobs);

        x[20] = b01(c.exact_span_match);
        x[21] = b01(c.is_vendor_or_generated);
        let observed = b01(!c.slice_unobserved);
            x[22] = observed * b01(c.is_production_module && !c.is_test_context);
            x[23] = observed * b01(c.is_test_context);
            x[28] = observed * b01(c.has_panic_or_swallow_pattern);
            x[37] = observed * b01(c.is_production_module);
            x[41] = observed * b01(c.already_observed);
        x[24] = b01(c.touched_in_diff);
        x[26] = b01(c.exact_span_match && c.touched_in_diff);
        x[27] = b01(c.needs_flow_or_caller_check);
        x[33] = b01(c.is_vendor_or_generated);

        x[55] = b01(c.slice_unobserved);
        x[56] = b01(c.slice_unobserved);
        x[62] = b01(c.slice_unobserved);
        x[63] = 1.0;
        x
    }).collect();
    (goal, vectors)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::encoder64::CandidateTargetFeatures;
    use std::collections::BTreeSet;

    #[test]
    fn every_operator_cartridge_has_permission_row_and_unique_identity() {
        let targets: BTreeSet<&str> = MODULAR_CHIP_PERMISSIONS.iter().map(|r| r.target).collect();
        let mut wires = BTreeSet::new();
        OPERATOR_CARTRIDGES.iter().for_each(|row| {
            assert!(wires.insert(row.wire));
            let variant_name = format!("{:?}", row.id);
            assert!(
                targets.contains(variant_name.as_str()),
                "missing permission row for {variant_name}"
            );
        });
        assert_eq!(OPERATOR_CARTRIDGES.len(), 6);
    }

    #[test]
    fn harvest_routes_cover_all_six_operator_chips() {
        let mut covered = BTreeSet::new();
        for kind in [
            "symbols",
            "unused",
            "calls",
            "value_flow_origin",
            "value_flow_sink",
            "check",
            "diff-impact",
            "locate-read",
            "ast",
            "files",
            "struct",
            "git",
        ] {
            let (op, _) = harvest_operator_route_by_kind(kind).unwrap().expect(kind);
            covered.insert(op.as_str());
        }
        assert_eq!(covered.len(), 6, "covered={covered:?}");
        for spec in OPERATOR_CARTRIDGES {
            assert!(covered.contains(spec.wire), "missing route for {}", spec.wire);
        }
        assert!(harvest_operator_route_by_kind("unknown_kind").unwrap().is_none());
    }

    #[test]
    fn promotion_gate_enforces_calibration_ece_and_golden_holdout() {
        let spec = &OPERATOR_CARTRIDGES[0];
        let passing = ChipPromotionFacts {
            contract_matches: true,
            evaluator_allowed: true,
            digest_matches: true,
            calib_independent: true,
            calib_temperature_valid: true,
            calib_ece_within_limit: true,
            calib_argmax_preserved: true,
            holdout_groups_sufficient: true,
        };
        assert!(validate_chip_promotion_facts(spec, &passing).is_ok());

        let high_ece = ChipPromotionFacts { calib_ece_within_limit: false, ..passing.clone() };
        assert!(validate_chip_promotion_facts(spec, &high_ece).unwrap_err().contains("CALIBRATION_ECE_EXCEEDS_LIMIT"));

        let small_holdout = ChipPromotionFacts { holdout_groups_sufficient: false, ..passing.clone() };
        assert!(validate_chip_promotion_facts(spec, &small_holdout).unwrap_err().contains("GOLDEN_HOLDOUT_INSUFFICIENT"));

        let bad_digest = ChipPromotionFacts { digest_matches: false, ..passing };
        assert!(validate_chip_promotion_facts(spec, &bad_digest).unwrap_err().contains("BLESSED_DIGEST_MISMATCH"));
    }

    #[test]
    fn read_git_blob_supports_flat_and_sharded_layouts() {
        let dir = std::env::temp_dir().join(format!("nn-blob-layout-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let content = b"export const answer = 42;\n";
        let (sha40, created) = write_git_blob_immutable(&dir, content).unwrap();
        assert!(created);
        assert_eq!(read_git_blob_bytes(&dir, &sha40).unwrap(), content);

        // Move into sharded <sha2>/<sha40> layout and verify reader resolves it cleanly.
        let shard_dir = dir.join(&sha40[..2]);
        std::fs::create_dir_all(&shard_dir).unwrap();
        std::fs::rename(dir.join(&sha40), shard_dir.join(&sha40)).unwrap();
        assert_eq!(read_git_blob_bytes(&dir, &sha40).unwrap(), content);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn git_blob_sha1_matches_canonical_git_hash_object_vectors() {
        // `printf '' | git hash-object --stdin` -> e69de29bb2d1d6434b8b29ae775ad8c2e48c5391
        assert_eq!(
            git_blob_sha1_hex(b""),
            "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391"
        );
        // `printf 'what is up, doc?' | git hash-object --stdin` -> bd9dbf5aae1a3862dd1526723246b20206e5fc37
        assert_eq!(
            git_blob_sha1_hex(b"what is up, doc?"),
            "bd9dbf5aae1a3862dd1526723246b20206e5fc37"
        );
    }

    #[test]
    fn split_16_64_projection_is_permutation_invariant_and_masks_unobserved_slices() {
        let ep = EpisodeMeta {
            run_id: "r1".into(),
            repo_id: "repo1".into(),
            repo_root: PathBuf::from("/tmp"),
            query_kind: QueryKind::Symbols,
            target_symbol: "verifyToken".into(),
            lang: Lang::Ts,
            authorized_scopes: vec![".".into()],
            result_mode_all: false,
            anchor_file: None,
            anchor_line: None,
            anchor_col: None,
            max_depth: 2,
            max_steps: 16,
            steps_executed: 2,
        };
        let facts = TableGlobalStats {
            steps_executed: 2,
            max_steps: 16,
            has_full_exact_rg: true,
            unverified_hits: 2,
            ..Default::default()
        };
        let c_unobs = CandidateAction {
            op: AtomicOp::ReadSlice,
            target_arg: "{\"file\":\"src/auth.ts\",\"line\":10}".into(),
            candidate_ref: "READ_SLICE::a".into(),
            target_features: CandidateTargetFeatures {
                dir_distance_inv: 0.9,
                line_exact_ident: true,
                line_has_decl_kw: true,
                line_has_export_pub: true,
                slice_local_shadow_hint: true, // Must be masked out while slice_unobserved == true!
                slice_unobserved: true,
                ..Default::default()
            },
        };
        let c_obs = CandidateAction {
            op: AtomicOp::VerifyDeclAt,
            target_arg: "{\"file\":\"src/local.ts\",\"line\":4,\"col\":7,\"hop\":0}".into(),
            candidate_ref: "VERIFY_DECL_AT::b".into(),
            target_features: CandidateTargetFeatures {
                dir_distance_inv: 0.7,
                line_exact_ident: true,
                line_has_decl_kw: true,
                slice_local_shadow_hint: true,
                slice_already_read: true,
                slice_unobserved: false,
                ..Default::default()
            },
        };

        let (g_ab, v_ab) = project_live_boundary(
            OperatorId::SymbolDisambig,
            &ep,
            true,
            &facts,
            &[c_unobs.clone(), c_obs.clone()],
        );
        let (g_ba, v_ba) = project_live_boundary(
            OperatorId::SymbolDisambig,
            &ep,
            true,
            &facts,
            &[c_obs, c_unobs],
        );
        assert_eq!(g_ab, g_ba);
        assert_eq!(
            v_ab[0], v_ba[1],
            "candidate vector must be permutation-invariant"
        );
        assert_eq!(
            v_ab[1], v_ba[0],
            "candidate vector must be permutation-invariant"
        );

        // Unobserved slice keeps x[62]=1.0, hard-zeros 44..51, and never leaks unobserved slot 35.
        assert_eq!(v_ab[0][62], 1.0);
        assert_eq!(v_ab[0][35], 0.0);
        assert_eq!(&v_ab[0][44..52], &[0.0; 8]);
        assert_eq!(v_ab[0][63], 1.0);

        // Observed slice has x[62]=0.0 and exposes observed shadow slot 35.
        assert_eq!(v_ab[1][62], 0.0);
        assert_eq!(v_ab[1][35], 1.0);
    }
}
