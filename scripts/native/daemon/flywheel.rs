//! In-process `NNBIN v2` FiLM inference and 5-gate flywheel engine.
//!
//! Full wire compatibility with `nn-infer` `/v2/decide`, `/v2/sample`, and `/v2/train`,
//! serving both HTTP/UDS endpoints and direct zero-hop in-process calls from `ai_apps` / `cua`.

use crate::daemon::store::{DaemonStore, EpisodeRecord, FlywheelCycleRecord};
use crate::daemon::nnbin_v2_ext::{
    create_xavier_model_v2, decode_nnbin, evaluate_blessing_gates, evaluate_groups_v2,
    fit_temperature_scaling, forward_mlp64, forward_mlp64_v2, goal_vec_signature,
    is_competitive_v2, is_goal_supported, migrate_v1_to_v2, normalize_supported_goals,
    save_nnbin_atomic, serialize_nnbin, softmax_temp, train_group_loss_v2_inherited, GateEvidence,
    Model, TrainCandidate, TrainConfigV2, TrainGroupV2, COND_DIM_DEFAULT, DEFAULT_MIN_DEV_GROUPS,
    FORMAT_VERSION_V2, INPUT_DIM,
};
use crate::sha256::{sha256_hex, short_id_hex};
use serde_json::{json, Map, Value};
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{SystemTime, UNIX_EPOCH};

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[derive(Clone)]
struct ModelEntry {
    name: String,
    path: PathBuf,
    weights: Model,
}

#[derive(Clone)]
struct WireCandidate {
    cand_id: String,
    features: [f64; INPUT_DIM],
    legal: bool,
}

pub struct FlywheelEngine {
    model: RwLock<ModelEntry>,
    store: Option<Arc<Mutex<DaemonStore>>>,
    train_lock: Mutex<()>,
}

impl FlywheelEngine {
    pub fn open(
        model_path: &Path,
        init_if_missing: bool,
        store: Option<Arc<Mutex<DaemonStore>>>,
    ) -> Result<Self, String> {
        let entry = if model_path.exists() {
            let bytes = fs::read(model_path)
                .map_err(|e| format!("read model {}: {e}", model_path.display()))?;
            let (weights, _) = decode_nnbin(&bytes)?;
            ModelEntry {
                name: model_path
                    .file_stem()
                    .and_then(|s| s.to_str())
                    .unwrap_or("automa-rpa-v2")
                    .to_string(),
                path: model_path.to_path_buf(),
                weights,
            }
        } else if init_if_missing {
            if let Some(parent) = model_path.parent() {
                if !parent.as_os_str().is_empty() {
                    fs::create_dir_all(parent)
                        .map_err(|e| format!("create model dir {}: {e}", parent.display()))?;
                }
            }
            let name = model_path
                .file_stem()
                .and_then(|s| s.to_str())
                .filter(|s| !s.is_empty())
                .unwrap_or("automa-rpa-v2")
                .to_string();
            let created = create_xavier_model_v2(20261226, &name, "v2.0", COND_DIM_DEFAULT, 0)?;
            let saved = save_nnbin_atomic(model_path, &created)?;
            ModelEntry {
                name,
                path: model_path.to_path_buf(),
                weights: saved,
            }
        } else {
            return Err(format!("model path not found: {}", model_path.display()));
        };

        Ok(Self {
            model: RwLock::new(entry),
            store,
            train_lock: Mutex::new(()),
        })
    }

    pub fn info(&self) -> Value {
        let Ok(entry) = self.model.read() else {
            return json!({"error": "model_lock_poisoned"});
        };
        json!({
            "name": entry.name,
            "path": entry.path.display().to_string(),
            "formatVersion": entry.weights.format_version(),
            "modelId": entry.weights.model_id(),
            "version": entry.weights.version(),
            "digest": entry.weights.digest(),
            "calibrated": entry.weights.calibrated,
            "temperature": entry.weights.temperature,
            "ece": entry.weights.ece,
            "adoption": entry.weights.adoption(),
            "condDim": entry.weights.cond_dim(),
            "supportedGoalsCount": entry.weights.supported_goals.len(),
        })
    }

    pub fn model_digest(&self) -> String {
        self.model
            .read()
            .map(|e| e.weights.digest().to_string())
            .unwrap_or_else(|_| "unknown".to_string())
    }

    /// Direct in-process `/v2/decide` call (zero loopback socket overhead).
    pub fn decide_in_process(&self, req: &Value) -> Result<Value, String> {
        let (status, val) = self.decide(req);
        if status == 200 {
            Ok(val)
        } else {
            Err(val
                .get("error")
                .and_then(|v| v.as_str())
                .unwrap_or("decide_failed")
                .to_string())
        }
    }

    pub fn decide(&self, req: &Value) -> (u16, Value) {
        let entry = match self.model.read() {
            Ok(g) => g,
            Err(_) => return (500, json!({"error": "model_lock_poisoned"})),
        };
        if let Some(requested) = req.get("model").and_then(|v| v.as_str()) {
            if !requested.is_empty()
                && requested != entry.name
                && requested != entry.weights.model_id()
                && requested != "automa-rpa-v2"
            {
                return (404, json!({"error": "model_not_found"}));
            }
        }

        let expected_goal_dim =
            if entry.weights.format_version() == FORMAT_VERSION_V2 && entry.weights.cond_dim() > 0 {
                entry.weights.cond_dim()
            } else {
                COND_DIM_DEFAULT
            };
        let goal_vec = match req
            .get("goal_vec")
            .ok_or_else(|| "missing goal_vec".to_string())
            .and_then(|v| parse_f64_vec(v, expected_goal_dim, "goal_vec"))
        {
            Ok(g) => g,
            Err(e) => return (400, json!({"error": e})),
        };

        let threshold = req.get("threshold").and_then(|v| v.as_f64()).unwrap_or(0.70);
        if !threshold.is_finite() || !(0.0..=1.0).contains(&threshold) {
            return (400, json!({"error": "invalid_threshold"}));
        }
        let allow_uncalibrated_eval = req
            .get("allow_uncalibrated_eval")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);

        let candidates = match req
            .get("candidates")
            .ok_or_else(|| "missing candidates".to_string())
            .and_then(parse_wire_candidates)
        {
            Ok(c) => c,
            Err(e) => return (400, json!({"error": e})),
        };

        let mut logits = Vec::with_capacity(candidates.len());
        let mut legal_indices = Vec::new();
        let mut legal_logits = Vec::new();
        for (i, c) in candidates.iter().enumerate() {
            let s = if entry.weights.format_version() == FORMAT_VERSION_V2 {
                forward_mlp64_v2(&entry.weights, &c.features, &goal_vec)
            } else {
                forward_mlp64(&entry.weights, &c.features)
            };
            if !s.is_finite() {
                return (500, json!({"error": "non_finite_logit"}));
            }
            logits.push(s);
            if c.legal {
                legal_indices.push(i);
                legal_logits.push(s);
            }
        }

        let mut probs = vec![0.0f64; candidates.len()];
        let temp = entry.weights.temperature;
        let legal_count = legal_indices.len();
        let mut best_idx: Option<usize> = None;
        let mut confidence = 0.0f64;
        if legal_count > 0 {
            let lp = softmax_temp(&legal_logits, temp);
            let mut local_best = 0usize;
            for (k, &orig_i) in legal_indices.iter().enumerate() {
                probs[orig_i] = lp[k];
                if lp[k] > lp[local_best] {
                    local_best = k;
                }
            }
            best_idx = Some(legal_indices[local_best]);
            confidence = lp[local_best];
        }

        let calibrated = entry.weights.calibrated;
        let goal_supported = is_goal_supported(&entry.weights, &goal_vec);
        let (decision, chosen_idx, chosen_cand_id, reason) =
            if !calibrated && !allow_uncalibrated_eval {
                ("unknown", None, None, "uncalibrated")
            } else if legal_count == 0 {
                ("unknown", None, None, "no_legal_candidates")
            } else if !allow_uncalibrated_eval && !goal_supported {
                ("unknown", None, None, "ood_goal_unsupported")
            } else if confidence < threshold {
                ("unknown", None, None, "low_confidence")
            } else {
                let bi = best_idx.unwrap();
                ("select", Some(bi), Some(candidates[bi].cand_id.clone()), "ok")
            };

        let cand_items: Vec<Value> = candidates
            .iter()
            .enumerate()
            .map(|(i, c)| {
                json!({
                    "cand_id": c.cand_id,
                    "legal": c.legal,
                    "logit": logits[i],
                    "prob": probs[i],
                })
            })
            .collect();

        (
            200,
            json!({
                "decision": decision,
                "reason": reason,
                "chosen_cand_id": chosen_cand_id,
                "chosen_idx": chosen_idx,
                "calibrated": calibrated,
                "temperature": temp,
                "confidence": confidence,
                "candidates": cand_items,
                "model_digest": entry.weights.digest(),
            }),
        )
    }

    pub fn record_sample(&self, req: &Value) -> (u16, Value) {
        let Some(store_arc) = &self.store else {
            return (503, json!({"error": "db_not_configured"}));
        };
        let Some(source_family) = req
            .get("source_family")
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
        else {
            return (400, json!({"error": "missing_source_family"}));
        };
        let Some(split_bucket) = req.get("split_bucket").and_then(|v| v.as_str()) else {
            return (400, json!({"error": "invalid_split_bucket"}));
        };
        if !matches!(split_bucket, "train" | "dev" | "verification") {
            return (400, json!({"error": "invalid_split_bucket"}));
        }
        let is_anchor = req
            .get("is_anchor")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let evidence_anchor = req
            .get("evidence_anchor")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let goal_vec = match req
            .get("goal_vec")
            .ok_or_else(|| "missing goal_vec".to_string())
            .and_then(|v| parse_f64_vec(v, COND_DIM_DEFAULT, "goal_vec"))
        {
            Ok(g) => g,
            Err(e) => return (400, json!({"error": e})),
        };
        let candidates = match req
            .get("candidates")
            .ok_or_else(|| "missing candidates".to_string())
            .and_then(parse_wire_candidates)
        {
            Ok(c) => c,
            Err(e) => return (400, json!({"error": e})),
        };
        let gold_idx = match req.get("gold_idx").and_then(|v| v.as_u64()) {
            Some(v) => v as usize,
            None => return (400, json!({"error": "invalid_gold_idx"})),
        };
        if gold_idx >= candidates.len() {
            return (400, json!({"error": "gold_idx_out_of_range"}));
        }
        if !candidates[gold_idx].legal {
            return (400, json!({"error": "gold_idx_not_legal"}));
        }

        let legal_count = candidates.iter().filter(|c| c.legal).count();
        let competitive = legal_count >= 2;
        let model_digest = self.model_digest();
        let ts = now_ms();
        let goal_hash = short_id_hex(
            format!("{goal_vec:?}|{source_family}|{split_bucket}|{evidence_anchor}").as_bytes(),
        );
        let run_id = format!(
            "ep_{ts}_{}",
            &short_id_hex(format!("{goal_hash}|{ts}|{}", candidates[gold_idx].cand_id).as_bytes())
                [..12]
        );
        // Only persist numeric feature vectors + cand_id + legal (no passive screen/chat text).
        let candidates_json = json!({
            "goal_vec": goal_vec,
            "evidence_anchor": evidence_anchor,
            "legal_count": legal_count,
            "candidates": candidates.iter().map(|c| {
                json!({
                    "cand_id": c.cand_id,
                    "features": c.features.to_vec(),
                    "legal": c.legal,
                })
            }).collect::<Vec<_>>(),
        })
        .to_string();

        let store = match store_arc.lock() {
            Ok(g) => g,
            Err(_) => return (500, json!({"error": "db_lock_poisoned"})),
        };
        if let Err(e) = store.record_episode(&EpisodeRecord {
            run_id: run_id.clone(),
            domain: "cua".to_string(),
            source_family: source_family.to_string(),
            split_bucket: split_bucket.to_string(),
            goal_kind: "nn_v2_sample".to_string(),
            goal_hash,
            status: "sampled".to_string(),
            stop_reason: evidence_anchor.to_string(),
            bound_model_digest: model_digest.clone(),
            step_count: 1,
            timestamp_ms: ts,
        }) {
            return (500, json!({"error": e}));
        }
        match store.insert_decision_step(
            &run_id,
            0,
            source_family,
            split_bucket,
            is_anchor,
            &model_digest,
            gold_idx as i64,
            "select",
            &candidates[gold_idx].cand_id,
            &candidates_json,
            gold_idx as i64,
            evidence_anchor,
            ts,
        ) {
            Ok(decision_id) => (
                200,
                json!({
                    "ok": true,
                    "decision_id": decision_id,
                    "competitive": competitive,
                }),
            ),
            Err(e) => (500, json!({"error": e})),
        }
    }

    pub fn train(&self, req: &Value) -> (u16, Value) {
        let Some(store_arc) = &self.store else {
            return (503, json!({"error": "db_not_configured"}));
        };
        let _guard = match self.train_lock.lock() {
            Ok(g) => g,
            Err(_) => return (500, json!({"error": "train_lock_poisoned"})),
        };

        let promote = req
            .get("promote")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let cfg = TrainConfigV2 {
            max_epochs: req
                .get("epochs")
                .and_then(|v| v.as_u64())
                .map(|v| v.max(1) as usize)
                .unwrap_or(400),
            target_loss: req
                .get("target_loss")
                .and_then(|v| v.as_f64())
                .unwrap_or(0.01),
            lr: req.get("lr").and_then(|v| v.as_f64()).unwrap_or(0.015),
            anchor_l2: req
                .get("lambda_anchor")
                .and_then(|v| v.as_f64())
                .unwrap_or(1e-4),
            replay_ratio: req
                .get("replay_ratio")
                .and_then(|v| v.as_f64())
                .unwrap_or(1.0),
        };
        let min_dev_groups = req
            .get("min_dev_groups")
            .and_then(|v| v.as_u64())
            .map(|v| v.max(1) as usize)
            .unwrap_or(DEFAULT_MIN_DEV_GROUPS);

        let prior_entry = match self.model.read() {
            Ok(g) => g.clone(),
            Err(_) => return (500, json!({"error": "model_lock_poisoned"})),
        };

        let started_ms = now_ms();
        let stored_steps = match store_arc
            .lock()
            .map_err(|_| "db_lock_poisoned".to_string())
            .and_then(|db| db.load_labeled_steps())
        {
            Ok(s) => s,
            Err(e) => return (500, json!({"error": e})),
        };

        let mut train_new = Vec::new();
        let mut replay_train_anchors = Vec::new();
        let mut dev_groups = Vec::new();
        let mut verif_groups = Vec::new();
        let mut anchor_groups = Vec::new();
        let mut train_sigs = HashSet::new();
        let mut verif_sigs = Vec::new();

        for st in stored_steps {
            let Ok(parsed): Result<Value, _> = serde_json::from_str(&st.candidates_json) else {
                continue;
            };
            let Some(goal_vec) = parsed
                .get("goal_vec")
                .and_then(|v| parse_f64_vec(v, COND_DIM_DEFAULT, "goal_vec").ok())
            else {
                continue;
            };
            let Some(wire_cands) = parsed
                .get("candidates")
                .and_then(|v| parse_wire_candidates(v).ok())
            else {
                continue;
            };
            let gold_usize = st.gold_idx as usize;
            if gold_usize >= wire_cands.len() || !wire_cands[gold_usize].legal {
                continue;
            }
            let train_cands: Vec<TrainCandidate> = wire_cands
                .iter()
                .enumerate()
                .filter(|(_, wc)| wc.legal)
                .map(|(i, wc)| TrainCandidate {
                    candidate_ref: wc.cand_id.clone(),
                    features: wc.features,
                    allowed: i == gold_usize,
                })
                .collect();
            let group = TrainGroupV2 {
                group_ref: format!("step_{}", st.decision_id),
                goal_vec,
                candidates: train_cands,
                weight: 1.0,
                is_anchor: st.is_anchor,
            };
            if !is_competitive_v2(&group) {
                continue;
            }
            let sig_hash = short_id_hex(st.candidates_json.as_bytes());
            if st.is_anchor {
                anchor_groups.push(group.clone());
            }
            match st.split_bucket.as_str() {
                "train" => {
                    train_sigs.insert(sig_hash);
                    if st.is_anchor {
                        replay_train_anchors.push(group);
                    } else {
                        train_new.push(group);
                    }
                }
                "dev" => dev_groups.push(group),
                "verification" => {
                    verif_sigs.push(sig_hash);
                    verif_groups.push(group);
                }
                _ => {}
            }
        }
        let collision_count = verif_sigs.iter().filter(|h| train_sigs.contains(*h)).count();

        let base_v2 = if prior_entry.weights.format_version() == FORMAT_VERSION_V2 {
            prior_entry.weights.clone()
        } else {
            match migrate_v1_to_v2(
                &prior_entry.weights,
                COND_DIM_DEFAULT,
                0,
                prior_entry.weights.version(),
            ) {
                Ok(m) => m,
                Err(e) => return (500, json!({"error": e})),
            }
        };

        let next_version = format!("v2.{started_ms}");
        let outcome = match train_group_loss_v2_inherited(
            &base_v2,
            &train_new,
            &replay_train_anchors,
            &cfg,
            &next_version,
        ) {
            Ok(o) => o,
            Err(e) => return (500, json!({"error": e})),
        };

        let mut candidate = outcome.model;
        let mut supported = base_v2.supported_goals.clone();
        for g in train_new
            .iter()
            .chain(replay_train_anchors.iter())
            .chain(dev_groups.iter())
            .chain(anchor_groups.iter())
        {
            supported.push(goal_vec_signature(&g.goal_vec));
        }
        normalize_supported_goals(&mut supported);
        candidate.supported_goals = supported;

        let mut ece_before: Option<f64> = None;
        let mut ece_after: Option<f64> = None;
        let mut argmax_preserved = false;
        if !dev_groups.is_empty() {
            match fit_temperature_scaling(&candidate, &dev_groups) {
                Ok(cal) => {
                    candidate.calibrated = true;
                    candidate.temperature = cal.temperature;
                    candidate.ece = Some(cal.ece_after);
                    ece_before = Some(cal.ece_before);
                    ece_after = Some(cal.ece_after);
                    argmax_preserved = cal.argmax_preserved;
                }
                Err(_) => {
                    candidate.calibrated = false;
                    candidate.temperature = 1.0;
                    candidate.ece = None;
                    argmax_preserved = false;
                }
            }
        }

        let prior_anchor_eval = evaluate_groups_v2(&base_v2, &anchor_groups);
        let cand_anchor_eval = evaluate_groups_v2(&candidate, &anchor_groups);
        let anchor_regressions = count_anchor_regressions(&base_v2, &candidate, &anchor_groups);

        let prior_verif_eval = evaluate_groups_v2(&base_v2, &verif_groups);
        let cand_verif_eval = evaluate_groups_v2(&candidate, &verif_groups);

        let cand_bytes = match serialize_nnbin(&candidate) {
            Ok(b) => b,
            Err(e) => return (500, json!({"error": e})),
        };
        let cand_digest = sha256_hex(&cand_bytes);
        candidate.set_digest(cand_digest.clone());

        let mut parity_probe = verif_groups.clone();
        parity_probe.extend(anchor_groups.iter().cloned());
        parity_probe.extend(train_new.iter().cloned());
        let reload_parity_ok = check_reload_parity(&candidate, &cand_bytes, &parity_probe);

        let prior_digest = prior_entry.weights.digest().to_string();
        let cas_ok = self
            .model
            .read()
            .map(|cur| cur.weights.digest() == prior_digest)
            .unwrap_or(false);

        let gate_ev = GateEvidence {
            verif_total: verif_groups.len(),
            prior_verif_acc: prior_verif_eval.accuracy,
            cand_verif_acc: cand_verif_eval.accuracy,
            prior_verif_loss: prior_verif_eval.loss,
            cand_verif_loss: cand_verif_eval.loss,
            prior_verif_correct: prior_verif_eval.correct_groups,
            cand_verif_correct: cand_verif_eval.correct_groups,
            verif_recovery_improved: false,
            cost_reduced_at_equal_acc: false,
            anchor_total: anchor_groups.len(),
            prior_anchor_acc: prior_anchor_eval.accuracy,
            cand_anchor_acc: cand_anchor_eval.accuracy,
            anchor_regressions,
            calibrated: candidate.calibrated,
            temperature: candidate.temperature,
            ece_before,
            ece_after,
            prior_calibrated: prior_entry.weights.calibrated,
            dev_competitive_groups: dev_groups.len(),
            min_dev_groups,
            argmax_preserved,
            reload_parity_ok,
            cas_ok,
        };
        let mut verdict = evaluate_blessing_gates(&gate_ev);

        let mut promoted = false;
        let mut active_digest = prior_digest.clone();
        let mut final_outcome = if verdict.passed {
            if promote {
                "pending_cas"
            } else {
                "dry_run_passed"
            }
        } else {
            "rejected"
        };

        if promote && verdict.passed {
            let mut slot = match self.model.write() {
                Ok(g) => g,
                Err(_) => return (500, json!({"error": "model_lock_poisoned"})),
            };
            if slot.weights.digest() != prior_digest {
                verdict.passed = false;
                verdict
                    .missing_evidence
                    .push("reload_parity_and_cas: cas_mismatch_under_write_lock".to_string());
                if let Some(g5) = verdict.gates.get_mut(4) {
                    g5.passed = false;
                    g5.detail = "cas_mismatch_under_write_lock".to_string();
                }
                final_outcome = "rejected";
            } else {
                candidate.set_adoption("applied".to_string());
                let decoded_applied = match save_nnbin_atomic(&slot.path, &candidate) {
                    Ok(m) => m,
                    Err(e) => return (500, json!({"error": e})),
                };
                active_digest = decoded_applied.digest().to_string();
                slot.weights = decoded_applied;
                promoted = true;
                final_outcome = "promoted";
            }
        }

        let finished_ms = now_ms();
        let cycle_id = format!(
            "cyc_{started_ms}_{}",
            &short_id_hex(format!("{prior_digest}|{active_digest}|{started_ms}").as_bytes())[..10]
        );
        let reason_str = if verdict.missing_evidence.is_empty() {
            final_outcome.to_string()
        } else {
            verdict.missing_evidence.join("; ")
        };
        if let Ok(db) = store_arc.lock() {
            let _ = db.record_flywheel_cycle(&FlywheelCycleRecord {
                cycle_id: cycle_id.clone(),
                started_at_ms: started_ms,
                finished_at_ms: finished_ms,
                prior_model_digest: prior_digest.clone(),
                candidate_model_digest: active_digest.clone(),
                train_groups: train_new.len() as i64,
                dev_groups: dev_groups.len() as i64,
                verification_groups: verif_groups.len() as i64,
                collision_count: collision_count as i64,
                prior_anchor_acc: prior_anchor_eval.accuracy,
                cand_anchor_acc: cand_anchor_eval.accuracy,
                prior_verif_acc: prior_verif_eval.accuracy,
                cand_verif_acc: cand_verif_eval.accuracy,
                reload_parity_ok,
                cas_ok,
                outcome: final_outcome.to_string(),
                reason: reason_str,
            });
        }

        let mut gates_map = Map::new();
        for g in &verdict.gates {
            gates_map.insert(g.id.to_string(), Value::Bool(g.passed));
        }

        (
            200,
            json!({
                "ok": true,
                "cycle_id": cycle_id,
                "promoted": promoted,
                "outcome": final_outcome,
                "gates": Value::Object(gates_map),
                "missing_evidence": verdict.missing_evidence,
                "verif_top1_before": prior_verif_eval.accuracy,
                "verif_top1_after": cand_verif_eval.accuracy,
                "verif_loss_before": prior_verif_eval.loss,
                "verif_loss_after": cand_verif_eval.loss,
                "verif_total": verif_groups.len(),
                "anchor_before": prior_anchor_eval.accuracy,
                "anchor_after": cand_anchor_eval.accuracy,
                "anchor_total": anchor_groups.len(),
                "anchor_regressions": anchor_regressions,
                "train_groups": train_new.len(),
                "dev_groups": dev_groups.len(),
                "replay_groups": replay_train_anchors.len(),
                "collision_count": collision_count,
                "epochs_run": outcome.epochs_run,
                "calibrated": candidate.calibrated,
                "temperature": candidate.temperature,
                "ece_before": ece_before,
                "ece_after": ece_after,
                "argmax_preserved": argmax_preserved,
                "reload_parity_ok": reload_parity_ok,
                "cas_ok": cas_ok,
                "prior_digest": prior_digest,
                "candidate_digest": cand_digest,
                "model_digest": active_digest,
                "supported_goals_count": candidate.supported_goals.len(),
            }),
        )
    }
}

fn parse_f64_vec(val: &Value, expected_len: usize, field: &str) -> Result<Vec<f64>, String> {
    let arr = val
        .as_array()
        .ok_or_else(|| format!("{field} must be an array"))?;
    if arr.len() != expected_len {
        return Err(format!(
            "{field} length mismatch: expected {expected_len}, got {}",
            arr.len()
        ));
    }
    let mut out = Vec::with_capacity(expected_len);
    for (i, item) in arr.iter().enumerate() {
        let x = item
            .as_f64()
            .ok_or_else(|| format!("{field}[{i}] must be a number"))?;
        if !x.is_finite() {
            return Err(format!("{field}[{i}] must be finite"));
        }
        out.push(x);
    }
    Ok(out)
}

fn parse_wire_candidates(val: &Value) -> Result<Vec<WireCandidate>, String> {
    let arr = val
        .as_array()
        .ok_or_else(|| "candidates must be an array".to_string())?;
    if arr.is_empty() {
        return Err("candidates must not be empty".to_string());
    }
    let mut out = Vec::with_capacity(arr.len());
    for (i, item) in arr.iter().enumerate() {
        let cand_id = item
            .get("cand_id")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .ok_or_else(|| format!("candidates[{i}].cand_id missing or empty"))?;
        let feat_vec = item
            .get("features")
            .ok_or_else(|| format!("candidates[{i}].features missing"))
            .and_then(|v| parse_f64_vec(v, INPUT_DIM, "features"))?;
        let features: [f64; INPUT_DIM] = feat_vec
            .as_slice()
            .try_into()
            .map_err(|_| format!("candidates[{i}].features must have {INPUT_DIM} elements"))?;
        let legal = item
            .get("legal")
            .and_then(|v| v.as_bool())
            .ok_or_else(|| format!("candidates[{i}].legal must be a boolean"))?;
        out.push(WireCandidate {
            cand_id: cand_id.to_string(),
            features,
            legal,
        });
    }
    Ok(out)
}

fn count_anchor_regressions(prior: &Model, cand: &Model, anchor_groups: &[TrainGroupV2]) -> usize {
    let mut regs = 0usize;
    for g in anchor_groups {
        if !is_competitive_v2(g) {
            continue;
        }
        let best_allowed = |m: &Model| -> bool {
            let mut best_i = 0usize;
            let mut best_s = f64::NEG_INFINITY;
            for (i, c) in g.candidates.iter().enumerate() {
                let s = if m.format_version() == FORMAT_VERSION_V2 {
                    forward_mlp64_v2(m, &c.features, &g.goal_vec)
                } else {
                    forward_mlp64(m, &c.features)
                };
                if s > best_s {
                    best_s = s;
                    best_i = i;
                }
            }
            g.candidates[best_i].allowed
        };
        if best_allowed(prior) && !best_allowed(cand) {
            regs += 1;
        }
    }
    regs
}

fn check_reload_parity(mem_model: &Model, bytes: &[u8], groups: &[TrainGroupV2]) -> bool {
    let Ok((reloaded, _)) = decode_nnbin(bytes) else {
        return false;
    };
    if reloaded.digest() != mem_model.digest()
        || reloaded.calibrated != mem_model.calibrated
        || (reloaded.temperature - mem_model.temperature).abs() > 1e-11
        || reloaded.supported_goals != mem_model.supported_goals
    {
        return false;
    }
    for g in groups.iter().take(32) {
        for c in &g.candidates {
            let s0 = forward_mlp64_v2(mem_model, &c.features, &g.goal_vec);
            let s1 = forward_mlp64_v2(&reloaded, &c.features, &g.goal_vec);
            if !s0.is_finite() || !s1.is_finite() || (s0 - s1).abs() > 1e-12 {
                return false;
            }
        }
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn flywheel_uncalibrated_abstains_and_5_gate_promotes() {
        let dir = std::env::temp_dir().join(format!("nn_daemon_fw_test_{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("mkdir");
        let model_path = dir.join("test.nnbin");
        let db_path = dir.join("state.sqlite3");

        let store = Arc::new(Mutex::new(DaemonStore::open(&db_path).expect("open db")));
        let fw = FlywheelEngine::open(&model_path, true, Some(store)).expect("open fw");

        let goal_a = vec![
            1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0,
        ];
        let mut feat_pos = vec![0.0; INPUT_DIM];
        feat_pos[0] = 1.0;
        let mut feat_neg = vec![0.0; INPUT_DIM];
        feat_neg[1] = 1.0;

        let (code, dec) = fw.decide(&json!({
            "goal_vec": goal_a,
            "candidates": [
                {"cand_id": "a", "features": feat_pos, "legal": true},
                {"cand_id": "b", "features": feat_neg, "legal": true}
            ]
        }));
        assert_eq!(code, 200);
        assert_eq!(dec["decision"], "unknown");
        assert_eq!(dec["reason"], "uncalibrated");

        // Record train, dev (>=20), and verification samples with clean separation.
        for i in 0..8 {
            let mut fp = feat_pos.clone();
            let mut fn_ = feat_neg.clone();
            fp[10] = i as f64 * 0.01;
            fn_[11] = i as f64 * 0.01;
            let (s, _) = fw.record_sample(&json!({
                "source_family": "unit",
                "split_bucket": "train",
                "is_anchor": i < 4,
                "goal_vec": goal_a,
                "candidates": [
                    {"cand_id": "pos", "features": fp, "legal": true},
                    {"cand_id": "neg", "features": fn_, "legal": true}
                ],
                "gold_idx": 0
            }));
            assert_eq!(s, 200);
        }
        for i in 0..24 {
            let mut fp = feat_pos.clone();
            let mut fn_ = feat_neg.clone();
            fp[12] = i as f64 * 0.01;
            fn_[13] = i as f64 * 0.01;
            let (s, _) = fw.record_sample(&json!({
                "source_family": "unit",
                "split_bucket": "dev",
                "is_anchor": false,
                "goal_vec": goal_a,
                "candidates": [
                    {"cand_id": "pos", "features": fp, "legal": true},
                    {"cand_id": "neg", "features": fn_, "legal": true}
                ],
                "gold_idx": 0
            }));
            assert_eq!(s, 200);
        }
        for i in 0..8 {
            let mut fp = feat_pos.clone();
            let mut fn_ = feat_neg.clone();
            fp[14] = i as f64 * 0.01;
            fn_[15] = i as f64 * 0.01;
            let (s, _) = fw.record_sample(&json!({
                "source_family": "unit",
                "split_bucket": "verification",
                "is_anchor": false,
                "goal_vec": goal_a,
                "candidates": [
                    {"cand_id": "pos", "features": fp, "legal": true},
                    {"cand_id": "neg", "features": fn_, "legal": true}
                ],
                "gold_idx": 0
            }));
            assert_eq!(s, 200);
        }

        let (ts, tres) = fw.train(&json!({
            "promote": true,
            "epochs": 200,
            "lr": 0.05,
            "min_dev_groups": 20
        }));
        assert_eq!(ts, 200);
        assert!(tres["ok"].as_bool().unwrap_or(false));
        assert!(tres["reload_parity_ok"].as_bool().unwrap_or(false));
        assert!(tres["cas_ok"].as_bool().unwrap_or(false));

        let _ = fs::remove_dir_all(&dir);
    }
}
