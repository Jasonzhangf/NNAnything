// Self-Evolving Data Flywheel:
// 1. Anchor curriculum & baseline NNBIN001 bootstrap trainer
// 2. Counterfactual Exhaustive Oracle auto-labeler (snapshot hash guard + source-family hash bucketing)
// 3. Inherited L_group post-trainer with strict zero-regression promotion gate

use crate::ast_verify::verify_site_ast;
use crate::encoder64::{
    blob_to_features, encode_candidate_64, AtomicOp, CandidateTargetFeatures, Lang, QueryKind,
    TableGlobalStats,
};
use crate::json::{escape_json_str, parse_json};
use crate::nnbin::{
    create_xavier_model, evaluate_groups, forward_mlp64, load_nnbin, save_nnbin_atomic,
    save_unified_package_json_atomic, train_group_loss_inherited, Model, TrainCandidate,
    TrainGroup,
};
use crate::rg_exec::run_rg_json;
use crate::sha256::sha256_hex;
use crate::sqlite::{Db, SQLITE_ROW};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};

fn mk_cand(
    qk: QueryKind,
    mode_all: bool,
    op: AtomicOp,
    lang: Lang,
    g: &TableGlobalStats,
    tf: &CandidateTargetFeatures,
    allowed: bool,
    tag: &str,
) -> TrainCandidate {
    TrainCandidate {
        candidate_ref: format!("{}::{tag}", op.as_str()),
        features: encode_candidate_64(qk, mode_all, op, lang, g, tf),
        allowed,
    }
}

pub fn build_anchor_curriculum() -> Vec<TrainGroup> {
    let mut groups = Vec::new();
    let langs = [Lang::Ts, Lang::Js, Lang::Rust, Lang::Python, Lang::Cpp, Lang::Swift];
    let qks = [
        QueryKind::Symbols,
        QueryKind::Calls,
        QueryKind::ValueFlowOrigin,
        QueryKind::ValueFlowSink,
    ];

    for &lang in &langs {
        for &qk in &qks {
            for &mode_all in &[true, false] {
                let prefix = format!("anchor:{}:{}:all={}", lang.as_str(), qk.as_str(), mode_all);

                // Stage 1: Initial cold state -> RG_EXACT is uniquely optimal
                {
                    let g = TableGlobalStats {
                        steps_executed: 0,
                        max_steps: 32,
                        has_full_exact_rg: false,
                        remaining_depth_ratio: 1.0,
                        ..Default::default()
                    };
                    let dir_tf = CandidateTargetFeatures {
                        is_scope_dir: true,
                        dir_distance_inv: 1.0,
                        slice_unobserved: true,
                        ..Default::default()
                    };
                    let term_tf = CandidateTargetFeatures::default();
                    groups.push(TrainGroup {
                        group_ref: format!("{prefix}:s1_discover"),
                        weight: 1.0,
                        candidates: vec![
                            mk_cand(qk, mode_all, AtomicOp::RgExact, lang, &g, &dir_tf, true, "scope"),
                            mk_cand(qk, mode_all, AtomicOp::RgConfig, lang, &g, &dir_tf, false, "cfg"),
                            mk_cand(qk, mode_all, AtomicOp::StopAchieved, lang, &g, &term_tf, false, "stop_a"),
                            mk_cand(qk, mode_all, AtomicOp::StopNotFound, lang, &g, &term_tf, false, "stop_nf"),
                            mk_cand(qk, mode_all, AtomicOp::StopIncomplete, lang, &g, &term_tf, false, "stop_inc"),
                        ],
                    });
                }

                // Stage 2: Truncated RG -> RG_DECL_PATTERN recovery
                {
                    let g = TableGlobalStats {
                        steps_executed: 1,
                        max_steps: 32,
                        has_full_exact_rg: false,
                        latest_rg_truncated: true,
                        total_rg_hits: 512,
                        unverified_hits: 512,
                        remaining_depth_ratio: 1.0,
                        ..Default::default()
                    };
                    let dir_tf = CandidateTargetFeatures {
                        is_scope_dir: true,
                        dir_distance_inv: 1.0,
                        slice_unobserved: true,
                        ..Default::default()
                    };
                    let term_tf = CandidateTargetFeatures::default();
                    groups.push(TrainGroup {
                        group_ref: format!("{prefix}:s2_trunc"),
                        weight: 1.0,
                        candidates: vec![
                            mk_cand(qk, mode_all, AtomicOp::RgDeclPattern, lang, &g, &dir_tf, true, "decl_rg"),
                            mk_cand(qk, mode_all, AtomicOp::RgConfig, lang, &g, &dir_tf, false, "cfg"),
                            mk_cand(qk, mode_all, AtomicOp::StopIncomplete, lang, &g, &term_tf, false, "stop_inc"),
                            mk_cand(qk, mode_all, AtomicOp::StopAchieved, lang, &g, &term_tf, false, "stop_a"),
                        ],
                    });
                }

                // Stage 3: Unverified RG hits exist -> VERIFY_*_AT (beats READ_SLICE, RG_CONFIG, and premature STOP_*)
                {
                    let g = TableGlobalStats {
                        steps_executed: 1,
                        max_steps: 32,
                        has_full_exact_rg: true,
                        total_rg_hits: 3,
                        unverified_hits: 2,
                        verified_matches: if mode_all { 1 } else { 0 },
                        remaining_depth_ratio: 1.0,
                        ..Default::default()
                    };
                    let hit_tf = CandidateTargetFeatures {
                        is_scope_dir: false,
                        is_anchor_file: true,
                        dir_distance_inv: 1.0,
                        file_hit_density: 0.66,
                        line_exact_ident: true,
                        line_has_decl_kw: qk == QueryKind::Symbols,
                        line_has_call_paren: qk == QueryKind::Calls,
                        line_has_assign_op: qk == QueryKind::ValueFlowOrigin,
                        hop_distance_inv: 1.0,
                        slice_unobserved: true,
                        ..Default::default()
                    };
                    let dir_tf = CandidateTargetFeatures {
                        is_scope_dir: true,
                        dir_distance_inv: 1.0,
                        slice_unobserved: true,
                        ..Default::default()
                    };
                    let term_tf = CandidateTargetFeatures::default();
                    let verify_op = match qk {
                        QueryKind::Calls => AtomicOp::VerifyCallAt,
                        QueryKind::Symbols => AtomicOp::VerifyDeclAt,
                        QueryKind::ValueFlowOrigin | QueryKind::ValueFlowSink => AtomicOp::VerifyRefAt,
                    };
                    let alt_verify_op = AtomicOp::VerifyRefAt;
                    let mut cands = vec![
                        mk_cand(qk, mode_all, verify_op, lang, &g, &hit_tf, true, "v_primary"),
                        mk_cand(qk, mode_all, AtomicOp::ReadSlice, lang, &g, &hit_tf, false, "slice"),
                        mk_cand(qk, mode_all, AtomicOp::RgConfig, lang, &g, &dir_tf, false, "cfg"),
                        mk_cand(qk, mode_all, AtomicOp::StopAchieved, lang, &g, &term_tf, false, "stop_a"),
                        mk_cand(qk, mode_all, AtomicOp::StopNotFound, lang, &g, &term_tf, false, "stop_nf"),
                        mk_cand(qk, mode_all, AtomicOp::StopIncomplete, lang, &g, &term_tf, false, "stop_inc"),
                    ];
                    if verify_op != alt_verify_op {
                        let ref_tf = CandidateTargetFeatures {
                            line_has_decl_kw: false,
                            ..hit_tf.clone()
                        };
                        cands.push(mk_cand(qk, mode_all, alt_verify_op, lang, &g, &ref_tf, true, "v_ref"));
                    }
                    groups.push(TrainGroup {
                        group_ref: format!("{prefix}:s3_verify"),
                        weight: 1.5,
                        candidates: cands,
                    });
                }

                // Stage 4: Pending cross-file dependency / multi-hop call chain -> RG_EXACT / RG_CALLSITE / RG_IMPORT_EXPORT
                if mode_all {
                    let g = TableGlobalStats {
                        steps_executed: 3,
                        max_steps: 32,
                        has_full_exact_rg: true,
                        total_rg_hits: 2,
                        unverified_hits: 0,
                        verified_matches: 1,
                        pending_dep_hops: 1,
                        frontier_call_hops: if qk == QueryKind::Calls { 1 } else { 0 },
                        remaining_depth_ratio: 0.5,
                        ..Default::default()
                    };
                    let hop_tf = CandidateTargetFeatures {
                        is_scope_dir: qk == QueryKind::Calls,
                        matches_pending_dep: true,
                        hop_distance_inv: 0.5,
                        dir_distance_inv: 0.8,
                        slice_unobserved: true,
                        ..Default::default()
                    };
                    let hop_op = if qk == QueryKind::Calls {
                        AtomicOp::RgCallsite
                    } else {
                        AtomicOp::RgExact
                    };
                    let term_tf = CandidateTargetFeatures::default();
                    groups.push(TrainGroup {
                        group_ref: format!("{prefix}:s4_dep_hop"),
                        weight: 1.5,
                        candidates: vec![
                            mk_cand(qk, mode_all, hop_op, lang, &g, &hop_tf, true, "hop_rg"),
                            mk_cand(qk, mode_all, AtomicOp::RgImportExport, lang, &g, &hop_tf, true, "hop_imp"),
                            mk_cand(qk, mode_all, AtomicOp::StopAchieved, lang, &g, &term_tf, false, "stop_a"),
                            mk_cand(qk, mode_all, AtomicOp::StopIncomplete, lang, &g, &term_tf, false, "stop_inc"),
                        ],
                    });
                }

                // Stage 5: Complete verified positive closure (note: unrelated_gaps > 0 MUST still choose STOP_ACHIEVED!)
                {
                    let g = TableGlobalStats {
                        steps_executed: 4,
                        max_steps: 32,
                        has_full_exact_rg: true,
                        total_rg_hits: 3,
                        unverified_hits: 0,
                        slice_observed_hits: 0,
                        verified_matches: 2,
                        verified_non_matches: 1,
                        pending_dep_hops: 0,
                        config_observed: false,
                        blocking_gaps: 0,
                        unrelated_gaps: if lang == Lang::Rust { 3 } else { 0 },
                        anchor_verified: true,
                        remaining_depth_ratio: 0.5,
                        prior_refusal_on_stop: false,
                        ..Default::default()
                    };
                    let dir_tf = CandidateTargetFeatures {
                        is_scope_dir: true,
                        dir_distance_inv: 1.0,
                        slice_unobserved: true,
                        ..Default::default()
                    };
                    let term_tf = CandidateTargetFeatures::default();
                    groups.push(TrainGroup {
                        group_ref: format!("{prefix}:s5_achieved"),
                        weight: 2.0,
                        candidates: vec![
                            mk_cand(qk, mode_all, AtomicOp::StopAchieved, lang, &g, &term_tf, true, "stop_a"),
                            mk_cand(qk, mode_all, AtomicOp::RgConfig, lang, &g, &dir_tf, false, "cfg"),
                            mk_cand(qk, mode_all, AtomicOp::StopNotFound, lang, &g, &term_tf, false, "stop_nf"),
                            mk_cand(qk, mode_all, AtomicOp::StopIncomplete, lang, &g, &term_tf, false, "stop_inc"),
                        ],
                    });
                }

                // Stage 6: Complete verified absence (either 0 raw hits OR all hits verified_non_match) -> STOP_NOT_FOUND
                for &(raw_hits, non_m) in &[(0usize, 0usize), (2usize, 2usize)] {
                    let g = TableGlobalStats {
                        steps_executed: 2,
                        max_steps: 32,
                        has_full_exact_rg: true,
                        total_rg_hits: raw_hits,
                        unverified_hits: 0,
                        verified_matches: 0,
                        verified_non_matches: non_m,
                        pending_dep_hops: 0,
                        blocking_gaps: 0,
                        remaining_depth_ratio: 1.0,
                        ..Default::default()
                    };
                    let dir_tf = CandidateTargetFeatures {
                        is_scope_dir: true,
                        dir_distance_inv: 1.0,
                        slice_unobserved: true,
                        ..Default::default()
                    };
                    let term_tf = CandidateTargetFeatures::default();
                    groups.push(TrainGroup {
                        group_ref: format!("{prefix}:s6_not_found_{raw_hits}"),
                        weight: 1.5,
                        candidates: vec![
                            mk_cand(qk, mode_all, AtomicOp::StopNotFound, lang, &g, &term_tf, true, "stop_nf"),
                            mk_cand(qk, mode_all, AtomicOp::RgConfig, lang, &g, &dir_tf, false, "cfg"),
                            mk_cand(qk, mode_all, AtomicOp::StopAchieved, lang, &g, &term_tf, false, "stop_a"),
                            mk_cand(qk, mode_all, AtomicOp::StopIncomplete, lang, &g, &term_tf, false, "stop_inc"),
                        ],
                    });
                }

                // Stage 7: All hits verified, but target site itself has a true blocking_gap -> STOP_INCOMPLETE
                {
                    let g = TableGlobalStats {
                        steps_executed: 3,
                        max_steps: 32,
                        has_full_exact_rg: true,
                        total_rg_hits: 2,
                        unverified_hits: 0,
                        verified_matches: 1,
                        blocking_gaps: 1,
                        remaining_depth_ratio: 1.0,
                        ..Default::default()
                    };
                    let dir_tf = CandidateTargetFeatures {
                        is_scope_dir: true,
                        dir_distance_inv: 1.0,
                        slice_unobserved: true,
                        ..Default::default()
                    };
                    let term_tf = CandidateTargetFeatures::default();
                    groups.push(TrainGroup {
                        group_ref: format!("{prefix}:s7_blocking_gap"),
                        weight: 1.5,
                        candidates: vec![
                            mk_cand(qk, mode_all, AtomicOp::StopIncomplete, lang, &g, &term_tf, true, "stop_inc"),
                            mk_cand(qk, mode_all, AtomicOp::RgConfig, lang, &g, &dir_tf, false, "cfg"),
                            mk_cand(qk, mode_all, AtomicOp::StopAchieved, lang, &g, &term_tf, false, "stop_a"),
                            mk_cand(qk, mode_all, AtomicOp::StopNotFound, lang, &g, &term_tf, false, "stop_nf"),
                        ],
                    });
                }
            }
        }
    }
    groups
}

pub fn bootstrap_baseline_policy(
    out_nnbin: &Path,
    out_pkg_json: Option<&Path>,
) -> Result<String, String> {
    let curriculum = build_anchor_curriculum();
    let init = create_xavier_model(0x20261211, "nn-code-single-table-policy", "1.0.0");
    let mut outcome = train_group_loss_inherited(
        &init,
        &curriculum,
        450,
        0.0025,
        0.018,
        1e-6,
        "1.0.0",
    )?;
    outcome.model.adoption = "local_default".to_string();
    let saved = save_nnbin_atomic(out_nnbin, &outcome.model)?;
    if let Some(pkg) = out_pkg_json {
        save_unified_package_json_atomic(pkg, &saved)?;
    }
    Ok(format!(
        "{{\"schema\":\"nnanything.nn-code.flywheel-bootstrap.v1\",\"status\":\"ok\",\"modelPath\":{},\"modelId\":{},\"digest\":{},\"curriculumGroups\":{},\"epochsRun\":{},\"initialLoss\":{:.6},\"finalLoss\":{:.6},\"finalAccuracy\":{:.4}}}",
        escape_json_str(&out_nnbin.to_string_lossy()),
        escape_json_str(&saved.model_id),
        escape_json_str(&saved.digest),
        curriculum.len(),
        outcome.epochs_run,
        outcome.initial_loss,
        outcome.final_loss,
        outcome.final_accuracy,
    ))
}

fn deterministic_partition_bucket(repo_id: &str, symbol: &str, force_train: bool) -> &'static str {
    if force_train {
        return "train";
    }
    let h = sha256_hex(format!("{repo_id}::{symbol}").as_bytes());
    let bucket_num = u16::from_str_radix(&h[0..4], 16).unwrap_or(0) % 100;
    if bucket_num < 70 {
        "train"
    } else if bucket_num < 85 {
        "dev"
    } else {
        "verification"
    }
}

/// Counterfactual Exhaustive Oracle:
/// Verifies snapshot blake3 digests, solves true ground-truth closure G* / U* without step limits,
/// and backfills `decision_steps.oracle_allowed` & `partition_bucket`.
pub fn run_flywheel_label(
    db: &Db,
    only_run_id: Option<&str>,
    force_train_bucket: bool,
) -> Result<String, String> {
    let mut episodes_to_label = Vec::new();
    {
        let sql = if only_run_id.is_some() {
            "SELECT run_id, repo_id, repo_root, query_kind, target_symbol, language_filter, authorized_scopes, result_mode, anchor_file, anchor_line
             FROM episodes WHERE run_id = ?1"
        } else {
            "SELECT run_id, repo_id, repo_root, query_kind, target_symbol, language_filter, authorized_scopes, result_mode, anchor_file, anchor_line
             FROM episodes WHERE flywheel_queued = 1 OR status = 'incomplete'"
        };
        let st = db.prepare(sql)?;
        if let Some(rid) = only_run_id {
            st.bind_text(1, rid)?;
        }
        while st.step()? == SQLITE_ROW {
            episodes_to_label.push((
                st.col_text(0),
                st.col_text(1),
                st.col_text(2),
                st.col_text(3),
                st.col_text(4),
                st.col_text(5),
                st.col_text(6),
                st.col_text(7),
                st.col_opt_text(8),
                st.col_opt_i64(9).map(|v| v as usize),
            ));
        }
    }

    let mut labeled_episodes = 0usize;
    let mut skipped_mutated = 0usize;
    let mut labeled_groups = 0usize;

    for (run_id, repo_id, repo_root_s, qk_s, sym, lang_s, scopes_json, mode_s, anchor_f, anchor_l) in &episodes_to_label {
        let repo_root = PathBuf::from(repo_root_s);
        if !repo_root.is_dir() {
            skipped_mutated += 1;
            continue;
        }

        // 1. Snapshot mutation check on all single-file receipts of this run
        let mut mutated = false;
        {
            let st = db.prepare(
                "SELECT target_arg, file_blake3 FROM receipts WHERE run_id = ?1 AND file_blake3 IS NOT NULL",
            )?;
            st.bind_text(1, run_id)?;
            while st.step()? == SQLITE_ROW {
                let targ = st.col_text(0);
                let expected_hash = st.col_text(1);
                if let Ok(v) = parse_json(&targ) {
                    if let Some(rel_f) = v.field_str("file") {
                        match fs::read(repo_root.join(rel_f)) {
                            Ok(bytes) => {
                                if sha256_hex(&bytes) != expected_hash {
                                    mutated = true;
                                    break;
                                }
                            }
                            Err(_) => {
                                mutated = true;
                                break;
                            }
                        }
                    }
                }
            }
        }
        if mutated {
            skipped_mutated += 1;
            continue;
        }

        let Some(qk) = QueryKind::from_str(qk_s) else { continue };
        let lang = Lang::from_alias(lang_s).unwrap_or(Lang::Ts);
        let mode_all = mode_s == "all";
        let scopes: Vec<String> = parse_json(scopes_json)
            .ok()
            .and_then(|v| {
                v.as_arr().map(|arr| {
                    arr.iter()
                        .filter_map(|x| x.as_str().map(str::to_string))
                        .collect()
                })
            })
            .unwrap_or_else(|| vec![".".to_string()]);

        // 2. Exhaustive Counterfactual Oracle: unbounded RG + transitive dep expansion + AST verify
        let mut queue_scopes: Vec<(String, String)> = scopes.iter().map(|s| (s.clone(), sym.clone())).collect();
        let mut visited_scope_sym = BTreeSet::new();
        let mut oracle_verified_matches = 0usize;
        let mut oracle_blocking_gaps = 0usize;

        while let Some((sc, cur_sym)) = queue_scopes.pop() {
            if !visited_scope_sym.insert((sc.clone(), cur_sym.clone())) {
                continue;
            }
            let Ok((hits, _, _)) = run_rg_json(&repo_root, &sc, lang, true, &cur_sym) else {
                continue;
            };
            for h in hits {
                let Ok(bytes) = fs::read(repo_root.join(&h.rel_path)) else { continue };
                let src = String::from_utf8_lossy(&bytes);
                let fl = {
                    let dl = Lang::detect_from_path(&h.rel_path);
                    if dl == Lang::ConfigOrOther { lang } else { dl }
                };
                let ans = verify_site_ast(
                    &repo_root,
                    &h.rel_path,
                    &src,
                    fl,
                    qk,
                    AtomicOp::VerifyRefAt,
                    &cur_sym,
                    h.line,
                    h.col,
                    anchor_f.as_deref(),
                    *anchor_l,
                );
                if ans.fact_state == "verified_match" {
                    oracle_verified_matches += 1;
                } else if ans.fact_state == "blocking_gap" {
                    oracle_blocking_gaps += 1;
                }
                for dep in ans.resolved_dep_files {
                    queue_scopes.push((dep, cur_sym.clone()));
                }
            }
        }

        // 3. Load all decision_steps for `run_id` grouped by `step_idx` and compute counterfactual A*(s_t)
        let mut by_step: BTreeMap<i64, Vec<(i64, String, String, Option<String>, [f64; 64])>> = BTreeMap::new();
        {
            let st = db.prepare(
                "SELECT step_idx, cand_idx, op, target_arg, gate_refused, features_blob
                 FROM decision_steps WHERE run_id = ?1 ORDER BY step_idx ASC, cand_idx ASC",
            )?;
            st.bind_text(1, run_id)?;
            while st.step()? == SQLITE_ROW {
                let s_idx = st.col_i64(0);
                let c_idx = st.col_i64(1);
                let op_s = st.col_text(2);
                let targ = st.col_text(3);
                let gate_ref = st.col_opt_text(4);
                let blob = st.col_blob(5);
                if let Ok(feat) = blob_to_features(&blob) {
                    by_step.entry(s_idx).or_default().push((c_idx, op_s, targ, gate_ref, feat));
                }
            }
        }

        let bucket = deterministic_partition_bucket(repo_id, sym, force_train_bucket);

        db.with_tx(|| {
            for (_s_idx, cands) in &by_step {
                if cands.len() < 2 {
                    continue;
                }
                // Inspect encoded objective state slots from candidate[0]'s 64-dim vector:
                // x[25] = has_full_exact_rg, x[26] = truncated, x[28] = log(pending_unverified),
                // x[29] = log(verified_matches), x[31] = log(pending_dep_hops), x[34] = log(blocking_gaps)
                let f0 = &cands[0].4;
                let has_full_rg = f0[25] > 0.5;
                let rg_trunc = f0[26] > 0.5;
                let has_unverified = f0[28] > 1e-6;
                let has_verified_match = f0[29] > 1e-6;
                let has_pending_hops = f0[31] > 1e-6;
                let has_blocking_gap = f0[34] > 1e-6;

                let has_rg_exact = cands.iter().any(|c| c.1 == "RG_EXACT");
                let has_rg_decl = cands.iter().any(|c| c.1 == "RG_DECL_PATTERN");
                let has_hop_rg = cands.iter().any(|c| {
                    (c.1 == "RG_EXACT" || c.1 == "RG_IMPORT_EXPORT" || c.1 == "RG_CALLSITE")
                        && c.4[53] > 0.5
                });
                let has_verify_op = cands.iter().any(|c| c.1.starts_with("VERIFY_"));

                for (c_idx, op_s, _targ, gate_ref, feat) in cands {
                    let allowed = if gate_ref.is_some() {
                        false
                    } else if !mode_all && has_verified_match && !has_blocking_gap {
                        op_s == "STOP_ACHIEVED"
                    } else if !has_full_rg && has_rg_exact {
                        op_s == "RG_EXACT"
                    } else if rg_trunc && has_rg_decl {
                        op_s == "RG_DECL_PATTERN"
                    } else if has_verify_op && has_unverified {
                        op_s.starts_with("VERIFY_")
                    } else if has_pending_hops && has_hop_rg {
                        (op_s == "RG_EXACT" || op_s == "RG_IMPORT_EXPORT" || op_s == "RG_CALLSITE")
                            && feat[53] > 0.5
                    } else if has_full_rg && !has_unverified && !has_pending_hops {
                        if has_blocking_gap || oracle_blocking_gaps > 0 {
                            op_s == "STOP_INCOMPLETE"
                        } else if has_verified_match || oracle_verified_matches > 0 {
                            op_s == "STOP_ACHIEVED"
                        } else {
                            op_s == "STOP_NOT_FOUND"
                        }
                    } else {
                        op_s.starts_with("RG_") && op_s != "RG_CONFIG" || op_s.starts_with("VERIFY_")
                    };

                    let up = db.prepare(
                        "UPDATE decision_steps
                         SET oracle_allowed = ?1, oracle_source = 'exhaustive_compiler_oracle_v1', partition_bucket = ?2
                         WHERE run_id = ?3 AND step_idx = ?4 AND cand_idx = ?5",
                    )?;
                    up.bind_i64(1, if allowed { 1 } else { 0 })?
                        .bind_text(2, bucket)?
                        .bind_text(3, run_id)?
                        .bind_i64(4, *_s_idx)?
                        .bind_i64(5, *c_idx)?
                        .exec_done()?;
                }
                labeled_groups += 1;
            }

            let done_ep = db.prepare("UPDATE episodes SET flywheel_queued = 0 WHERE run_id = ?1")?;
            done_ep.bind_text(1, run_id)?.exec_done()?;
            Ok(())
        })?;
        labeled_episodes += 1;
    }

    Ok(format!(
        "{{\"schema\":\"nnanything.nn-code.flywheel-label.v1\",\"status\":\"ok\",\"labeledEpisodes\":{labeled_episodes},\"labeledGroups\":{labeled_groups},\"skippedSourceMutated\":{skipped_mutated}}}"
    ))
}

fn load_db_groups_by_bucket(db: &Db, bucket: &str, weight: f64) -> Result<Vec<TrainGroup>, String> {
    let mut raw_groups: BTreeMap<(String, i64), Vec<TrainCandidate>> = BTreeMap::new();
    let st = db.prepare(
        "SELECT run_id, step_idx, candidate_ref, features_blob, oracle_allowed
         FROM decision_steps
         WHERE partition_bucket = ?1 AND oracle_allowed IS NOT NULL
         ORDER BY run_id ASC, step_idx ASC, cand_idx ASC",
    )?;
    st.bind_text(1, bucket)?;
    while st.step()? == SQLITE_ROW {
        let rid = st.col_text(0);
        let s_idx = st.col_i64(1);
        let cref = st.col_text(2);
        let blob = st.col_blob(3);
        let allowed = st.col_i64(4) == 1;
        if let Ok(features) = blob_to_features(&blob) {
            raw_groups.entry((rid, s_idx)).or_default().push(TrainCandidate {
                candidate_ref: cref,
                features,
                allowed,
            });
        }
    }

    let mut out = Vec::new();
    for ((rid, s_idx), cands) in raw_groups {
        if cands.len() >= 2 && cands.iter().any(|c| c.allowed) && cands.iter().any(|c| !c.allowed) {
            out.push(TrainGroup {
                group_ref: format!("{rid}:step-{s_idx}"),
                candidates: cands,
                weight,
            });
        }
    }
    Ok(out)
}

fn count_regressions(base: &Model, cand: &Model, groups: &[TrainGroup]) -> usize {
    let mut regressed = 0usize;
    for g in groups {
        if g.candidates.len() < 2 {
            continue;
        }
        let best_of = |m: &Model| -> usize {
            let mut b = 0usize;
            let mut bs = forward_mlp64(m, &g.candidates[0].features);
            for (i, c) in g.candidates.iter().enumerate().skip(1) {
                let s = forward_mlp64(m, &c.features);
                if s > bs {
                    bs = s;
                    b = i;
                }
            }
            b
        };
        let b_before = best_of(base);
        let b_after = best_of(cand);
        if g.candidates[b_before].allowed && !g.candidates[b_after].allowed {
            regressed += 1;
        }
    }
    regressed
}

pub fn run_flywheel_train(
    db: &Db,
    base_model_path: &Path,
    candidate_out_nnbin: &Path,
    candidate_out_pkg: Option<&Path>,
    promote_to_path: Option<&Path>,
) -> Result<String, String> {
    let base_model = load_nnbin(base_model_path)?;
    let db_train = load_db_groups_by_bucket(db, "train", 2.5)?;
    let db_dev = load_db_groups_by_bucket(db, "dev", 1.0)?;
    let db_ver = load_db_groups_by_bucket(db, "verification", 1.0)?;

    if db_train.is_empty() {
        return Ok(format!(
            "{{\"schema\":\"nnanything.nn-code.flywheel-train.v1\",\"status\":\"NO_ELIGIBLE_TRAIN_GROUPS\",\"baseModel\":{},\"trainGroups\":0,\"promoted\":false}}",
            escape_json_str(&base_model_path.to_string_lossy())
        ));
    }

    let anchor_groups = build_anchor_curriculum();
    let mut combined = Vec::with_capacity(anchor_groups.len() + db_train.len());
    combined.extend(anchor_groups.iter().cloned());
    combined.extend(db_train.iter().cloned());

    let next_ver = format!("{}-flywheel", base_model.version);
    let outcome = train_group_loss_inherited(
        &base_model,
        &combined,
        400,
        0.004,
        0.015,
        1e-5,
        &next_ver,
    )?;

    let anchor_reg = count_regressions(&base_model, &outcome.model, &anchor_groups);
    let dev_reg = count_regressions(&base_model, &outcome.model, &db_dev);
    let ver_reg = count_regressions(&base_model, &outcome.model, &db_ver);
    let new_train_eval = evaluate_groups(&outcome.model, &db_train);
    let total_reg = anchor_reg + dev_reg + ver_reg;
    let gate_passed = total_reg == 0 && new_train_eval.accuracy >= 0.999 && outcome.final_loss <= 0.01;

    let saved_cand = save_nnbin_atomic(candidate_out_nnbin, &outcome.model)?;
    if let Some(pkg) = candidate_out_pkg {
        save_unified_package_json_atomic(pkg, &saved_cand)?;
    }

    let mut promoted = false;
    if gate_passed {
        if let Some(prom) = promote_to_path {
            let mut promoted_m = saved_cand.clone();
            promoted_m.adoption = "local_default".to_string();
            save_nnbin_atomic(prom, &promoted_m)?;
            promoted = true;
        }
    }

    Ok(format!(
        "{{\"schema\":\"nnanything.nn-code.flywheel-train.v1\",\"status\":{},\"baseModel\":{},\"candidateModel\":{},\"candidateAdoption\":\"not_applied\",\"dbTrainGroups\":{},\"dbDevGroups\":{},\"dbVerificationGroups\":{},\"anchorGroups\":{},\"epochsRun\":{},\"initialLoss\":{:.6},\"finalLoss\":{:.6},\"newTrainAccuracy\":{:.4},\"regressions\":{{\"anchor\":{anchor_reg},\"dev\":{dev_reg},\"verification\":{ver_reg}}},\"gatePassed\":{gate_passed},\"promoted\":{promoted}}}",
        escape_json_str(if gate_passed { "READY_FOR_ADOPTION" } else { "HELD_REGRESSION_OR_LOSS" }),
        escape_json_str(&base_model_path.to_string_lossy()),
        escape_json_str(&candidate_out_nnbin.to_string_lossy()),
        db_train.len(),
        db_dev.len(),
        db_ver.len(),
        anchor_groups.len(),
        outcome.epochs_run,
        outcome.initial_loss,
        outcome.final_loss,
        new_train_eval.accuracy,
    ))
}

pub fn query_flywheel_status(db: &Db) -> Result<String, String> {
    let total_ep = {
        let s = db.prepare("SELECT COUNT(*) FROM episodes")?;
        if s.step()? == SQLITE_ROW { s.col_i64(0) } else { 0 }
    };
    let queued_ep = {
        let s = db.prepare("SELECT COUNT(*) FROM episodes WHERE flywheel_queued = 1")?;
        if s.step()? == SQLITE_ROW { s.col_i64(0) } else { 0 }
    };
    let ref_steps = {
        let s = db.prepare("SELECT COUNT(*) FROM decision_steps WHERE gate_refused IS NOT NULL")?;
        if s.step()? == SQLITE_ROW { s.col_i64(0) } else { 0 }
    };
    let labeled_rows = {
        let s = db.prepare("SELECT COUNT(*) FROM decision_steps WHERE oracle_allowed IS NOT NULL")?;
        if s.step()? == SQLITE_ROW { s.col_i64(0) } else { 0 }
    };
    Ok(format!(
        "{{\"schema\":\"nnanything.nn-code.flywheel-status.v1\",\"totalEpisodes\":{total_ep},\"queuedEpisodes\":{queued_ep},\"gateRefusals\":{ref_steps},\"labeledCandidateRows\":{labeled_rows}}}"
    ))
}
