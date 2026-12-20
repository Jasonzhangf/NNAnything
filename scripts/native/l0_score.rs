//! L0 pure in-process NNBIN001 scoring, ranking, threshold parsing, and hierarchical backtrack (`l0.nnbin_score`).
//!
//! Zero IO, zero subprocess calls to `dist/bin/nn-infer`, zero global mutable state.
//! Reuses `crate::nnbin::forward_mlp64`, `crate::policy::rank64`, `crate::json::parse_json`,
//! and `crate::gui_tables` (`appsdk_table_engine`).

use crate::chip_registry::assert_l0_port_size;
use crate::gui_tables::{
    self, eval_threshold_gate_with_table, HierPolicySpec, ThresholdGateRow, THRESHOLD_GATE_RULES,
};
use crate::json::{parse_json, JsonVal};
use crate::nnbin::{forward_mlp64, Model};
use crate::policy::rank64;
use std::collections::BTreeMap;

/// Cold scoring policy table reference.
#[derive(Clone, Copy, Debug)]
pub struct ScorePolicyTable<'a> {
    pub gate_rules: &'a [ThresholdGateRow],
    pub min_margin: f64,
}

impl ScorePolicyTable<'static> {
    pub const DEFAULT: Self = Self {
        gate_rules: THRESHOLD_GATE_RULES,
        min_margin: 0.0,
    };
}

/// Compact hot port for a ranked score hit (`24B <= 64B`).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ScoreHit {
    pub index: usize,
    pub score: f64,
    pub margin: f64,
}

const _: () = assert_l0_port_size::<ScoreHit>();

/// Cold policy parameters for 2-pass hierarchical Coarse -> Fine -> Backtrack scoring.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct HierScorePolicy {
    pub target_coarse_idx: usize,
    pub num_coarse_classes: usize,
    pub coarse_strict_thr: f64,
    pub coarse_relax_thr: f64,
    pub fine_strict_thr: f64,
    pub fine_backtrack_thr: f64,
    pub mutual_exclusion_margin: f64,
    pub backtrack_mutual_exclusion_margin: f64,
    pub max_backtrack_passes: u32,
    pub require_positive_backtrack: bool,
    pub joint_backtrack_min_sum: f64,
}

impl HierScorePolicy {
    pub fn from_spec(
        spec: &HierPolicySpec,
        target_coarse_idx: usize,
        coarse_strict_thr: f64,
        coarse_relax_thr: f64,
        fine_strict_thr: f64,
        fine_backtrack_thr: f64,
    ) -> Self {
        Self {
            target_coarse_idx,
            num_coarse_classes: gui_tables::COARSE_CLASSES.len(),
            coarse_strict_thr,
            coarse_relax_thr,
            fine_strict_thr,
            fine_backtrack_thr,
            mutual_exclusion_margin: spec.mutual_exclusion_margin,
            backtrack_mutual_exclusion_margin: spec.backtrack_mutual_exclusion_margin,
            max_backtrack_passes: spec.max_backtrack_passes,
            require_positive_backtrack: spec.require_positive_backtrack,
            joint_backtrack_min_sum: spec.joint_backtrack_min_sum,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum HierStatus {
    Pass1Hit,
    Pass2BacktrackRecovered,
    RejectedAbsent,
}

/// Compact hot port for a hierarchical backtrack decision (`<= 64B`).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct HierDecision {
    pub status: HierStatus,
    pub accepted: bool,
    pub pass_used: u8,
    pub index: usize,
    pub coarse_score: f64,
    pub fine_score: f64,
    pub trigger: &'static str,
}

const _: () = assert_l0_port_size::<HierDecision>();

/// Parsed representation of every threshold JSON schema under `training/weights/computer-use/`.
#[derive(Clone, Debug, PartialEq)]
pub enum ThresholdMap {
    Flat {
        thresholds: BTreeMap<String, f64>,
    },
    Hierarchical {
        coarse_strict: BTreeMap<String, f64>,
        coarse_relax: BTreeMap<String, f64>,
        fine_strict: BTreeMap<String, f64>,
        fine_backtrack: BTreeMap<String, f64>,
    },
}

impl ThresholdMap {
    pub fn get_flat(&self, key: &str) -> Option<f64> {
        match self {
            ThresholdMap::Flat { thresholds } => thresholds.get(key).copied(),
            ThresholdMap::Hierarchical { .. } => None,
        }
    }

    pub fn hier_thresholds(&self, coarse: &str, fine: &str) -> Option<(f64, f64, f64, f64)> {
        match self {
            ThresholdMap::Hierarchical {
                coarse_strict,
                coarse_relax,
                fine_strict,
                fine_backtrack,
            } => Some((
                *coarse_strict.get(coarse)?,
                *coarse_relax.get(coarse)?,
                *fine_strict.get(fine)?,
                *fine_backtrack.get(fine)?,
            )),
            ThresholdMap::Flat { .. } => None,
        }
    }
}

fn parse_f64_map(val: &JsonVal, name: &str) -> Result<BTreeMap<String, f64>, String> {
    let obj = val
        .as_obj()
        .ok_or_else(|| format!("THRESHOLD_SECTION_NOT_OBJECT: {name}"))?;
    let mut out = BTreeMap::new();
    for (k, v) in obj {
        let num = v
            .as_f64()
            .ok_or_else(|| format!("THRESHOLD_VALUE_NOT_NUMBER: {name}.{k}"))?;
        if !num.is_finite() {
            return Err(format!("THRESHOLD_VALUE_NON_FINITE: {name}.{k}"));
        }
        out.insert(k.clone(), num);
    }
    Ok(out)
}

/// Parse any flat or hierarchical threshold JSON file via `crate::json::parse_json`.
pub fn parse_thresholds_json(json_str: &str) -> Result<ThresholdMap, String> {
    let root = parse_json(json_str).map_err(|_| "THRESHOLD_JSON_PARSE_ERROR".to_string())?;
    if let Some(flat) = root.field("thresholds") {
        return Ok(ThresholdMap::Flat {
            thresholds: parse_f64_map(flat, "thresholds")?,
        });
    }
    if let (Some(cs), Some(cr), Some(fs), Some(fb)) = (
        root.field("coarseStrictThr"),
        root.field("coarseRelaxThr"),
        root.field("fineStrictThr"),
        root.field("fineBacktrackThr"),
    ) {
        return Ok(ThresholdMap::Hierarchical {
            coarse_strict: parse_f64_map(cs, "coarseStrictThr")?,
            coarse_relax: parse_f64_map(cr, "coarseRelaxThr")?,
            fine_strict: parse_f64_map(fs, "fineStrictThr")?,
            fine_backtrack: parse_f64_map(fb, "fineBacktrackThr")?,
        });
    }
    Err("THRESHOLD_JSON_UNKNOWN_SCHEMA".to_string())
}

/// Score a batch of 64-dim feature vectors strictly in-process via `crate::nnbin::forward_mlp64`.
pub fn score_batch_64(model: &Model, vectors: &[[f64; 64]]) -> Result<Vec<f64>, &'static str> {
    let mut out = Vec::with_capacity(vectors.len());
    for vec in vectors {
        let score = forward_mlp64(model, vec);
        if !score.is_finite() {
            return Err("NON_FINITE_MODEL_SCORE");
        }
        out.push(score);
    }
    Ok(out)
}

/// Rank candidates with `crate::policy::rank64` (first-wins tie break) and gate via `gui_tables::THRESHOLD_GATE_RULES`.
pub fn rank_and_gate_with_policy(
    model: &Model,
    vectors: &[[f64; 64]],
    threshold: f64,
    policy: &ScorePolicyTable<'_>,
) -> Result<Option<ScoreHit>, &'static str> {
    if !threshold.is_finite() {
        return Err("NON_FINITE_THRESHOLD");
    }
    if vectors.is_empty() {
        return Ok(None);
    }
    let mut scores = Vec::with_capacity(vectors.len());
    let best_idx = rank64(
        model,
        vectors.iter().map(Some),
        |_vec, score| scores.push(score),
    )?;
    let best_score = scores[best_idx];
    let margin = if scores.len() >= 2 {
        let mut second = f64::NEG_INFINITY;
        for (i, &s) in scores.iter().enumerate() {
            if i != best_idx && s > second {
                second = s;
            }
        }
        best_score - second
    } else {
        best_score - threshold
    };
    match eval_threshold_gate_with_table(
        policy.gate_rules,
        best_score,
        threshold,
        margin,
        policy.min_margin,
    ) {
        Ok(_) => Ok(Some(ScoreHit {
            index: best_idx,
            score: best_score,
            margin,
        })),
        Err("REJECT_BELOW_THRESHOLD") | Err("REJECT_BELOW_MARGIN") => Ok(None),
        Err(other) => Err(other),
    }
}

/// Rank candidates with `crate::policy::rank64` (first-wins tie break) and gate against `threshold`.
pub fn rank_and_gate(
    model: &Model,
    vectors: &[[f64; 64]],
    threshold: f64,
) -> Result<Option<ScoreHit>, &'static str> {
    rank_and_gate_with_policy(model, vectors, threshold, &ScorePolicyTable::DEFAULT)
}

fn gate_coarse_pool(
    coarse_scores: &[[f64; 4]],
    target_idx: usize,
    num_classes: usize,
    coarse_thr: f64,
    mutex_margin: f64,
) -> Vec<usize> {
    let mut pool = Vec::new();
    for (i, row) in coarse_scores.iter().enumerate() {
        let sc = row[target_idx];
        let mut max_other = -1e9_f64;
        let mut has_other = false;
        for (c, &v) in row.iter().enumerate().take(num_classes) {
            if c != target_idx && (!has_other || v > max_other) {
                max_other = v;
                has_other = true;
            }
        }
        if sc > coarse_thr && sc >= max_other - mutex_margin {
            pool.push(i);
        }
    }
    pool
}

fn best_fine_in_pool(pool: &[usize], fine_scores: &[f64]) -> Option<(usize, f64)> {
    let mut best_idx = None;
    let mut best_score = f64::NEG_INFINITY;
    for &i in pool {
        let s = fine_scores[i];
        if s > best_score {
            best_score = s;
            best_idx = Some(i);
        }
    }
    best_idx.map(|i| (i, best_score))
}

/// Evaluate bounded 2-pass Coarse -> Fine -> Backtrack decision matching `hier_infer.py`,
/// delegating every discrete transition to `gui_tables::eval_hier_backtrack` (`appsdk_table_engine`).
pub fn eval_hier_backtrack(
    coarse_scores: &[[f64; 4]],
    fine_scores: &[f64],
    policy: &HierScorePolicy,
) -> Result<HierDecision, &'static str> {
    if coarse_scores.len() != fine_scores.len() {
        return Err("HIER_SCORE_LEN_MISMATCH");
    }
    let num_classes = policy.num_coarse_classes.clamp(1, 4);
    if policy.target_coarse_idx >= num_classes {
        return Err("HIER_TARGET_COARSE_OUT_OF_RANGE");
    }
    if fine_scores.iter().any(|x| !x.is_finite())
        || coarse_scores
            .iter()
            .any(|row| row[..num_classes].iter().any(|x| !x.is_finite()))
    {
        return Err("NON_FINITE_MODEL_SCORE");
    }
    if coarse_scores.is_empty() {
        return Ok(HierDecision {
            status: HierStatus::RejectedAbsent,
            accepted: false,
            pass_used: 0,
            index: usize::MAX,
            coarse_score: 0.0,
            fine_score: 0.0,
            trigger: "NO_CANDIDATES",
        });
    }

    // Pass 1: strict coarse gate + mutual exclusion -> best fine
    let pool_p1 = gate_coarse_pool(
        coarse_scores,
        policy.target_coarse_idx,
        num_classes,
        policy.coarse_strict_thr,
        policy.mutual_exclusion_margin,
    );
    let trigger = if let Some((best_i1, best_f1)) = best_fine_in_pool(&pool_p1, fine_scores) {
        let best_c1 = coarse_scores[best_i1][policy.target_coarse_idx];
        if best_f1 > policy.fine_strict_thr {
            return Ok(HierDecision {
                status: HierStatus::Pass1Hit,
                accepted: true,
                pass_used: 1,
                index: best_i1,
                coarse_score: best_c1,
                fine_score: best_f1,
                trigger: "PASS1_HIT",
            });
        }
        "PASS1_FINE_REJECTED"
    } else {
        "PASS1_COARSE_EMPTY"
    };

    // Delegate backtrack transition strictly to `gui_tables::eval_hier_backtrack` (`appsdk_table_engine`).
    let p1_row = gui_tables::eval_hier_backtrack("Pass1", trigger)?;
    if policy.max_backtrack_passes >= 1 && p1_row.op.starts_with("BACKTRACK_") {
        let pool_p2 = gate_coarse_pool(
            coarse_scores,
            policy.target_coarse_idx,
            num_classes,
            policy.coarse_relax_thr,
            policy.backtrack_mutual_exclusion_margin,
        );
        if let Some((best_i2, best_f2)) = best_fine_in_pool(&pool_p2, fine_scores) {
            let best_c2 = coarse_scores[best_i2][policy.target_coarse_idx];
            let ok2 = if policy.require_positive_backtrack {
                (best_f2 > policy.fine_backtrack_thr)
                    && ((best_c2 + best_f2) >= policy.joint_backtrack_min_sum)
            } else {
                best_f2 > policy.fine_backtrack_thr
            };
            if ok2 {
                return Ok(HierDecision {
                    status: HierStatus::Pass2BacktrackRecovered,
                    accepted: true,
                    pass_used: 2,
                    index: best_i2,
                    coarse_score: best_c2,
                    fine_score: best_f2,
                    trigger,
                });
            }
            let _stop = gui_tables::eval_hier_backtrack("Pass2", trigger)?;
            return Ok(HierDecision {
                status: HierStatus::RejectedAbsent,
                accepted: false,
                pass_used: 2,
                index: best_i2,
                coarse_score: best_c2,
                fine_score: best_f2,
                trigger,
            });
        }
    }

    let _stop = gui_tables::eval_hier_backtrack("Pass2", trigger)?;
    let (raw_i, raw_f) = (0..fine_scores.len())
        .fold((0usize, f64::NEG_INFINITY), |(bi, bs), i| {
            if fine_scores[i] > bs {
                (i, fine_scores[i])
            } else {
                (bi, bs)
            }
        });
    Ok(HierDecision {
        status: HierStatus::RejectedAbsent,
        accepted: false,
        pass_used: 2,
        index: raw_i,
        coarse_score: coarse_scores[raw_i][policy.target_coarse_idx],
        fine_score: raw_f,
        trigger,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::nnbin::create_xavier_model;

    #[test]
    fn score_batch_and_rank_gate_reuse_policy_rank64() {
        let mut model = create_xavier_model(7, "test-score", "v1");
        let v = [0.0f64; 64];
        model.bout = 1.5;
        let scores = score_batch_64(&model, &[v, v]).expect("finite scores");
        assert_eq!(scores.len(), 2);
        assert!((scores[0] - scores[1]).abs() < 1e-12);

        let hit = rank_and_gate(&model, &[v, v], 1.0)
            .expect("ok")
            .expect("should hit");
        assert_eq!(hit.index, 0); // first-wins tie break
        assert!((hit.margin - 0.0).abs() < 1e-12);
        assert_eq!(rank_and_gate(&model, &[v, v], 5.0).unwrap(), None);

        model.bout = f64::NAN;
        assert_eq!(score_batch_64(&model, &[v]), Err("NON_FINITE_MODEL_SCORE"));
    }

    #[test]
    fn hier_backtrack_hits_pass1_recovers_pass2_and_rejects() {
        let pol = HierScorePolicy::from_spec(&gui_tables::HIER_POLICY_V4, 1, 0.5, -0.25, 0.5, 0.0);

        // Pass 1 hit
        let coarse = [[-1.0, 1.2, -0.5, 0.0], [0.2, 0.1, 0.0, 0.0]];
        let fine = [0.8, 0.2];
        let d = eval_hier_backtrack(&coarse, &fine, &pol).unwrap();
        assert_eq!(d.status, HierStatus::Pass1Hit);
        assert!(d.accepted);
        assert_eq!(d.index, 0);
        assert_eq!(d.pass_used, 1);

        // Pass 1 coarse empty -> Pass 2 recovers candidate 1 (c=0.3, f=0.4, sum=0.7 >= 0.5)
        let coarse2 = [[-1.0, -0.1, -0.2, 0.0], [-0.5, 0.3, -0.2, 0.0]];
        let fine2 = [0.1, 0.4];
        let d2 = eval_hier_backtrack(&coarse2, &fine2, &pol).unwrap();
        assert_eq!(d2.status, HierStatus::Pass2BacktrackRecovered);
        assert!(d2.accepted);
        assert_eq!(d2.index, 1);
        assert_eq!(d2.pass_used, 2);
        assert_eq!(d2.trigger, "PASS1_COARSE_EMPTY");

        // Joint sum below 0.5 -> rejected
        let coarse3 = [[-0.5, 0.0, -0.2, 0.0]];
        let fine3 = [0.3];
        let d3 = eval_hier_backtrack(&coarse3, &fine3, &pol).unwrap();
        assert_eq!(d3.status, HierStatus::RejectedAbsent);
        assert!(!d3.accepted);
    }

    #[test]
    fn parses_flat_and_hierarchical_threshold_schemas() {
        let flat = parse_thresholds_json(r#"{"thresholds":{"slider":-0.9}}"#).unwrap();
        assert_eq!(flat.get_flat("slider"), Some(-0.9));

        let hier = parse_thresholds_json(
            r#"{
              "coarseStrictThr":{"input_field":1.25,"button":0.5,"list_item":0.5},
              "coarseRelaxThr":{"input_field":0.5,"button":-0.25,"list_item":-0.25},
              "fineStrictThr":{"search_box":0.5},
              "fineBacktrackThr":{"search_box":0.0}
            }"#,
        )
        .unwrap();
        assert_eq!(
            hier.hier_thresholds("input_field", "search_box"),
            Some((1.25, 0.5, 0.5, 0.0))
        );
        assert!(parse_thresholds_json(r#"{"unknown":1}"#).is_err());
    }

    #[test]
    fn parses_all_real_threshold_files_and_matches_nn_infer_parity() {
        let weights_root = std::env::var("NN_CU_WEIGHTS_ROOT")
            .unwrap_or_else(|_| "/Volumes/extension/code/NNAnything/training/weights/computer-use".to_string());
        let nn_infer_bin = std::env::var("NN_INFER_BIN")
            .unwrap_or_else(|_| "/Volumes/extension/code/NNAnything/dist/bin/nn-infer".to_string());
        let wroot = std::path::Path::new(&weights_root);
        let bin = std::path::Path::new(&nn_infer_bin);
        if !wroot.exists() || !bin.exists() {
            return;
        }

        let threshold_files = [
            "track1_flat/mac-base-v2-thresholds.json",
            "track1_flat/mac-base-v3-thresholds.json",
            "track2_hierarchical/v1/mac-hier-v1-thresholds.json",
            "track2_hierarchical/v2/mac-hier-v2-thresholds.json",
            "track2_hierarchical/v3/mac-hier-v3-thresholds.json",
            "track2_hierarchical/v4/mac-hier-v4-thresholds.json",
            "track2_hierarchical/v5/mac-hier-v5-thresholds.json",
            "track4_item2/mac-ext-widgets-v1-thresholds.json",
            "track4_item2/mac-ext-widgets-v2-thresholds.json",
            "track4_item2/mac-widget-state-v1-thresholds.json",
            "track4_item2/mac-widget-state-v2-thresholds.json",
            "track6_sliders/mac-slider-v1-thresholds.json",
            "track7_relay/mac-copy-icon-v1-thresholds.json",
        ];
        for rel in threshold_files {
            let p = wroot.join(rel);
            let txt = std::fs::read_to_string(&p)
                .unwrap_or_else(|e| panic!("failed to read {}: {e}", p.display()));
            parse_thresholds_json(&txt)
                .unwrap_or_else(|e| panic!("failed to parse {}: {e}", p.display()));
        }

        let models = [
            "track2_hierarchical/v1/mac-coarse-v1.nnbin",
            "track2_hierarchical/v1/mac-fine-input-v1.nnbin",
            "track2_hierarchical/v1/mac-fine-button-v1.nnbin",
            "track2_hierarchical/v2/mac-coarse-v2.nnbin",
            "track2_hierarchical/v2/mac-fine-input-v2.nnbin",
            "track2_hierarchical/v2/mac-fine-button-v2.nnbin",
            "track2_hierarchical/v3/mac-coarse-v3.nnbin",
            "track2_hierarchical/v3/mac-fine-input-v3.nnbin",
            "track2_hierarchical/v3/mac-fine-button-v3.nnbin",
            "track2_hierarchical/v4/mac-coarse-v4.nnbin",
            "track2_hierarchical/v4/mac-fine-input-v4.nnbin",
            "track2_hierarchical/v4/mac-fine-button-v4.nnbin",
            "track2_hierarchical/v5/mac-coarse-v5.nnbin",
            "track2_hierarchical/v5/mac-fine-input-v5.nnbin",
            "track2_hierarchical/v5/mac-fine-button-v5.nnbin",
            "track4_item2/mac-ext-widgets-v2.nnbin",
            "track4_item2/mac-widget-state-v2.nnbin",
            "track6_sliders/mac-slider-v1.nnbin",
            "track7_relay/mac-copy-icon-v1.nnbin",
        ];

        // Deterministic synthetic batch covering sparse/negative/fractional slots
        let batch: Vec<[f64; 64]> = (0..12)
            .map(|r| {
                let mut v = [0.0f64; 64];
                v[r % 8] = 1.0;
                for c in 8..64 {
                    v[c] = (((r * 64 + c) as f64) * 0.173).sin() * 0.85;
                }
                v
            })
            .collect();
        let req_json = format!(
            "{{\"inputs\":[{}]}}\n",
            batch
                .iter()
                .map(|row| format!(
                    "[{}]",
                    row.iter()
                        .map(|x| format!("{x:.17}"))
                        .collect::<Vec<_>>()
                        .join(",")
                ))
                .collect::<Vec<_>>()
                .join(",")
        );

        let mut max_abs_err = 0.0f64;
        for rel in models {
            let p = wroot.join(rel);
            let bytes = std::fs::read(&p)
                .unwrap_or_else(|e| panic!("failed to read {}: {e}", p.display()));
            let model = crate::nnbin::parse_nnbin_bytes(&bytes)
                .unwrap_or_else(|e| panic!("failed to decode {}: {e}", p.display()));
            let inproc = score_batch_64(&model, &batch).expect("in-process score");

            let mut child = std::process::Command::new(bin)
                .arg("--model")
                .arg(&p)
                .stdin(std::process::Stdio::piped())
                .stdout(std::process::Stdio::piped())
                .spawn()
                .expect("spawn nn-infer");
            {
                use std::io::Write;
                child
                    .stdin
                    .as_mut()
                    .unwrap()
                    .write_all(req_json.as_bytes())
                    .expect("write stdin");
            }
            let output = child.wait_with_output().expect("wait nn-infer");
            assert!(output.status.success(), "nn-infer failed on {rel}");
            let out_str = String::from_utf8(output.stdout).expect("utf8 stdout");
            let parsed = parse_json(&out_str).expect("parse nn-infer json");
            let ref_scores = parsed
                .field("scores")
                .and_then(JsonVal::as_arr)
                .expect("scores array");
            assert_eq!(ref_scores.len(), inproc.len(), "score count mismatch on {rel}");
            for (i, (a, b)) in inproc.iter().zip(ref_scores.iter()).enumerate() {
                let bv = b.as_f64().expect("numeric score");
                let err = (a - bv).abs();
                if err > max_abs_err {
                    max_abs_err = err;
                }
                assert!(
                    err < 1e-6,
                    "parity mismatch on {rel}[{i}]: inproc={a} nn_infer={bv} err={err}"
                );
            }
        }
        eprintln!("PARITY_OK models={} samples={} max_abs_err={max_abs_err:.3e}", models.len(), batch.len());
    }
}
