// NNBIN001 v1 (read-only compatible 64 -> 64 -> 64 -> 1 ReLU MLP, 8,385 f64 parameters)
// and NNBIN001 v2 (FiLM-modulated 64 -> 64 -> 64 -> 1 ReLU MLP, 12,737 f64 parameters for cond_dim=16).
// Forward inference, analytic backpropagation, MAP/L2 anchoring, Experience Replay,
// 1D Temperature Scaling calibration, 10-bin ECE, and 5-gate Automated Blessing Gate.

use crate::json::escape_json_str;
use crate::sha256::short_id_hex;
use std::fs;
use std::io::Write;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};

pub const MAGIC: &[u8; 8] = b"NNBIN001";
pub const FORMAT_VERSION_V1: u32 = 1;
pub const FORMAT_VERSION_V2: u32 = 2;
pub const FORMAT_VERSION: u32 = FORMAT_VERSION_V2;
pub const HEADER_BYTES: usize = 28;
pub const HEADER_BYTES_V2: usize = 40;
pub const INPUT_DIM: usize = 64;
pub const HIDDEN_DIM: usize = 64;
pub const OUTPUT_DIM: usize = 1;
pub const COND_DIM_DEFAULT: usize = 16;
pub const FILM_FLAG_L1: u32 = 1;
pub const FILM_FLAG_L2: u32 = 2;
pub const FILM_FLAGS_ALL: u32 = FILM_FLAG_L1 | FILM_FLAG_L2;
pub const TOTAL_FLOATS: usize = 64 * 64 + 64 + 64 * 64 + 64 + 64 + 1; // 8,385 (v1 backbone)
pub const TOTAL_FLOATS_V2_FILM_16: usize = TOTAL_FLOATS + 2 * (2 * (COND_DIM_DEFAULT * HIDDEN_DIM + HIDDEN_DIM)); // 12,737
pub const SINGLE_TABLE_ENCODER_VERSION: &str = "nnanything.nn-code.single-table.encoder.v1";
pub const DEFAULT_MIN_DEV_GROUPS: usize = 20;
pub const MAX_CALIBRATED_ECE: f64 = 0.15;
pub const MAX_ECE_REGRESSION_TOL: f64 = 0.015;

/// Canonical quantized signature for a goal_vec so exact float noise / -0.0 match identically.
pub fn goal_vec_signature(goal_vec: &[f64]) -> String {
    let mut parts = Vec::with_capacity(goal_vec.len());
    for &v in goal_vec {
        let q = if v.is_finite() {
            let r = (v * 1000.0).round() as i64;
            if r == 0 { 0 } else { r }
        } else {
            0
        };
        parts.push(q.to_string());
    }
    parts.join(",")
}

pub fn is_goal_supported(model: &Model, goal_vec: &[f64]) -> bool {
    if model.supported_goals.is_empty() {
        return false;
    }
    let sig = goal_vec_signature(goal_vec);
    model.supported_goals.iter().any(|s| s == &sig)
}

pub fn normalize_supported_goals(goals: &mut Vec<String>) {
    goals.sort_unstable();
    goals.dedup();
}

static TMP_NONCE: AtomicU64 = AtomicU64::new(0);

#[inline]
pub fn film_layer_floats(cond_dim: usize) -> usize {
    2 * (cond_dim * HIDDEN_DIM + HIDDEN_DIM)
}

#[inline]
pub fn total_floats_for(cond_dim: usize, film_flags: u32) -> usize {
    let mut total = TOTAL_FLOATS;
    if (film_flags & FILM_FLAG_L1) != 0 {
        total += film_layer_floats(cond_dim);
    }
    if (film_flags & FILM_FLAG_L2) != 0 {
        total += film_layer_floats(cond_dim);
    }
    total
}

#[derive(Clone, Debug)]
pub struct Model {
    pub format_version: u32,
    pub cond_dim: usize,
    pub head_kind: u32,
    pub film_flags: u32,
    pub model_id: String,
    pub version: String,
    pub encoder_version: String,
    pub adoption: String,
    pub calibrated: bool,
    pub temperature: f64,
    pub ece: Option<f64>,
    pub parent_digest: Option<String>,
    pub supported_goals: Vec<String>,
    pub w1: Vec<f64>,   // 4096
    pub b1: Vec<f64>,   // 64
    pub w2: Vec<f64>,   // 4096
    pub b2: Vec<f64>,   // 64
    pub wout: Vec<f64>, // 64
    pub bout: f64,
    // FiLM L1 (empty when FILM_FLAG_L1 not set); row-major [hidden_idx * cond_dim + c]
    pub wg1: Vec<f64>,
    pub bg1: Vec<f64>,
    pub wb1: Vec<f64>,
    pub bb1: Vec<f64>,
    // FiLM L2 (empty when FILM_FLAG_L2 not set); row-major [hidden_idx * cond_dim + c]
    pub wg2: Vec<f64>,
    pub bg2: Vec<f64>,
    pub wb2: Vec<f64>,
    pub bb2: Vec<f64>,
    pub digest: String,
}

#[derive(Clone, Debug)]
pub struct TrainCandidate {
    pub candidate_ref: String,
    pub features: [f64; 64],
    pub allowed: bool,
}

#[derive(Clone, Debug)]
pub struct TrainGroup {
    pub group_ref: String,
    pub candidates: Vec<TrainCandidate>,
    pub weight: f64,
}

#[derive(Clone, Debug)]
pub struct TrainGroupV2 {
    pub group_ref: String,
    pub goal_vec: Vec<f64>,
    pub candidates: Vec<TrainCandidate>,
    pub weight: f64,
    pub is_anchor: bool,
}

#[derive(Clone, Debug)]
pub struct EvalStats {
    pub loss: f64,
    pub accuracy: f64,
    pub correct_groups: usize,
    pub total_groups: usize,
}

#[derive(Clone, Debug)]
pub struct TrainOutcome {
    pub model: Model,
    pub initial_loss: f64,
    pub final_loss: f64,
    pub initial_accuracy: f64,
    pub final_accuracy: f64,
    pub epochs_run: usize,
}

#[derive(Clone, Debug)]
pub struct TrainConfigV2 {
    pub max_epochs: usize,
    pub target_loss: f64,
    pub lr: f64,
    pub anchor_l2: f64,
    pub replay_ratio: f64,
}

impl Default for TrainConfigV2 {
    fn default() -> Self {
        Self {
            max_epochs: 400,
            target_loss: 0.01,
            lr: 0.015,
            anchor_l2: 1e-4,
            replay_ratio: 1.0,
        }
    }
}

#[derive(Clone, Debug)]
pub struct CalibResult {
    pub temperature: f64,
    pub nll_before: f64,
    pub nll_after: f64,
    pub ece_before: f64,
    pub ece_after: f64,
    pub argmax_preserved: bool,
    pub group_count: usize,
}

#[derive(Clone, Debug)]
pub struct GateEvidence {
    pub verif_total: usize,
    pub prior_verif_acc: f64,
    pub cand_verif_acc: f64,
    pub prior_verif_loss: f64,
    pub cand_verif_loss: f64,
    pub prior_verif_correct: usize,
    pub cand_verif_correct: usize,
    pub verif_recovery_improved: bool,
    pub cost_reduced_at_equal_acc: bool,
    pub anchor_total: usize,
    pub prior_anchor_acc: f64,
    pub cand_anchor_acc: f64,
    pub anchor_regressions: usize,
    pub calibrated: bool,
    pub temperature: f64,
    pub ece_before: Option<f64>,
    pub ece_after: Option<f64>,
    pub prior_calibrated: bool,
    pub dev_competitive_groups: usize,
    pub min_dev_groups: usize,
    pub argmax_preserved: bool,
    pub reload_parity_ok: bool,
    pub cas_ok: bool,
}

#[derive(Clone, Debug)]
pub struct GateCheck {
    pub id: &'static str,
    pub passed: bool,
    pub detail: String,
}

#[derive(Clone, Debug)]
pub struct GateVerdict {
    pub passed: bool,
    pub gates: Vec<GateCheck>,
    pub missing_evidence: Vec<String>,
}

pub fn evaluate_blessing_gates(ev: &GateEvidence) -> GateVerdict {
    let verif_gain_ok = ev.cand_verif_acc > ev.prior_verif_acc + 1e-12
        || ev.cand_verif_correct > ev.prior_verif_correct
        || ev.verif_recovery_improved
        || ev.cost_reduced_at_equal_acc;
    let anchor_ok = ev.anchor_regressions == 0 && ev.cand_anchor_acc + 1e-12 >= ev.prior_anchor_acc;
    let mut calib_reasons: Vec<String> = Vec::new();
    if !ev.calibrated || !ev.temperature.is_finite() || ev.temperature <= 0.0 || !ev.argmax_preserved {
        calib_reasons.push(format!(
            "calibration_missing_or_invalid: calibrated={} temp={} argmax_preserved={}",
            ev.calibrated, ev.temperature, ev.argmax_preserved
        ));
    }
    if ev.dev_competitive_groups < ev.min_dev_groups {
        calib_reasons.push(format!(
            "dev_groups_insufficient: {} < {}",
            ev.dev_competitive_groups, ev.min_dev_groups
        ));
    }
    match ev.ece_after {
        Some(ea) if ea.is_finite() && ea >= 0.0 => {
            if ea > MAX_CALIBRATED_ECE {
                calib_reasons.push(format!(
                    "ece_exceeds_ceiling: {:.6} > {:.6}",
                    ea, MAX_CALIBRATED_ECE
                ));
            }
            if ev.prior_calibrated {
                match ev.ece_before {
                    Some(eb) if eb.is_finite() => {
                        if ea > eb + MAX_ECE_REGRESSION_TOL {
                            calib_reasons.push(format!(
                                "ece_degraded_beyond_tolerance: after={:.6} > before={:.6} + {:.6}",
                                ea, eb, MAX_ECE_REGRESSION_TOL
                            ));
                        }
                    }
                    _ => calib_reasons.push("ece_before_missing_for_prior_calibrated".to_string()),
                }
            }
        }
        _ => calib_reasons.push(format!("ece_after_missing_or_invalid: {:?}", ev.ece_after)),
    }
    let calib_ok = calib_reasons.is_empty();

    let specs: [(&'static str, bool, String); 5] = [
        (
            "non_empty_competitive_verification",
            ev.verif_total >= 1,
            if ev.verif_total >= 1 {
                format!("verif_total={}", ev.verif_total)
            } else {
                "missing_verification_groups: verif_total=0".to_string()
            },
        ),
        (
            "zero_anchor_regression",
            anchor_ok,
            if anchor_ok {
                format!(
                    "anchor_total={} prior={:.4} cand={:.4} regressions=0",
                    ev.anchor_total, ev.prior_anchor_acc, ev.cand_anchor_acc
                )
            } else {
                format!(
                    "anchor_regression: regressions={} prior={:.4} cand={:.4}",
                    ev.anchor_regressions, ev.prior_anchor_acc, ev.cand_anchor_acc
                )
            },
        ),
        (
            "strict_verification_gain",
            verif_gain_ok,
            if verif_gain_ok {
                format!(
                    "verif_acc prior={:.4} cand={:.4} ({}->{})",
                    ev.prior_verif_acc, ev.cand_verif_acc, ev.prior_verif_correct, ev.cand_verif_correct
                )
            } else {
                format!(
                    "no_strict_verif_gain: acc prior={:.4} cand={:.4} loss prior={:.6} cand={:.6} (loss-only tied-acc promotion forbidden)",
                    ev.prior_verif_acc, ev.cand_verif_acc, ev.prior_verif_loss, ev.cand_verif_loss
                )
            },
        ),
        (
            "calibrated_ece_recorded",
            calib_ok,
            if calib_ok {
                format!(
                    "calibrated=true dev_groups={} temp={:.6} ece={:.6} argmax_preserved=true",
                    ev.dev_competitive_groups,
                    ev.temperature,
                    ev.ece_after.unwrap_or(f64::NAN)
                )
            } else {
                calib_reasons.join(" | ")
            },
        ),
        (
            "reload_parity_and_cas",
            ev.reload_parity_ok && ev.cas_ok,
            if ev.reload_parity_ok && ev.cas_ok {
                "reload_parity_ok=true cas_ok=true".to_string()
            } else {
                format!(
                    "parity_or_cas_failed: reload_parity_ok={} cas_ok={}",
                    ev.reload_parity_ok, ev.cas_ok
                )
            },
        ),
    ];

    let mut gates = Vec::with_capacity(5);
    let mut missing_evidence = Vec::new();
    let mut all_passed = true;
    for (id, passed, detail) in specs {
        if !passed {
            all_passed = false;
            missing_evidence.push(format!("{id}: {detail}"));
        }
        gates.push(GateCheck { id, passed, detail });
    }
    GateVerdict {
        passed: all_passed,
        gates,
        missing_evidence,
    }
}

fn read_u32_le(buf: &[u8], off: usize) -> u32 {
    u32::from_le_bytes([buf[off], buf[off + 1], buf[off + 2], buf[off + 3]])
}

fn read_f64_slice(buf: &[u8], off: &mut usize, count: usize) -> Vec<f64> {
    let mut out = Vec::with_capacity(count);
    for _ in 0..count {
        let v = f64::from_le_bytes([
            buf[*off], buf[*off + 1], buf[*off + 2], buf[*off + 3],
            buf[*off + 4], buf[*off + 5], buf[*off + 6], buf[*off + 7],
        ]);
        out.push(v);
        *off += 8;
    }
    out
}

fn validate_finite_slice(slice: &[f64], label: &str) -> Result<(), String> {
    for &v in slice {
        if !v.is_finite() {
            return Err(format!("non-finite weight encountered in {label}"));
        }
    }
    Ok(())
}

fn format_metadata_json(model: &Model) -> String {
    let status = if model.calibrated { "calibrated" } else { "uncalibrated" };
    if model.format_version == FORMAT_VERSION_V1 {
        return format!(
            "{{\"modelId\":{},\"version\":{},\"encoderVersion\":{},\"status\":\"uncalibrated\",\"adoption\":{}}}",
            escape_json_str(&model.model_id),
            escape_json_str(&model.version),
            escape_json_str(&model.encoder_version),
            escape_json_str(&model.adoption),
        );
    }
    let ece_json = match model.ece {
        Some(e) => format!("{e:.12}"),
        None => "null".to_string(),
    };
    let parent_json = match &model.parent_digest {
        Some(p) => escape_json_str(p),
        None => "null".to_string(),
    };
    let mut sg = model.supported_goals.clone();
    normalize_supported_goals(&mut sg);
    let supported_goals_json = sg
        .iter()
        .map(|s| escape_json_str(s))
        .collect::<Vec<_>>()
        .join(",");
    format!(
        "{{\"modelId\":{},\"version\":{},\"encoderVersion\":{},\"status\":{},\"adoption\":{},\"calibrated\":{},\"temperature\":{:.12},\"ece\":{},\"parentDigest\":{},\"supportedGoals\":[{}]}}",
        escape_json_str(&model.model_id),
        escape_json_str(&model.version),
        escape_json_str(&model.encoder_version),
        escape_json_str(status),
        escape_json_str(&model.adoption),
        if model.calibrated { "true" } else { "false" },
        model.temperature,
        ece_json,
        parent_json,
        supported_goals_json,
    )
}

pub fn serialize_nnbin(model: &Model) -> Result<Vec<u8>, String> {
    if !model.temperature.is_finite() || model.temperature <= 0.0 {
        return Err("invalid NNBIN temperature (must be finite and > 0)".to_string());
    }
    if let Some(e) = model.ece {
        if !e.is_finite() || e < 0.0 {
            return Err("invalid NNBIN ece (must be finite and >= 0)".to_string());
        }
    }
    if model.w1.len() != HIDDEN_DIM * INPUT_DIM
        || model.b1.len() != HIDDEN_DIM
        || model.w2.len() != HIDDEN_DIM * HIDDEN_DIM
        || model.b2.len() != HIDDEN_DIM
        || model.wout.len() != HIDDEN_DIM
    {
        return Err("backbone tensor dimension mismatch".to_string());
    }
    if !model.bout.is_finite() {
        return Err("non-finite bout encountered while serializing NNBIN".to_string());
    }
    validate_finite_slice(&model.w1, "w1")?;
    validate_finite_slice(&model.b1, "b1")?;
    validate_finite_slice(&model.w2, "w2")?;
    validate_finite_slice(&model.b2, "b2")?;
    validate_finite_slice(&model.wout, "wout")?;

    let meta_json = format_metadata_json(model);
    let meta_bytes = meta_json.as_bytes();

    match model.format_version {
        FORMAT_VERSION_V1 => {
            let total = HEADER_BYTES + meta_bytes.len() + TOTAL_FLOATS * 8;
            let mut out = Vec::with_capacity(total);
            out.extend_from_slice(MAGIC);
            out.extend_from_slice(&FORMAT_VERSION_V1.to_le_bytes());
            out.extend_from_slice(&(INPUT_DIM as u32).to_le_bytes());
            out.extend_from_slice(&(HIDDEN_DIM as u32).to_le_bytes());
            out.extend_from_slice(&(OUTPUT_DIM as u32).to_le_bytes());
            out.extend_from_slice(&(meta_bytes.len() as u32).to_le_bytes());
            out.extend_from_slice(meta_bytes);
            for slice in [&model.w1[..], &model.b1[..], &model.w2[..], &model.b2[..], &model.wout[..]] {
                for &v in slice {
                    out.extend_from_slice(&v.to_le_bytes());
                }
            }
            out.extend_from_slice(&model.bout.to_le_bytes());
            Ok(out)
        }
        FORMAT_VERSION_V2 => {
            let has_l1 = (model.film_flags & FILM_FLAG_L1) != 0;
            let has_l2 = (model.film_flags & FILM_FLAG_L2) != 0;
            if (has_l1 || has_l2) && model.cond_dim == 0 {
                return Err("FiLM enabled with cond_dim=0".to_string());
            }
            if has_l1 {
                if model.wg1.len() != model.cond_dim * HIDDEN_DIM
                    || model.bg1.len() != HIDDEN_DIM
                    || model.wb1.len() != model.cond_dim * HIDDEN_DIM
                    || model.bb1.len() != HIDDEN_DIM
                {
                    return Err("FiLM L1 tensor dimension mismatch".to_string());
                }
                validate_finite_slice(&model.wg1, "wg1")?;
                validate_finite_slice(&model.bg1, "bg1")?;
                validate_finite_slice(&model.wb1, "wb1")?;
                validate_finite_slice(&model.bb1, "bb1")?;
            }
            if has_l2 {
                if model.wg2.len() != model.cond_dim * HIDDEN_DIM
                    || model.bg2.len() != HIDDEN_DIM
                    || model.wb2.len() != model.cond_dim * HIDDEN_DIM
                    || model.bb2.len() != HIDDEN_DIM
                {
                    return Err("FiLM L2 tensor dimension mismatch".to_string());
                }
                validate_finite_slice(&model.wg2, "wg2")?;
                validate_finite_slice(&model.bg2, "bg2")?;
                validate_finite_slice(&model.wb2, "wb2")?;
                validate_finite_slice(&model.bb2, "bb2")?;
            }
            let total_floats = total_floats_for(model.cond_dim, model.film_flags);
            let total = HEADER_BYTES_V2 + meta_bytes.len() + total_floats * 8;
            let mut out = Vec::with_capacity(total);
            out.extend_from_slice(MAGIC);
            out.extend_from_slice(&FORMAT_VERSION_V2.to_le_bytes());
            out.extend_from_slice(&(INPUT_DIM as u32).to_le_bytes());
            out.extend_from_slice(&(HIDDEN_DIM as u32).to_le_bytes());
            out.extend_from_slice(&(OUTPUT_DIM as u32).to_le_bytes());
            out.extend_from_slice(&(meta_bytes.len() as u32).to_le_bytes());
            out.extend_from_slice(&(model.cond_dim as u32).to_le_bytes());
            out.extend_from_slice(&model.head_kind.to_le_bytes());
            out.extend_from_slice(&model.film_flags.to_le_bytes());
            out.extend_from_slice(meta_bytes);

            for slice in [&model.w1[..], &model.b1[..], &model.w2[..], &model.b2[..], &model.wout[..]] {
                for &v in slice {
                    out.extend_from_slice(&v.to_le_bytes());
                }
            }
            out.extend_from_slice(&model.bout.to_le_bytes());
            if has_l1 {
                for slice in [&model.wg1[..], &model.bg1[..], &model.wb1[..], &model.bb1[..]] {
                    for &v in slice {
                        out.extend_from_slice(&v.to_le_bytes());
                    }
                }
            }
            if has_l2 {
                for slice in [&model.wg2[..], &model.bg2[..], &model.wb2[..], &model.bb2[..]] {
                    for &v in slice {
                        out.extend_from_slice(&v.to_le_bytes());
                    }
                }
            }
            Ok(out)
        }
        v => Err(format!("unsupported NNBIN format version for serialize: {v}")),
    }
}

pub fn parse_nnbin_bytes(buf: &[u8]) -> Result<Model, String> {
    decode_nnbin(buf).map(|(model, _)| model)
}

fn default_temperature() -> f64 {
    1.0
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct Metadata {
    model_id: String,
    version: String,
    encoder_version: String,
    #[serde(alias = "candidateAdoption")]
    adoption: String,
    #[serde(default)]
    calibrated: bool,
    #[serde(default = "default_temperature")]
    temperature: f64,
    #[serde(default)]
    ece: Option<f64>,
    #[serde(default)]
    parent_digest: Option<String>,
    #[serde(default)]
    supported_goals: Vec<String>,
}

pub fn decode_nnbin(buf: &[u8]) -> Result<(Model, &str), String> {
    if buf.len() < HEADER_BYTES || &buf[0..8] != MAGIC {
        return Err("invalid NNBIN001 magic header".to_string());
    }
    let format_version = read_u32_le(buf, 8);
    let in_dim = read_u32_le(buf, 12) as usize;
    let hid_dim = read_u32_le(buf, 16) as usize;
    let out_dim = read_u32_le(buf, 20) as usize;
    if in_dim != INPUT_DIM || hid_dim != HIDDEN_DIM || out_dim != OUTPUT_DIM {
        return Err(format!("unsupported model dimensions: {in_dim}->{hid_dim}->{out_dim}"));
    }
    let meta_len = read_u32_le(buf, 24) as usize;

    let (header_bytes, cond_dim, head_kind, film_flags) = match format_version {
        FORMAT_VERSION_V1 => (HEADER_BYTES, 0usize, 0u32, 0u32),
        FORMAT_VERSION_V2 => {
            if buf.len() < HEADER_BYTES_V2 {
                return Err("truncated NNBIN v2 header".to_string());
            }
            let cdim = read_u32_le(buf, 28) as usize;
            let hkind = read_u32_le(buf, 32);
            let fflags = read_u32_le(buf, 36);
            if (fflags & !FILM_FLAGS_ALL) != 0 {
                return Err(format!("unsupported FiLM flags: {fflags}"));
            }
            if (fflags != 0) && cdim == 0 {
                return Err("NNBIN v2 has FiLM enabled with cond_dim=0".to_string());
            }
            (HEADER_BYTES_V2, cdim, hkind, fflags)
        }
        v => return Err(format!("unsupported NNBIN version: {v}")),
    };

    let expected_floats = total_floats_for(cond_dim, film_flags);
    let expected = header_bytes + meta_len + expected_floats * 8;
    if buf.len() != expected {
        return Err(format!("nnbin size mismatch: expected {expected}, got {}", buf.len()));
    }

    let meta_str = std::str::from_utf8(&buf[header_bytes..header_bytes + meta_len])
        .map_err(|_| "invalid NNBIN metadata UTF-8")?;
    let Metadata {
        model_id,
        version,
        encoder_version,
        adoption,
        calibrated,
        temperature,
        ece,
        parent_digest,
        mut supported_goals,
    } = serde_json::from_str(meta_str).map_err(|e| format!("invalid NNBIN metadata: {e}"))?;
    normalize_supported_goals(&mut supported_goals);
    if [&model_id, &version, &encoder_version, &adoption].iter().any(|v| v.trim().is_empty()) {
        return Err("empty NNBIN metadata field".into());
    }
    if !temperature.is_finite() || temperature <= 0.0 {
        return Err("invalid NNBIN temperature metadata".into());
    }
    if let Some(e) = ece {
        if !e.is_finite() || e < 0.0 {
            return Err("invalid NNBIN ece metadata".into());
        }
    }

    let mut off = header_bytes + meta_len;
    let w1 = read_f64_slice(buf, &mut off, HIDDEN_DIM * INPUT_DIM);
    let b1 = read_f64_slice(buf, &mut off, HIDDEN_DIM);
    let w2 = read_f64_slice(buf, &mut off, HIDDEN_DIM * HIDDEN_DIM);
    let b2 = read_f64_slice(buf, &mut off, HIDDEN_DIM);
    let wout = read_f64_slice(buf, &mut off, HIDDEN_DIM);
    let bout = read_f64_slice(buf, &mut off, 1)[0];

    let (wg1, bg1, wb1, bb1) = if (film_flags & FILM_FLAG_L1) != 0 {
        (
            read_f64_slice(buf, &mut off, cond_dim * HIDDEN_DIM),
            read_f64_slice(buf, &mut off, HIDDEN_DIM),
            read_f64_slice(buf, &mut off, cond_dim * HIDDEN_DIM),
            read_f64_slice(buf, &mut off, HIDDEN_DIM),
        )
    } else {
        (Vec::new(), Vec::new(), Vec::new(), Vec::new())
    };
    let (wg2, bg2, wb2, bb2) = if (film_flags & FILM_FLAG_L2) != 0 {
        (
            read_f64_slice(buf, &mut off, cond_dim * HIDDEN_DIM),
            read_f64_slice(buf, &mut off, HIDDEN_DIM),
            read_f64_slice(buf, &mut off, cond_dim * HIDDEN_DIM),
            read_f64_slice(buf, &mut off, HIDDEN_DIM),
        )
    } else {
        (Vec::new(), Vec::new(), Vec::new(), Vec::new())
    };

    if !bout.is_finite()
        || [
            &w1, &b1, &w2, &b2, &wout, &wg1, &bg1, &wb1, &bb1, &wg2, &bg2, &wb2, &bb2,
        ]
        .iter()
        .any(|v| v.iter().any(|x| !x.is_finite()))
    {
        return Err("non-finite NNBIN parameter".into());
    }
    let digest = short_id_hex(buf);

    Ok((
        Model {
            format_version,
            cond_dim,
            head_kind,
            film_flags,
            model_id,
            version,
            encoder_version,
            adoption,
            calibrated,
            temperature,
            ece,
            parent_digest,
            supported_goals,
            w1,
            b1,
            w2,
            b2,
            wout,
            bout,
            wg1,
            bg1,
            wb1,
            bb1,
            wg2,
            bg2,
            wb2,
            bb2,
            digest,
        },
        meta_str,
    ))
}

pub fn load_policy(path: &Path, model_id: &str, encoder: &str) -> Result<Model, String> {
    let buf = fs::read(path).map_err(|e| format!("failed to read {}: {e}", path.display()))?;
    let model = parse_nnbin_bytes(&buf)?;
    if model.model_id != model_id || model.encoder_version != encoder {
        return Err(format!("MODEL_IDENTITY_MISMATCH: expected {model_id} / {encoder}"));
    }
    Ok(model)
}

fn publish_bytes(path: &Path, extension: &str, bytes: &[u8]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent).map_err(|e| format!("mkdir {}: {e}", parent.display()))?;
        }
    }
    let nonce = TMP_NONCE.fetch_add(1, Ordering::Relaxed);
    let tmp = path.with_extension(format!("{extension}.{}.{nonce}.tmp", std::process::id()));
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&tmp)
        .map_err(|e| format!("create temporary {}: {e}", tmp.display()))?;
    let write = file.write_all(bytes).and_then(|_| file.sync_all());
    drop(file);
    if let Err(error) = write.and_then(|_| fs::rename(&tmp, path)) {
        let message = format!("publish {}: {error}", path.display());
        let _ = fs::remove_file(&tmp);
        return Err(message);
    }
    Ok(())
}

pub fn save_nnbin_atomic(path: &Path, model: &Model) -> Result<Model, String> {
    let bytes = serialize_nnbin(model)?;
    let decoded = parse_nnbin_bytes(&bytes)?;
    publish_bytes(path, "nnbin", &bytes)?;
    Ok(decoded)
}

pub fn save_unified_package_json_atomic(path: &Path, model: &Model) -> Result<(), String> {
    let fmt_vec = |v: &[f64]| -> String {
        v.iter().map(|x| format!("{x:.12}")).collect::<Vec<_>>().join(",")
    };
    let json = format!(
        "{{\n  \"schema\": \"nnanything.unified.model-package.v1\",\n  \"modelId\": {},\n  \"version\": {},\n  \"encoderVersion\": {},\n  \"status\": \"{}\",\n  \"adoption\": {},\n  \"architecture\": {{\n    \"inputSize\": 64,\n    \"hiddenLayers\": [64, 64],\n    \"outputSize\": 1,\n    \"activation\": \"relu\",\n    \"parameterCount\": {}\n  }},\n  \"tensors\": {{\n    \"W1\": [{}],\n    \"b1\": [{}],\n    \"W2\": [{}],\n    \"b2\": [{}],\n    \"W3\": [{}],\n    \"b3\": {:.12}\n  }}\n}}\n",
        escape_json_str(&model.model_id),
        escape_json_str(&model.version),
        escape_json_str(&model.encoder_version),
        if model.calibrated { "calibrated" } else { "uncalibrated" },
        escape_json_str(&model.adoption),
        total_floats_for(model.cond_dim, model.film_flags),
        fmt_vec(&model.w1),
        fmt_vec(&model.b1),
        fmt_vec(&model.w2),
        fmt_vec(&model.b2),
        fmt_vec(&model.wout),
        model.bout,
    );
    publish_bytes(path, "json", json.as_bytes())
}

/// Deterministic Mulberry32 Xavier initialization for repeatable bootstrap training (v1).
pub fn create_xavier_model(seed: u32, model_id: &str, version: &str) -> Model {
    let mut state = seed;
    let mut next_u = || -> f64 {
        state = state.wrapping_add(0x6d2b79f5);
        let mut t = (state ^ (state >> 15)).wrapping_mul(1 | state);
        t = (t.wrapping_add((t ^ (t >> 7)).wrapping_mul(61 | t))) ^ t;
        ((t ^ (t >> 14)) as f64) / 4294967296.0
    };
    let s1 = (6.0f64 / (INPUT_DIM + HIDDEN_DIM) as f64).sqrt();
    let s2 = (6.0f64 / (HIDDEN_DIM + HIDDEN_DIM) as f64).sqrt();
    let s3 = (6.0f64 / (HIDDEN_DIM + OUTPUT_DIM) as f64).sqrt();

    let mut w1 = vec![0.0f64; 4096];
    let b1 = vec![0.01f64; 64];
    let mut w2 = vec![0.0f64; 4096];
    let b2 = vec![0.01f64; 64];
    let mut wout = vec![0.0f64; 64];
    for v in &mut w1 { *v = (next_u() * 2.0 - 1.0) * s1; }
    for v in &mut w2 { *v = (next_u() * 2.0 - 1.0) * s2; }
    for v in &mut wout { *v = (next_u() * 2.0 - 1.0) * s3; }

    let m = Model {
        format_version: FORMAT_VERSION_V1,
        cond_dim: 0,
        head_kind: 0,
        film_flags: 0,
        model_id: model_id.to_string(),
        version: version.to_string(),
        encoder_version: SINGLE_TABLE_ENCODER_VERSION.to_string(),
        adoption: "not_applied".to_string(),
        calibrated: false,
        temperature: 1.0,
        ece: None,
        parent_digest: None,
        supported_goals: Vec::new(),
        w1,
        b1,
        w2,
        b2,
        wout,
        bout: 0.0,
        wg1: Vec::new(),
        bg1: Vec::new(),
        wb1: Vec::new(),
        bb1: Vec::new(),
        wg2: Vec::new(),
        bg2: Vec::new(),
        wb2: Vec::new(),
        bb2: Vec::new(),
        digest: String::new(),
    };
    let bytes = serialize_nnbin(&m).unwrap_or_default();
    parse_nnbin_bytes(&bytes).unwrap_or(m)
}

/// Migrate a v1 (or v2) model to NNBIN v2 with identity-initialized FiLM generators (all zeros).
/// Output logits match `base` exactly (error <= 1e-12) at epoch 0 for any goal vector `g`.
pub fn migrate_v1_to_v2(
    base: &Model,
    cond_dim: usize,
    head_kind: u32,
    next_version: &str,
) -> Result<Model, String> {
    if cond_dim == 0 {
        return Err("cond_dim must be >= 1 for NNBIN v2".to_string());
    }
    let m = Model {
        format_version: FORMAT_VERSION_V2,
        cond_dim,
        head_kind,
        film_flags: FILM_FLAGS_ALL,
        model_id: base.model_id.clone(),
        version: next_version.to_string(),
        encoder_version: base.encoder_version.clone(),
        adoption: "not_applied".to_string(),
        calibrated: false,
        temperature: 1.0,
        ece: None,
        parent_digest: if base.digest.is_empty() { None } else { Some(base.digest.clone()) },
        supported_goals: base.supported_goals.clone(),
        w1: base.w1.clone(),
        b1: base.b1.clone(),
        w2: base.w2.clone(),
        b2: base.b2.clone(),
        wout: base.wout.clone(),
        bout: base.bout,
        wg1: vec![0.0; cond_dim * HIDDEN_DIM],
        bg1: vec![0.0; HIDDEN_DIM],
        wb1: vec![0.0; cond_dim * HIDDEN_DIM],
        bb1: vec![0.0; HIDDEN_DIM],
        wg2: vec![0.0; cond_dim * HIDDEN_DIM],
        bg2: vec![0.0; HIDDEN_DIM],
        wb2: vec![0.0; cond_dim * HIDDEN_DIM],
        bb2: vec![0.0; HIDDEN_DIM],
        digest: String::new(),
    };
    let bytes = serialize_nnbin(&m)?;
    parse_nnbin_bytes(&bytes)
}

/// Deterministic Xavier backbone + identity (zero) FiLM v2 model initializer.
pub fn create_xavier_model_v2(
    seed: u32,
    model_id: &str,
    version: &str,
    cond_dim: usize,
    head_kind: u32,
) -> Result<Model, String> {
    let base = create_xavier_model(seed, model_id, version);
    let mut v2 = migrate_v1_to_v2(&base, cond_dim, head_kind, version)?;
    v2.parent_digest = None;
    let bytes = serialize_nnbin(&v2)?;
    parse_nnbin_bytes(&bytes)
}

pub fn forward_mlp64(model: &Model, x: &[f64; 64]) -> f64 {
    if model.format_version == FORMAT_VERSION_V2 && model.film_flags != 0 {
        let zero_g = vec![0.0f64; model.cond_dim];
        return forward_mlp64_v2(model, x, &zero_g);
    }
    forward_trace64(model, x).score
}

pub fn forward_mlp64_v2(model: &Model, x: &[f64; 64], g: &[f64]) -> f64 {
    forward_trace_v2(model, x, g).score
}

struct Trace64 {
    z1: [f64; 64],
    h1: [f64; 64],
    z2: [f64; 64],
    h2: [f64; 64],
    score: f64,
}

#[derive(Clone)]
struct TraceV2 {
    z1: [f64; 64],
    gamma1: [f64; 64],
    u1: [f64; 64],
    h1: [f64; 64],
    z2: [f64; 64],
    gamma2: [f64; 64],
    u2: [f64; 64],
    h2: [f64; 64],
    score: f64,
}

#[inline]
fn forward_trace64(model: &Model, x: &[f64; 64]) -> Trace64 {
    let mut z1 = [0.0f64; 64];
    let mut h1 = [0.0f64; 64];
    for i in 0..64 {
        let mut s = model.b1[i];
        let base = i * 64;
        for j in 0..64 {
            s += model.w1[base + j] * x[j];
        }
        z1[i] = s;
        h1[i] = if s > 0.0 { s } else { 0.0 };
    }
    let mut z2 = [0.0f64; 64];
    let mut h2 = [0.0f64; 64];
    for i in 0..64 {
        let mut s = model.b2[i];
        let base = i * 64;
        for j in 0..64 {
            s += model.w2[base + j] * h1[j];
        }
        z2[i] = s;
        h2[i] = if s > 0.0 { s } else { 0.0 };
    }
    let mut score = model.bout;
    for i in 0..64 {
        score += model.wout[i] * h2[i];
    }
    Trace64 { z1, h1, z2, h2, score }
}

#[inline]
fn forward_trace_v2(model: &Model, x: &[f64; 64], g: &[f64]) -> TraceV2 {
    let cdim = model.cond_dim;
    let use_l1 = (model.film_flags & FILM_FLAG_L1) != 0 && cdim > 0 && g.len() == cdim;
    let use_l2 = (model.film_flags & FILM_FLAG_L2) != 0 && cdim > 0 && g.len() == cdim;

    let mut z1 = [0.0f64; 64];
    let mut gamma1 = [1.0f64; 64];
    let mut u1 = [0.0f64; 64];
    let mut h1 = [0.0f64; 64];
    for i in 0..64 {
        let mut s = model.b1[i];
        let base = i * 64;
        for j in 0..64 {
            s += model.w1[base + j] * x[j];
        }
        z1[i] = s;
        let ui = if use_l1 {
            let gbase = i * cdim;
            let mut gam = 1.0 + model.bg1[i];
            let mut bet = model.bb1[i];
            for c in 0..cdim {
                let gc = g[c];
                gam += model.wg1[gbase + c] * gc;
                bet += model.wb1[gbase + c] * gc;
            }
            gamma1[i] = gam;
            gam * s + bet
        } else {
            s
        };
        u1[i] = ui;
        h1[i] = if ui > 0.0 { ui } else { 0.0 };
    }

    let mut z2 = [0.0f64; 64];
    let mut gamma2 = [1.0f64; 64];
    let mut u2 = [0.0f64; 64];
    let mut h2 = [0.0f64; 64];
    for i in 0..64 {
        let mut s = model.b2[i];
        let base = i * 64;
        for j in 0..64 {
            s += model.w2[base + j] * h1[j];
        }
        z2[i] = s;
        let ui = if use_l2 {
            let gbase = i * cdim;
            let mut gam = 1.0 + model.bg2[i];
            let mut bet = model.bb2[i];
            for c in 0..cdim {
                let gc = g[c];
                gam += model.wg2[gbase + c] * gc;
                bet += model.wb2[gbase + c] * gc;
            }
            gamma2[i] = gam;
            gam * s + bet
        } else {
            s
        };
        u2[i] = ui;
        h2[i] = if ui > 0.0 { ui } else { 0.0 };
    }

    let mut score = model.bout;
    for i in 0..64 {
        score += model.wout[i] * h2[i];
    }
    TraceV2 { z1, gamma1, u1, h1, z2, gamma2, u2, h2, score }
}

pub fn log_sum_exp(vals: &[f64]) -> f64 {
    let mut max_v = f64::NEG_INFINITY;
    for &v in vals {
        if v > max_v {
            max_v = v;
        }
    }
    let mut sum = 0.0f64;
    for &v in vals {
        sum += (v - max_v).exp();
    }
    max_v + sum.ln()
}

pub fn softmax_temp(logits: &[f64], temperature: f64) -> Vec<f64> {
    if logits.is_empty() {
        return Vec::new();
    }
    let inv_t = 1.0 / temperature;
    let scaled: Vec<f64> = logits.iter().map(|&s| s * inv_t).collect();
    let lse = log_sum_exp(&scaled);
    scaled.iter().map(|&v| (v - lse).exp()).collect()
}

pub fn evaluate_groups(model: &Model, groups: &[TrainGroup]) -> EvalStats {
    let valid: Vec<&TrainGroup> = groups
        .iter()
        .filter(|g| {
            g.candidates.len() >= 2
                && g.candidates.iter().any(|c| c.allowed)
                && g.candidates.iter().any(|c| !c.allowed)
        })
        .collect();
    if valid.is_empty() {
        return EvalStats {
            loss: 0.0,
            accuracy: 1.0,
            correct_groups: 0,
            total_groups: 0,
        };
    }
    let mut weighted_loss = 0.0f64;
    let mut total_w = 0.0f64;
    let mut correct = 0usize;
    for g in &valid {
        let scores: Vec<f64> = g.candidates.iter().map(|c| forward_mlp64(model, &c.features)).collect();
        let mut allowed_scores = Vec::new();
        let mut best_idx = 0usize;
        for (i, &s) in scores.iter().enumerate() {
            if s > scores[best_idx] {
                best_idx = i;
            }
            if g.candidates[i].allowed {
                allowed_scores.push(s);
            }
        }
        let l = log_sum_exp(&scores) - log_sum_exp(&allowed_scores);
        weighted_loss += l * g.weight;
        total_w += g.weight;
        if g.candidates[best_idx].allowed {
            correct += 1;
        }
    }
    EvalStats {
        loss: if total_w > 0.0 { weighted_loss / total_w } else { 0.0 },
        accuracy: (correct as f64) / (valid.len() as f64),
        correct_groups: correct,
        total_groups: valid.len(),
    }
}

pub fn is_competitive_v2(g: &TrainGroupV2) -> bool {
    g.candidates.len() >= 2
        && g.candidates.iter().any(|c| c.allowed)
        && g.candidates.iter().any(|c| !c.allowed)
}

pub fn evaluate_groups_v2(model: &Model, groups: &[TrainGroupV2]) -> EvalStats {
    let valid: Vec<&TrainGroupV2> = groups.iter().filter(|g| is_competitive_v2(g)).collect();
    if valid.is_empty() {
        return EvalStats {
            loss: 0.0,
            accuracy: 0.0,
            correct_groups: 0,
            total_groups: 0,
        };
    }
    let mut weighted_loss = 0.0f64;
    let mut total_w = 0.0f64;
    let mut correct = 0usize;
    for g in &valid {
        let scores: Vec<f64> = g
            .candidates
            .iter()
            .map(|c| forward_mlp64_v2(model, &c.features, &g.goal_vec))
            .collect();
        let mut allowed_scores = Vec::new();
        let mut best_idx = 0usize;
        for (i, &s) in scores.iter().enumerate() {
            if s > scores[best_idx] {
                best_idx = i;
            }
            if g.candidates[i].allowed {
                allowed_scores.push(s);
            }
        }
        let l = log_sum_exp(&scores) - log_sum_exp(&allowed_scores);
        weighted_loss += l * g.weight;
        total_w += g.weight;
        if g.candidates[best_idx].allowed {
            correct += 1;
        }
    }
    EvalStats {
        loss: if total_w > 0.0 { weighted_loss / total_w } else { 0.0 },
        accuracy: (correct as f64) / (valid.len() as f64),
        correct_groups: correct,
        total_groups: valid.len(),
    }
}

/// 10-bin Expected Calibration Error over competitive groups given temperature T > 0.
pub fn compute_ece_10bin(score_groups: &[(Vec<f64>, Vec<bool>)], temperature: f64) -> f64 {
    if score_groups.is_empty() {
        return 0.0;
    }
    let mut bin_count = [0usize; 10];
    let mut bin_conf = [0.0f64; 10];
    let mut bin_acc = [0.0f64; 10];

    for (scores, allowed) in score_groups {
        let probs = softmax_temp(scores, temperature);
        let mut best_idx = 0usize;
        for (i, &p) in probs.iter().enumerate() {
            if p > probs[best_idx] {
                best_idx = i;
            }
        }
        let conf = probs[best_idx].clamp(0.0, 1.0);
        let acc = if allowed[best_idx] { 1.0 } else { 0.0 };
        let b = ((conf * 10.0).floor() as usize).min(9);
        bin_count[b] += 1;
        bin_conf[b] += conf;
        bin_acc[b] += acc;
    }

    let n = score_groups.len() as f64;
    let mut ece = 0.0f64;
    for b in 0..10 {
        if bin_count[b] > 0 {
            let c = bin_count[b] as f64;
            ece += (c / n) * ((bin_acc[b] / c) - (bin_conf[b] / c)).abs();
        }
    }
    ece
}

fn nll_at_beta(score_groups: &[(Vec<f64>, Vec<bool>)], beta: f64) -> (f64, f64, f64) {
    let mut nll = 0.0f64;
    let mut grad = 0.0f64;
    let mut hess = 0.0f64;
    let n = score_groups.len() as f64;
    for (scores, allowed) in score_groups {
        let all_scaled: Vec<f64> = scores.iter().map(|&s| s * beta).collect();
        let allow_scaled: Vec<f64> = scores
            .iter()
            .zip(allowed.iter())
            .filter_map(|(&s, &a)| if a { Some(s * beta) } else { None })
            .collect();
        let l_all = log_sum_exp(&all_scaled);
        let l_allow = log_sum_exp(&allow_scaled);
        nll += l_all - l_allow;

        let mut e_all = 0.0f64;
        let mut e2_all = 0.0f64;
        let mut e_allow = 0.0f64;
        let mut e2_allow = 0.0f64;
        for (i, &s) in scores.iter().enumerate() {
            let pa = (all_scaled[i] - l_all).exp();
            e_all += pa * s;
            e2_all += pa * s * s;
            if allowed[i] {
                let pl = (s * beta - l_allow).exp();
                e_allow += pl * s;
                e2_allow += pl * s * s;
            }
        }
        grad += e_all - e_allow;
        let var_all = (e2_all - e_all * e_all).max(0.0);
        let var_allow = (e2_allow - e_allow * e_allow).max(0.0);
        hess += var_all - var_allow;
    }
    (nll / n, grad / n, hess / n)
}

/// Fit 1D Temperature Scaling T > 0 on precomputed logit groups (convex in beta = 1/T).
pub fn fit_temperature_on_logits(score_groups: &[(Vec<f64>, Vec<bool>)]) -> Result<CalibResult, String> {
    if score_groups.is_empty() {
        return Err("cannot calibrate temperature on empty dev set".to_string());
    }
    let (nll_before, _, _) = nll_at_beta(score_groups, 1.0);
    let ece_before = compute_ece_10bin(score_groups, 1.0);

    // Log-grid search over T in [0.05, 50.0] (beta in [0.02, 20.0]).
    let t_min = 0.05f64;
    let t_max = 50.0f64;
    let beta_min = 1.0 / t_max;
    let beta_max = 1.0 / t_min;
    let grid_n = 161usize;
    let mut best_beta = 1.0f64;
    let mut best_nll = nll_before;
    for k in 0..grid_n {
        let frac = (k as f64) / ((grid_n - 1) as f64);
        let beta = (beta_min.ln() + frac * (beta_max.ln() - beta_min.ln())).exp();
        let (l, _, _) = nll_at_beta(score_groups, beta);
        if l.is_finite() && l < best_nll {
            best_nll = l;
            best_beta = beta;
        }
    }

    // Safeguarded Newton refinement on beta = 1/T.
    let mut beta = best_beta;
    for _ in 0..32 {
        let (cur_l, g, h) = nll_at_beta(score_groups, beta);
        if !cur_l.is_finite() || g.abs() < 1e-10 {
            break;
        }
        let step = if h > 1e-12 {
            (g / h).clamp(-beta * 0.5, beta * 0.5)
        } else {
            g.signum() * beta * 0.1
        };
        let mut alpha = 1.0f64;
        let mut accepted = false;
        while alpha > 1e-4 {
            let cand_b = (beta - alpha * step).clamp(beta_min, beta_max);
            let (cand_l, _, _) = nll_at_beta(score_groups, cand_b);
            if cand_l.is_finite() && cand_l <= cur_l {
                let delta = (cand_b - beta).abs();
                beta = cand_b;
                accepted = true;
                if delta < 1e-9 {
                    alpha = 0.0;
                }
                break;
            }
            alpha *= 0.5;
        }
        if !accepted || alpha == 0.0 {
            break;
        }
    }

    let temperature = (1.0 / beta).clamp(t_min, t_max);
    let (nll_after, _, _) = nll_at_beta(score_groups, 1.0 / temperature);
    let ece_after = compute_ece_10bin(score_groups, temperature);

    // Assert argmax unchanged for every group (positive T strictly preserves order).
    let mut argmax_preserved = true;
    for (scores, _) in score_groups {
        let mut b0 = 0usize;
        let mut b1 = 0usize;
        let probs = softmax_temp(scores, temperature);
        for i in 1..scores.len() {
            if scores[i] > scores[b0] {
                b0 = i;
            }
            if probs[i] > probs[b1] {
                b1 = i;
            }
        }
        if b0 != b1 {
            argmax_preserved = false;
            break;
        }
    }
    if !argmax_preserved {
        return Err("temperature scaling changed argmax prediction".to_string());
    }

    Ok(CalibResult {
        temperature,
        nll_before,
        nll_after,
        ece_before,
        ece_after,
        argmax_preserved,
        group_count: score_groups.len(),
    })
}

pub fn fit_temperature_scaling(model: &Model, dev_groups: &[TrainGroupV2]) -> Result<CalibResult, String> {
    let score_groups: Vec<(Vec<f64>, Vec<bool>)> = dev_groups
        .iter()
        .filter(|g| is_competitive_v2(g))
        .map(|g| {
            let scores = g
                .candidates
                .iter()
                .map(|c| forward_mlp64_v2(model, &c.features, &g.goal_vec))
                .collect();
            let allowed = g.candidates.iter().map(|c| c.allowed).collect();
            (scores, allowed)
        })
        .collect();
    fit_temperature_on_logits(&score_groups)
}

#[derive(Clone, Debug)]
pub struct V2Grads {
    pub w1: Vec<f64>,
    pub b1: Vec<f64>,
    pub w2: Vec<f64>,
    pub b2: Vec<f64>,
    pub wout: Vec<f64>,
    pub bout: f64,
    pub wg1: Vec<f64>,
    pub bg1: Vec<f64>,
    pub wb1: Vec<f64>,
    pub bb1: Vec<f64>,
    pub wg2: Vec<f64>,
    pub bg2: Vec<f64>,
    pub wb2: Vec<f64>,
    pub bb2: Vec<f64>,
}

impl V2Grads {
    pub fn zeros(cond_dim: usize, film_flags: u32) -> Self {
        let l1 = (film_flags & FILM_FLAG_L1) != 0;
        let l2 = (film_flags & FILM_FLAG_L2) != 0;
        Self {
            w1: vec![0.0; HIDDEN_DIM * INPUT_DIM],
            b1: vec![0.0; HIDDEN_DIM],
            w2: vec![0.0; HIDDEN_DIM * HIDDEN_DIM],
            b2: vec![0.0; HIDDEN_DIM],
            wout: vec![0.0; HIDDEN_DIM],
            bout: 0.0,
            wg1: if l1 { vec![0.0; cond_dim * HIDDEN_DIM] } else { Vec::new() },
            bg1: if l1 { vec![0.0; HIDDEN_DIM] } else { Vec::new() },
            wb1: if l1 { vec![0.0; cond_dim * HIDDEN_DIM] } else { Vec::new() },
            bb1: if l1 { vec![0.0; HIDDEN_DIM] } else { Vec::new() },
            wg2: if l2 { vec![0.0; cond_dim * HIDDEN_DIM] } else { Vec::new() },
            bg2: if l2 { vec![0.0; HIDDEN_DIM] } else { Vec::new() },
            wb2: if l2 { vec![0.0; cond_dim * HIDDEN_DIM] } else { Vec::new() },
            bb2: if l2 { vec![0.0; HIDDEN_DIM] } else { Vec::new() },
        }
    }

    pub fn zero_out(&mut self) {
        self.w1.fill(0.0);
        self.b1.fill(0.0);
        self.w2.fill(0.0);
        self.b2.fill(0.0);
        self.wout.fill(0.0);
        self.bout = 0.0;
        self.wg1.fill(0.0);
        self.bg1.fill(0.0);
        self.wb1.fill(0.0);
        self.bb1.fill(0.0);
        self.wg2.fill(0.0);
        self.bg2.fill(0.0);
        self.wb2.fill(0.0);
        self.bb2.fill(0.0);
    }
}

/// Computes exact total loss `L_group(weighted) + anchor_l2 * sum((theta - prev)^2)`
/// and its analytic gradients across all backbone and FiLM parameters.
pub fn compute_v2_total_loss_and_grads(
    model: &Model,
    prev: &Model,
    weighted_groups: &[(&TrainGroupV2, f64)],
    anchor_l2: f64,
    grads: &mut V2Grads,
) -> (f64, f64) {
    grads.zero_out();
    let cdim = model.cond_dim;
    let use_l1 = (model.film_flags & FILM_FLAG_L1) != 0;
    let use_l2 = (model.film_flags & FILM_FLAG_L2) != 0;

    let mut total_w = 0.0f64;
    let mut weighted_loss = 0.0f64;
    for &(g, w) in weighted_groups {
        if w <= 0.0 || !is_competitive_v2(g) {
            continue;
        }
        total_w += w;
        let traces: Vec<TraceV2> = g
            .candidates
            .iter()
            .map(|c| forward_trace_v2(model, &c.features, &g.goal_vec))
            .collect();
        let all_scores: Vec<f64> = traces.iter().map(|t| t.score).collect();
        let allowed_scores: Vec<f64> = traces
            .iter()
            .enumerate()
            .filter_map(|(i, t)| if g.candidates[i].allowed { Some(t.score) } else { None })
            .collect();
        let l_all = log_sum_exp(&all_scores);
        let l_allow = log_sum_exp(&allowed_scores);
        weighted_loss += (l_all - l_allow) * w;

        for (c_idx, cand) in g.candidates.iter().enumerate() {
            let tr = &traces[c_idx];
            let p_all = (tr.score - l_all).exp();
            let p_allow = if cand.allowed { (tr.score - l_allow).exp() } else { 0.0 };
            let d_score = (p_all - p_allow) * w;
            if d_score.abs() < 1e-18 {
                continue;
            }

            grads.bout += d_score;
            let mut d_u2 = [0.0f64; 64];
            for i in 0..64 {
                grads.wout[i] += d_score * tr.h2[i];
                if tr.u2[i] > 0.0 {
                    d_u2[i] = d_score * model.wout[i];
                }
            }

            let mut d_h1 = [0.0f64; 64];
            for i in 0..64 {
                let du2 = d_u2[i];
                if du2 == 0.0 {
                    continue;
                }
                if use_l2 {
                    grads.bg2[i] += du2 * tr.z2[i];
                    grads.bb2[i] += du2;
                    let gbase = i * cdim;
                    for c in 0..cdim {
                        let gc = g.goal_vec[c];
                        if gc != 0.0 {
                            grads.wg2[gbase + c] += du2 * tr.z2[i] * gc;
                            grads.wb2[gbase + c] += du2 * gc;
                        }
                    }
                }
                let dz2 = du2 * tr.gamma2[i];
                grads.b2[i] += dz2;
                let base_idx = i * 64;
                for j in 0..64 {
                    grads.w2[base_idx + j] += dz2 * tr.h1[j];
                    d_h1[j] += dz2 * model.w2[base_idx + j];
                }
            }

            for i in 0..64 {
                let du1 = if tr.u1[i] > 0.0 { d_h1[i] } else { 0.0 };
                if du1 == 0.0 {
                    continue;
                }
                if use_l1 {
                    grads.bg1[i] += du1 * tr.z1[i];
                    grads.bb1[i] += du1;
                    let gbase = i * cdim;
                    for c in 0..cdim {
                        let gc = g.goal_vec[c];
                        if gc != 0.0 {
                            grads.wg1[gbase + c] += du1 * tr.z1[i] * gc;
                            grads.wb1[gbase + c] += du1 * gc;
                        }
                    }
                }
                let dz1 = du1 * tr.gamma1[i];
                grads.b1[i] += dz1;
                let base_idx = i * 64;
                for j in 0..64 {
                    let xj = cand.features[j];
                    if xj != 0.0 {
                        grads.w1[base_idx + j] += dz1 * xj;
                    }
                }
            }
        }
    }

    let inv_w = if total_w > 0.0 { 1.0 / total_w } else { 0.0 };
    let group_loss = if total_w > 0.0 { weighted_loss * inv_w } else { 0.0 };

    // Normalize data gradient and add exact derivative of anchor_l2 * sum((theta - prev)^2)
    let mut reg_sum = 0.0f64;
    let mut add_anchor = |grad: &mut [f64], cur: &[f64], base: &[f64]| {
        for i in 0..grad.len() {
            let diff = cur[i] - base[i];
            reg_sum += diff * diff;
            grad[i] = grad[i] * inv_w + 2.0 * anchor_l2 * diff;
        }
    };
    add_anchor(&mut grads.w1, &model.w1, &prev.w1);
    add_anchor(&mut grads.b1, &model.b1, &prev.b1);
    add_anchor(&mut grads.w2, &model.w2, &prev.w2);
    add_anchor(&mut grads.b2, &model.b2, &prev.b2);
    add_anchor(&mut grads.wout, &model.wout, &prev.wout);
    add_anchor(
        std::slice::from_mut(&mut grads.bout),
        std::slice::from_ref(&model.bout),
        std::slice::from_ref(&prev.bout),
    );
    if use_l1 {
        add_anchor(&mut grads.wg1, &model.wg1, &prev.wg1);
        add_anchor(&mut grads.bg1, &model.bg1, &prev.bg1);
        add_anchor(&mut grads.wb1, &model.wb1, &prev.wb1);
        add_anchor(&mut grads.bb1, &model.bb1, &prev.bb1);
    }
    if use_l2 {
        add_anchor(&mut grads.wg2, &model.wg2, &prev.wg2);
        add_anchor(&mut grads.bg2, &model.bg2, &prev.bg2);
        add_anchor(&mut grads.wb2, &model.wb2, &prev.wb2);
        add_anchor(&mut grads.bb2, &model.bb2, &prev.bb2);
    }

    (group_loss, group_loss + anchor_l2 * reg_sum)
}

/// Inherited FiLM v2 incremental trainer with L2/MAP weight anchoring and Experience Replay.
pub fn train_group_loss_v2_inherited(
    base: &Model,
    new_groups: &[TrainGroupV2],
    replay_groups: &[TrainGroupV2],
    cfg: &TrainConfigV2,
    next_version: &str,
) -> Result<TrainOutcome, String> {
    if base.format_version != FORMAT_VERSION_V2 {
        return Err("train_group_loss_v2_inherited requires a NNBIN v2 model".to_string());
    }
    let valid_new: Vec<&TrainGroupV2> = new_groups.iter().filter(|g| is_competitive_v2(g)).collect();
    let valid_replay: Vec<&TrainGroupV2> = replay_groups.iter().filter(|g| is_competitive_v2(g)).collect();

    for g in valid_new.iter().chain(valid_replay.iter()) {
        if g.goal_vec.len() != base.cond_dim {
            return Err(format!(
                "goal_vec dim mismatch in group {}: expected {}, got {}",
                g.group_ref,
                base.cond_dim,
                g.goal_vec.len()
            ));
        }
    }

    let mut working = base.clone();
    working.version = next_version.to_string();
    working.adoption = "not_applied".to_string();
    working.calibrated = false;
    working.temperature = 1.0;
    working.ece = None;
    working.parent_digest = if base.digest.is_empty() { None } else { Some(base.digest.clone()) };

    let mut weighted_mix: Vec<(&TrainGroupV2, f64)> = Vec::with_capacity(valid_new.len() + valid_replay.len());
    let mut new_w_sum = 0.0f64;
    for &g in &valid_new {
        let w = g.weight.max(0.0);
        new_w_sum += w;
        weighted_mix.push((g, w));
    }
    if !valid_replay.is_empty() && cfg.replay_ratio > 0.0 {
        let replay_raw_sum: f64 = valid_replay.iter().map(|g| g.weight.max(0.0)).sum();
        if replay_raw_sum > 0.0 {
            let scale = if new_w_sum > 0.0 {
                (cfg.replay_ratio * new_w_sum) / replay_raw_sum
            } else {
                1.0
            };
            for &g in &valid_replay {
                weighted_mix.push((g, g.weight.max(0.0) * scale));
            }
        }
    }

    let all_groups_owned: Vec<TrainGroupV2> = weighted_mix.iter().map(|&(g, _)| g.clone()).collect();
    let init_eval = evaluate_groups_v2(&working, &all_groups_owned);
    if weighted_mix.is_empty() {
        let bytes = serialize_nnbin(&working)?;
        let model = parse_nnbin_bytes(&bytes)?;
        return Ok(TrainOutcome {
            model,
            initial_loss: init_eval.loss,
            final_loss: init_eval.loss,
            initial_accuracy: init_eval.accuracy,
            final_accuracy: init_eval.accuracy,
            epochs_run: 0,
        });
    }

    let beta1 = 0.9f64;
    let beta2 = 0.999f64;
    let eps = 1e-8f64;
    let mut m = V2Grads::zeros(working.cond_dim, working.film_flags);
    let mut v = V2Grads::zeros(working.cond_dim, working.film_flags);
    let mut grads = V2Grads::zeros(working.cond_dim, working.film_flags);

    let mut epochs_run = 0usize;
    let mut cur_group_loss = init_eval.loss;
    let total_valid = all_groups_owned.len();

    for epoch in 1..=cfg.max_epochs {
        if epoch > 1 && cur_group_loss <= cfg.target_loss {
            let ev = evaluate_groups_v2(&working, &all_groups_owned);
            if ev.correct_groups == total_valid {
                break;
            }
        }
        epochs_run = epoch;
        let (g_loss, _total_loss) =
            compute_v2_total_loss_and_grads(&working, base, &weighted_mix, cfg.anchor_l2, &mut grads);
        cur_group_loss = g_loss;

        let bc1 = 1.0 - beta1.powi(epoch as i32);
        let bc2 = 1.0 - beta2.powi(epoch as i32);
        let adam_slice = |param: &mut [f64], grad: &[f64], ms: &mut [f64], vs: &mut [f64]| {
            for i in 0..param.len() {
                let gi = grad[i];
                ms[i] = beta1 * ms[i] + (1.0 - beta1) * gi;
                vs[i] = beta2 * vs[i] + (1.0 - beta2) * gi * gi;
                param[i] -= (cfg.lr * (ms[i] / bc1)) / ((vs[i] / bc2).sqrt() + eps);
            }
        };

        adam_slice(&mut working.w1, &grads.w1, &mut m.w1, &mut v.w1);
        adam_slice(&mut working.b1, &grads.b1, &mut m.b1, &mut v.b1);
        adam_slice(&mut working.w2, &grads.w2, &mut m.w2, &mut v.w2);
        adam_slice(&mut working.b2, &grads.b2, &mut m.b2, &mut v.b2);
        adam_slice(&mut working.wout, &grads.wout, &mut m.wout, &mut v.wout);
        {
            let gi = grads.bout;
            m.bout = beta1 * m.bout + (1.0 - beta1) * gi;
            v.bout = beta2 * v.bout + (1.0 - beta2) * gi * gi;
            working.bout -= (cfg.lr * (m.bout / bc1)) / ((v.bout / bc2).sqrt() + eps);
        }
        if (working.film_flags & FILM_FLAG_L1) != 0 {
            adam_slice(&mut working.wg1, &grads.wg1, &mut m.wg1, &mut v.wg1);
            adam_slice(&mut working.bg1, &grads.bg1, &mut m.bg1, &mut v.bg1);
            adam_slice(&mut working.wb1, &grads.wb1, &mut m.wb1, &mut v.wb1);
            adam_slice(&mut working.bb1, &grads.bb1, &mut m.bb1, &mut v.bb1);
        }
        if (working.film_flags & FILM_FLAG_L2) != 0 {
            adam_slice(&mut working.wg2, &grads.wg2, &mut m.wg2, &mut v.wg2);
            adam_slice(&mut working.bg2, &grads.bg2, &mut m.bg2, &mut v.bg2);
            adam_slice(&mut working.wb2, &grads.wb2, &mut m.wb2, &mut v.wb2);
            adam_slice(&mut working.bb2, &grads.bb2, &mut m.bb2, &mut v.bb2);
        }
    }

    let final_eval = evaluate_groups_v2(&working, &all_groups_owned);
    let bytes = serialize_nnbin(&working)?;
    let model = parse_nnbin_bytes(&bytes)?;
    Ok(TrainOutcome {
        model,
        initial_loss: init_eval.loss,
        final_loss: final_eval.loss,
        initial_accuracy: init_eval.accuracy,
        final_accuracy: final_eval.accuracy,
        epochs_run,
    })
}

/// Legacy v1 trainer retained for existing nn-code / nn-browser v1 flywheel paths.
pub fn train_group_loss_inherited(
    base: &Model,
    groups: &[TrainGroup],
    max_epochs: usize,
    target_loss: f64,
    lr: f64,
    anchor_l2: f64,
    next_version: &str,
) -> Result<TrainOutcome, String> {
    let valid: Vec<&TrainGroup> = groups
        .iter()
        .filter(|g| {
            g.candidates.len() >= 2
                && g.candidates.iter().any(|c| c.allowed)
                && g.candidates.iter().any(|c| !c.allowed)
        })
        .collect();

    let mut working = base.clone();
    working.version = next_version.to_string();
    working.adoption = "not_applied".to_string();

    let init_eval = evaluate_groups(&working, groups);
    if valid.is_empty() {
        let bytes = serialize_nnbin(&working)?;
        let model = parse_nnbin_bytes(&bytes)?;
        return Ok(TrainOutcome {
            model,
            initial_loss: init_eval.loss,
            final_loss: init_eval.loss,
            initial_accuracy: init_eval.accuracy,
            final_accuracy: init_eval.accuracy,
            epochs_run: 0,
        });
    }

    let beta1 = 0.9f64;
    let beta2 = 0.999f64;
    let eps = 1e-8f64;

    let mut m_w1 = vec![0.0f64; 4096];
    let mut v_w1 = vec![0.0f64; 4096];
    let mut m_b1 = vec![0.0f64; 64];
    let mut v_b1 = vec![0.0f64; 64];
    let mut m_w2 = vec![0.0f64; 4096];
    let mut v_w2 = vec![0.0f64; 4096];
    let mut m_b2 = vec![0.0f64; 64];
    let mut v_b2 = vec![0.0f64; 64];
    let mut m_w3 = vec![0.0f64; 64];
    let mut v_w3 = vec![0.0f64; 64];
    let mut m_b3 = 0.0f64;
    let mut v_b3 = 0.0f64;

    let mut g_w1 = vec![0.0f64; 4096];
    let mut g_b1 = vec![0.0f64; 64];
    let mut g_w2 = vec![0.0f64; 4096];
    let mut g_b2 = vec![0.0f64; 64];
    let mut g_w3 = vec![0.0f64; 64];
    let mut g_b3: f64;

    let mut epochs_run = 0usize;
    let mut cur_loss = init_eval.loss;

    for epoch in 1..=max_epochs {
        if cur_loss <= target_loss && evaluate_groups(&working, groups).correct_groups == valid.len() {
            break;
        }
        epochs_run = epoch;
        g_w1.fill(0.0);
        g_b1.fill(0.0);
        g_w2.fill(0.0);
        g_b2.fill(0.0);
        g_w3.fill(0.0);
        g_b3 = 0.0;

        let mut total_w = 0.0f64;
        let mut weighted_loss = 0.0f64;

        for g in &valid {
            total_w += g.weight;
            let traces: Vec<Trace64> = g.candidates.iter().map(|c| forward_trace64(&working, &c.features)).collect();
            let all_scores: Vec<f64> = traces.iter().map(|t| t.score).collect();
            let allowed_scores: Vec<f64> = traces
                .iter()
                .enumerate()
                .filter_map(|(i, t)| if g.candidates[i].allowed { Some(t.score) } else { None })
                .collect();
            let l_all = log_sum_exp(&all_scores);
            let l_allow = log_sum_exp(&allowed_scores);
            weighted_loss += (l_all - l_allow) * g.weight;

            for (c_idx, cand) in g.candidates.iter().enumerate() {
                let tr = &traces[c_idx];
                let p_all = (tr.score - l_all).exp();
                let p_allow = if cand.allowed { (tr.score - l_allow).exp() } else { 0.0 };
                let d_score = (p_all - p_allow) * g.weight;
                if d_score.abs() < 1e-15 {
                    continue;
                }

                g_b3 += d_score;
                let mut d_h2 = [0.0f64; 64];
                for i in 0..64 {
                    g_w3[i] += d_score * tr.h2[i];
                    if tr.z2[i] > 0.0 {
                        d_h2[i] = d_score * working.wout[i];
                    }
                }

                let mut d_h1 = [0.0f64; 64];
                for i in 0..64 {
                    let dz2 = d_h2[i];
                    if dz2 == 0.0 {
                        continue;
                    }
                    g_b2[i] += dz2;
                    let base_idx = i * 64;
                    for j in 0..64 {
                        g_w2[base_idx + j] += dz2 * tr.h1[j];
                        if tr.z1[j] > 0.0 {
                            d_h1[j] += dz2 * working.w2[base_idx + j];
                        }
                    }
                }

                for i in 0..64 {
                    let dz1 = d_h1[i];
                    if dz1 == 0.0 {
                        continue;
                    }
                    g_b1[i] += dz1;
                    let base_idx = i * 64;
                    for j in 0..64 {
                        let xj = cand.features[j];
                        if xj != 0.0 {
                            g_w1[base_idx + j] += dz1 * xj;
                        }
                    }
                }
            }
        }

        let inv_w = if total_w > 0.0 { 1.0 / total_w } else { 1.0 };
        cur_loss = weighted_loss * inv_w;
        let bc1 = 1.0 - beta1.powi(epoch as i32);
        let bc2 = 1.0 - beta2.powi(epoch as i32);

        let adam_step = |param: &mut [f64],
                         base_p: &[f64],
                         grad: &[f64],
                         m: &mut [f64],
                         v: &mut [f64]| {
            for i in 0..param.len() {
                let gi = grad[i] * inv_w + anchor_l2 * (param[i] - base_p[i]);
                m[i] = beta1 * m[i] + (1.0 - beta1) * gi;
                v[i] = beta2 * v[i] + (1.0 - beta2) * gi * gi;
                let m_hat = m[i] / bc1;
                let v_hat = v[i] / bc2;
                param[i] -= (lr * m_hat) / (v_hat.sqrt() + eps);
            }
        };

        adam_step(&mut working.w1, &base.w1, &g_w1, &mut m_w1, &mut v_w1);
        adam_step(&mut working.b1, &base.b1, &g_b1, &mut m_b1, &mut v_b1);
        adam_step(&mut working.w2, &base.w2, &g_w2, &mut m_w2, &mut v_w2);
        adam_step(&mut working.b2, &base.b2, &g_b2, &mut m_b2, &mut v_b2);
        adam_step(&mut working.wout, &base.wout, &g_w3, &mut m_w3, &mut v_w3);
        {
            let gi = g_b3 * inv_w + anchor_l2 * (working.bout - base.bout);
            m_b3 = beta1 * m_b3 + (1.0 - beta1) * gi;
            v_b3 = beta2 * v_b3 + (1.0 - beta2) * gi * gi;
            working.bout -= (lr * (m_b3 / bc1)) / ((v_b3 / bc2).sqrt() + eps);
        }
    }

    let final_eval = evaluate_groups(&working, groups);
    let bytes = serialize_nnbin(&working)?;
    let model = parse_nnbin_bytes(&bytes)?;
    Ok(TrainOutcome {
        model,
        initial_loss: init_eval.loss,
        final_loss: final_eval.loss,
        initial_accuracy: init_eval.accuracy,
        final_accuracy: final_eval.accuracy,
        epochs_run,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn next_rand(state: &mut u64) -> f64 {
        *state = state.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
        let bits = (*state >> 11) as f64;
        (bits / ((1u64 << 53) as f64)) * 2.0 - 1.0
    }

    #[test]
    fn v1_to_v2_identity_migration_and_param_count() {
        let v1 = create_xavier_model(42, "automa-rpa-v2", "v1");
        assert_eq!(v1.format_version, FORMAT_VERSION_V1);
        let v1_bytes = serialize_nnbin(&v1).unwrap();
        let v1_reloaded = parse_nnbin_bytes(&v1_bytes).unwrap();
        assert_eq!(v1_reloaded.format_version, FORMAT_VERSION_V1);
        assert!(!v1_reloaded.calibrated);
        assert!((v1_reloaded.temperature - 1.0).abs() < 1e-12);
        assert!(v1_reloaded.ece.is_none());

        let v2 = migrate_v1_to_v2(&v1_reloaded, COND_DIM_DEFAULT, 0, "v2").unwrap();
        assert_eq!(v2.format_version, FORMAT_VERSION_V2);
        assert_eq!(total_floats_for(v2.cond_dim, v2.film_flags), 12_737);
        assert_eq!(v2.parent_digest.as_deref(), Some(v1_reloaded.digest.as_str()));

        let mut rng = 0x1234_5678_9abc_def0u64;
        let mut max_err = 0.0f64;
        for _ in 0..100 {
            let mut x = [0.0f64; 64];
            for v in &mut x {
                *v = next_rand(&mut rng);
            }
            let mut g = vec![0.0f64; COND_DIM_DEFAULT];
            for v in &mut g {
                *v = next_rand(&mut rng);
            }
            let s1 = forward_mlp64(&v1_reloaded, &x);
            let s2 = forward_mlp64_v2(&v2, &x, &g);
            let err = (s1 - s2).abs();
            if err > max_err {
                max_err = err;
            }
        }
        assert!(max_err <= 1e-12, "max migration error too high: {max_err}");

        // Round-trip v2 serialization with calibrated metadata and supportedGoals
        let mut v2_cal = v2.clone();
        v2_cal.calibrated = true;
        v2_cal.temperature = 1.75;
        v2_cal.ece = Some(0.03125);
        let known_goal = vec![1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0];
        let mut known_goal_neg0 = known_goal.clone();
        known_goal_neg0[1] = -0.0;
        let unseen_goal = vec![0.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0];
        assert_eq!(goal_vec_signature(&known_goal), goal_vec_signature(&known_goal_neg0));
        v2_cal.supported_goals = vec![goal_vec_signature(&known_goal), goal_vec_signature(&known_goal_neg0)];
        let bytes = serialize_nnbin(&v2_cal).unwrap();
        assert_eq!(read_u32_le(&bytes, 8), FORMAT_VERSION_V2);
        assert_eq!(read_u32_le(&bytes, 28), COND_DIM_DEFAULT as u32);
        assert_eq!(read_u32_le(&bytes, 36), FILM_FLAGS_ALL);
        let reloaded = parse_nnbin_bytes(&bytes).unwrap();
        assert_eq!(reloaded.calibrated, true);
        assert!((reloaded.temperature - 1.75).abs() < 1e-11);
        assert!((reloaded.ece.unwrap() - 0.03125).abs() < 1e-11);
        assert_eq!(reloaded.supported_goals.len(), 1);
        assert!(is_goal_supported(&reloaded, &known_goal));
        assert!(is_goal_supported(&reloaded, &known_goal_neg0));
        assert!(!is_goal_supported(&reloaded, &unseen_goal));
    }

    #[test]
    fn finite_difference_gradient_check_all_film_and_backbone_tensors() {
        let mut model = create_xavier_model_v2(7, "grad-check", "v2", COND_DIM_DEFAULT, 0).unwrap();
        let prev = model.clone();
        let mut rng = 0xfeed_face_cafe_babeu64;
        // Populate non-zero FiLM weights and biases so every gamma/beta branch is active.
        for slice in [
            &mut model.wg1,
            &mut model.bg1,
            &mut model.wb1,
            &mut model.bb1,
            &mut model.wg2,
            &mut model.bg2,
            &mut model.wb2,
            &mut model.bb2,
        ] {
            for v in slice.iter_mut() {
                *v = next_rand(&mut rng) * 0.15;
            }
        }

        let mut groups = Vec::new();
        for gi in 0..3 {
            let mut goal = vec![0.0f64; COND_DIM_DEFAULT];
            for v in &mut goal {
                *v = next_rand(&mut rng);
            }
            let mut cands = Vec::new();
            for ci in 0..3 {
                let mut f = [0.0f64; 64];
                for v in &mut f {
                    *v = next_rand(&mut rng);
                }
                cands.push(TrainCandidate {
                    candidate_ref: format!("g{gi}_c{ci}"),
                    features: f,
                    allowed: ci == (gi % 3),
                });
            }
            groups.push(TrainGroupV2 {
                group_ref: format!("g{gi}"),
                goal_vec: goal,
                candidates: cands,
                weight: if gi == 1 { 1.7 } else { 1.0 },
                is_anchor: false,
            });
        }
        let weighted: Vec<(&TrainGroupV2, f64)> = groups.iter().map(|g| (g, g.weight)).collect();
        let anchor_l2 = 0.05;
        let mut grads = V2Grads::zeros(model.cond_dim, model.film_flags);
        let mut scratch_g = V2Grads::zeros(model.cond_dim, model.film_flags);
        let _ = compute_v2_total_loss_and_grads(&model, &prev, &weighted, anchor_l2, &mut grads);

        let eps = 1e-6;
        let mut max_rel_err = 0.0f64;
        let mut check_param = |name: &str, idx: usize, ag: f64, get_mut: &mut dyn FnMut(&mut Model) -> &mut f64| {
            let orig = *get_mut(&mut model);
            *get_mut(&mut model) = orig + eps;
            let (_, lp) = compute_v2_total_loss_and_grads(&model, &prev, &weighted, anchor_l2, &mut scratch_g);
            *get_mut(&mut model) = orig - eps;
            let (_, lm) = compute_v2_total_loss_and_grads(&model, &prev, &weighted, anchor_l2, &mut scratch_g);
            *get_mut(&mut model) = orig;
            let ng = (lp - lm) / (2.0 * eps);
            let denom = ag.abs().max(ng.abs()).max(1e-7);
            let rel = (ag - ng).abs() / denom;
            if rel > max_rel_err {
                max_rel_err = rel;
            }
            assert!(
                rel < 1e-6,
                "grad check failed for {name}[{idx}]: analytic={ag:.12} numeric={ng:.12} rel={rel:.3e}"
            );
        };

        // Sample indices across every tensor (w1, b1, w2, b2, wout, bout, wg1, bg1, wb1, bb1, wg2, bg2, wb2, bb2)
        for &idx in &[0usize, 17, 130, 1025, 2500, 4095] {
            let ag = grads.w1[idx];
            check_param("w1", idx, ag, &mut |m| &mut m.w1[idx]);
            let ag2 = grads.w2[idx];
            check_param("w2", idx, ag2, &mut |m| &mut m.w2[idx]);
        }
        for &idx in &[0usize, 7, 31, 63] {
            let ag_b1 = grads.b1[idx];
            check_param("b1", idx, ag_b1, &mut |m| &mut m.b1[idx]);
            let ag_b2 = grads.b2[idx];
            check_param("b2", idx, ag_b2, &mut |m| &mut m.b2[idx]);
            let ag_wo = grads.wout[idx];
            check_param("wout", idx, ag_wo, &mut |m| &mut m.wout[idx]);
            let ag_bg1 = grads.bg1[idx];
            check_param("bg1", idx, ag_bg1, &mut |m| &mut m.bg1[idx]);
            let ag_bb1 = grads.bb1[idx];
            check_param("bb1", idx, ag_bb1, &mut |m| &mut m.bb1[idx]);
            let ag_bg2 = grads.bg2[idx];
            check_param("bg2", idx, ag_bg2, &mut |m| &mut m.bg2[idx]);
            let ag_bb2 = grads.bb2[idx];
            check_param("bb2", idx, ag_bb2, &mut |m| &mut m.bb2[idx]);
        }
        {
            let ag_bo = grads.bout;
            check_param("bout", 0, ag_bo, &mut |m| &mut m.bout);
        }
        for &idx in &[0usize, 15, 16, 173, 511, 1023] {
            let ag_wg1 = grads.wg1[idx];
            check_param("wg1", idx, ag_wg1, &mut |m| &mut m.wg1[idx]);
            let ag_wb1 = grads.wb1[idx];
            check_param("wb1", idx, ag_wb1, &mut |m| &mut m.wb1[idx]);
            let ag_wg2 = grads.wg2[idx];
            check_param("wg2", idx, ag_wg2, &mut |m| &mut m.wg2[idx]);
            let ag_wb2 = grads.wb2[idx];
            check_param("wb2", idx, ag_wb2, &mut |m| &mut m.wb2[idx]);
        }
        assert!(max_rel_err < 1e-6);
    }

    #[test]
    fn goal_flip_counterfactual_and_100x_permutation_invariance() {
        let base = create_xavier_model_v2(19, "film-flip", "v2", COND_DIM_DEFAULT, 0).unwrap();
        let make_pair = |id: &str, rx: f64, ry: f64, goal_account: bool| {
            let mut f_acc = [0.0f64; 64];
            f_acc[0] = 1.0; // input_text
            f_acc[24] = rx;
            f_acc[25] = ry;
            f_acc[26] = 0.30;
            f_acc[27] = 0.06;
            f_acc[36] = 1.0; // cue: account

            let mut f_pwd = [0.0f64; 64];
            f_pwd[1] = 1.0; // input_password
            f_pwd[24] = rx; // identical geometry!
            f_pwd[25] = ry;
            f_pwd[26] = 0.30;
            f_pwd[27] = 0.06;
            f_pwd[37] = 1.0; // cue: password

            let mut goal = vec![0.0f64; COND_DIM_DEFAULT];
            if goal_account {
                goal[0] = 1.0;
            } else {
                goal[1] = 1.0;
            }
            TrainGroupV2 {
                group_ref: id.to_string(),
                goal_vec: goal,
                candidates: vec![
                    TrainCandidate { candidate_ref: "acc".into(), features: f_acc, allowed: goal_account },
                    TrainCandidate { candidate_ref: "pwd".into(), features: f_pwd, allowed: !goal_account },
                ],
                weight: 1.0,
                is_anchor: false,
            }
        };

        let train_groups = vec![
            make_pair("t1", 0.2, 0.3, true),
            make_pair("t2", 0.2, 0.3, false),
            make_pair("t3", 0.5, 0.4, true),
            make_pair("t4", 0.5, 0.4, false),
        ];
        let cfg = TrainConfigV2 {
            max_epochs: 300,
            target_loss: 0.02,
            lr: 0.02,
            anchor_l2: 1e-4,
            replay_ratio: 1.0,
        };
        let outcome = train_group_loss_v2_inherited(&base, &train_groups, &[], &cfg, "v2.1").unwrap();
        assert_eq!(outcome.final_accuracy, 1.0);

        // Counterfactual flip on unseen geometry (0.35, 0.62)
        let unseen_acc = make_pair("u_acc", 0.35, 0.62, true);
        let unseen_pwd = make_pair("u_pwd", 0.35, 0.62, false);
        let ev = evaluate_groups_v2(&outcome.model, &[unseen_acc.clone(), unseen_pwd.clone()]);
        assert_eq!(ev.correct_groups, 2, "goal flip counterfactual must be 100%");

        // 100x random permutation invariance on candidate order
        let mut rng = 0xabcd_ef01_2345_6789u64;
        for g in &[unseen_acc, unseen_pwd] {
            let base_scores: Vec<f64> = g
                .candidates
                .iter()
                .map(|c| forward_mlp64_v2(&outcome.model, &c.features, &g.goal_vec))
                .collect();
            let base_best = if base_scores[0] >= base_scores[1] {
                &g.candidates[0].candidate_ref
            } else {
                &g.candidates[1].candidate_ref
            };
            for _ in 0..100 {
                let mut idxs = vec![0usize, 1usize];
                if next_rand(&mut rng) > 0.0 {
                    idxs.swap(0, 1);
                }
                let mut best_ref = "";
                let mut best_s = f64::NEG_INFINITY;
                for &idx in &idxs {
                    let s = forward_mlp64_v2(&outcome.model, &g.candidates[idx].features, &g.goal_vec);
                    if s > best_s {
                        best_s = s;
                        best_ref = &g.candidates[idx].candidate_ref;
                    }
                }
                assert_eq!(best_ref, base_best, "permutation broke top-1 selection");
            }
        }
    }

    #[test]
    fn temperature_scaling_reduces_ece_and_preserves_argmax() {
        // Construct an overconfident dev set (70% accuracy, logits scaled huge -> ~99% raw conf)
        let mut score_groups = Vec::new();
        for i in 0..20 {
            if i < 14 {
                score_groups.push((vec![5.0, 0.0, -1.0], vec![true, false, false]));
            } else {
                score_groups.push((vec![4.5, 0.2, -0.5], vec![false, true, false]));
            }
        }
        let cal = fit_temperature_on_logits(&score_groups).unwrap();
        assert!(cal.argmax_preserved);
        assert!(cal.temperature > 1.0, "expected softening T > 1, got {}", cal.temperature);
        assert!(
            cal.ece_after < cal.ece_before,
            "expected ECE drop: before={} after={}",
            cal.ece_before,
            cal.ece_after
        );
        assert!(cal.nll_after < cal.nll_before);
    }

    #[test]
    fn blessing_gate_rejections_and_honest_adoption_pass() {
        let base_ok = GateEvidence {
            verif_total: 6,
            prior_verif_acc: 0.5,
            cand_verif_acc: 1.0,
            prior_verif_loss: 0.8,
            cand_verif_loss: 0.1,
            prior_verif_correct: 3,
            cand_verif_correct: 6,
            verif_recovery_improved: false,
            cost_reduced_at_equal_acc: false,
            anchor_total: 4,
            prior_anchor_acc: 1.0,
            cand_anchor_acc: 1.0,
            anchor_regressions: 0,
            calibrated: true,
            temperature: 1.4,
            ece_before: Some(0.08),
            ece_after: Some(0.06),
            prior_calibrated: true,
            dev_competitive_groups: 24,
            min_dev_groups: DEFAULT_MIN_DEV_GROUPS,
            argmax_preserved: true,
            reload_parity_ok: true,
            cas_ok: true,
        };
        // 1. Honest adoption pass (dev >= 20, ECE <= 0.15, non-degrading)
        let v_pass = evaluate_blessing_gates(&base_ok);
        assert!(v_pass.passed, "expected honest adoption pass, got {:?}", v_pass.missing_evidence);
        assert!(v_pass.missing_evidence.is_empty());

        // 2. Empty verification rejected
        let mut empty_v = base_ok.clone();
        empty_v.verif_total = 0;
        let v_empty = evaluate_blessing_gates(&empty_v);
        assert!(!v_empty.passed);
        assert!(v_empty.missing_evidence.iter().any(|m| m.contains("non_empty_competitive_verification")));

        // 3. Anchor regression rejected
        let mut anch_reg = base_ok.clone();
        anch_reg.anchor_regressions = 1;
        anch_reg.cand_anchor_acc = 0.75;
        let v_anch = evaluate_blessing_gates(&anch_reg);
        assert!(!v_anch.passed);
        assert!(v_anch.missing_evidence.iter().any(|m| m.contains("zero_anchor_regression")));

        // 4. Tied-accuracy loss-only noise promotion rejected
        let mut tied = base_ok.clone();
        tied.prior_verif_acc = 1.0;
        tied.cand_verif_acc = 1.0;
        tied.prior_verif_correct = 6;
        tied.cand_verif_correct = 6;
        tied.prior_verif_loss = 0.5;
        tied.cand_verif_loss = 0.1;
        let v_tied = evaluate_blessing_gates(&tied);
        assert!(!v_tied.passed);
        assert!(v_tied.missing_evidence.iter().any(|m| m.contains("strict_verification_gain")));

        // 5. Uncalibrated rejected
        let mut uncal = base_ok.clone();
        uncal.calibrated = false;
        uncal.ece_after = None;
        let v_uncal = evaluate_blessing_gates(&uncal);
        assert!(!v_uncal.passed);
        assert!(v_uncal.missing_evidence.iter().any(|m| m.contains("calibrated_ece_recorded")));

        // 6. Undersized dev set (< 20) rejected
        let mut small_dev = base_ok.clone();
        small_dev.dev_competitive_groups = 12;
        let v_small = evaluate_blessing_gates(&small_dev);
        assert!(!v_small.passed);
        assert!(v_small.missing_evidence.iter().any(|m| m.contains("dev_groups_insufficient")));

        // 7. ECE ceiling exceeded (> 0.15) rejected
        let mut high_ece = base_ok.clone();
        high_ece.ece_after = Some(0.22);
        let v_high = evaluate_blessing_gates(&high_ece);
        assert!(!v_high.passed);
        assert!(v_high.missing_evidence.iter().any(|m| m.contains("ece_exceeds_ceiling")));

        // 8. ECE regression beyond tolerance on prior calibrated model rejected
        let mut deg_ece = base_ok.clone();
        deg_ece.prior_calibrated = true;
        deg_ece.ece_before = Some(0.05);
        deg_ece.ece_after = Some(0.09);
        let v_deg = evaluate_blessing_gates(&deg_ece);
        assert!(!v_deg.passed);
        assert!(v_deg.missing_evidence.iter().any(|m| m.contains("ece_degraded_beyond_tolerance")));
    }
}
