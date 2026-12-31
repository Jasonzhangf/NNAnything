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
use crate::json::{escape_json_str, parse_json};
use crate::nnbin::{
    self, Model, COND_DIM, FILM_FLAG_L1, FILM_FLAG_L2, FORMAT_VERSION_V2, HEAD_KIND_POLICY,
};
use crate::rg_exec::{verify_confined_rel_path, CandidateAction, EpisodeMeta};
use crate::sha256::sha256_hex;
use crate::sqlite::{Db, SQLITE_ROW};
use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{SystemTime, UNIX_EPOCH};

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

pub fn validate_operator_cartridge_bytes(
    spec: &'static OperatorCartridgeSpec,
    bytes: &[u8],
) -> Result<Model, String> {
    let model = nnbin::parse_nnbin_bytes(bytes)
        .map_err(|e| format!("CHIP_MODEL_INVALID ({}): {e}", spec.wire))?;
    if model.format_version != FORMAT_VERSION_V2 {
        return Err(format!(
            "CHIP_FORMAT_UNSUPPORTED ({}): expected NNBIN v2, got v{}",
            spec.wire, model.format_version
        ));
    }
    if model.cond_dim != COND_DIM {
        return Err(format!(
            "CHIP_COND_DIM_MISMATCH ({}): expected {COND_DIM}, got {}",
            spec.wire, model.cond_dim
        ));
    }
    if model.head_kind != HEAD_KIND_POLICY {
        return Err(format!(
            "CHIP_HEAD_KIND_MISMATCH ({}): expected policy head 0, got {}",
            spec.wire, model.head_kind
        ));
    }
    if model.film_flags & (FILM_FLAG_L1 | FILM_FLAG_L2) == 0 {
        return Err(format!(
            "CHIP_FILM_DISABLED ({}): v2 cartridge must enable FiLM modulation flags",
            spec.wire
        ));
    }
    if model.model_id != spec.wire {
        return Err(format!(
            "CHIP_IDENTITY_MISMATCH: expected modelId '{}', got '{}'",
            spec.wire, model.model_id
        ));
    }
    if !model.encoder_version.starts_with(spec.encoder_prefix) {
        return Err(format!(
            "CHIP_ENCODER_MISMATCH ({}): expected prefix '{}', got '{}'",
            spec.wire, spec.encoder_prefix, model.encoder_version
        ));
    }
    Ok(model)
}

impl OperatorChipBundle {
    pub fn load_from_dir(chips_dir: PathBuf, explicit_dir: bool) -> Result<Self, String> {
        if !chips_dir.exists() {
            if explicit_dir {
                return Err(format!(
                    "CHIPS_DIR_NOT_FOUND: {}",
                    chips_dir.display()
                ));
            }
            return Ok(Self {
                chips_dir,
                explicit_dir,
                chips: BTreeMap::new(),
            });
        }
        if !chips_dir.is_dir() {
            return Err(format!(
                "CHIPS_DIR_NOT_A_DIRECTORY: {}",
                chips_dir.display()
            ));
        }
        let mut chips = BTreeMap::new();
        for spec in OPERATOR_CARTRIDGES {
            let primary = chips_dir.join(format!("{}.nnbin", spec.wire));
            let blessed_alt = chips_dir.join(format!("{}.blessed.nnbin", spec.wire));
            let candidate_path = if primary.is_file() {
                Some(primary)
            } else if blessed_alt.is_file() {
                Some(blessed_alt)
            } else {
                None
            };
            let Some(path) = candidate_path else {
                continue;
            };
            let bytes = fs::read(&path)
                .map_err(|e| format!("CHIP_READ_FAILED ({}): {e}", path.display()))?;
            let model = validate_operator_cartridge_bytes(spec, &bytes)?;
            chips.insert(
                spec.id,
                LoadedOperatorChip {
                    spec,
                    path,
                    bytes_len: bytes.len(),
                    model,
                },
            );
        }
        Ok(Self {
            chips_dir,
            explicit_dir,
            chips,
        })
    }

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
    if flag { 1.0 } else { 0.0 }
}

#[inline]
fn clamp01(val: f64) -> f64 {
    if !val.is_finite() {
        0.0
    } else {
        val.clamp(0.0, 1.0)
    }
}

fn action_class_slot(op: AtomicOp) -> usize {
    match op {
        AtomicOp::ReadSlice => 0,
        AtomicOp::VerifyDeclAt => 1,
        AtomicOp::VerifyRefAt | AtomicOp::VerifyCallAt => 2,
        AtomicOp::RgImportExport | AtomicOp::RgCallsite => 3,
        AtomicOp::RgExact | AtomicOp::RgDeclPattern | AtomicOp::RgConfig => 4,
        AtomicOp::StopAchieved => 5,
        AtomicOp::StopNotFound => 6,
        AtomicOp::StopIncomplete => 7,
    }
}

fn estimate_candidate_io_norm(cand: &CandidateAction) -> f64 {
    let tf = &cand.target_features;
    if cand.op.is_terminal() {
        return 0.05;
    }
    match cand.op {
        AtomicOp::RgConfig => 0.72,
        AtomicOp::RgExact | AtomicOp::RgDeclPattern => {
            if tf.is_scope_dir {
                0.78
            } else if tf.matches_pending_dep {
                0.18
            } else {
                0.24
            }
        }
        AtomicOp::RgImportExport | AtomicOp::RgCallsite => 0.19,
        AtomicOp::ReadSlice => {
            if tf.line_in_comment_or_str_hint || tf.file_is_test {
                0.46
            } else {
                0.14
            }
        }
        AtomicOp::VerifyDeclAt | AtomicOp::VerifyRefAt | AtomicOp::VerifyCallAt => {
            if tf.line_in_comment_or_str_hint || tf.file_is_test {
                0.50
            } else if tf.file_is_module_entry && tf.line_has_import_use {
                0.09
            } else if tf.is_anchor_file {
                0.11
            } else {
                0.14
            }
        }
        AtomicOp::StopAchieved | AtomicOp::StopNotFound | AtomicOp::StopIncomplete => 0.05,
    }
}

fn target_is_dts_or_generated(target_arg: &str) -> bool {
    let low = target_arg.to_ascii_lowercase();
    low.contains(".d.ts") || low.contains(".pb.") || low.contains("generated")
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

    let mut goal = [0.0f64; COND_DIM];
    match op_id {
        OperatorId::SymbolDisambig => {
            goal[0] = b01(declarations_only || ep.anchor_file.is_none());
            goal[1] = b01(ep.result_mode_all);
            goal[2] = b01(ep.anchor_file.is_none());
            goal[3] = b01(ep.anchor_file.is_some());
            goal[4] = b01(!anchor_is_test);
            goal[5] = b01(budget_tight);
            goal[6] = 1.0;
        }
        OperatorId::CallHopRank => {
            goal[0] = b01(!budget_tight);
            goal[1] = b01(ep.result_mode_all);
            goal[2] = 1.0;
            goal[4] = b01(!anchor_is_test);
            goal[5] = b01(budget_tight);
            goal[6] = b01(ep.max_depth <= 1);
            goal[7] = b01(ep.max_depth >= 2);
            goal[8] = 1.0;
            goal[9] = 1.0;
        }
        OperatorId::ValueFlow => {
            let is_origin = ep.query_kind == QueryKind::ValueFlowOrigin;
            goal[0] = b01(is_origin);
            goal[1] = b01(!is_origin);
            goal[2] = b01(ep.max_depth >= 2 && !budget_tight);
            goal[3] = b01(ep.max_depth <= 1 || budget_tight);
            goal[4] = b01(!anchor_is_test);
            goal[5] = b01(budget_tight);
            goal[7] = b01(ep.max_depth >= 2);
        }
        OperatorId::DiagnoseRank | OperatorId::Cg1Schema | OperatorId::RouteSelect => {
            goal[0] = 1.0;
            goal[4] = 1.0;
            goal[5] = b01(budget_tight);
        }
    }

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

    let mut vectors = Vec::with_capacity(candidates.len());
    for (idx, cand) in candidates.iter().enumerate() {
        let mut x = [0.0f64; 64];
        let tf = &cand.target_features;
        let io_norm = io_norms[idx];
        let closeness = clamp01(tf.dir_distance_inv);
        let unobs = !cand.op.is_terminal() && tf.slice_unobserved;

        // Slots 0..19: Universal CLI Meta-Core (with permutation-invariant pool contrasts 16..19)
        let mut act = action_class_slot(cand.op);
        if cand.op == AtomicOp::RgExact && tf.matches_pending_dep {
            act = 3;
        }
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
        if !cand.op.is_terminal() {
            match op_id {
                OperatorId::SymbolDisambig => {
                    x[20] = b01(tf.line_exact_ident);
                    x[21] = b01(tf.line_in_comment_or_str_hint);
                    x[22] = b01(tf.line_has_decl_kw);
                    x[25] = b01(tf.line_exact_ident && !tf.line_in_comment_or_str_hint);
                    x[26] = b01(tf.line_has_export_pub);
                    if !unobs {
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
                        x[41] = if tf.slice_local_shadow_hint { 0.5 } else { 0.0 };
                        x[42] = b01(tf.slice_call_arity_compat);
                        x[43] = b01(ep.lang != Lang::Cpp && ep.lang != Lang::ConfigOrOther);
                    } else {
                        x[42] = b01(tf.slice_call_arity_compat);
                    }
                }
                OperatorId::CallHopRank => {
                    x[20] = b01(tf.line_has_call_paren || tf.line_exact_ident);
                    x[21] = b01(tf.line_in_comment_or_str_hint);
                    x[24] = b01(tf.slice_enclosing_macro_or_cfg);
                    x[26] = b01(tf.line_has_call_paren && !tf.slice_enclosing_macro_or_cfg);
                    if !unobs {
                        x[22] = b01(tf.slice_call_arity_compat);
                        x[28] = 1.0;
                        x[30] = b01(tf.file_is_test);
                        x[32] = b01(!tf.slice_reexport_star_hint);
                        x[33] = b01(tf.slice_reexport_star_hint);
                        x[34] = b01(tf.file_hit_density <= 0.5);
                        x[35] = b01(tf.file_hit_density > 0.5);
                        x[38] = b01(tf.slice_call_arity_compat);
                        x[40] = 1.0;
                    } else {
                        x[32] = b01(!tf.slice_reexport_star_hint);
                        x[40] = 1.0;
                    }
                }
                OperatorId::ValueFlow => {
                    x[20] = b01(tf.line_exact_ident);
                    x[21] = b01(tf.line_in_comment_or_str_hint);
                    x[22] = b01(tf.line_has_assign_op);
                    x[23] = b01(!tf.line_has_assign_op && tf.line_exact_ident);
                    x[25] = b01(tf.line_has_call_paren);
                    if !unobs {
                        x[30] = b01(tf.line_exact_ident);
                        x[32] = b01(tf.matches_pending_dep);
                        x[33] = b01(tf.is_anchor_file);
                        x[34] = b01(tf.file_is_test);
                        x[36] = b01(tf.line_has_call_paren && !tf.line_has_assign_op);
                        x[37] = b01(tf.line_has_assign_op);
                        x[40] = b01(!tf.line_in_comment_or_str_hint);
                    } else {
                        x[32] = b01(tf.matches_pending_dep);
                        x[40] = b01(!tf.line_in_comment_or_str_hint);
                    }
                }
                OperatorId::DiagnoseRank | OperatorId::Cg1Schema | OperatorId::RouteSelect => {
                    x[20] = b01(tf.line_exact_ident);
                }
            }
        }

        // Slots 52..62: Fail-closed missingness masks (62 = slice_unobserved)
        if unobs {
            x[52] = b01(ep.anchor_file.is_none());
            x[55] = 1.0;
            x[56] = 1.0;
            x[62] = 1.0;
        }
        // Slot 63: Constant bias 1.0
        x[63] = 1.0;
        vectors.push(x);
    }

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
    match (backend, loaded) {
        (ScoringBackend::ModularOperatorFilm, Some(chip)) => {
            let (goal, vectors) =
                project_live_boundary(op_id, ep, declarations_only, facts, candidates);
            Ok(Some((&chip.model, goal, vectors)))
        }
        _ => Ok(None),
    }
}

// ---------------- Pure-Rust FIPS 180-4 SHA-1 for Git Blob Content Addressing ----------------

fn sha1_bytes(data: &[u8]) -> [u8; 20] {
    let mut h0: u32 = 0x67452301;
    let mut h1: u32 = 0xefcdab89;
    let mut h2: u32 = 0x98badcfe;
    let mut h3: u32 = 0x10325476;
    let mut h4: u32 = 0xc3d2e1f0;

    let bit_len = (data.len() as u64).wrapping_mul(8);
    let mut padded = Vec::with_capacity(data.len() + 72);
    padded.extend_from_slice(data);
    padded.push(0x80);
    while (padded.len() % 64) != 56 {
        padded.push(0x00);
    }
    padded.extend_from_slice(&bit_len.to_be_bytes());

    for chunk in padded.chunks_exact(64) {
        let mut w = [0u32; 80];
        for i in 0..16 {
            let j = i * 4;
            w[i] = u32::from_be_bytes([chunk[j], chunk[j + 1], chunk[j + 2], chunk[j + 3]]);
        }
        for i in 16..80 {
            w[i] = (w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]).rotate_left(1);
        }

        let (mut a, mut b, mut c, mut d, mut e) = (h0, h1, h2, h3, h4);
        for i in 0..80 {
            let (f, k) = match i {
                0..=19 => ((b & c) | ((!b) & d), 0x5a827999u32),
                20..=39 => (b ^ c ^ d, 0x6ed9eba1u32),
                40..=59 => ((b & c) | (b & d) | (c & d), 0x8f1bbcdcu32),
                _ => (b ^ c ^ d, 0xca62c1d6u32),
            };
            let temp = a
                .rotate_left(5)
                .wrapping_add(f)
                .wrapping_add(e)
                .wrapping_add(k)
                .wrapping_add(w[i]);
            e = d;
            d = c;
            c = b.rotate_left(30);
            b = a;
            a = temp;
        }

        h0 = h0.wrapping_add(a);
        h1 = h1.wrapping_add(b);
        h2 = h2.wrapping_add(c);
        h3 = h3.wrapping_add(d);
        h4 = h4.wrapping_add(e);
    }

    let mut out = [0u8; 20];
    for (idx, word) in [h0, h1, h2, h3, h4].into_iter().enumerate() {
        out[idx * 4..idx * 4 + 4].copy_from_slice(&word.to_be_bytes());
    }
    out
}

pub fn git_blob_sha1_hex(raw: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let header = format!("blob {}\0", raw.len());
    let mut payload = Vec::with_capacity(header.len() + raw.len());
    payload.extend_from_slice(header.as_bytes());
    payload.extend_from_slice(raw);
    let digest = sha1_bytes(&payload);
    let mut hex = String::with_capacity(40);
    for b in digest {
        hex.push(HEX[(b >> 4) as usize] as char);
        hex.push(HEX[(b & 0x0f) as usize] as char);
    }
    hex
}

pub fn write_git_blob_immutable(blobs_dir: &Path, raw: &[u8]) -> Result<(String, bool), String> {
    fs::create_dir_all(blobs_dir)
        .map_err(|e| format!("FOUNDRY_BLOBS_MKDIR_FAILED {}: {e}", blobs_dir.display()))?;
    let sha40 = git_blob_sha1_hex(raw);
    let dest = blobs_dir.join(&sha40);
    if dest.is_file() {
        return Ok((sha40, false));
    }
    let tmp = blobs_dir.join(format!(
        ".{sha40}.{}.{}.tmp",
        std::process::id(),
        now_epoch_secs()
    ));
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&tmp)
        .map_err(|e| format!("FOUNDRY_BLOB_TMP_FAILED {}: {e}", tmp.display()))?;
    let write_res = file.write_all(raw);
    drop(file);
    if let Err(err) = write_res.and_then(|_| fs::rename(&tmp, &dest)) {
        let _ = fs::remove_file(&tmp);
        if dest.is_file() {
            return Ok((sha40, false));
        }
        return Err(format!("FOUNDRY_BLOB_PUBLISH_FAILED {}: {err}", dest.display()));
    }
    Ok((sha40, true))
}

fn now_epoch_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn utc_date_ymd(epoch_secs: u64) -> String {
    // Civil-from-days (Howard Hinnant algorithm) — pure arithmetic, zero libc/tz dependency.
    let z = (epoch_secs / 86_400) as i64 + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };
    format!("{year:04}-{m:02}-{d:02}")
}

fn resolve_partition_family(repo_root: &Path, repo_id: &str) -> String {
    let git_out = Command::new("git")
        .current_dir(repo_root)
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .env_remove("GIT_COMMON_DIR")
        .args(["rev-parse", "--path-format=absolute", "--git-common-dir"])
        .output();
    if let Ok(out) = git_out {
        if out.status.success() {
            if let Ok(raw) = std::str::from_utf8(&out.stdout) {
                let p = Path::new(raw.trim());
                if let Ok(canon) = p.canonicalize() {
                    let h = sha256_hex(canon.to_string_lossy().as_bytes());
                    return format!("git:{}", &h[..16]);
                }
            }
        }
    }
    format!("repo:{repo_id}")
}

// ---------------- Foundry Sync & Inspection ----------------

pub fn inspect_installed_chips(chips_dir: &Path) -> Result<String, String> {
    let bundle = OperatorChipBundle::load_from_dir(chips_dir.to_path_buf(), false)?;
    let mut rows = Vec::new();
    for spec in OPERATOR_CARTRIDGES {
        if let Some(loaded) = bundle.get(spec.id) {
            rows.push(format!(
                "{{\"operatorId\":{},\"installed\":true,\"path\":{},\"bytes\":{},\"formatVersion\":{},\"condDim\":{},\"filmFlags\":{},\"encoderVersion\":{},\"digest\":{}}}",
                escape_json_str(spec.wire),
                escape_json_str(&loaded.path.to_string_lossy()),
                loaded.bytes_len,
                loaded.model.format_version,
                loaded.model.cond_dim,
                loaded.model.film_flags,
                escape_json_str(&loaded.model.encoder_version),
                escape_json_str(&loaded.model.digest),
            ));
        } else {
            rows.push(format!(
                "{{\"operatorId\":{},\"installed\":false,\"topology\":{}}}",
                escape_json_str(spec.wire),
                escape_json_str(spec.topology),
            ));
        }
    }
    Ok(format!(
        "{{\"schema\":\"nnanything.nn-code.modular-chips-status.v1\",\"status\":\"ok\",\"chipsDir\":{},\"installedCount\":{},\"registeredOperators\":{},\"chips\":[{}]}}",
        escape_json_str(&chips_dir.to_string_lossy()),
        bundle.len(),
        OPERATOR_CARTRIDGES.len(),
        rows.join(","),
    ))
}

pub fn sync_foundry_blessed_chips(foundry_dir: &Path, chips_dir: &Path) -> Result<String, String> {
    let ops_root = foundry_dir.join("operators");
    if !ops_root.is_dir() {
        return Err(format!(
            "FOUNDRY_OPERATORS_DIR_NOT_FOUND: {}",
            ops_root.display()
        ));
    }
    fs::create_dir_all(chips_dir)
        .map_err(|e| format!("CHIPS_DIR_MKDIR_FAILED {}: {e}", chips_dir.display()))?;

    let mut synced = Vec::new();
    let mut skipped = Vec::new();
    for spec in OPERATOR_CARTRIDGES {
        let rel_dir = ops_root.join(spec.wire).join("releases");
        let blessed_path = rel_dir.join(format!("{}.blessed.nnbin", spec.wire));
        if !blessed_path.is_file() {
            skipped.push(escape_json_str(spec.wire));
            continue;
        }
        let eval_receipt_path = rel_dir.join("receipt_evaluator.json");
        if eval_receipt_path.is_file() {
            let txt = fs::read_to_string(&eval_receipt_path)
                .map_err(|e| format!("EVALUATOR_RECEIPT_READ_FAILED {}: {e}", eval_receipt_path.display()))?;
            let val = parse_json(&txt)
                .map_err(|_| format!("EVALUATOR_RECEIPT_INVALID: {}", eval_receipt_path.display()))?;
            if val.field_bool("allowed") != Some(true) {
                return Err(format!(
                    "UNBLESSED_CARTRIDGE_REFUSED ({}): receipt_evaluator.json has allowed != true",
                    spec.wire
                ));
            }
        }

        let bytes = fs::read(&blessed_path)
            .map_err(|e| format!("BLESSED_CHIP_READ_FAILED {}: {e}", blessed_path.display()))?;
        let model = validate_operator_cartridge_bytes(spec, &bytes)?;

        let dest = chips_dir.join(format!("{}.nnbin", spec.wire));
        let tmp = chips_dir.join(format!(".{}.{}.nnbin.tmp", spec.wire, std::process::id()));
        let mut f = OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .open(&tmp)
            .map_err(|e| format!("CHIP_STAGE_WRITE_FAILED {}: {e}", tmp.display()))?;
        let write_res = f.write_all(&bytes);
        drop(f);
        if let Err(err) = write_res.and_then(|_| fs::rename(&tmp, &dest)) {
            let _ = fs::remove_file(&tmp);
            return Err(format!("CHIP_ATOMIC_INSTALL_FAILED {}: {err}", dest.display()));
        }
        synced.push(format!(
            "{{\"operatorId\":{},\"dest\":{},\"bytes\":{},\"encoderVersion\":{},\"digest\":{}}}",
            escape_json_str(spec.wire),
            escape_json_str(&dest.to_string_lossy()),
            bytes.len(),
            escape_json_str(&model.encoder_version),
            escape_json_str(&model.digest),
        ));
    }

    Ok(format!(
        "{{\"schema\":\"nnanything.nn-code.foundry-sync-chips.v1\",\"status\":\"ok\",\"foundryDir\":{},\"chipsDir\":{},\"syncedCount\":{},\"synced\":[{}],\"missingBlessed\":[{}]}}",
        escape_json_str(&foundry_dir.to_string_lossy()),
        escape_json_str(&chips_dir.to_string_lossy()),
        synced.len(),
        synced.join(","),
        skipped.join(","),
    ))
}

// ---------------- Foundry Daily Shard & Git Blob Harvester ----------------

fn existing_daily_shard_ids(daily_dir: &Path) -> BTreeSet<String> {
    let mut ids = BTreeSet::new();
    let Ok(entries) = fs::read_dir(daily_dir) else {
        return ids;
    };
    for entry in entries.flatten() {
        let p = entry.path();
        if p.extension().and_then(|e| e.to_str()) != Some("jsonl") {
            continue;
        }
        let Ok(txt) = fs::read_to_string(&p) else {
            continue;
        };
        for line in txt.lines() {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            if let Ok(v) = parse_json(trimmed) {
                if let Some(id) = v.field_str("id") {
                    ids.insert(id.to_string());
                }
            }
        }
    }
    ids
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
        let by_op = self
            .by_operator
            .iter()
            .map(|(k, v)| format!("{}:{v}", escape_json_str(k)))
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

pub fn resolve_auto_foundry_target(
    explicit: Option<PathBuf>,
    disabled: bool,
    using_default_global_db: bool,
) -> Result<AutoFoundryTarget, String> {
    let auto_override = std::env::var_os("NN_CODE_AUTO_FOUNDRY_DIR")
        .filter(|p| !p.is_empty())
        .map(PathBuf::from);
    let auto_enabled = using_default_global_db || auto_override.is_some();
    let disp = appsdk_table_engine::decide(
        AUTO_FOUNDRY_POLICIES,
        appsdk_table_engine::Mode::Unique,
        |r| r.0 == (disabled, explicit.is_some(), auto_enabled),
        |r| Ok(r.1),
    )?[0];
    Ok(match (disp, explicit) {
        (AutoFoundryDisposition::Disabled, _) => AutoFoundryTarget::Disabled,
        (AutoFoundryDisposition::ExplicitRequired, Some(p)) => AutoFoundryTarget::Explicit(p),
        (AutoFoundryDisposition::ExplicitRequired, None) => AutoFoundryTarget::Disabled,
        (AutoFoundryDisposition::DefaultIfMounted, _) => AutoFoundryTarget::DefaultIfMounted(
            auto_override.unwrap_or_else(|| PathBuf::from(DEFAULT_EXTERNAL_FOUNDRY_DIR)),
        ),
    })
}

fn foundry_has_pending_blessed_updates(foundry_dir: &Path, chips_dir: &Path) -> bool {
    let ops_root = foundry_dir.join("operators");
    if !ops_root.is_dir() {
        return false;
    }
    for spec in OPERATOR_CARTRIDGES {
        let rel_dir = ops_root.join(spec.wire).join("releases");
        let blessed_path = rel_dir.join(format!("{}.blessed.nnbin", spec.wire));
        if !blessed_path.is_file() {
            continue;
        }
        let eval_receipt_path = rel_dir.join("receipt_evaluator.json");
        if eval_receipt_path.is_file() {
            let allowed = fs::read_to_string(&eval_receipt_path)
                .ok()
                .and_then(|t| parse_json(&t).ok())
                .and_then(|v| v.field_bool("allowed"))
                .unwrap_or(false);
            if !allowed {
                continue;
            }
        }
        let Ok(blessed_bytes) = fs::read(&blessed_path) else {
            continue;
        };
        if validate_operator_cartridge_bytes(spec, &blessed_bytes).is_err() {
            continue;
        }
        let installed_path = chips_dir.join(format!("{}.nnbin", spec.wire));
        let same_bytes = fs::read(&installed_path)
            .map(|cur| cur == blessed_bytes)
            .unwrap_or(false);
        if !same_bytes {
            return true;
        }
    }
    false
}

/// Runs one unattended periodic foundry harvest + blessed micro-chip sync pass.
/// When targeting the default external volume (`/Volumes/Intel/nn-code-foundry`) and the
/// volume is unmounted, gracefully reports `"status":"skipped_unmounted"` without failing `tick`.
pub fn run_unattended_foundry_cycle(
    db: &Db,
    target: &AutoFoundryTarget,
    chips_dir: &Path,
    only_run_id: Option<&str>,
    limit: usize,
) -> Result<String, String> {
    let (foundry_dir, required) = match target {
        AutoFoundryTarget::Disabled => {
            return Ok("{\"status\":\"disabled\"}".to_string());
        }
        AutoFoundryTarget::Explicit(p) => (p.as_path(), true),
        AutoFoundryTarget::DefaultIfMounted(p) => (p.as_path(), false),
    };

    if !required && !foundry_dir.join("operators").is_dir() {
        return Ok(format!(
            "{{\"status\":\"skipped_unmounted\",\"foundryDir\":{}}}",
            escape_json_str(&foundry_dir.to_string_lossy())
        ));
    }

    let harvest = harvest_episodes_to_foundry(db, foundry_dir, only_run_id, limit)?;
    let mut chips_synced = false;
    if only_run_id.is_none() && foundry_has_pending_blessed_updates(foundry_dir, chips_dir) {
        sync_foundry_blessed_chips(foundry_dir, chips_dir)?;
        chips_synced = true;
    }
    let by_op = harvest
        .by_operator
        .iter()
        .map(|(k, v)| format!("{}:{v}", escape_json_str(k)))
        .collect::<Vec<_>>()
        .join(",");
    Ok(format!(
        "{{\"status\":\"ok\",\"foundryDir\":{},\"episodesScanned\":{},\"shardsWritten\":{},\"duplicatesSkipped\":{},\"staleOrMissingSkipped\":{},\"newBlobsFrozen\":{},\"chipsAutoSynced\":{chips_synced},\"byOperator\":{{{by_op}}}}}",
        escape_json_str(&foundry_dir.to_string_lossy()),
        harvest.episodes_scanned,
        harvest.shards_written,
        harvest.duplicates_skipped,
        harvest.stale_or_missing_skipped,
        harvest.new_blobs_frozen,
    ))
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

    let mut vectors = Vec::with_capacity(candidates.len());
    for c in candidates {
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
        if !c.slice_unobserved {
            x[22] = b01(c.is_production_module && !c.is_test_context);
            x[23] = b01(c.is_test_context);
            x[28] = b01(c.has_panic_or_swallow_pattern);
            x[37] = b01(c.is_production_module);
            x[41] = b01(c.already_observed);
        }
        x[24] = b01(c.touched_in_diff);
        x[26] = b01(c.exact_span_match && c.touched_in_diff);
        x[27] = b01(c.needs_flow_or_caller_check);
        x[33] = b01(c.is_vendor_or_generated);

        if c.slice_unobserved {
            x[55] = 1.0;
            x[56] = 1.0;
            x[62] = 1.0;
        }
        x[63] = 1.0;
        vectors.push(x);
    }
    (goal, vectors)
}

/// Harvests competing, incomplete, gap-bearing, or high-step episodes from `nn_code_state.sqlite3`,
/// verifies confined source file integrity against recorded `file_blake3` receipts, freezes
/// immutable `blobs/<git_blob_sha40>` snapshots, and appends deduplicated raw observation shards
/// to `<foundry_dir>/operators/<op_id>/02_daily_shards/<YYYY-MM-DD>-live.jsonl`.
pub fn harvest_episodes_to_foundry(
    db: &Db,
    foundry_dir: &Path,
    only_run_id: Option<&str>,
    limit: usize,
) -> Result<HarvestSummary, String> {
    let blobs_dir = foundry_dir.join("blobs");
    let ops_dir = foundry_dir.join("operators");
    fs::create_dir_all(&blobs_dir)
        .map_err(|e| format!("FOUNDRY_MKDIR_FAILED {}: {e}", blobs_dir.display()))?;
    fs::create_dir_all(&ops_dir)
        .map_err(|e| format!("FOUNDRY_MKDIR_FAILED {}: {e}", ops_dir.display()))?;

    let mut episodes = Vec::new();
    {
        let sql = if only_run_id.is_some() {
            "SELECT run_id, repo_id, repo_root, query_kind, target_symbol, language_filter,
                    result_mode, anchor_file, max_depth, max_steps, steps_executed,
                    status, COALESCE(terminal_reason, ''), COALESCE(declarations_only, 0), started_at_ms
             FROM episodes
             WHERE run_id = ?1
               AND query_kind IN ('symbols', 'calls', 'value_flow_origin', 'value_flow_sink', 'check')"
        } else {
            "SELECT run_id, repo_id, repo_root, query_kind, target_symbol, language_filter,
                    result_mode, anchor_file, max_depth, max_steps, steps_executed,
                    status, COALESCE(terminal_reason, ''), COALESCE(declarations_only, 0), started_at_ms
             FROM episodes e
             WHERE e.query_kind IN ('symbols', 'calls', 'value_flow_origin', 'value_flow_sink', 'check')
               AND (e.flywheel_queued = 1
                    OR e.status = 'incomplete'
                    OR e.steps_executed >= 4
                    OR (e.query_kind = 'check' AND e.steps_executed >= 2)
                    OR EXISTS (SELECT 1 FROM decision_steps d WHERE d.run_id = e.run_id AND d.gate_refused IS NOT NULL))
             ORDER BY e.started_at_ms DESC
             LIMIT ?1"
        };
        let st = db.prepare(sql)?;
        if let Some(rid) = only_run_id {
            st.bind_text(1, rid)?;
        } else {
            st.bind_i64(1, limit.max(1) as i64)?;
        }
        while st.step()? == SQLITE_ROW {
            episodes.push((
                st.col_text(0),
                st.col_text(1),
                st.col_text(2),
                st.col_text(3),
                st.col_text(4),
                st.col_text(5),
                st.col_text(6) == "all",
                st.col_opt_text(7),
                st.col_i64(8).max(1) as usize,
                st.col_i64(9).max(1) as usize,
                st.col_i64(10).max(0) as usize,
                st.col_text(11),
                st.col_text(12),
                st.col_i64(13) != 0,
                st.col_i64(14).max(0) as u64,
            ));
        }
    }

    let mut summary = HarvestSummary {
        episodes_scanned: episodes.len(),
        shards_written: 0,
        duplicates_skipped: 0,
        stale_or_missing_skipped: 0,
        new_blobs_frozen: 0,
        by_operator: BTreeMap::new(),
    };

    let mut seen_ids_by_op: BTreeMap<OperatorId, BTreeSet<String>> = BTreeMap::new();

    for (
        run_id,
        repo_id,
        repo_root_str,
        qk_str,
        target_symbol,
        lang_str,
        result_mode_all,
        anchor_file,
        max_depth,
        max_steps,
        steps_executed,
        status,
        terminal_reason,
        declarations_only,
        started_at_ms,
    ) in episodes
    {
        let (op_id, qk_stub) = if qk_str == "check" {
            (OperatorId::DiagnoseRank, QueryKind::Symbols)
        } else if let Some(qk) = QueryKind::from_str(&qk_str) {
            (OperatorId::from_query_kind(qk), qk)
        } else {
            continue;
        };
        let op_wire = op_id.as_str();
        let repo_root = PathBuf::from(&repo_root_str);
        if !repo_root.is_dir() {
            summary.stale_or_missing_skipped += 1;
            continue;
        }

        // Collect versioned files observed in receipts for this run and verify live bytes match `file_blake3`.
        let mut expected_versions: BTreeMap<String, String> = BTreeMap::new();
        {
            let st = db.prepare(
                "SELECT target_arg, file_blake3, raw_payload FROM receipts WHERE run_id = ?1 ORDER BY step_idx ASC",
            )?;
            st.bind_text(1, &run_id)?;
            while st.step()? == SQLITE_ROW {
                let targ = st.col_text(0);
                let fb = st.col_opt_text(1);
                let payload = st.col_text(2);
                if let (Some(digest), Ok(arg_v)) = (fb, parse_json(&targ)) {
                    if let Some(f) = arg_v.field_str("file") {
                        expected_versions.entry(f.to_string()).or_insert(digest);
                    }
                }
                if let Ok(pv) = parse_json(&payload) {
                    if let Some(arr) = pv.field("fileVersions").and_then(|v| v.as_arr()) {
                        for item in arr {
                            if let (Some(f), Some(ver)) =
                                (item.field_str("file"), item.field_str("version"))
                            {
                                expected_versions
                                    .entry(f.to_string())
                                    .or_insert_with(|| ver.to_string());
                            }
                        }
                    }
                }
            }
        }

        // Restrict to files actually touched by site_facts or anchor_file so we don't freeze unrelated scope files.
        let mut relevant_files: BTreeSet<String> = BTreeSet::new();
        if let Some(ref af) = anchor_file {
            relevant_files.insert(af.clone());
        }
        {
            let st = db.prepare("SELECT DISTINCT rel_path FROM site_facts WHERE run_id = ?1 AND rel_path != '*'")?;
            st.bind_text(1, &run_id)?;
            while st.step()? == SQLITE_ROW {
                relevant_files.insert(st.col_text(0));
            }
        }
        if relevant_files.is_empty() {
            for k in expected_versions.keys().take(4) {
                relevant_files.insert(k.clone());
            }
        }

        let mut frozen_file_blobs: Vec<(String, String)> = Vec::new();
        let mut version_mismatch = false;
        for rel in &relevant_files {
            let Ok(abs) = verify_confined_rel_path(&repo_root, rel) else {
                continue;
            };
            if !abs.is_file() {
                continue;
            }
            let Ok(bytes) = fs::read(&abs) else {
                continue;
            };
            if let Some(exp_sha256) = expected_versions.get(rel) {
                if &sha256_hex(&bytes) != exp_sha256 {
                    version_mismatch = true;
                    break;
                }
            }
            let (blob_sha40, created) = write_git_blob_immutable(&blobs_dir, &bytes)?;
            if created {
                summary.new_blobs_frozen += 1;
            }
            frozen_file_blobs.push((rel.clone(), blob_sha40));
        }
        if version_mismatch || frozen_file_blobs.is_empty() {
            summary.stale_or_missing_skipped += 1;
            continue;
        }

        let primary_anchor_sha = frozen_file_blobs[0].1.clone();
        let partition_family = resolve_partition_family(&repo_root, &repo_id);

        // Load competing decision steps for this episode.
        let mut steps_map: BTreeMap<
            i64,
            Vec<(String, String, String, f64, bool, Option<i64>, Option<String>)>,
        > = BTreeMap::new();
        let mut step_costs_json: BTreeMap<i64, String> = BTreeMap::new();
        {
            let st = db.prepare(
                "SELECT step_idx, candidate_ref, op, target_arg, model_score, is_selected,
                        oracle_allowed, gate_refused, candidate_costs_json
                 FROM decision_steps
                 WHERE run_id = ?1
                 ORDER BY step_idx ASC, cand_idx ASC",
            )?;
            st.bind_text(1, &run_id)?;
            while st.step()? == SQLITE_ROW {
                let s_idx = st.col_i64(0);
                if let Some(cj) = st.col_opt_text(8) {
                    step_costs_json.entry(s_idx).or_insert(cj);
                }
                steps_map.entry(s_idx).or_default().push((
                    st.col_text(1),
                    st.col_text(2),
                    st.col_text(3),
                    st.col_f64(4),
                    st.col_i64(5) == 1,
                    st.col_opt_i64(6),
                    st.col_opt_text(7),
                ));
            }
        }

        let daily_dir = ops_dir.join(op_wire).join("02_daily_shards");
        fs::create_dir_all(&daily_dir)
            .map_err(|e| format!("DAILY_SHARDS_MKDIR_FAILED {}: {e}", daily_dir.display()))?;
        let seen_ids = seen_ids_by_op
            .entry(op_id)
            .or_insert_with(|| existing_daily_shard_ids(&daily_dir));

        let day_secs = if started_at_ms > 0 {
            started_at_ms / 1000
        } else {
            now_epoch_secs()
        };
        let shard_file = daily_dir.join(format!("{}-live.jsonl", utc_date_ymd(day_secs)));

        let ep_stub = EpisodeMeta {
            run_id: run_id.clone(),
            repo_id: repo_id.clone(),
            repo_root: repo_root.clone(),
            query_kind: qk_stub,
            target_symbol: target_symbol.clone(),
            lang: Lang::from_alias(&lang_str).unwrap_or(Lang::Ts),
            authorized_scopes: Vec::new(),
            result_mode_all,
            anchor_file: anchor_file.clone(),
            anchor_line: None,
            anchor_col: None,
            max_depth,
            max_steps,
            steps_executed,
        };

        for (s_idx, cands) in steps_map {
            let competing_count = if qk_str == "check" {
                cands.len()
            } else {
                cands
                    .iter()
                    .filter(|(_, op_s, _, _, _, _, _)| {
                        AtomicOp::from_str(op_s).is_some_and(is_disambig_action)
                    })
                    .count()
            };
            if cands.len() < 2 || (competing_count < 2 && status == "achieved") {
                continue;
            }
            let shard_id = format!("{op_wire}-live-{run_id}-s{s_idx}");
            if seen_ids.contains(&shard_id) {
                summary.duplicates_skipped += 1;
                continue;
            }

            let dummy_facts = TableGlobalStats {
                steps_executed: s_idx.max(0) as usize,
                max_steps,
                ..Default::default()
            };
            let (goal16, _) =
                project_live_boundary(op_id, &ep_stub, declarations_only, &dummy_facts, &[]);
            let g_sparse_entries: Vec<String> = goal16
                .iter()
                .enumerate()
                .filter(|(_, &v)| v.abs() > 1e-12)
                .map(|(k, v)| format!("\"{k}\":{v}"))
                .collect();

            let file_blobs_json: Vec<String> = frozen_file_blobs
                .iter()
                .map(|(rel, sha)| {
                    format!(
                        "{{\"file\":{},\"gitBlobSha40\":{}}}",
                        escape_json_str(rel),
                        escape_json_str(sha)
                    )
                })
                .collect();

            let cands_json: Vec<String> = cands
                .iter()
                .map(|(cref, op_s, targ, score, sel, oa, gref)| {
                    let act_slot = AtomicOp::from_str(op_s)
                        .map(action_class_slot)
                        .unwrap_or(1);
                    format!(
                        "{{\"ref\":{},\"op\":{},\"act_slot\":{act_slot},\"target_arg\":{},\"model_score\":{score},\"selected\":{sel},\"oracle_allowed\":{},\"gate_refused\":{}}}",
                        escape_json_str(cref),
                        escape_json_str(op_s),
                        escape_json_str(targ),
                        oa.map(|v| (v == 1).to_string()).unwrap_or_else(|| "null".to_string()),
                        gref.as_ref()
                            .map(|g| escape_json_str(g))
                            .unwrap_or_else(|| "null".to_string()),
                    )
                })
                .collect();

            let costs_raw = step_costs_json
                .get(&s_idx)
                .map(String::as_str)
                .unwrap_or("null");
            let steps_ratio = clamp01((s_idx.max(0) as f64) / (max_steps.max(1) as f64));

            let line_json = format!(
                "{{\"schema\":\"nnanything.foundry.live-daily-shard.v1\",\"id\":{},\"op_id\":{},\"run_id\":{},\"step_idx\":{s_idx},\"query_kind\":{},\"symbol\":{},\"language\":{},\"status\":{},\"terminal_reason\":{},\"partition_family\":{},\"evidence_anchor_sha\":{},\"file_blobs\":[{}],\"g_sparse\":{{{}}},\"steps_ratio\":{steps_ratio},\"raw_candidates\":[{}],\"candidate_costs\":{costs_raw}}}\n",
                escape_json_str(&shard_id),
                escape_json_str(op_wire),
                escape_json_str(&run_id),
                escape_json_str(&qk_str),
                escape_json_str(&target_symbol),
                escape_json_str(&lang_str),
                escape_json_str(&status),
                escape_json_str(&terminal_reason),
                escape_json_str(&partition_family),
                escape_json_str(&primary_anchor_sha),
                file_blobs_json.join(","),
                g_sparse_entries.join(","),
                cands_json.join(","),
            );

            let mut f = OpenOptions::new()
                .create(true)
                .append(true)
                .open(&shard_file)
                .map_err(|e| format!("DAILY_SHARD_APPEND_FAILED {}: {e}", shard_file.display()))?;
            f.write_all(line_json.as_bytes())
                .map_err(|e| format!("DAILY_SHARD_WRITE_FAILED {}: {e}", shard_file.display()))?;

            seen_ids.insert(shard_id);
            summary.shards_written += 1;
            *summary.by_operator.entry(op_wire).or_insert(0) += 1;
        }
    }

    Ok(summary)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::encoder64::CandidateTargetFeatures;

    #[test]
    fn every_operator_cartridge_has_permission_row_and_unique_identity() {
        let targets: BTreeSet<&str> = MODULAR_CHIP_PERMISSIONS.iter().map(|r| r.target).collect();
        let mut wires = BTreeSet::new();
        for row in OPERATOR_CARTRIDGES {
            assert!(wires.insert(row.wire));
            let variant_name = format!("{:?}", row.id);
            assert!(
                targets.contains(variant_name.as_str()),
                "missing permission row for {variant_name}"
            );
        }
        assert_eq!(OPERATOR_CARTRIDGES.len(), 6);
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
        assert_eq!(v_ab[0], v_ba[1], "candidate vector must be permutation-invariant");
        assert_eq!(v_ab[1], v_ba[0], "candidate vector must be permutation-invariant");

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
