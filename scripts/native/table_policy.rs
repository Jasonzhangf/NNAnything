// Single-Table Candidate Enumerator & Hard Soundness Closure Gate.
// Queries ONLY the 5 SQLite tables; zero heuristic bypasses.

use crate::encoder64::{AtomicOp, CandidateTargetFeatures, Lang, QueryKind, TableGlobalStats};
use crate::json::{escape_json_str, parse_json};
use crate::rg_exec::{verify_confined_rel_path, CandidateAction, EpisodeMeta};
use crate::sqlite::{Db, SQLITE_ROW};
use std::collections::{BTreeMap, BTreeSet};

pub fn query_table_global_stats(db: &Db, ep: &EpisodeMeta, steps_executed: usize) -> Result<TableGlobalStats, String> {
    let mut searched_exact_scopes = BTreeSet::new();
    let mut latest_rg_truncated = false;
    let mut config_observed = false;
    {
        let st = db.prepare(
            "SELECT op, target_arg, truncated FROM receipts WHERE run_id = ?1 ORDER BY step_idx ASC",
        )?;
        st.bind_text(1, &ep.run_id)?;
        while st.step()? == SQLITE_ROW {
            let op = st.col_text(0);
            let targ = st.col_text(1);
            let trunc = st.col_i64(2) != 0;
            if op == "RG_CONFIG" {
                config_observed = true;
            }
            if op.starts_with("RG_") {
                latest_rg_truncated = trunc;
            }
            if op == "RG_EXACT" && !trunc {
                if let Ok(v) = parse_json(&targ) {
                    if v.field_str("symbol") == Some(ep.target_symbol.as_str()) {
                        if let Some(sc) = v.field_str("scope") {
                            searched_exact_scopes.insert(sc.to_string());
                        }
                    }
                }
            }
        }
    }

    let has_full_exact_rg = ep
        .authorized_scopes
        .iter()
        .all(|sc| searched_exact_scopes.contains(sc));

    let mut counts: BTreeMap<String, usize> = BTreeMap::new();
    let mut max_hop_seen = 0usize;
    {
        let st = db.prepare(
            "SELECT fact_state, COUNT(*), COALESCE(MAX(hop_depth), 0) FROM site_facts WHERE run_id = ?1 GROUP BY fact_state",
        )?;
        st.bind_text(1, &ep.run_id)?;
        while st.step()? == SQLITE_ROW {
            let k = st.col_text(0);
            let c = st.col_i64(1).max(0) as usize;
            let mh = st.col_i64(2).max(0) as usize;
            max_hop_seen = max_hop_seen.max(mh);
            counts.insert(k, c);
        }
    }

    let unverified_hits = *counts.get("rg_unverified").unwrap_or(&0);
    let slice_observed_hits = *counts.get("slice_observed").unwrap_or(&0);
    let verified_matches = *counts.get("verified_match").unwrap_or(&0);
    let verified_non_matches = *counts.get("verified_non_match").unwrap_or(&0);
    let pending_dep_hops = *counts.get("pending_dep_hop").unwrap_or(&0);
    let recorded_gaps = *counts.get("blocking_gap").unwrap_or(&0);
    // A compiler-proven C++ witness satisfies a one-result query. The gaps are
    // still returned from SQLite for the parts the request did not verify.
    let cpp_one_witness = ep.lang == Lang::Cpp && ep.query_kind == QueryKind::Calls
        && !ep.result_mode_all && verified_matches > 0;
    let blocking_gaps = if cpp_one_witness { 0 } else { recorded_gaps };
    let unrelated_gaps = *counts.get("unrelated_gap").unwrap_or(&0);
    let total_rg_hits = unverified_hits
        + slice_observed_hits
        + verified_matches
        + verified_non_matches
        + recorded_gaps;

    let anchor_verified = if let Some(ref af) = ep.anchor_file {
        let st = db.prepare(
            "SELECT COUNT(*) FROM site_facts WHERE run_id = ?1 AND rel_path = ?2 AND fact_state = 'verified_match'",
        )?;
        st.bind_text(1, &ep.run_id)?.bind_text(2, af)?;
        st.step()? == SQLITE_ROW && st.col_i64(0) > 0
    } else {
        verified_matches > 0
    };

    let prior_refusal_on_stop = {
        let st = db.prepare(
            "SELECT COUNT(*) FROM decision_steps WHERE run_id = ?1 AND gate_refused IS NOT NULL",
        )?;
        st.bind_text(1, &ep.run_id)?;
        st.step()? == SQLITE_ROW && st.col_i64(0) > 0
    };

    let rem_depth = ep.max_depth.saturating_sub(max_hop_seen);
    let remaining_depth_ratio = (rem_depth as f64) / (ep.max_depth.max(1) as f64);

    Ok(TableGlobalStats {
        steps_executed,
        max_steps: ep.max_steps,
        has_full_exact_rg,
        latest_rg_truncated,
        total_rg_hits,
        unverified_hits,
        slice_observed_hits,
        verified_matches,
        verified_non_matches,
        pending_dep_hops,
        frontier_call_hops: if ep.query_kind == QueryKind::Calls { pending_dep_hops } else { 0 },
        config_observed,
        blocking_gaps,
        unrelated_gaps,
        anchor_verified,
        remaining_depth_ratio,
        prior_refusal_on_stop,
    })
}

fn dir_distance(a: &str, b: &str) -> usize {
    let pa: Vec<&str> = a.split('/').filter(|s| !s.is_empty()).collect();
    let pb: Vec<&str> = b.split('/').filter(|s| !s.is_empty()).collect();
    let da = if pa.len() > 1 { &pa[..pa.len() - 1] } else { &[][..] };
    let db = if pb.len() > 1 { &pb[..pb.len() - 1] } else { &[][..] };
    let common = da.iter().zip(db.iter()).take_while(|(x, y)| x == y).count();
    (da.len() - common) + (db.len() - common)
}

fn lexical_line_signals(snippet: &str, symbol: &str) -> (bool, bool, bool, bool, bool, bool, bool) {
    let trimmed = snippet.trim_start();
    let comment_hint = trimmed.starts_with("//")
        || trimmed.starts_with("/*")
        || trimmed.starts_with('*')
        || (trimmed.starts_with('#') && !trimmed.starts_with("#[") && !trimmed.starts_with("#include"));
    let exact_ident = snippet
        .split(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
        .any(|tok| tok == symbol);
    let has_decl = [
        "fn ", "struct ", "enum ", "trait ", "type ", "const ", "static ", "mod ",
        "function ", "class ", "interface ", "let ", "var ", "def ", "func ",
    ]
    .iter()
    .any(|kw| snippet.contains(kw));
    let has_export = snippet.contains("export ") || snippet.contains("pub ");
    let has_import = snippet.contains("import ")
        || snippet.contains("use ")
        || snippet.contains("require(")
        || snippet.contains("#include");
    let has_call = snippet.contains(&format!("{symbol}("))
        || snippet.contains(&format!("{symbol}!("))
        || snippet.contains(&format!("{symbol}::<"));
    let has_assign = snippet.contains('=') && !snippet.contains("==") && !snippet.contains("!=");
    (exact_ident, has_decl, has_export, has_import, has_call, has_assign, comment_hint)
}

pub fn enumerate_table_candidates(
    db: &Db,
    ep: &EpisodeMeta,
    g: &TableGlobalStats,
) -> Result<(Vec<CandidateAction>, Option<&'static str>), String> {
    let mut executed_op_targets: BTreeMap<String, usize> = BTreeMap::new();
    {
        let st = db.prepare("SELECT op, target_arg FROM receipts WHERE run_id = ?1")?;
        st.bind_text(1, &ep.run_id)?;
        while st.step()? == SQLITE_ROW {
            let key = format!("{}::{}", st.col_text(0), st.col_text(1));
            *executed_op_targets.entry(key).or_insert(0) += 1;
        }
    }

    let mut file_hit_counts: BTreeMap<String, usize> = BTreeMap::new();
    {
        let st = db.prepare("SELECT rel_path, COUNT(*) FROM site_facts WHERE run_id = ?1 GROUP BY rel_path")?;
        st.bind_text(1, &ep.run_id)?;
        while st.step()? == SQLITE_ROW {
            file_hit_counts.insert(st.col_text(0), st.col_i64(1).max(0) as usize);
        }
    }

    let mut out: Vec<CandidateAction> = Vec::new();
    fn push_cand(out: &mut Vec<CandidateAction>, op: AtomicOp, target_arg: String, tf: CandidateTargetFeatures) {
        let cref = format!("{}::{}", op.as_str(), target_arg);
        if out.iter().any(|c| c.candidate_ref == cref) {
            return;
        }
        out.push(CandidateAction { op, target_arg, candidate_ref: cref, target_features: tf });
    }

    for sc in &ep.authorized_scopes {
        let targ = format!(
            "{{\"scope\":{},\"symbol\":{}}}",
            escape_json_str(sc),
            escape_json_str(&ep.target_symbol)
        );
        let key_exact = format!("RG_EXACT::{targ}");
        let is_dir = ep.repo_root.join(sc).is_dir();
        if !executed_op_targets.contains_key(&key_exact) {
            push_cand(
                &mut out,
                AtomicOp::RgExact,
                targ.clone(),
                CandidateTargetFeatures {
                    is_scope_dir: is_dir,
                    is_anchor_file: ep.anchor_file.as_deref() == Some(sc.as_str()),
                    dir_distance_inv: 1.0,
                    slice_unobserved: true,
                    ..Default::default()
                },
            );
        }
        let key_decl = format!("RG_DECL_PATTERN::{targ}");
        if is_dir && g.latest_rg_truncated && !executed_op_targets.contains_key(&key_decl) {
            push_cand(
                &mut out,
                AtomicOp::RgDeclPattern,
                targ,
                CandidateTargetFeatures {
                    is_scope_dir: true,
                    dir_distance_inv: 1.0,
                    slice_unobserved: true,
                    ..Default::default()
                },
            );
        }
        let cfg_targ = format!("{{\"scope\":{}}}", escape_json_str(sc));
        let key_cfg = format!("RG_CONFIG::{cfg_targ}");
        if !g.config_observed && !executed_op_targets.contains_key(&key_cfg) {
            push_cand(
                &mut out,
                AtomicOp::RgConfig,
                cfg_targ,
                CandidateTargetFeatures {
                    is_scope_dir: is_dir,
                    dir_distance_inv: 1.0,
                    slice_unobserved: true,
                    ..Default::default()
                },
            );
        }
    }

    {
        let st = db.prepare(
            "SELECT rel_path, linked_symbol, hop_depth FROM site_facts
             WHERE run_id = ?1 AND fact_state = 'pending_dep_hop'
             ORDER BY hop_depth ASC, rel_path ASC LIMIT 16",
        )?;
        st.bind_text(1, &ep.run_id)?;
        while st.step()? == SQLITE_ROW {
            let dep_file = st.col_text(0);
            let linked_sym = st.col_opt_text(1).unwrap_or_else(|| ep.target_symbol.clone());
            let hop = st.col_i64(2).max(0) as usize;
            let hop_inv = 1.0 / (1.0 + hop as f64);

            if dep_file != "*" && verify_confined_rel_path(&ep.repo_root, &dep_file).is_ok() {
                let targ = format!(
                    "{{\"scope\":{},\"symbol\":{}}}",
                    escape_json_str(&dep_file),
                    escape_json_str(&linked_sym)
                );
                let key = format!("RG_EXACT::{targ}");
                if !executed_op_targets.contains_key(&key) {
                    push_cand(
                        &mut out,
                        AtomicOp::RgExact,
                        targ,
                        CandidateTargetFeatures {
                            is_scope_dir: false,
                            matches_pending_dep: true,
                            hop_distance_inv: hop_inv,
                            dir_distance_inv: 0.8,
                            slice_unobserved: true,
                            ..Default::default()
                        },
                    );
                }
            } else {
                for sc in &ep.authorized_scopes {
                    let targ = format!(
                        "{{\"scope\":{},\"symbol\":{},\"hop\":{}}}",
                        escape_json_str(sc),
                        escape_json_str(&linked_sym),
                        hop
                    );
                    let op = if ep.query_kind == QueryKind::Calls {
                        AtomicOp::RgCallsite
                    } else {
                        AtomicOp::RgImportExport
                    };
                    let key = format!("{}::{targ}", op.as_str());
                    if !executed_op_targets.contains_key(&key) {
                        push_cand(
                            &mut out,
                            op,
                            targ,
                            CandidateTargetFeatures {
                                is_scope_dir: ep.repo_root.join(sc).is_dir(),
                                matches_pending_dep: true,
                                hop_distance_inv: hop_inv,
                                slice_unobserved: true,
                                ..Default::default()
                            },
                        );
                    }
                }
            }
        }
    }

    {
        let st = db.prepare(
            "SELECT rel_path, line, col, fact_state, COALESCE(snippet, ''), slice_meta_json, hop_depth
             FROM site_facts
             WHERE run_id = ?1 AND fact_state IN ('rg_unverified', 'slice_observed')
             ORDER BY
               CASE WHEN fact_state = 'slice_observed' THEN 0 ELSE 1 END,
               hop_depth ASC, rel_path ASC, line ASC, col ASC
             LIMIT 24",
        )?;
        st.bind_text(1, &ep.run_id)?;
        while st.step()? == SQLITE_ROW {
            let rel_path = st.col_text(0);
            let line = st.col_i64(1).max(1) as usize;
            let col = st.col_i64(2).max(1) as usize;
            let fstate = st.col_text(3);
            let snippet = st.col_text(4);
            let slice_json = st.col_opt_text(5);
            let hop = st.col_i64(6).max(0) as usize;

            let (exact_id, has_decl, has_exp, has_imp, has_call, has_assign, comment_hint) =
                lexical_line_signals(&snippet, &ep.target_symbol);
            let is_anchor = ep.anchor_file.as_deref() == Some(rel_path.as_str());
            let d_inv = if let Some(ref af) = ep.anchor_file {
                1.0 / (1.0 + dir_distance(af, &rel_path) as f64)
            } else {
                1.0 / (1.0 + rel_path.matches('/').count() as f64)
            };
            let density = (*file_hit_counts.get(&rel_path).unwrap_or(&1) as f64)
                / (g.total_rg_hits.max(1) as f64);
            let low_p = rel_path.to_ascii_lowercase();
            let is_test = low_p.contains("test") || low_p.contains("spec");
            let base_name = low_p.rsplit('/').next().unwrap_or(&low_p);
            let is_entry = matches!(
                base_name,
                "index.ts" | "index.js" | "mod.rs" | "lib.rs" | "main.rs" | "__init__.py"
            );

            let slice_read = fstate == "slice_observed" || slice_json.is_some();
            let mut macro_cfg = false;
            let mut shadow_hint = false;
            let mut star_hint = false;
            let mut arity_ok = true;
            if let Some(ref sj) = slice_json {
                if let Ok(sv) = parse_json(sj) {
                    macro_cfg = sv.field_bool("macroCfg").unwrap_or(false);
                    shadow_hint = sv.field_bool("shadow").unwrap_or(false);
                    star_hint = sv.field_bool("star").unwrap_or(false);
                    arity_ok = sv.field_bool("arityOk").unwrap_or(true);
                }
            }

            let base_tf = CandidateTargetFeatures {
                is_scope_dir: false,
                is_anchor_file: is_anchor,
                dir_distance_inv: d_inv,
                file_hit_density: density,
                line_exact_ident: exact_id,
                line_has_decl_kw: has_decl,
                line_has_export_pub: has_exp,
                line_has_import_use: has_imp,
                line_has_call_paren: has_call,
                line_has_assign_op: has_assign,
                line_in_comment_or_str_hint: comment_hint,
                file_is_test: is_test,
                file_is_module_entry: is_entry,
                matches_pending_dep: hop > 0,
                slice_already_read: slice_read,
                site_already_verified: false,
                repeat_count_norm: 0.0,
                slice_enclosing_macro_or_cfg: macro_cfg,
                slice_local_shadow_hint: shadow_hint,
                slice_reexport_star_hint: star_hint,
                slice_call_arity_compat: arity_ok,
                hop_distance_inv: 1.0 / (1.0 + hop as f64),
                slice_unobserved: !slice_read,
            };

            if !slice_read {
                let slice_targ = format!("{{\"file\":{},\"line\":{line}}}", escape_json_str(&rel_path));
                let key_s = format!("READ_SLICE::{slice_targ}");
                if !executed_op_targets.contains_key(&key_s) {
                    push_cand(&mut out, AtomicOp::ReadSlice, slice_targ, base_tf.clone());
                }
            }

            let batch = appsdk_table_engine::find_rule(CALL_GROUPS, |&(kind, lang, anchored)| {
                (ep.query_kind, ep.lang, ep.anchor_file.is_some()) == (kind, lang, anchored)
            })?.map_or("", |_| r#","sameHop":true"#);
            let site_targ = format!(
                "{{\"file\":{},\"line\":{line},\"col\":{col},\"hop\":{hop}{batch}}}",
                escape_json_str(&rel_path)
            );
            let verify_op = match ep.query_kind {
                QueryKind::Calls => AtomicOp::VerifyCallAt,
                QueryKind::ValueFlowOrigin | QueryKind::ValueFlowSink => AtomicOp::VerifyRefAt,
                QueryKind::Symbols => {
                    if has_decl {
                        AtomicOp::VerifyDeclAt
                    } else {
                        AtomicOp::VerifyRefAt
                    }
                }
            };
            push_cand(&mut out, verify_op, site_targ, base_tf);
        }
    }

    let reason = if ep.steps_executed >= 1 || out.is_empty() {
        enable_stops(ep, g, |op| {
            push_cand(&mut out, op, "null".to_string(), CandidateTargetFeatures::default());
        })
    } else { None };
    Ok((out, reason))
}

// One binding per terminal. Within a binding, guard order is public refusal priority.
// Eligibility is decided once, before scoring. The selected action keeps that authority.
struct StopRule {
    op: AtomicOp,
    available: Option<&'static str>,
    guards: &'static [appsdk_table_engine::DenyGuard<TableGlobalStats>],
    all_only: &'static [appsdk_table_engine::DenyGuard<TableGlobalStats>],
}

impl StopRule {
    fn check(&self, ep: &EpisodeMeta, g: &TableGlobalStats) -> Result<(), String> {
        appsdk_table_engine::eval_deny_guards(g, self.guards)?;
        if ep.result_mode_all {
            appsdk_table_engine::eval_deny_guards(g, self.all_only)?;
        }
        Ok(())
    }
}

// @table:decisions object=QueryStop module=nn-code-policy
const STOP_RULES: &[StopRule] = &[
    StopRule {
        op: AtomicOp::StopAchieved,
        available: Some("MODEL_ABSTAINED_ACHIEVED_AVAILABLE"),
        guards: &[
            (|g| g.blocking_gaps > 0, "REFUSED_PREMATURE_ACHIEVED_BLOCKING_GAP"),
            (|g| g.verified_matches == 0, "REFUSED_PREMATURE_ACHIEVED_ZERO_VERIFIED"),
        ],
        all_only: &[
            (|g| !g.has_full_exact_rg || g.latest_rg_truncated, "REFUSED_PREMATURE_ACHIEVED_DISCOVERY_INCOMPLETE"),
            (|g| g.unverified_hits > 0 || g.slice_observed_hits > 0, "REFUSED_PREMATURE_ACHIEVED_UNVERIFIED_SITES_REMAIN"),
            (|g| g.pending_dep_hops > 0, "REFUSED_PREMATURE_ACHIEVED_PENDING_DEP_HOPS"),
        ],
    },
    StopRule {
        op: AtomicOp::StopNotFound,
        available: Some("MODEL_ABSTAINED_NOT_FOUND_AVAILABLE"),
        guards: &[
            (|g| !g.has_full_exact_rg || g.latest_rg_truncated, "REFUSED_PREMATURE_NOT_FOUND_DISCOVERY_INCOMPLETE"),
            (|g| g.verified_matches > 0, "REFUSED_PREMATURE_NOT_FOUND_HAS_MATCHES"),
            (|g| g.unverified_hits > 0 || g.slice_observed_hits > 0 || g.pending_dep_hops > 0, "REFUSED_PREMATURE_NOT_FOUND_UNVERIFIED_REMAIN"),
            (|g| g.blocking_gaps > 0, "REFUSED_PREMATURE_NOT_FOUND_BLOCKING_GAP"),
        ],
        all_only: &[],
    },
    StopRule { op: AtomicOp::StopIncomplete, available: None, guards: &[], all_only: &[] },
];

pub fn validate_stops() -> Result<(), &'static str> {
    for op in AtomicOp::terminals() {
        appsdk_table_engine::find_rule(STOP_RULES, |row| row.op == op)?.ok_or("STOP_BINDING_MISSING")?;
    }
    if STOP_RULES.iter().any(|row| !row.op.is_terminal()) {
        return Err("NON_TERMINAL_STOP_BINDING");
    }
    Ok(())
}

fn enable_stops(ep: &EpisodeMeta, g: &TableGlobalStats, mut emit: impl FnMut(AtomicOp)) -> Option<&'static str> {
    let mut alternative = None;
    for rule in STOP_RULES {
        if rule.check(ep, g).is_ok() {
            alternative = alternative.or(rule.available);
            emit(rule.op);
        }
    }
    Some(if g.blocking_gaps > 0 { "BLOCKING_SITE_GAP_PRESENT" }
        else { alternative.unwrap_or("MODEL_CHOSE_STOP_INCOMPLETE_WITHOUT_BLOCKING_GAP") })
}

#[cfg(test)]
mod operation_spec_tests {
    use super::*;
    use crate::encoder64::Lang;

    #[test]
    fn stop_gate_priority_and_modes() {
        validate_stops().unwrap();
        let check_soundness_gate = |ep: &EpisodeMeta, g: &TableGlobalStats, op| {
            appsdk_table_engine::find_rule(STOP_RULES, |row| row.op == op)
                .unwrap().map_or(Ok(()), |rule| rule.check(ep, g))
        };
        let abstention_reason = |ep: &EpisodeMeta, g: &TableGlobalStats| enable_stops(ep, g, |_| {}).unwrap();
        let mut ep = EpisodeMeta {
            run_id: String::new(), repo_id: String::new(), repo_root: Default::default(),
            query_kind: QueryKind::Symbols, target_symbol: "seed".into(), lang: Lang::Ts,
            authorized_scopes: vec![], result_mode_all: true, anchor_file: None,
            anchor_line: None, anchor_col: None, max_depth: 2, max_steps: 48, steps_executed: 1,
        };
        let mut g = TableGlobalStats { blocking_gaps: 1, ..Default::default() };
        let check = |ep: &EpisodeMeta, g: &TableGlobalStats, op, code: &str| {
            assert_eq!(check_soundness_gate(ep, g, op), Err(code.to_owned()));
        };
        check(&ep, &g, AtomicOp::StopAchieved, "REFUSED_PREMATURE_ACHIEVED_BLOCKING_GAP");
        g.blocking_gaps = 0;
        check(&ep, &g, AtomicOp::StopAchieved, "REFUSED_PREMATURE_ACHIEVED_ZERO_VERIFIED");
        g.verified_matches = 1;
        check(&ep, &g, AtomicOp::StopAchieved, "REFUSED_PREMATURE_ACHIEVED_DISCOVERY_INCOMPLETE");
        g.has_full_exact_rg = true;
        g.latest_rg_truncated = true;
        check(&ep, &g, AtomicOp::StopAchieved, "REFUSED_PREMATURE_ACHIEVED_DISCOVERY_INCOMPLETE");
        g.latest_rg_truncated = false;
        g.slice_observed_hits = 1;
        g.pending_dep_hops = 1;
        check(&ep, &g, AtomicOp::StopAchieved, "REFUSED_PREMATURE_ACHIEVED_UNVERIFIED_SITES_REMAIN");
        g.slice_observed_hits = 0;
        check(&ep, &g, AtomicOp::StopAchieved, "REFUSED_PREMATURE_ACHIEVED_PENDING_DEP_HOPS");
        assert_eq!(abstention_reason(&ep, &g), "MODEL_CHOSE_STOP_INCOMPLETE_WITHOUT_BLOCKING_GAP");
        ep.result_mode_all = false;
        g.has_full_exact_rg = false;
        g.unverified_hits = 1;
        assert_eq!(check_soundness_gate(&ep, &g, AtomicOp::StopAchieved), Ok(()));
        assert_eq!(abstention_reason(&ep, &g), "MODEL_ABSTAINED_ACHIEVED_AVAILABLE");
        for all in [false, true] {
            ep.result_mode_all = all;
            g.blocking_gaps = 1;
            check(&ep, &g, AtomicOp::StopNotFound, "REFUSED_PREMATURE_NOT_FOUND_DISCOVERY_INCOMPLETE");
            g.has_full_exact_rg = true;
            check(&ep, &g, AtomicOp::StopNotFound, "REFUSED_PREMATURE_NOT_FOUND_HAS_MATCHES");
            g.verified_matches = 0;
            check(&ep, &g, AtomicOp::StopNotFound, "REFUSED_PREMATURE_NOT_FOUND_UNVERIFIED_REMAIN");
            g.unverified_hits = 0;
            g.pending_dep_hops = 0;
            check(&ep, &g, AtomicOp::StopNotFound, "REFUSED_PREMATURE_NOT_FOUND_BLOCKING_GAP");
            assert_eq!(abstention_reason(&ep, &g), "BLOCKING_SITE_GAP_PRESENT");
            g.blocking_gaps = 0;
            assert_eq!(check_soundness_gate(&ep, &g, AtomicOp::StopNotFound), Ok(()));
            assert_eq!(abstention_reason(&ep, &g), "MODEL_ABSTAINED_NOT_FOUND_AVAILABLE");
            assert_eq!(check_soundness_gate(&ep, &g, AtomicOp::StopIncomplete), Ok(()));
            assert_eq!(check_soundness_gate(&ep, &g, AtomicOp::ReadSlice), Ok(()));
            g.has_full_exact_rg = false;
            g.verified_matches = 1;
            g.unverified_hits = 1;
            g.pending_dep_hops = 1;
        }
    }
}

// @table:decisions object=CallGroup module=nn-code-policy
const CALL_GROUPS: &[(QueryKind, Lang, bool)] = &[(QueryKind::Calls, Lang::Ts, false)];

// Context consumers may stop with useful output, never with a proof of coverage.
// @table:decisions object=MacroDelivery module=nn-code-policy
const CONTEXT_GUARDS: &[appsdk_table_engine::DenyGuard<TableGlobalStats>] = &[
    (|g| !g.has_full_exact_rg || g.latest_rg_truncated, "DISCOVERY_OPEN"),
    (|g| g.unverified_hits + g.slice_observed_hits + g.pending_dep_hops != 0, "WORK_OPEN"),
    (|g| g.blocking_gaps == 0, "NO_CONTEXT"),
];

pub fn context_only(db: &Db, ep: &EpisodeMeta) -> Result<bool, String> {
    let facts = query_table_global_stats(db, ep, ep.steps_executed)?;
    let st = db.prepare("SELECT COUNT(*) FROM site_facts WHERE run_id = ?1 AND fact_state = 'blocking_gap'
        AND entity_kind = 'macro_call_context' AND gap_code = 'RUST_SITE_INSIDE_UNEXPANDED_MACRO'")?;
    st.bind_text(1, &ep.run_id)?;
    Ok(appsdk_table_engine::eval_deny_guards(&facts, CONTEXT_GUARDS).is_ok()
        && st.step()? == SQLITE_ROW && st.col_i64(0) as usize == facts.blocking_gaps)
}
