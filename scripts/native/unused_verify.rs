//! Deterministic zero-consumer ablation verifier (`nn-code unused`).
//!
//! Architecture ("Skeleton + Operators + Configuration"):
//! - Guarantee: 100% deterministic proof ("保证精度是必须的，不能保证精度的不要做").
//!   `NNBIN v2` `op-symbol-disambig` FiLM micro-chip ONLY orders candidate file probes so live
//!   consumers short-circuit in 1 step (`earlyStoppedOnWitness = true`); it never alters the truth
//!   set. Any unexpanded opaque macro, unresolved module/member binding, barrel wildcard re-export,
//!   or ambiguous multi-declaration returns `RC=2` (`status: "incomplete"`) with explicit `gaps[]`.
//! - 4-node SESE DAG (`workflows/code-unused-verify.graph.json`):
//!   1. `ResolveDeclarationAnchors` (`nn-code.unused-resolve-declarations`)
//!   2. `VerifyCodeConsumersWithEarlyStop` (`nn-code.unused-verify-consumers`)
//!   3. `ProbeStructuredConfigBindings` (`nn-code.unused-probe-configs`)
//!   4. `EmitUnusedProofReport` (`nn-code.unused-emit-report`)

use super::*;
use crate::adaptive_check::{is_line_in_test_context, is_path_obviously_test};
use crate::ast_verify::{resolve_module_candidates, verify_prepared_site_ast, PreparedSiteAst};
use crate::encoder64::{
    features_to_blob, AtomicOp, CandidateTargetFeatures, Lang, QueryKind, TableGlobalStats,
};
use crate::modular_chips::{project_live_boundary, OperatorId};
use crate::rg_exec::{
    normalize_rel_path, resolve_rg_bin, run_rg_json, verify_confined_rel_path, CandidateAction,
    EpisodeMeta, RgMatchMode,
};
use pipeline_runtime::{Operator, OperatorContext, Registry, ValueType};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::process::Command;
use std::sync::mpsc;

const DEFAULT_UNUSED_MAX_STEPS: usize = 64;
const MAX_UNUSED_STEPS: usize = 256;
const CONFIG_REF_CAP: usize = 64;

// @table:protocols object=UnusedVerifyArg module=nn-code protocol=unused-v1
const UNUSED_OPTIONS: &[(&str, bool)] = &[
    ("--repo", true),
    ("--scope", true),
    ("--symbol", true),
    ("--language", true),
    ("--anchor-file", true),
    ("--anchor-line", true),
    ("--max-steps", true),
    ("--chips-dir", true),
    ("--foundry-dir", true),
    ("--db-path", true),
    ("--caller", true),
    ("--ignore-tests", false),
    ("--include-public-api", false),
    ("--compact", false),
    ("--with-trace", false),
];

// Lockfiles and governance ledgers excluded from declarative runtime config scans.
const EXCLUDED_CONFIG_FILES: &[&str] = &[
    "Cargo.lock",
    "package-lock.json",
    "pnpm-lock.yaml",
    "yarn.lock",
    "bun.lockb",
    ".appsdk/requirements.json",
];

// Exhaustive 16-row decision matrix evaluated via `appsdk_table_engine::decide`:
// (anchor_resolved, has_live_code_consumer, has_config_ref, has_blocking_gap) -> (verdict, unused)
const UNUSED_VERDICT_RULES: &[((bool, bool, bool, bool), (&str, bool))] = &[
    ((false, false, false, false), ("declaration_not_found", false)),
    ((false, false, false, true), ("incomplete_gap", false)),
    ((false, false, true, false), ("in_use_config", false)),
    ((false, false, true, true), ("in_use_config", false)),
    ((false, true, false, false), ("in_use_code", false)),
    ((false, true, false, true), ("in_use_code", false)),
    ((false, true, true, false), ("in_use_code", false)),
    ((false, true, true, true), ("in_use_code", false)),
    ((true, true, false, false), ("in_use_code", false)),
    ((true, true, false, true), ("in_use_code", false)),
    ((true, true, true, false), ("in_use_code", false)),
    ((true, true, true, true), ("in_use_code", false)),
    ((true, false, true, false), ("in_use_config", false)),
    ((true, false, true, true), ("in_use_config", false)),
    ((true, false, false, true), ("incomplete_gap", false)),
    ((true, false, false, false), ("proven_unused", true)),
];

#[derive(Clone, Debug)]
struct UnusedRequest {
    repo_root: PathBuf,
    scopes: Vec<String>,
    symbols: Vec<String>,
    explicit_lang: Option<Lang>,
    anchor_file: Option<String>,
    anchor_line: Option<usize>,
    ignore_tests: bool,
    include_public_api: bool,
    max_steps: usize,
    chips_dir: Option<String>,
    foundry_dir: Option<String>,
    compact: bool,
    with_trace: bool,
    caller: String,
}

impl UnusedRequest {
    fn parse(argv: &[String], default_caller: &str) -> Result<Self, String> {
        let mut repo_raw = ".".to_string();
        let mut scope_args = Vec::new();
        let mut symbol_args = Vec::new();
        let mut lang_raw: Option<String> = None;
        let mut anchor_file_raw: Option<String> = None;
        let mut anchor_line: Option<usize> = None;
        let mut ignore_tests = false;
        let mut include_public_api = false;
        let mut max_steps = DEFAULT_UNUSED_MAX_STEPS;
        let mut chips_dir = None;
        let mut foundry_dir = None;
        let mut compact = false;
        let mut with_trace = false;
        let mut caller = default_caller.to_string();

        let mut i = 0usize;
        while i < argv.len() {
            let flag = argv[i].as_str();
            let Some(&(_, takes_val)) = UNUSED_OPTIONS.iter().find(|(name, _)| *name == flag) else {
                return Err(format!("unknown unused flag: {flag}"));
            };
            if !takes_val {
                match flag {
                    "--ignore-tests" => ignore_tests = true,
                    "--include-public-api" => include_public_api = true,
                    "--compact" => compact = true,
                    "--with-trace" => with_trace = true,
                    _ => {}
                }
                i += 1;
                continue;
            }
            let Some(val) = argv.get(i + 1) else {
                return Err(format!("missing value for {flag}"));
            };
            match flag {
                "--repo" => repo_raw = val.clone(),
                "--scope" => scope_args.push(val.clone()),
                "--symbol" => symbol_args.push(val.clone()),
                "--language" => lang_raw = Some(val.clone()),
                "--anchor-file" => anchor_file_raw = Some(val.clone()),
                "--anchor-line" => {
                    anchor_line = Some(
                        val.parse::<usize>()
                            .ok()
                            .filter(|&n| n >= 1)
                            .ok_or("--anchor-line must be >= 1")?,
                    );
                }
                "--max-steps" => {
                    max_steps = val
                        .parse::<usize>()
                        .ok()
                        .filter(|n| (1..=MAX_UNUSED_STEPS).contains(n))
                        .ok_or_else(|| format!("--max-steps must be in 1..={MAX_UNUSED_STEPS}"))?;
                }
                "--chips-dir" => chips_dir = Some(val.clone()),
                "--foundry-dir" => foundry_dir = Some(val.clone()),
                "--caller" => caller = val.clone(),
                "--db-path" => {}
                _ => {}
            }
            i += 2;
        }

        let symbols = split_csv(&symbol_args);
        if symbols.is_empty() {
            return Err("MISSING_SYMBOL: --symbol is required for nn-code unused".to_string());
        }
        if symbols.iter().any(|s| {
            s.is_empty() || !s.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
        }) {
            return Err("INVALID_SYMBOL: --symbol must contain valid identifier names".to_string());
        }
        if (anchor_file_raw.is_some() || anchor_line.is_some()) && symbols.len() > 1 {
            return Err("--anchor-file / --anchor-line requires a single --symbol".to_string());
        }
        if anchor_line.is_some() && anchor_file_raw.is_none() {
            return Err("--anchor-line requires --anchor-file".to_string());
        }

        let explicit_lang = match lang_raw {
            Some(ref raw) => {
                let Some(l) = Lang::from_alias(raw).filter(|l| *l != Lang::ConfigOrOther) else {
                    return Err(format!("UNSUPPORTED_LANGUAGE: {raw}"));
                };
                Some(l)
            }
            None => None,
        };

        let repo_root = fs::canonicalize(&repo_raw)
            .map_err(|e| format!("cannot access --repo {repo_raw}: {e}"))?;
        if !repo_root.is_dir() {
            return Err("--repo must be a directory".to_string());
        }

        let raw_scopes = if scope_args.is_empty() {
            vec![".".to_string()]
        } else {
            split_csv(&scope_args)
        };
        let mut scopes = Vec::new();
        for sc in &raw_scopes {
            if Path::new(sc).is_absolute() {
                return Err(format!("SANDBOX_ESCAPE: expected relative scope, got {sc}"));
            }
            let norm = normalize_rel_path(&repo_root, sc)
                .ok_or_else(|| format!("SANDBOX_ESCAPE: scope escapes repo: {sc}"))?;
            verify_confined_rel_path(&repo_root, &norm)?;
            if !scopes.contains(&norm) {
                scopes.push(norm);
            }
        }

        let anchor_file = match anchor_file_raw {
            Some(ref af) => {
                if Path::new(af).is_absolute() {
                    return Err("SANDBOX_ESCAPE: --anchor-file must be repo-relative".to_string());
                }
                let norm = normalize_rel_path(&repo_root, af)
                    .ok_or_else(|| format!("SANDBOX_ESCAPE: --anchor-file escapes repo: {af}"))?;
                let abs = verify_confined_rel_path(&repo_root, &norm)?;
                if !abs.is_file() {
                    return Err(format!("INVALID_ANCHOR_FILE: {norm}"));
                }
                Some(norm)
            }
            None => None,
        };

        Ok(Self {
            repo_root,
            scopes,
            symbols,
            explicit_lang,
            anchor_file,
            anchor_line,
            ignore_tests,
            include_public_api,
            max_steps,
            chips_dir,
            foundry_dir,
            compact,
            with_trace,
            caller,
        })
    }
}

struct UnusedRuntimeEnv<'a> {
    session: &'a mut CodeSession,
    req: UnusedRequest,
    run_id: String,
    repo_id: String,
    disambig_chip: Option<Model>,
    step_idx: usize,
    child_run_ids: Vec<String>,
    micro_chip_used: bool,
}

fn flatten_child_verify_output(val: &Value) -> (Vec<Value>, Vec<Value>, Vec<String>, bool) {
    let mut matches = Vec::new();
    let mut gaps = Vec::new();
    let mut run_ids = Vec::new();
    let mut incomplete = false;

    if let Some(arr) = val.get("resultsByLanguage").and_then(Value::as_array) {
        for sub in arr {
            let (m, g, r, inc) = flatten_child_verify_output(sub);
            matches.extend(m);
            gaps.extend(g);
            run_ids.extend(r);
            incomplete |= inc;
        }
        return (matches, gaps, run_ids, incomplete);
    }

    if let Some(rid) = val.get("runId").and_then(Value::as_str) {
        run_ids.push(rid.to_string());
    }
    let status = val.get("status").and_then(Value::as_str).unwrap_or("");
    if matches!(status, "incomplete" | "rejected") {
        incomplete = true;
    }
    if let Some(arr) = val.get("verifiedMatches").and_then(Value::as_array) {
        matches.extend(arr.iter().cloned());
    }
    if let Some(arr) = val.get("gaps").and_then(Value::as_array) {
        gaps.extend(arr.iter().cloned());
    }
    if let Some(arr) = val.get("unverifiedCandidates").and_then(Value::as_array) {
        if !arr.is_empty() {
            incomplete = true;
        }
    }
    (matches, gaps, run_ids, incomplete)
}

fn extract_quoted_from_line(line: &str) -> Option<String> {
    for q in ['"', '\''] {
        if let Some(s) = line.find(q) {
            if let Some(e) = line[s + 1..].find(q) {
                let spec = &line[s + 1..s + 1 + e];
                if !spec.is_empty() {
                    return Some(spec.to_string());
                }
            }
        }
    }
    None
}

fn rank_candidate_files_with_chip(
    env: &mut UnusedRuntimeEnv<'_>,
    symbol: &str,
    decl_file: &str,
    lang: Lang,
    file_groups: &[(String, Vec<(usize, usize, String)>)],
) -> Result<Vec<usize>, String> {
    if file_groups.len() <= 1 {
        return Ok((0..file_groups.len()).collect());
    }

    let mut cands = Vec::with_capacity(file_groups.len());
    for (rel_file, hits) in file_groups {
        let is_test = is_path_obviously_test(rel_file);
        let is_decl_file = rel_file == decl_file;
        let has_call = hits.iter().any(|(_, _, snip)| {
            snip.contains(&format!("{symbol}(")) || snip.contains(&format!("{symbol}::<"))
        });
        let has_import = hits.iter().any(|(_, _, snip)| {
            snip.contains("import ") || snip.contains("use ") || snip.contains("export ")
        });
        let all_comments = hits.iter().all(|(_, _, snip)| {
            let t = snip.trim_start();
            t.starts_with("//") || t.starts_with("/*") || t.starts_with('*') || t.starts_with('#')
        });
        let first_line = hits.first().map(|h| h.0).unwrap_or(1);
        let first_col = hits.first().map(|h| h.1).unwrap_or(1);
        let targ = object!({
            "file": rel_file,
            "line": first_line,
            "col": first_col,
            "symbol": symbol,
        })
        .to_string();
        cands.push(CandidateAction {
            op: AtomicOp::VerifyRefAt,
            candidate_ref: format!("VERIFY_REF_AT::{targ}"),
            target_arg: targ,
            target_features: CandidateTargetFeatures {
                is_scope_dir: false,
                is_anchor_file: is_decl_file,
                dir_distance_inv: if is_decl_file { 0.4 } else { 0.9 },
                file_hit_density: (hits.len().min(16) as f64) / 16.0,
                line_exact_ident: true,
                line_has_decl_kw: is_decl_file,
                line_has_export_pub: has_import,
                line_has_import_use: has_import,
                line_has_call_paren: has_call,
                line_in_comment_or_str_hint: all_comments,
                file_is_test: is_test,
                slice_already_read: true,
                slice_unobserved: false,
                slice_call_arity_compat: has_call,
                ..Default::default()
            },
        });
    }

    let ep_stub = EpisodeMeta {
        run_id: env.run_id.clone(),
        repo_id: env.repo_id.clone(),
        repo_root: env.req.repo_root.clone(),
        query_kind: QueryKind::Symbols,
        target_symbol: symbol.to_string(),
        lang,
        authorized_scopes: env.req.scopes.clone(),
        result_mode_all: false,
        anchor_file: Some(decl_file.to_string()),
        anchor_line: None,
        anchor_col: None,
        max_depth: 1,
        max_steps: env.req.max_steps,
        steps_executed: env.step_idx,
    };
    let facts_stub = TableGlobalStats {
        steps_executed: env.step_idx,
        max_steps: env.req.max_steps,
        has_full_exact_rg: true,
        unverified_hits: cands.len(),
        ..Default::default()
    };

    let (goal16, vectors64) =
        project_live_boundary(OperatorId::SymbolDisambig, &ep_stub, false, &facts_stub, &cands);

    let mut scores = vec![0.0f64; cands.len()];
    if let Some(ref chip) = env.disambig_chip {
        let mut raw = Vec::with_capacity(cands.len());
        if nn_native::policy::rank64_film(
            chip,
            &goal16,
            vectors64.iter().map(Some),
            |_, s| raw.push(s),
        )
        .is_ok()
            && raw.len() == cands.len()
        {
            env.micro_chip_used = true;
            scores = raw;
        }
    }

    // Small deterministic tie-break preference so production external call/import files precede
    // test files and the declaration file itself when neural scores tie.
    let mut order: Vec<usize> = (0..file_groups.len()).collect();
    order.sort_by(|&a, &b| {
        let fa = &cands[a].target_features;
        let fb = &cands[b].target_features;
        let prio = |tf: &CandidateTargetFeatures| -> i32 {
            let mut p = 0;
            if !tf.is_anchor_file {
                p += 4;
            }
            if !tf.file_is_test || !env.req.ignore_tests {
                p += 2;
            }
            if tf.line_has_call_paren || tf.line_has_import_use {
                p += 2;
            }
            if tf.line_in_comment_or_str_hint {
                p -= 3;
            }
            p
        };
        prio(fb)
            .cmp(&prio(fa))
            .then_with(|| scores[b].total_cmp(&scores[a]))
            .then_with(|| a.cmp(&b))
    });

    let best_idx = order[0];
    let cur_step = env.step_idx;
    let costs_entries: Vec<String> = (0..cands.len())
        .map(|idx| {
            if idx == best_idx {
                "{\"steps\":1}".to_string()
            } else {
                "null".to_string()
            }
        })
        .collect();
    let costs_json = format!("[{}]", costs_entries.join(","));

    for (c_idx, (cand, vec64)) in cands.iter().zip(vectors64.iter()).enumerate() {
        let ins = env.session.db.prepare(
            "INSERT INTO decision_steps (
               run_id, step_idx, cand_idx, candidate_ref, op, target_arg,
               features_blob, model_score, is_selected, gate_refused, candidate_costs_json
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, NULL, ?10)",
        )?;
        ins.bind_text(1, &env.run_id)?
            .bind_i64(2, cur_step as i64)?
            .bind_i64(3, c_idx as i64)?
            .bind_text(4, &cand.candidate_ref)?
            .bind_text(5, cand.op.as_str())?
            .bind_text(6, &cand.target_arg)?
            .bind_blob(7, &features_to_blob(vec64))?
            .bind_f64(8, scores[c_idx])?
            .bind_i64(9, i64::from(c_idx == best_idx))?
            .bind_text(10, &costs_json)?
            .exec_done()?;
    }

    Ok(order)
}

fn is_rust_private_leaf_module_decl(decl_src: &str, symbol: &str, decl_line: usize) -> bool {
    use crate::lexer::{tokenize, TokKind};
    let tokens = tokenize(Lang::Rust.lexer_lang(), decl_src);
    let mut in_use_stmt = false;
    for i in 0..tokens.len() {
        match &tokens[i].kind {
            TokKind::Ident(k) if k == "mod" => {
                if matches!(tokens.get(i + 1).map(|t| &t.kind), Some(TokKind::Ident(_)))
                    && tokens.get(i + 2).map(|t| &t.kind) == Some(&TokKind::Punct(';'))
                {
                    return false;
                }
            }
            TokKind::Ident(k) if k == "include" => {
                if tokens.get(i + 1).map(|t| &t.kind) == Some(&TokKind::Punct('!')) {
                    return false;
                }
            }
            TokKind::Punct('#') => {
                if tokens.get(i + 1).map(|t| &t.kind) == Some(&TokKind::Punct('['))
                    && matches!(tokens.get(i + 2).map(|t| &t.kind), Some(TokKind::Ident(p)) if p == "path")
                {
                    return false;
                }
            }
            TokKind::Ident(k) if k == "use" => {
                in_use_stmt = true;
            }
            TokKind::Punct(';') if in_use_stmt => {
                in_use_stmt = false;
            }
            TokKind::Ident(s) if in_use_stmt && s == symbol => {
                return false;
            }
            TokKind::Punct('*') if in_use_stmt => {
                return false;
            }
            _ => {}
        }
    }

    let mut brace_depth = 0i32;
    let mut top_item_start = 0usize;
    for (idx, tok) in tokens.iter().enumerate() {
        if tok.line == decl_line
            && brace_depth == 0
            && matches!(&tok.kind, TokKind::Ident(s) if s == symbol)
            && idx >= 1
        {
            if let TokKind::Ident(kw) = &tokens[idx - 1].kind {
                if matches!(
                    kw.as_str(),
                    "fn" | "const" | "static" | "struct" | "enum" | "type" | "trait"
                ) {
                    let header = &tokens[top_item_start..idx - 1];
                    let exported = header.iter().any(|t| {
                        matches!(
                            &t.kind,
                            TokKind::Ident(h)
                                if matches!(h.as_str(), "pub" | "no_mangle" | "export_name")
                        )
                    });
                    return !exported;
                }
            }
        }
        match tok.kind {
            TokKind::Punct('{') => brace_depth += 1,
            TokKind::Punct('}') => {
                brace_depth = (brace_depth - 1).max(0);
                if brace_depth == 0 {
                    top_item_start = idx + 1;
                }
            }
            TokKind::Punct(';') if brace_depth == 0 => {
                top_item_start = idx + 1;
            }
            _ => {}
        }
    }
    false
}

fn find_rust_top_level_decl_lines(src: &str, symbol: &str) -> Vec<usize> {
    use crate::lexer::{tokenize, TokKind};
    let tokens = tokenize(Lang::Rust.lexer_lang(), src);
    let mut out = Vec::new();
    let mut brace_depth = 0i32;
    for (idx, tok) in tokens.iter().enumerate() {
        if brace_depth == 0
            && matches!(&tok.kind, TokKind::Ident(s) if s == symbol)
            && idx >= 1
            && matches!(
                &tokens[idx - 1].kind,
                TokKind::Ident(kw)
                    if matches!(
                        kw.as_str(),
                        "fn" | "const" | "static" | "struct" | "enum" | "type" | "trait"
                    )
            )
        {
            out.push(tok.line);
        }
        match tok.kind {
            TokKind::Punct('{') => brace_depth += 1,
            TokKind::Punct('}') => brace_depth = (brace_depth - 1).max(0),
            _ => {}
        }
    }
    out
}

fn is_rust_unqualified_ident_at(src: &str, symbol: &str, line: usize, col: usize) -> bool {
    use crate::lexer::{tokenize, TokKind};
    let tokens = tokenize(Lang::Rust.lexer_lang(), src);
    let mut best: Option<usize> = None;
    let mut best_dist = usize::MAX;
    for (idx, tok) in tokens.iter().enumerate() {
        if tok.line == line && matches!(&tok.kind, TokKind::Ident(s) if s == symbol) {
            let d = tok.col.abs_diff(col);
            if d <= 6 && d < best_dist {
                best_dist = d;
                best = Some(idx);
            }
        }
    }
    let Some(hit_idx) = best else {
        return false;
    };
    if hit_idx == 0 {
        return true;
    }
    !matches!(
        tokens[hit_idx - 1].kind,
        TokKind::DoubleColon | TokKind::Punct('.')
    )
}

fn rust_parent_exposes_child_publicly(parent_src: &str, child_stem: &str, symbol: &str) -> bool {
    use crate::lexer::{tokenize, TokKind};
    let tokens = tokenize(Lang::Rust.lexer_lang(), parent_src);
    let mut i = 0usize;
    while i < tokens.len() {
        if matches!(&tokens[i].kind, TokKind::Ident(k) if k == "pub")
            && tokens.get(i + 1).map(|t| &t.kind) != Some(&TokKind::Punct('('))
        {
            if matches!(tokens.get(i + 1).map(|t| &t.kind), Some(TokKind::Ident(m)) if m == "mod")
                && matches!(tokens.get(i + 2).map(|t| &t.kind), Some(TokKind::Ident(c)) if c == child_stem)
            {
                return true;
            }
            if matches!(tokens.get(i + 1).map(|t| &t.kind), Some(TokKind::Ident(u)) if u == "use") {
                let mut k = i + 2;
                let mut mentions_child = false;
                let mut has_glob = false;
                while k < tokens.len() && tokens[k].kind != TokKind::Punct(';') {
                    if matches!(&tokens[k].kind, TokKind::Ident(s) if s == symbol) {
                        return true;
                    }
                    if matches!(&tokens[k].kind, TokKind::Ident(s) if s == child_stem) {
                        mentions_child = true;
                        let next_kind = tokens.get(k + 1).map(|t| &t.kind);
                        if next_kind != Some(&TokKind::DoubleColon) {
                            return true;
                        }
                    }
                    if tokens[k].kind == TokKind::Punct('*') {
                        has_glob = true;
                    }
                    k += 1;
                }
                if mentions_child && has_glob {
                    return true;
                }
            }
        }
        i += 1;
    }
    false
}

fn is_rust_decl_unrestricted_pub_or_abi(decl_src: &str, symbol: &str, decl_line: usize) -> (bool, bool) {
    use crate::lexer::{tokenize, TokKind};
    let tokens = tokenize(Lang::Rust.lexer_lang(), decl_src);
    let mut item_start = 0usize;
    for (idx, tok) in tokens.iter().enumerate() {
        if tok.line == decl_line
            && matches!(&tok.kind, TokKind::Ident(s) if s == symbol)
            && idx >= 1
        {
            if let TokKind::Ident(kw) = &tokens[idx - 1].kind {
                if matches!(
                    kw.as_str(),
                    "fn" | "const" | "static" | "struct" | "enum" | "type" | "trait" | "mod"
                ) {
                    let header = &tokens[item_start..idx - 1];
                    let abi_export = header.iter().any(|t| {
                        matches!(&t.kind, TokKind::Ident(h) if matches!(h.as_str(), "no_mangle" | "export_name"))
                    });
                    let unrestricted_pub = header.iter().enumerate().any(|(h_i, t)| {
                        matches!(&t.kind, TokKind::Ident(h) if h == "pub")
                            && header.get(h_i + 1).map(|n| &n.kind) != Some(&TokKind::Punct('('))
                    });
                    return (unrestricted_pub, abi_export);
                }
            }
        }
        if matches!(tok.kind, TokKind::Punct(';' | '{' | '}')) {
            item_start = idx + 1;
        }
    }
    (false, false)
}

fn is_public_library_api_export(
    repo_root: &Path,
    decl_file: &str,
    decl_src: &str,
    decl_lang: Lang,
    symbol: &str,
    decl_line: usize,
) -> bool {
    let Ok(abs_decl) = verify_confined_rel_path(repo_root, decl_file) else {
        return false;
    };
    match decl_lang {
        Lang::Rust => {
            let (unrestricted_pub, abi_export) =
                is_rust_decl_unrestricted_pub_or_abi(decl_src, symbol, decl_line);
            if abi_export {
                return true;
            }
            if !unrestricted_pub {
                return false;
            }
            let mut cur_dir = abs_decl.parent();
            let mut crate_dir_opt: Option<&Path> = None;
            while let Some(d) = cur_dir {
                if !d.starts_with(repo_root) {
                    break;
                }
                if d.join("Cargo.toml").is_file() {
                    crate_dir_opt = Some(d);
                    break;
                }
                if d == repo_root {
                    break;
                }
                cur_dir = d.parent();
            }
            let Some(crate_dir) = crate_dir_opt else {
                return false;
            };
            let cargo_raw = fs::read_to_string(crate_dir.join("Cargo.toml")).unwrap_or_default();
            let custom_lib_rel = toml::from_str::<toml::Value>(&cargo_raw)
                .ok()
                .and_then(|v| {
                    v.get("lib")
                        .and_then(|l| l.get("path"))
                        .and_then(|p| p.as_str())
                        .map(str::to_string)
                });
            let lib_root = if let Some(rel) = custom_lib_rel {
                crate_dir.join(rel)
            } else {
                crate_dir.join("src").join("lib.rs")
            };
            let Ok(abs_lib_root) = fs::canonicalize(&lib_root) else {
                return false;
            };
            if abs_decl == abs_lib_root {
                return true;
            }
            let lib_root_src = fs::read_to_string(&abs_lib_root).unwrap_or_default();
            let mut cur_mod_file = abs_decl.clone();
            for _ in 0..16 {
                if cur_mod_file == abs_lib_root {
                    return true;
                }
                let fname = cur_mod_file
                    .file_name()
                    .and_then(|s| s.to_str())
                    .unwrap_or("");
                let (child_stem, base_dir) = if fname == "mod.rs" {
                    let Some(mod_dir) = cur_mod_file.parent() else {
                        return true;
                    };
                    let stem = mod_dir
                        .file_name()
                        .and_then(|s| s.to_str())
                        .unwrap_or("")
                        .to_string();
                    let Some(parent_dir) = mod_dir.parent() else {
                        return true;
                    };
                    (stem, parent_dir.to_path_buf())
                } else {
                    let stem = cur_mod_file
                        .file_stem()
                        .and_then(|s| s.to_str())
                        .unwrap_or("")
                        .to_string();
                    let Some(parent_dir) = cur_mod_file.parent() else {
                        return true;
                    };
                    (stem, parent_dir.to_path_buf())
                };
                let mut candidates = vec![
                    base_dir.join("lib.rs"),
                    base_dir.join("mod.rs"),
                ];
                if let Some(dir_name) = base_dir.file_name().and_then(|s| s.to_str()) {
                    if let Some(grand) = base_dir.parent() {
                        candidates.push(grand.join(format!("{dir_name}.rs")));
                    }
                }
                let parent_found = candidates
                    .into_iter()
                    .filter_map(|p| fs::canonicalize(p).ok())
                    .find(|p| p.starts_with(crate_dir) && p.is_file() && *p != cur_mod_file);
                let Some(parent_path) = parent_found else {
                    return true;
                };
                let Ok(parent_src) = fs::read_to_string(&parent_path) else {
                    return true;
                };
                if !rust_parent_exposes_child_publicly(&parent_src, &child_stem, symbol)
                    && !rust_parent_exposes_child_publicly(&lib_root_src, &child_stem, symbol)
                {
                    return false;
                }
                cur_mod_file = parent_path;
            }
            true
        }
        Lang::Ts | Lang::Js => {
            let line_exported = decl_src
                .lines()
                .nth(decl_line.saturating_sub(1))
                .is_some_and(|l| l.trim_start().starts_with("export "));
            if !line_exported {
                return false;
            }
            let mut cur_dir = abs_decl.parent();
            let mut pkg_dir_opt: Option<&Path> = None;
            while let Some(d) = cur_dir {
                if !d.starts_with(repo_root) {
                    break;
                }
                if d.join("package.json").is_file() {
                    pkg_dir_opt = Some(d);
                    break;
                }
                if d == repo_root {
                    break;
                }
                cur_dir = d.parent();
            }
            let Some(pkg_dir) = pkg_dir_opt else {
                return false;
            };
            let Ok(pkg_raw) = fs::read_to_string(pkg_dir.join("package.json")) else {
                return false;
            };
            let Ok(pkg_val) = serde_json::from_str::<Value>(&pkg_raw) else {
                return false;
            };
            if pkg_val.get("private").and_then(Value::as_bool) == Some(true) {
                return false;
            }
            let has_lib_entry = ["exports", "main", "module", "types", "typings"]
                .iter()
                .any(|k| pkg_val.get(*k).is_some());
            if !has_lib_entry {
                return false;
            }
            let rel_to_pkg = abs_decl
                .strip_prefix(pkg_dir)
                .ok()
                .map(|p| p.to_string_lossy().replace('\\', "/"))
                .unwrap_or_default();
            let stem = Path::new(&rel_to_pkg)
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or("");
            matches!(
                rel_to_pkg.as_str(),
                "index.ts" | "index.js" | "src/index.ts" | "src/index.js" | "lib/index.ts" | "lib/index.js"
            ) || (!stem.is_empty() && pkg_raw.contains(stem))
        }
        Lang::Python => {
            if symbol.starts_with('_') {
                return false;
            }
            let mut cur_dir = abs_decl.parent();
            let mut has_pkg_manifest = false;
            while let Some(d) = cur_dir {
                if !d.starts_with(repo_root) {
                    break;
                }
                if d.join("pyproject.toml").is_file() || d.join("setup.py").is_file() {
                    has_pkg_manifest = true;
                    break;
                }
                if d == repo_root {
                    break;
                }
                cur_dir = d.parent();
            }
            if !has_pkg_manifest {
                return false;
            }
            if decl_file.ends_with("__init__.py") {
                return true;
            }
            abs_decl
                .parent()
                .map(|p| p.join("__init__.py"))
                .and_then(|init_p| fs::read_to_string(init_p).ok())
                .is_some_and(|s| s.contains(symbol))
        }
        _ => false,
    }
}

fn verify_cross_file_tsjs_match_against_anchor(
    repo_root: &Path,
    cand_file: &str,
    cand_lang: Lang,
    symbol: &str,
    match_row: &Value,
    decl_file: &str,
    decl_line: usize,
    decl_ast: Option<&PreparedSiteAst<'_>>,
) -> Result<(&'static str, Option<String>), String> {
    let kind = match_row["kind"].as_str().unwrap_or("");
    let line = match_row["line"].as_u64().unwrap_or(1) as usize;
    let col = match_row["col"].as_u64().unwrap_or(1) as usize;
    let abs = verify_confined_rel_path(repo_root, cand_file)?;
    let src = fs::read_to_string(&abs)
        .map_err(|e| format!("READ_FAILED ({cand_file}): {e}"))?;
    let prepared = PreparedSiteAst::new(&src, cand_lang);

    if matches!(kind, "import_reference" | "reexport_binding") {
        let analysis = verify_prepared_site_ast(
            repo_root,
            cand_file,
            &prepared,
            cand_lang,
            QueryKind::Symbols,
            AtomicOp::VerifyRefAt,
            symbol,
            line,
            col,
            Some(decl_file),
            Some(decl_line),
            None,
            decl_ast,
        );
        if analysis.resolved_dep_files.iter().any(|d| d == decl_file) {
            return Ok(("verified_match", None));
        }
        if analysis.resolved_dep_files.is_empty() {
            return Ok((
                "blocking_gap",
                Some("TSJS_MODULE_BINDING_UNRESOLVED".to_string()),
            ));
        }
        return Ok(("verified_non_match", None));
    }

    if prepared.imports_from(repo_root, cand_file, cand_lang, symbol, decl_file) {
        let sink_check = verify_prepared_site_ast(
            repo_root,
            cand_file,
            &prepared,
            cand_lang,
            QueryKind::ValueFlowSink,
            AtomicOp::VerifyRefAt,
            symbol,
            line,
            col,
            Some(decl_file),
            Some(decl_line),
            None,
            decl_ast,
        );
        if sink_check.fact_state == "blocking_gap" {
            return Ok(("blocking_gap", sink_check.gap_code));
        }
        if sink_check.entity_kind == "local_shadow" {
            return Ok(("verified_non_match", None));
        }
        return Ok(("verified_match", None));
    }

    // Probe module/local shadow vs unresolved module binding via anchored ValueFlowSink/Calls.
    let probe_qk = if kind == "call_reference" {
        QueryKind::Calls
    } else {
        QueryKind::ValueFlowSink
    };
    let probe = verify_prepared_site_ast(
        repo_root,
        cand_file,
        &prepared,
        cand_lang,
        probe_qk,
        AtomicOp::VerifyRefAt,
        symbol,
        line,
        col,
        Some(decl_file),
        Some(decl_line),
        None,
        decl_ast,
    );
    match probe.fact_state {
        "verified_match" => Ok(("verified_match", None)),
        "blocking_gap" => Ok(("blocking_gap", probe.gap_code)),
        _ => {
            if matches!(
                probe.entity_kind.as_str(),
                "module_shadow" | "local_shadow" | "independent_property_binding" | "comment_or_string_literal"
            ) {
                Ok(("verified_non_match", None))
            } else if kind == "declaration" {
                Ok(("verified_non_match", None))
            } else {
                Ok((
                    "blocking_gap",
                    Some("TSJS_MODULE_BINDING_UNRESOLVED".to_string()),
                ))
            }
        }
    }
}

fn stage_resolve_declarations(
    env: &mut UnusedRuntimeEnv<'_>,
    mut state: Value,
) -> Result<Value, String> {
    let mut items = Vec::new();
    let decl_scopes = match env.req.anchor_file {
        Some(ref af) => vec![af.clone()],
        None => env.req.scopes.clone(),
    };
    let scope_csv = decl_scopes.join(",");

    for sym in env.req.symbols.clone() {
        let mut pairs = vec![
            "--repo".to_string(),
            env.req.repo_root.to_string_lossy().into_owned(),
            "--scope".to_string(),
            scope_csv.clone(),
            "--symbol".to_string(),
            sym.clone(),
            "--declarations-only".to_string(),
            "--max-steps".to_string(),
            "24".to_string(),
            "--caller".to_string(),
            env.req.caller.clone(),
        ];
        if let Some(l) = env.req.explicit_lang {
            pairs.push("--language".to_string());
            pairs.push(l.as_str().to_string());
        }
        if let Some(ref cdir) = env.req.chips_dir {
            pairs.push("--chips-dir".to_string());
            pairs.push(cdir.clone());
        }
        env.step_idx += 1;
        let (_, text) =
            telemetry::capture(|| dispatch_read_in(env.session, "discover-verify", &pairs));
        let parsed: Value = serde_json::from_str(text.trim())
            .map_err(|e| format!("DECL_RESOLVE_INVALID ({sym}): {e}"))?;
        let (raw_matches, mut gaps, rids, incomplete) = flatten_child_verify_output(&parsed);
        env.child_run_ids.extend(rids);

        let mut decls: Vec<Value> = raw_matches
            .into_iter()
            .filter(|m| m["kind"].as_str() == Some("declaration"))
            .filter(|m| {
                env.req
                    .anchor_file
                    .as_deref()
                    .is_none_or(|af| m["file"].as_str() == Some(af))
            })
            .filter(|m| {
                env.req
                    .anchor_line
                    .is_none_or(|al| m["line"].as_u64() == Some(al as u64))
            })
            .collect();

        // Deduplicate by (file, line, col).
        let mut seen = BTreeSet::new();
        decls.retain(|d| {
            seen.insert((
                d["file"].as_str().unwrap_or("").to_string(),
                d["line"].as_u64().unwrap_or(0),
                d["col"].as_u64().unwrap_or(0),
            ))
        });

        if incomplete && gaps.is_empty() {
            gaps.push(object!({
                "symbol": sym,
                "code": "DECLARATION_DISCOVERY_INCOMPLETE",
            }));
        }

        let anchor_state = if decls.is_empty() {
            if gaps.is_empty() {
                "declaration_not_found"
            } else {
                "incomplete"
            }
        } else if decls.len() > 1 && env.req.anchor_file.is_none() {
            gaps.push(object!({
                "symbol": sym,
                "code": "MULTIPLE_DECLARATIONS_ANCHOR_REQUIRED",
                "candidateCount": decls.len(),
            }));
            "ambiguous_declarations"
        } else {
            "resolved"
        };

        items.push(object!({
            "symbol": sym,
            "anchorState": anchor_state,
            "declarations": decls,
            "gaps": gaps,
        }));
    }

    state["symbolItems"] = Value::Array(items);
    Ok(state)
}

fn stage_verify_consumers(
    env: &mut UnusedRuntimeEnv<'_>,
    mut state: Value,
) -> Result<Value, String> {
    let mut items = state["symbolItems"].as_array().cloned().unwrap_or_default();

    for item in &mut items {
        if item["anchorState"].as_str() != Some("resolved") {
            item["liveConsumers"] = object!([]);
            item["ignoredTestConsumers"] = object!([]);
            item["selfRecursiveCount"] = object!(0);
            item["earlyStoppedOnWitness"] = object!(false);
            continue;
        }

        let sym = item["symbol"].as_str().unwrap_or("").to_string();
        let decl = item["declarations"][0].clone();
        let decl_file = decl["file"].as_str().unwrap_or("").to_string();
        let decl_line = decl["line"].as_u64().unwrap_or(1) as usize;
        let decl_col = decl["col"].as_u64().unwrap_or(1) as usize;
        let decl_end_line = decl["endLine"]
            .as_u64()
            .map(|n| n as usize)
            .unwrap_or(decl_line)
            .max(decl_line);
        let detected_decl_lang = Lang::detect_from_path(&decl_file);
        let decl_lang = env.req.explicit_lang.unwrap_or(if detected_decl_lang == Lang::ConfigOrOther {
            Lang::Ts
        } else {
            detected_decl_lang
        });

        let mut gaps = item["gaps"].as_array().cloned().unwrap_or_default();
        let mut live_consumers: Vec<Value> = Vec::new();
        let mut ignored_test_consumers: Vec<Value> = Vec::new();
        let mut self_recursive_count = 0usize;
        let mut early_stopped = false;

        let decl_src_opt = verify_confined_rel_path(&env.req.repo_root, &decl_file)
            .ok()
            .and_then(|p| fs::read_to_string(p).ok());
        let decl_is_exported_tsjs = matches!(decl_lang, Lang::Ts | Lang::Js)
            && decl_src_opt
                .as_deref()
                .and_then(|s| s.lines().nth(decl_line.saturating_sub(1)))
                .is_some_and(|l| l.trim_start().starts_with("export "));

        let search_langs: Vec<Lang> = if let Some(l) = env.req.explicit_lang {
            vec![l]
        } else if matches!(decl_lang, Lang::Ts | Lang::Js) {
            vec![Lang::Ts, Lang::Js]
        } else {
            vec![decl_lang]
        };

        let public_api_export = decl_src_opt.as_deref().is_some_and(|src| {
            is_public_library_api_export(
                &env.req.repo_root,
                &decl_file,
                src,
                decl_lang,
                &sym,
                decl_line,
            )
        });
        item["publicApiExport"] = object!(public_api_export);

        // `--scope` narrows declaration lookup only; consumer & barrel proof MUST scan the
        // entire `--repo` (".") so cross-directory / cross-crate consumers are never missed.
        let repo_wide_scopes = [".".to_string()];

        // Guard barrel `export * from './decl'` wildcard re-exports for exported TS/JS symbols.
        if decl_is_exported_tsjs {
            for sc in &repo_wide_scopes {
                for &sl in &search_langs {
                    if let Ok((star_hits, _, _, _)) = run_rg_json(
                        &env.req.repo_root,
                        sc,
                        sl,
                        RgMatchMode::LiteralSubstring,
                        "export *",
                    ) {
                        for h in star_hits {
                            if h.rel_path == decl_file {
                                continue;
                            }
                            let trimmed = h.snippet.trim_start();
                            if !trimmed.starts_with("export *") {
                                continue;
                            }
                            if let Some(spec) = extract_quoted_from_line(&h.snippet) {
                                let resolved = resolve_module_candidates(
                                    &env.req.repo_root,
                                    &h.rel_path,
                                    sl,
                                    &spec,
                                );
                                if resolved.iter().any(|r| r == &decl_file) {
                                    gaps.push(object!({
                                        "file": h.rel_path,
                                        "line": h.line,
                                        "col": h.col,
                                        "code": "TSJS_WILDCARD_REEXPORT_UNRESOLVED",
                                    }));
                                }
                            }
                        }
                    }
                }
            }
        }

        // Collect all exact-word candidate hits across the entire repository.
        let mut by_file: BTreeMap<String, Vec<(usize, usize, String)>> = BTreeMap::new();
        let mut rg_truncated = false;
        for sc in &repo_wide_scopes {
            for &sl in &search_langs {
                let (hits, trunc, _, _) =
                    run_rg_json(&env.req.repo_root, sc, sl, RgMatchMode::LiteralWord, &sym)?;
                rg_truncated |= trunc;
                for h in hits {
                    let entry = by_file.entry(h.rel_path).or_default();
                    if !entry.iter().any(|(l, c, _)| *l == h.line && *c == h.col) {
                        entry.push((h.line, h.col, h.snippet));
                    }
                }
            }
        }
        if rg_truncated {
            gaps.push(object!({
                "symbol": sym,
                "code": "RG_HIT_LIMIT",
            }));
        }

        let decl_is_private_leaf_rust = decl_lang == Lang::Rust
            && decl_src_opt
                .as_deref()
                .is_some_and(|s| is_rust_private_leaf_module_decl(s, &sym, decl_line));

        // Fast zero-hit & Rust leaf-privacy skip: private top-level Rust items in a leaf module
        // without child `mod ...;` or `use` re-exports cannot be referenced from sibling files
        // unless `include!` is present; single-hit declaration anchors need zero child episodes.
        let file_groups: Vec<(String, Vec<(usize, usize, String)>)> = by_file
            .into_iter()
            .filter(|(f, _)| {
                if decl_is_private_leaf_rust && f != &decl_file {
                    return verify_confined_rel_path(&env.req.repo_root, f)
                        .ok()
                        .and_then(|p| fs::read_to_string(p).ok())
                        .is_none_or(|src| src.contains("include!"));
                }
                true
            })
            .filter(|(f, hits)| {
                !(f == &decl_file
                    && hits.len() == 1
                    && hits[0].0 == decl_line
                    && hits[0].1.abs_diff(decl_col) <= 6)
            })
            .collect();

        if !file_groups.is_empty() {
            let order =
                rank_candidate_files_with_chip(env, &sym, &decl_file, decl_lang, &file_groups)?;
            let decl_prepared = decl_src_opt
                .as_deref()
                .map(|s| PreparedSiteAst::new(s, decl_lang));

            for group_idx in order {
                let (cand_file, _) = &file_groups[group_idx];
                if env.step_idx >= env.req.max_steps {
                    gaps.push(object!({
                        "file": cand_file,
                        "symbol": sym,
                        "code": "UNUSED_STEP_BUDGET_EXHAUSTED",
                    }));
                    break;
                }

                let cand_detected = Lang::detect_from_path(cand_file);
                let cand_lang = if cand_detected == Lang::ConfigOrOther {
                    decl_lang
                } else {
                    cand_detected
                };

                let mut pairs = vec![
                    "--repo".to_string(),
                    env.req.repo_root.to_string_lossy().into_owned(),
                    "--scope".to_string(),
                    cand_file.clone(),
                    "--language".to_string(),
                    cand_lang.as_str().to_string(),
                    "--symbol".to_string(),
                    sym.clone(),
                    "--max-depth".to_string(),
                    "1".to_string(),
                    "--max-steps".to_string(),
                    "32".to_string(),
                    "--caller".to_string(),
                    env.req.caller.clone(),
                ];
                if cand_file == &decl_file {
                    pairs.push("--anchor-file".to_string());
                    pairs.push(decl_file.clone());
                    pairs.push("--anchor-line".to_string());
                    pairs.push(decl_line.to_string());
                }
                if let Some(ref cdir) = env.req.chips_dir {
                    pairs.push("--chips-dir".to_string());
                    pairs.push(cdir.clone());
                }

                env.step_idx += 1;
                let (_, text) = telemetry::capture(|| {
                    dispatch_read_in(env.session, "discover-verify", &pairs)
                });
                let parsed: Value = serde_json::from_str(text.trim())
                    .map_err(|e| format!("CONSUMER_VERIFY_INVALID ({cand_file}): {e}"))?;
                let (matches, child_gaps, rids, child_inc) = flatten_child_verify_output(&parsed);
                env.child_run_ids.extend(rids);

                let rust_cand_src = (cand_file != &decl_file && cand_lang == Lang::Rust)
                    .then(|| {
                        verify_confined_rel_path(&env.req.repo_root, cand_file)
                            .ok()
                            .and_then(|p| fs::read_to_string(p).ok())
                    })
                    .flatten();
                let rust_local_shadow_lines: Vec<usize> = rust_cand_src
                    .as_deref()
                    .map(|s| find_rust_top_level_decl_lines(s, &sym))
                    .unwrap_or_default();

                for cg in &child_gaps {
                    let is_shadowed_cfg_decl = !rust_local_shadow_lines.is_empty()
                        && cg["code"].as_str() == Some("RUST_SITE_CFG_CONDITIONAL")
                        && cg["line"]
                            .as_u64()
                            .is_some_and(|l| rust_local_shadow_lines.contains(&(l as usize)));
                    if !is_shadowed_cfg_decl {
                        gaps.push(cg.clone());
                    }
                }
                if child_inc && child_gaps.is_empty() {
                    gaps.push(object!({
                        "file": cand_file,
                        "symbol": sym,
                        "code": "CHILD_VERIFICATION_INCOMPLETE",
                    }));
                }

                for m in matches {
                    let m_file = m["file"].as_str().unwrap_or("");
                    if m_file != cand_file {
                        continue;
                    }
                    let m_line = m["line"].as_u64().unwrap_or(0) as usize;
                    let m_col = m["col"].as_u64().unwrap_or(0) as usize;
                    let m_kind = m["kind"].as_str().unwrap_or("");
                    let m_caller = m["caller"].as_str();

                    // Exclude the declaration anchor itself, and never treat a separate
                    // cross-file same-named declaration site as a consumer of `decl_file`.
                    if m_kind == "declaration"
                        && (m_file != decl_file
                            || (m_line == decl_line && m_col.abs_diff(decl_col) <= 6))
                    {
                        continue;
                    }

                    // Exclude self-recursive references strictly inside the target declaration span.
                    if m_file == decl_file
                        && m_line >= decl_line
                        && m_line <= decl_end_line
                        && m_caller == Some(sym.as_str())
                    {
                        self_recursive_count += 1;
                        continue;
                    }

                    // Cross-file Rust local top-level declaration shadow check: unqualified
                    // identifiers in `cand_file` bind to `cand_file`'s own top-level declaration,
                    // whereas qualified `decl_mod::sym` (`::`) or member `.sym` sites stay intact.
                    if m_file != decl_file
                        && cand_lang == Lang::Rust
                        && !rust_local_shadow_lines.is_empty()
                        && !matches!(m_kind, "import_reference" | "reexport_binding")
                        && rust_cand_src
                            .as_deref()
                            .is_some_and(|s| is_rust_unqualified_ident_at(s, &sym, m_line, m_col))
                    {
                        continue;
                    }

                    // Cross-file TS/JS soundness check against module-shadow vs imported binding.
                    if m_file != decl_file && matches!(cand_lang, Lang::Ts | Lang::Js) {
                        let (state_str, gap_opt) = verify_cross_file_tsjs_match_against_anchor(
                            &env.req.repo_root,
                            cand_file,
                            cand_lang,
                            &sym,
                            &m,
                            &decl_file,
                            decl_line,
                            decl_prepared.as_ref(),
                        )?;
                        if state_str == "verified_non_match" {
                            continue;
                        }
                        if state_str == "blocking_gap" {
                            gaps.push(object!({
                                "file": m_file,
                                "line": m_line,
                                "col": m_col,
                                "code": gap_opt.unwrap_or_else(|| "TSJS_MODULE_BINDING_UNRESOLVED".to_string()),
                            }));
                            continue;
                        }
                    }

                    let in_test = is_line_in_test_context(&env.req.repo_root, m_file, m_line);
                    if env.req.ignore_tests && in_test {
                        ignored_test_consumers.push(m);
                        continue;
                    }
                    live_consumers.push(m);
                }

                if !live_consumers.is_empty() {
                    early_stopped = true;
                    break;
                }
            }
        }

        if live_consumers.is_empty() && public_api_export && !env.req.include_public_api {
            gaps.push(object!({
                "file": decl_file,
                "line": decl_line,
                "col": decl_col,
                "symbol": sym,
                "code": "PUBLIC_LIBRARY_API_EXPORT",
            }));
        }

        // Deduplicate gaps by (file, line, col, code).
        let mut seen_gaps = BTreeSet::new();
        gaps.retain(|g| {
            seen_gaps.insert((
                g["file"].as_str().unwrap_or("").to_string(),
                g["line"].as_u64().unwrap_or(0),
                g["col"].as_u64().unwrap_or(0),
                g["code"].as_str().unwrap_or("").to_string(),
            ))
        });

        item["liveConsumers"] = Value::Array(live_consumers);
        item["ignoredTestConsumers"] = Value::Array(ignored_test_consumers);
        item["selfRecursiveCount"] = object!(self_recursive_count);
        item["earlyStoppedOnWitness"] = object!(early_stopped);
        item["gaps"] = Value::Array(gaps);
    }

    state["symbolItems"] = Value::Array(items);
    Ok(state)
}

fn is_structured_config_extension(rel_path: &str) -> bool {
    Path::new(rel_path)
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .is_some_and(|ext| matches!(ext.as_str(), "json" | "toml" | "yaml" | "yml"))
}

fn scan_config_references(
    repo_root: &Path,
    decl_file: Option<&str>,
    symbol: &str,
) -> Result<(Vec<Value>, bool), String> {
    let rg = resolve_rg_bin()?;
    let mut refs = Vec::new();
    let mut seen = BTreeSet::new();
    let mut truncated = false;

    for sc in ["."] {
        let out = Command::new(&rg)
            .current_dir(repo_root)
            .args([
                "--json",
                "--no-config",
                "-F",
                "-w",
                "-g",
                "*.json",
                "-g",
                "*.toml",
                "-g",
                "*.yaml",
                "-g",
                "*.yml",
                "-e",
                symbol,
                "--",
                sc,
            ])
            .output()
            .map_err(|e| format!("CONFIG_RG_EXEC_FAILED: {e}"))?;

        let exit = out.status.code().unwrap_or(2);
        if !matches!(exit, 0 | 1) {
            return Err(format!(
                "CONFIG_RG_FAILED ({exit}): {}",
                String::from_utf8_lossy(&out.stderr).trim()
            ));
        }

        let stdout = String::from_utf8_lossy(&out.stdout);
        for raw in stdout.lines() {
            let Ok(v) = serde_json::from_str::<Value>(raw) else {
                continue;
            };
            if v["type"].as_str() != Some("match") {
                continue;
            }
            let Some(path_raw) = v["data"]["path"]["text"].as_str() else {
                continue;
            };
            let Some(norm) = normalize_rel_path(repo_root, path_raw) else {
                continue;
            };
            if !is_structured_config_extension(&norm) {
                continue;
            }
            if decl_file.is_some_and(|df| df == norm) {
                continue;
            }
            if verify_confined_rel_path(repo_root, &norm).is_err() {
                continue;
            }
            if EXCLUDED_CONFIG_FILES
                .iter()
                .any(|ex| norm == *ex || norm.ends_with(&format!("/{ex}")))
            {
                continue;
            }
            let line = v["data"]["line_number"].as_u64().unwrap_or(1) as usize;
            let col = v["data"]["submatches"]
                .as_array()
                .and_then(|a| a.first())
                .and_then(|m| m["start"].as_u64())
                .map(|c| c as usize + 1)
                .unwrap_or(1);
            let snippet = v["data"]["lines"]["text"]
                .as_str()
                .unwrap_or("")
                .trim_end_matches(['\r', '\n'])
                .trim()
                .to_string();
            if seen.insert((norm.clone(), line, col)) {
                if refs.len() >= CONFIG_REF_CAP {
                    truncated = true;
                    break;
                }
                refs.push(object!({
                    "file": norm,
                    "line": line,
                    "col": col,
                    "snippet": snippet,
                }));
            }
        }
        if truncated {
            break;
        }
    }

    Ok((refs, truncated))
}

fn stage_probe_configs(
    env: &mut UnusedRuntimeEnv<'_>,
    mut state: Value,
) -> Result<Value, String> {
    let mut items = state["symbolItems"].as_array().cloned().unwrap_or_default();

    for item in &mut items {
        let already_in_use = item["liveConsumers"]
            .as_array()
            .is_some_and(|a| !a.is_empty());
        let anchor_resolved = item["anchorState"].as_str() == Some("resolved");
        if already_in_use || !anchor_resolved {
            item["configReferences"] = object!([]);
            continue;
        }
        let sym = item["symbol"].as_str().unwrap_or("").to_string();
        let decl_file_opt = item["declarations"]
            .as_array()
            .and_then(|a| a.first())
            .and_then(|d| d["file"].as_str())
            .map(str::to_string);
        let (cfg_refs, trunc) =
            scan_config_references(&env.req.repo_root, decl_file_opt.as_deref(), &sym)?;
        if trunc {
            if let Some(gaps) = item["gaps"].as_array_mut() {
                gaps.push(object!({
                    "symbol": sym,
                    "code": "CONFIG_REFERENCE_LIMIT",
                }));
            }
        }
        item["configReferences"] = Value::Array(cfg_refs);
    }

    state["symbolItems"] = Value::Array(items);
    Ok(state)
}

fn stage_emit_report(
    env: &mut UnusedRuntimeEnv<'_>,
    state: Value,
) -> Result<Value, String> {
    let items = state["symbolItems"].as_array().cloned().unwrap_or_default();
    let mut results = Vec::new();
    let mut all_gaps = Vec::new();
    let mut unused_count = 0usize;
    let mut in_use_count = 0usize;
    let mut not_found_count = 0usize;
    let mut incomplete_count = 0usize;

    for item in items {
        let sym = item["symbol"].as_str().unwrap_or("").to_string();
        let anchor_resolved = item["anchorState"].as_str() == Some("resolved");
        let decls = item["declarations"].as_array().cloned().unwrap_or_default();
        let live = item["liveConsumers"].as_array().cloned().unwrap_or_default();
        let ignored_tests = item["ignoredTestConsumers"]
            .as_array()
            .cloned()
            .unwrap_or_default();
        let cfg_refs = item["configReferences"]
            .as_array()
            .cloned()
            .unwrap_or_default();
        let mut sym_gaps = item["gaps"].as_array().cloned().unwrap_or_default();
        let self_rec = item["selfRecursiveCount"].as_u64().unwrap_or(0);
        let early_stop = item["earlyStoppedOnWitness"].as_bool().unwrap_or(false);
        let pub_api = item["publicApiExport"].as_bool().unwrap_or(false);

        let key = (
            anchor_resolved,
            !live.is_empty(),
            !cfg_refs.is_empty(),
            !sym_gaps.is_empty(),
        );
        let (verdict, is_unused) = appsdk_table_engine::decide(
            UNUSED_VERDICT_RULES,
            appsdk_table_engine::Mode::Unique,
            |r| r.0 == key,
            |r| Ok(r.1),
        )?[0];

        match verdict {
            "proven_unused" => unused_count += 1,
            "in_use_code" | "in_use_config" => in_use_count += 1,
            "declaration_not_found" => {
                not_found_count += 1;
                let nf_gap = object!({
                    "symbol": sym,
                    "code": "DECLARATION_NOT_FOUND",
                });
                sym_gaps.push(nf_gap.clone());
                all_gaps.push(nf_gap);
            }
            _ => incomplete_count += 1,
        }

        if is_unused {
            for g in &sym_gaps {
                all_gaps.push(g.clone());
            }
        } else if verdict == "incomplete_gap" {
            all_gaps.extend(sym_gaps.iter().cloned());
        }

        if env.req.compact {
            let mut row = object!({
                "symbol": sym,
                "unused": is_unused,
                "verdict": verdict,
                "consumerCount": live.len(),
                "configRefCount": cfg_refs.len(),
            });
            if pub_api {
                row["publicApiExport"] = object!(true);
            }
            if let Some(d0) = decls.first() {
                row["decl"] = object!({ "f": d0["file"], "l": d0["line"], "c": d0["col"] });
            }
            if let Some(w0) = live.first() {
                row["firstWitness"] = object!({
                    "f": w0["file"],
                    "l": w0["line"],
                    "c": w0["col"],
                    "k": w0["kind"],
                    "fn": w0["caller"],
                });
            } else if let Some(c0) = cfg_refs.first() {
                row["firstConfigRef"] = object!({
                    "f": c0["file"],
                    "l": c0["line"],
                });
            }
            if !sym_gaps.is_empty() && matches!(verdict, "incomplete_gap" | "declaration_not_found") {
                row["gaps"] = Value::Array(sym_gaps);
            }
            results.push(row);
        } else {
            results.push(object!({
                "symbol": sym,
                "unused": is_unused,
                "verdict": verdict,
                "publicApiExport": pub_api,
                "earlyStoppedOnWitness": early_stop,
                "selfRecursiveCount": self_rec,
                "declarations": decls,
                "consumerCount": live.len(),
                "liveConsumers": live,
                "ignoredTestConsumerCount": ignored_tests.len(),
                "ignoredTestConsumers": ignored_tests,
                "configRefCount": cfg_refs.len(),
                "configReferences": cfg_refs,
                "gaps": sym_gaps,
            }));
        }
    }

    let status = if incomplete_count > 0 {
        "incomplete"
    } else if not_found_count > 0 && in_use_count == 0 && unused_count == 0 {
        "not_found"
    } else if not_found_count > 0 {
        "incomplete"
    } else {
        "achieved"
    };
    let all_unused =
        !results.is_empty() && results.len() == unused_count && incomplete_count == 0 && not_found_count == 0;

    let mut report = object!({
        "schema": "nnanything.nn-code.unused.v1",
        "runId": env.run_id,
        "status": status,
        "queryKind": "unused",
        "verdictAuthority": "deterministic_symbolic_receipts",
        "ignoreTests": env.req.ignore_tests,
        "includePublicApi": env.req.include_public_api,
        "microChipUsed": env.micro_chip_used,
        "allUnused": all_unused,
        "symbolCount": results.len(),
        "unusedCount": unused_count,
        "inUseCount": in_use_count,
        "notFoundCount": not_found_count,
        "incompleteCount": incomplete_count,
        "stepsExecuted": env.step_idx,
        "results": results,
        "gaps": all_gaps,
    });
    if !env.req.compact {
        report["childRunIds"] = object!(env.child_run_ids);
        report["provenanceCommand"] = format!("nn-code trace --run-id {}", env.run_id).into();
    }
    Ok(report)
}

type UnusedStageFn = fn(&mut UnusedRuntimeEnv<'_>, Value) -> Result<Value, String>;
type UnusedInvocation = (
    UnusedStageFn,
    Value,
    mpsc::SyncSender<Result<Value, String>>,
);

struct UnusedStage(&'static str, UnusedStageFn, mpsc::SyncSender<UnusedInvocation>);

impl Operator for UnusedStage {
    fn name(&self) -> &'static str {
        self.0
    }
    fn version(&self) -> &'static str {
        "0.1.0"
    }
    fn input_type(&self) -> ValueType {
        ValueType::Object
    }
    fn output_type(&self) -> ValueType {
        ValueType::Object
    }
    fn execute(&self, input: Value, _: &OperatorContext) -> Result<Value, String> {
        let (reply, rx) = mpsc::sync_channel(1);
        self.2.send((self.1, input, reply)).map_err(|e| e.to_string())?;
        rx.recv().map_err(|e| e.to_string())?
    }
}

fn execute_unused_verify_dag(env: &mut UnusedRuntimeEnv<'_>) -> Result<Value, String> {
    let graph = pipeline_runtime::parse_graph_json(include_str!(
        "../../workflows/code-unused-verify.graph.json"
    ))
    .map_err(|e| e.to_string())?;
    let (sender, receiver) = mpsc::sync_channel::<UnusedInvocation>(1);
    let compact = env.req.compact;
    let with_trace = env.req.with_trace;

    std::thread::scope(|scope| {
        let runtime = scope.spawn(move || -> Result<Value, String> {
            let mut registry = Registry::default();
            for (name, stage) in [
                (
                    "nn-code.unused-resolve-declarations",
                    stage_resolve_declarations as UnusedStageFn,
                ),
                ("nn-code.unused-verify-consumers", stage_verify_consumers),
                ("nn-code.unused-probe-configs", stage_probe_configs),
                ("nn-code.unused-emit-report", stage_emit_report),
            ] {
                registry
                    .register(UnusedStage(name, stage, sender.clone()))
                    .map_err(|e| e.to_string())?;
            }
            drop(sender);
            let caps = BTreeSet::new();
            let compiled =
                pipeline_runtime::compile(graph, &registry, &caps).map_err(|e| e.to_string())?;
            let identity = pipeline_runtime::Identity {
                project_id: "nn-code".into(),
                graph_id: compiled.id().into(),
                graph_version: compiled.version().into(),
                execution_id: format!("unused-verify-{}", now_ms()),
                attempt_id: "1".into(),
            };
            let result = pipeline_runtime::Runtime::new(caps)
                .run(
                    &compiled,
                    identity,
                    HashMap::from([("unused_verify_request".into(), object!({}))]),
                    &Default::default(),
                )
                .map_err(|e| format!("{e:?}"))?;
            let mut output = result.outputs["unused_verify_report"].payload.clone();
            if !compact || with_trace || output["status"] != "achieved" {
                let steps: Vec<Value> = result
                    .journal
                    .iter()
                    .filter_map(|e| match e {
                        pipeline_runtime::Event::NodeStarted { node_id, .. } => {
                            Some(object!({ "node": node_id }))
                        }
                        _ => None,
                    })
                    .collect();
                output["executionTrace"] = object!({
                    "graphId": compiled.id(),
                    "steps": steps,
                });
            }
            Ok(output)
        });

        for (stage_fn, input, reply) in receiver {
            let res = stage_fn(env, input);
            reply.send(res).ok();
        }
        runtime
            .join()
            .map_err(|_| "UNUSED_VERIFY_RUNTIME_PANIC".to_string())?
    })
}

pub(super) fn run(argv: &[String]) -> ExitCode {
    match open_command_session(argv) {
        Ok(mut session) => run_in(&mut session, argv),
        Err(e) => reject_json("DB_OPEN_FAILED", &e),
    }
}

pub(crate) fn run_in(session: &mut CodeSession, argv: &[String]) -> ExitCode {
    let started = now_ms();
    let default_caller = session.caller.clone();
    let req = match UnusedRequest::parse(argv, &default_caller) {
        Ok(r) => r,
        Err(e) => return reject_json("ARGUMENTS_INVALID", &e),
    };

    let chips_bundle = match session.modular_chips(req.chips_dir.as_deref(), "local_flywheel") {
        Ok(b) => b,
        Err(e) => return reject_json("POLICY_MODEL_INVALID", &e),
    };
    let disambig_chip = chips_bundle
        .as_deref()
        .and_then(|b| b.get(OperatorId::SymbolDisambig))
        .map(|c| c.model.clone());

    let (model_id, model_digest) = match &disambig_chip {
        Some(m) => (m.model_id.clone(), m.digest.clone()),
        None => (
            "deterministic_unused_guard".to_string(),
            "deterministic".to_string(),
        ),
    };
    session.context.source = if disambig_chip.is_some() {
        "modular_chip"
    } else {
        "deterministic_scan"
    };
    session.context.digest = Some(model_digest.clone());

    if let Err(e) = ensure_write_schema(&session.db) {
        return reject_json("DB_WRITE_FAILED", &e);
    }

    let repo_id = short_id_hex(req.repo_root.to_string_lossy().as_bytes());
    let target_joined = req.symbols.join(",");
    let run_id = mint_run_id(started, &format!("unused:{target_joined}"));
    let scopes_json = format!(
        "[{}]",
        req.scopes
            .iter()
            .map(|s| escape_json_str(s))
            .collect::<Vec<_>>()
            .join(",")
    );
    let lang_label = req
        .explicit_lang
        .map(|l| l.as_str())
        .unwrap_or("auto")
        .to_string();

    let init_ep = (|| -> Result<(), String> {
        let ins = session.db.prepare(
            "INSERT INTO episodes (
               run_id, repo_id, repo_root, query_kind, target_symbol, language_filter,
               authorized_scopes, result_mode, anchor_file, anchor_line, max_depth, max_steps,
               steps_executed, model_id, model_blake3, status, flywheel_queued, started_at_ms, duration_ms
             ) VALUES (?1, ?2, ?3, 'unused', ?4, ?5, ?6, 'all', ?7, ?8, 1, ?9, 0, ?10, ?11, 'running', 0, ?12, 0)",
        )?;
        ins.bind_text(1, &run_id)?
            .bind_text(2, &repo_id)?
            .bind_text(3, &req.repo_root.to_string_lossy())?
            .bind_text(4, &target_joined)?
            .bind_text(5, &lang_label)?
            .bind_text(6, &scopes_json)?
            .bind_opt_text(7, req.anchor_file.as_deref())?
            .bind_opt_i64(8, req.anchor_line.map(|n| n as i64))?
            .bind_i64(9, req.max_steps as i64)?
            .bind_text(10, &model_id)?
            .bind_text(11, &model_digest)?
            .bind_i64(12, started)?
            .exec_done()?;
        flywheel::record_worktree(&session.db, &run_id, &req.repo_root)?;
        Ok(())
    })();
    if let Err(e) = init_ep {
        return reject_json("DB_WRITE_FAILED", &e);
    }

    let foundry_opt = resolve_foundry_dir(req.foundry_dir.as_deref());
    let mut env = UnusedRuntimeEnv {
        session,
        req,
        run_id: run_id.clone(),
        repo_id,
        disambig_chip,
        step_idx: 0,
        child_run_ids: Vec::new(),
        micro_chip_used: false,
    };

    let dag_res = execute_unused_verify_dag(&mut env);
    let steps_used = env.step_idx;
    let dur = (now_ms() - started).max(0);

    match dag_res {
        Ok(mut report) => {
            let in_use = report["inUseCount"].as_u64().unwrap_or(0);
            let not_found = report["notFoundCount"].as_u64().unwrap_or(0);
            let incomplete = report["incompleteCount"].as_u64().unwrap_or(0) > 0;
            let status = report["status"].as_str().unwrap_or("achieved").to_string();

            // Precedence: confirmed consumer (RC=1) > unresolved gap or missing declaration (RC=2) > proven unused (RC=0).
            let exit_u8 = if in_use > 0 {
                1u8
            } else if incomplete || not_found > 0 {
                2u8
            } else {
                0u8
            };
            let term_reason = if in_use > 0 {
                Some("CONSUMERS_DETECTED")
            } else if not_found > 0 {
                Some("DECLARATION_NOT_FOUND")
            } else if incomplete {
                Some("BLOCKING_SITE_GAP_PRESENT")
            } else {
                None
            };
            let flywheel_queued = incomplete && in_use == 0;
            report["durationMs"] = dur.into();
            let report_str = report.to_string();

            let finalize = (|| -> Result<(), String> {
                let rec_id = format!("{run_id}:summary:UNUSED_VERIFY");
                let ins_r = env.session.db.prepare(
                    "INSERT INTO receipts (
                       receipt_id, run_id, step_idx, op, target_arg, truncated, exit_code, raw_payload, created_at_ms
                     ) VALUES (?1, ?2, ?3, 'UNUSED_VERIFY', '{}', ?4, ?5, ?6, ?7)",
                )?;
                ins_r
                    .bind_text(1, &rec_id)?
                    .bind_text(2, &run_id)?
                    .bind_i64(3, (steps_used + 1) as i64)?
                    .bind_i64(4, i64::from(incomplete))?
                    .bind_i64(5, i64::from(exit_u8))?
                    .bind_text(6, &report_str)?
                    .bind_i64(7, now_ms())?
                    .exec_done()?;

                let up = env.session.db.prepare(
                    "UPDATE episodes
                     SET steps_executed = ?1, status = ?2, terminal_reason = ?3, flywheel_queued = ?4, duration_ms = ?5
                     WHERE run_id = ?6",
                )?;
                up.bind_i64(1, steps_used.max(1) as i64)?
                    .bind_text(2, &status)?
                    .bind_opt_text(3, term_reason)?
                    .bind_i64(4, i64::from(flywheel_queued))?
                    .bind_i64(5, dur)?
                    .bind_text(6, &run_id)?
                    .exec_done()?;
                env.session.context.stamp(&env.session.db, &run_id)?;
                if let Some(ref fdir) = foundry_opt {
                    if flywheel_queued || steps_used >= 3 {
                        drop(modular_chips::harvest_episodes_to_foundry(
                            &env.session.db,
                            fdir,
                            Some(&run_id),
                            1,
                        )?);
                    }
                }
                Ok(())
            })();
            if let Err(e) = finalize {
                env.session.context.failure = Some(e);
            }
            env.session.context.emit(&report_str);
            ExitCode::from(exit_u8)
        }
        Err(err) => {
            if let Ok(up) = env.session.db.prepare(
                "UPDATE episodes SET status = 'rejected', terminal_reason = 'UNUSED_EXECUTION_FAILED', duration_ms = ?1 WHERE run_id = ?2",
            ) {
                up.bind_i64(1, dur)
                    .and_then(|s| s.bind_text(2, &run_id))
                    .and_then(|s| s.exec_done())
                    .ok();
            }
            env.session.context.stamp(&env.session.db, &run_id).ok();
            let rej = rejection("UNUSED_EXECUTION_FAILED", &err);
            env.session.context.emit(&rej);
            ExitCode::from(4)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unused_verdict_decision_table_is_complete_and_unique() {
        for a in [false, true] {
            for b in [false, true] {
                for c in [false, true] {
                    for d in [false, true] {
                        let out = appsdk_table_engine::decide(
                            UNUSED_VERDICT_RULES,
                            appsdk_table_engine::Mode::Unique,
                            |r| r.0 == (a, b, c, d),
                            |r| Ok(r.1),
                        )
                        .unwrap();
                        assert_eq!(out.len(), 1);
                        let (verdict, is_unused) = out[0];
                        assert_eq!(is_unused, a && !b && !c && !d, "failed for ({a},{b},{c},{d}) -> {verdict}");
                    }
                }
            }
        }
    }

    #[test]
    fn rust_private_leaf_confinement_and_cross_file_shadow_guards_are_sound() {
        let private_leaf = "use serde_json::Value;\nfn number(v: &Value) -> i64 { 0 }\n";
        assert!(is_rust_private_leaf_module_decl(private_leaf, "number", 2));

        let pub_fn = "pub(crate) fn number() -> i64 { 0 }\n";
        assert!(!is_rust_private_leaf_module_decl(pub_fn, "number", 1));

        let with_submod = "mod child;\nfn number() -> i64 { 0 }\n";
        assert!(!is_rust_private_leaf_module_decl(with_submod, "number", 2));

        let reexported = "fn number() -> i64 { 0 }\npub use self::number;\n";
        assert!(!is_rust_private_leaf_module_decl(reexported, "number", 1));

        let impl_method = "struct S;\nimpl S {\n    fn number(&self) -> i64 { 0 }\n}\n";
        assert!(!is_rust_private_leaf_module_decl(impl_method, "number", 3));

        let sibling = "fn number(x: i32) -> i32 { x }\nfn run() -> i32 { number(1) + other::number(2) }\n";
        assert_eq!(find_rust_top_level_decl_lines(sibling, "number"), vec![1]);
        assert!(is_rust_unqualified_ident_at(sibling, "number", 2, 19));
        assert!(!is_rust_unqualified_ident_at(sibling, "number", 2, 38));
    }
}
