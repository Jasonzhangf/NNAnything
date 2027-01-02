//! Daemon `NNBIN v2` FiLM calibration, metadata, and 5-gate blessing adapter.
//!
//! Reuses `crate::nnbin` and `crate::film` from `origin/main` as the single canonical
//! tensor format and FiLM forward/backward/calibration engine.

use crate::film::{
    self, CalibrationItem, FilmGroup, FilmTrainConfig,
};
pub use crate::nnbin::{
    EvalStats, TrainCandidate, FORMAT_VERSION as FORMAT_VERSION_V1, FORMAT_VERSION_V2, HEADER_BYTES,
    HEADER_BYTES_V2, HIDDEN_DIM, INPUT_DIM, MAGIC, SINGLE_TABLE_ENCODER_VERSION, TOTAL_FLOATS,
};
use crate::nnbin::{
    self, forward_mlp64 as base_forward_mlp64, log_sum_exp, Model as BaseModel,
    ParentDigest, FILM_FLAG_L1, FILM_FLAG_L2,
};
use crate::sha256::sha256_hex;
use serde::{Deserialize, Serialize};
use std::fs;
use std::io::Write;
use std::path::Path;

pub const COND_DIM_DEFAULT: usize = nnbin::COND_DIM;
pub const FILM_FLAGS_ALL: u32 = FILM_FLAG_L1 | FILM_FLAG_L2;
pub const DEFAULT_MIN_DEV_GROUPS: usize = 20;
pub const MAX_CALIBRATED_ECE: f64 = 0.15;
pub const MAX_ECE_REGRESSION_TOL: f64 = 0.015;

#[derive(Clone, Debug)]
pub struct Model {
    pub inner: BaseModel,
    pub calibrated: bool,
    pub temperature: f64,
    pub ece: Option<f64>,
    pub supported_goals: Vec<String>,
}

impl Model {
    pub fn model_id(&self) -> &str { &self.inner.model_id }
    pub fn version(&self) -> &str { &self.inner.version }
    pub fn format_version(&self) -> u32 { self.inner.format_version }
    pub fn cond_dim(&self) -> usize { self.inner.cond_dim }
    pub fn adoption(&self) -> &str { &self.inner.adoption }
    pub fn digest(&self) -> &str { &self.inner.digest }
    pub fn set_adoption(&mut self, adoption: String) { self.inner.adoption = adoption; }
    pub fn set_digest(&mut self, digest: String) { self.inner.digest = digest; }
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
pub struct TrainOutcomeV2 {
    pub model: Model,
    pub epochs_run: usize,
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

// @ontology:external-dto
#[derive(Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct ExtendedMeta {
    #[serde(default)]
    calibrated: bool,
    #[serde(default = "default_temperature")]
    temperature: f64,
    #[serde(default)]
    ece: Option<f64>,
    #[serde(default)]
    supported_goals: Vec<String>,
}

fn default_temperature() -> f64 {
    1.0
}

pub fn goal_vec_signature(goal_vec: &[f64]) -> String {
    let mut bytes = Vec::with_capacity(goal_vec.len() * 8);
    for &v in goal_vec {
        let norm = if v == 0.0 { 0.0 } else { (v * 1e6).round() / 1e6 };
        bytes.extend_from_slice(&norm.to_le_bytes());
    }
    sha256_hex(&bytes)[..24].to_string()
}

pub fn normalize_supported_goals(goals: &mut Vec<String>) {
    goals.sort();
    goals.dedup();
}

pub fn is_goal_supported(model: &Model, goal_vec: &[f64]) -> bool {
    if model.supported_goals.is_empty() {
        return false;
    }
    let sig = goal_vec_signature(goal_vec);
    model.supported_goals.iter().any(|s| s == &sig)
}

pub fn is_competitive_v2(g: &TrainGroupV2) -> bool {
    let pool = g.candidates.len();
    let gold = g.candidates.iter().filter(|c| c.allowed).count();
    pool > 1 && gold > 0 && gold < pool && g.weight > 0.0
}

pub fn forward_mlp64(model: &Model, x: &[f64; 64]) -> f64 {
    base_forward_mlp64(&model.inner, x)
}

pub fn forward_mlp64_v2(model: &Model, x: &[f64; 64], g: &[f64]) -> f64 {
    film::forward_raw(&model.inner, x, g).unwrap_or(f64::NAN)
}

pub fn softmax_temp(logits: &[f64], temperature: f64) -> Vec<f64> {
    if logits.is_empty() {
        return Vec::new();
    }
    let t = if temperature.is_finite() && temperature > 0.0 {
        temperature
    } else {
        1.0
    };
    let scaled: Vec<f64> = logits.iter().map(|&v| v / t).collect();
    let lse = log_sum_exp(&scaled);
    scaled.into_iter().map(|s| (s - lse).exp()).collect()
}

pub fn evaluate_groups_v2(model: &Model, groups: &[TrainGroupV2]) -> EvalStats {
    let mut total_weight = 0.0;
    let mut weighted_loss = 0.0;
    let mut correct_groups = 0usize;
    let mut total_groups = 0usize;
    for g in groups.iter().filter(|g| is_competitive_v2(g)) {
        let mut logits = Vec::with_capacity(g.candidates.len());
        let mut gold_logits = Vec::new();
        for c in &g.candidates {
            let s = if model.inner.format_version == FORMAT_VERSION_V2 {
                forward_mlp64_v2(model, &c.features, &g.goal_vec)
            } else {
                forward_mlp64(model, &c.features)
            };
            logits.push(s);
            if c.allowed {
                gold_logits.push(s);
            }
        }
        let loss = log_sum_exp(&logits) - log_sum_exp(&gold_logits);
        if loss.is_finite() {
            weighted_loss += g.weight * loss;
            total_weight += g.weight;
        }
        let best_idx = logits
            .iter()
            .enumerate()
            .fold((0usize, f64::NEG_INFINITY), |acc, (i, &v)| {
                if v > acc.1 { (i, v) } else { acc }
            })
            .0;
        if g.candidates.get(best_idx).is_some_and(|c| c.allowed) {
            correct_groups += 1;
        }
        total_groups += 1;
    }
    EvalStats {
        loss: if total_weight > 0.0 {
            weighted_loss / total_weight
        } else {
            0.0
        },
        accuracy: if total_groups > 0 {
            correct_groups as f64 / total_groups as f64
        } else {
            0.0
        },
        correct_groups,
        total_groups,
    }
}

pub fn decode_nnbin(buf: &[u8]) -> Result<(Model, &str), String> {
    let (inner, meta_str) = nnbin::decode_nnbin(buf)?;
    let ext: ExtendedMeta = serde_json::from_str(meta_str).unwrap_or_default();
    let mut supported_goals = ext.supported_goals;
    normalize_supported_goals(&mut supported_goals);
    let temp = if ext.temperature.is_finite() && ext.temperature > 0.0 {
        ext.temperature
    } else {
        1.0
    };
    let ece = ext.ece.filter(|e| e.is_finite() && *e >= 0.0);
    Ok((
        Model {
            inner,
            calibrated: ext.calibrated && ece.is_some(),
            temperature: temp,
            ece,
            supported_goals,
        },
        meta_str,
    ))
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
    let m = &model.inner;
    let status = if model.calibrated { "calibrated" } else { "uncalibrated" };
    let parent_json = match &m.parent_digest {
        ParentDigest::Digest(h) => serde_json::to_string(h).unwrap_or_else(|_| "null".into()),
        ParentDigest::Null | ParentDigest::Missing => "null".to_string(),
    };
    let mut sg = model.supported_goals.clone();
    normalize_supported_goals(&mut sg);
    let meta = serde_json::json!({
        "modelId": m.model_id,
        "version": m.version,
        "encoderVersion": m.encoder_version,
        "status": status,
        "adoption": m.adoption,
        "calibrated": model.calibrated,
        "temperature": model.temperature,
        "ece": model.ece,
        "parentDigest": serde_json::from_str::<serde_json::Value>(&parent_json).unwrap_or(serde_json::Value::Null),
        "supportedGoals": sg,
    });
    let meta_bytes = meta.to_string().into_bytes();
    let floats = nnbin::v2_payload_floats(m.cond_dim, m.film_flags);
    let mut out = Vec::with_capacity(HEADER_BYTES_V2 + meta_bytes.len() + floats * 8);
    out.extend_from_slice(MAGIC);
    out.extend_from_slice(&FORMAT_VERSION_V2.to_le_bytes());
    out.extend_from_slice(&(INPUT_DIM as u32).to_le_bytes());
    out.extend_from_slice(&(HIDDEN_DIM as u32).to_le_bytes());
    out.extend_from_slice(&1u32.to_le_bytes());
    out.extend_from_slice(&(meta_bytes.len() as u32).to_le_bytes());
    out.extend_from_slice(&(m.cond_dim as u32).to_le_bytes());
    out.extend_from_slice(&m.head_kind.to_le_bytes());
    out.extend_from_slice(&m.film_flags.to_le_bytes());
    out.extend_from_slice(&meta_bytes);

    let push_slice = |buf: &mut Vec<u8>, s: &[f64]| -> Result<(), String> {
        for &v in s {
            if !v.is_finite() {
                return Err("non-finite weight encountered during NNBIN v2 serialization".into());
            }
            buf.extend_from_slice(&v.to_le_bytes());
        }
        Ok(())
    };
    push_slice(&mut out, &m.w1)?;
    push_slice(&mut out, &m.b1)?;
    push_slice(&mut out, &m.w2)?;
    push_slice(&mut out, &m.b2)?;
    push_slice(&mut out, &m.wout)?;
    push_slice(&mut out, &[m.bout])?;
    if m.film_flags & FILM_FLAG_L1 != 0 {
        push_slice(&mut out, &m.wg1)?;
        push_slice(&mut out, &m.bg1)?;
        push_slice(&mut out, &m.wb1)?;
        push_slice(&mut out, &m.bb1)?;
    }
    if m.film_flags & FILM_FLAG_L2 != 0 {
        push_slice(&mut out, &m.wg2)?;
        push_slice(&mut out, &m.bg2)?;
        push_slice(&mut out, &m.wb2)?;
        push_slice(&mut out, &m.bb2)?;
    }
    Ok(out)
}

pub fn save_nnbin_atomic(path: &Path, model: &Model) -> Result<Model, String> {
    let bytes = serialize_nnbin(model)?;
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("create dir {}: {e}", parent.display()))?;
        }
    }
    let tmp = path.with_extension(format!("nnbin.tmp-{}", std::process::id()));
    let mut f = fs::File::create(&tmp).map_err(|e| format!("create tmp: {e}"))?;
    f.write_all(&bytes).map_err(|e| format!("write tmp: {e}"))?;
    f.sync_all().map_err(|e| format!("fsync tmp: {e}"))?;
    drop(f);
    fs::rename(&tmp, path).map_err(|e| {
        match fs::remove_file(&tmp) {
            Ok(()) => format!("rename tmp: {e}"),
            Err(rm_err) => format!("rename tmp: {e} (cleanup failed: {rm_err})"),
        }
    })?;
    let (decoded, _) = decode_nnbin(&bytes)?;
    Ok(decoded)
}

pub fn create_xavier_model_v2(
    seed: u32,
    model_id: &str,
    version: &str,
    cond_dim: usize,
    head_kind: u32,
) -> Result<Model, String> {
    let v1 = nnbin::create_xavier_model(seed, model_id, version);
    let mut inner = nnbin::migrate_v1_to_v2(&v1);
    if cond_dim != inner.cond_dim {
        let rows = cond_dim * HIDDEN_DIM;
        inner.cond_dim = cond_dim;
        inner.wg1 = vec![0.0; rows];
        inner.wb1 = vec![0.0; rows];
        inner.wg2 = vec![0.0; rows];
        inner.wb2 = vec![0.0; rows];
    }
    inner.head_kind = head_kind;
    let mut out = Model {
        inner,
        calibrated: false,
        temperature: 1.0,
        ece: None,
        supported_goals: Vec::new(),
    };
    let bytes = serialize_nnbin(&out)?;
    out.inner.digest = sha256_hex(&bytes);
    Ok(out)
}

pub fn migrate_v1_to_v2(
    model: &Model,
    cond_dim: usize,
    head_kind: u32,
    version: &str,
) -> Result<Model, String> {
    let mut inner = nnbin::migrate_v1_to_v2(&model.inner);
    if cond_dim != inner.cond_dim {
        let rows = cond_dim * HIDDEN_DIM;
        inner.cond_dim = cond_dim;
        inner.wg1 = vec![0.0; rows];
        inner.wb1 = vec![0.0; rows];
        inner.wg2 = vec![0.0; rows];
        inner.wb2 = vec![0.0; rows];
    }
    inner.head_kind = head_kind;
    inner.version = version.to_string();
    Ok(Model {
        inner,
        calibrated: false,
        temperature: 1.0,
        ece: None,
        supported_goals: model.supported_goals.clone(),
    })
}

fn to_film_group(g: &TrainGroupV2) -> FilmGroup {
    FilmGroup {
        group_ref: g.group_ref.clone(),
        goal: g.goal_vec.clone(),
        candidates: g.candidates.clone(),
        weight: g.weight,
    }
}

pub fn train_group_loss_v2_inherited(
    base: &Model,
    train_new: &[TrainGroupV2],
    replay_anchors: &[TrainGroupV2],
    cfg: &TrainConfigV2,
    next_version: &str,
) -> Result<TrainOutcomeV2, String> {
    let new_film: Vec<FilmGroup> = train_new.iter().filter(|g| is_competitive_v2(g)).map(to_film_group).collect();
    if new_film.is_empty() {
        return Err("no competitive training groups available".into());
    }
    let replay_film: Vec<FilmGroup> = replay_anchors.iter().filter(|g| is_competitive_v2(g)).map(to_film_group).collect();
    let anchor = film::map_anchor(&base.inner, cfg.anchor_l2);
    let mixed = if replay_film.is_empty() || cfg.replay_ratio <= 0.0 {
        new_film
    } else {
        let old_ratio = (cfg.replay_ratio / (1.0 + cfg.replay_ratio)).clamp(0.0, 0.99);
        film::replay_mix(&new_film, &replay_film, old_ratio)?
    };
    let film_cfg = FilmTrainConfig {
        epochs: cfg.max_epochs,
        lr: cfg.lr,
        anchor: Some(anchor),
        stop_loss: cfg.target_loss,
    };
    let outcome = film::train_film(&base.inner, &mixed, &film_cfg)?;
    let mut next_inner = outcome.model;
    next_inner.version = next_version.to_string();
    next_inner.parent_digest = ParentDigest::Digest(base.inner.digest.clone());
    next_inner.adoption = "not_applied".to_string();
    Ok(TrainOutcomeV2 {
        model: Model {
            inner: next_inner,
            calibrated: false,
            temperature: 1.0,
            ece: None,
            supported_goals: base.supported_goals.clone(),
        },
        epochs_run: outcome.epochs_run,
    })
}

pub fn compute_ece_10bin(score_groups: &[(Vec<f64>, Vec<bool>)], temperature: f64) -> f64 {
    let mut bin_count = [0usize; 10];
    let mut bin_conf = [0.0f64; 10];
    let mut bin_acc = [0.0f64; 10];
    let mut total = 0usize;
    for (logits, labels) in score_groups {
        if logits.len() < 2 || logits.len() != labels.len() {
            continue;
        }
        let probs = softmax_temp(logits, temperature);
        let (best_idx, best_p) = probs
            .iter()
            .enumerate()
            .fold((0usize, f64::NEG_INFINITY), |acc, (i, &p)| {
                if p > acc.1 { (i, p) } else { acc }
            });
        let correct = if labels[best_idx] { 1.0 } else { 0.0 };
        let b = ((best_p.clamp(0.0, 1.0) * 10.0).floor() as usize).min(9);
        bin_count[b] += 1;
        bin_conf[b] += best_p;
        bin_acc[b] += correct;
        total += 1;
    }
    if total == 0 {
        return 0.0;
    }
    let mut ece = 0.0;
    for b in 0..10 {
        if bin_count[b] > 0 {
            let n = bin_count[b] as f64;
            ece += (n / total as f64) * ((bin_acc[b] / n) - (bin_conf[b] / n)).abs();
        }
    }
    ece
}

pub fn fit_temperature_scaling(model: &Model, dev_groups: &[TrainGroupV2]) -> Result<CalibResult, String> {
    let mut items = Vec::new();
    let mut score_groups = Vec::new();
    for g in dev_groups.iter().filter(|g| is_competitive_v2(g)) {
        let mut logits = Vec::with_capacity(g.candidates.len());
        let mut labels = Vec::with_capacity(g.candidates.len());
        for c in &g.candidates {
            let s = forward_mlp64_v2(model, &c.features, &g.goal_vec);
            if !s.is_finite() {
                return Err("non-finite logit during calibration".into());
            }
            logits.push(s);
            labels.push(c.allowed);
        }
        if logits.len() == 2 {
            let gold_idx = if labels[0] { 0 } else { 1 };
            items.push(CalibrationItem {
                logits: [logits[0], logits[1]],
                label: gold_idx,
            });
        } else {
            let gold_logits: Vec<f64> = logits
                .iter()
                .zip(labels.iter())
                .filter(|(_, &ok)| ok)
                .map(|(&l, _)| l)
                .collect();
            let neg_logits: Vec<f64> = logits
                .iter()
                .zip(labels.iter())
                .filter(|(_, &ok)| !ok)
                .map(|(&l, _)| l)
                .collect();
            if !gold_logits.is_empty() && !neg_logits.is_empty() {
                items.push(CalibrationItem {
                    logits: [log_sum_exp(&gold_logits), log_sum_exp(&neg_logits)],
                    label: 0,
                });
            }
        }
        score_groups.push((logits, labels));
    }
    if items.is_empty() {
        return Err("no competitive dev groups for temperature calibration".into());
    }
    let res = film::fit_temperature(&items)?;
    let ece_before = compute_ece_10bin(&score_groups, 1.0);
    let ece_after = compute_ece_10bin(&score_groups, res.temperature);
    Ok(CalibResult {
        temperature: res.temperature,
        nll_before: res.nll_before,
        nll_after: res.nll_after,
        ece_before,
        ece_after,
        argmax_preserved: res.temperature > 0.0 && res.temperature.is_finite(),
        group_count: items.len(),
    })
}

pub fn evaluate_blessing_gates(ev: &GateEvidence) -> GateVerdict {
    let anchor_ok = if ev.anchor_total == 0 {
        true
    } else {
        ev.anchor_regressions == 0 && ev.cand_anchor_acc + 1e-12 >= ev.prior_anchor_acc
    };
    let verif_gain_ok = ev.cand_verif_correct > ev.prior_verif_correct
        || ev.verif_recovery_improved
        || ev.cost_reduced_at_equal_acc;

    let mut calib_reasons = Vec::new();
    if !ev.calibrated {
        calib_reasons.push("calibrated=false".to_string());
    }
    if !ev.temperature.is_finite() || ev.temperature <= 0.0 {
        calib_reasons.push(format!("invalid_temperature={}", ev.temperature));
    }
    if ev.dev_competitive_groups < ev.min_dev_groups {
        calib_reasons.push(format!(
            "insufficient_dev_groups: {} < {}",
            ev.dev_competitive_groups, ev.min_dev_groups
        ));
    }
    if !ev.argmax_preserved {
        calib_reasons.push("argmax_not_preserved".to_string());
    }
    match ev.ece_after {
        Some(ea) if ea.is_finite() && ea >= 0.0 => {
            if ea > MAX_CALIBRATED_ECE {
                calib_reasons.push(format!("ece_exceeds_max: {ea:.6} > {MAX_CALIBRATED_ECE:.6}"));
            }
            if ev.prior_calibrated {
                match ev.ece_before {
                    Some(eb) if eb.is_finite() => {
                        if ea > eb + MAX_ECE_REGRESSION_TOL {
                            calib_reasons.push(format!(
                                "ece_degraded_beyond_tolerance: {ea:.6} > {eb:.6} + {MAX_ECE_REGRESSION_TOL:.6}"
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
                    "no_strict_verif_gain: acc prior={:.4} cand={:.4} loss prior={:.6} cand={:.6}",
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
