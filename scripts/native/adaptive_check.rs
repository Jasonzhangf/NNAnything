//! Configuration-driven, multi-step adaptive pre-commit code inspector (`nn-code check`).
//!
//! Architecture ("Skeleton + Operators + Configuration"):
//! - Configuration: Declarative TOML ruleset (built-in cross-language programming defaults +
//!   optional repository `<repo>/.nncode/checks.toml` or `--config <rel_path>`). Zero repo-specific
//!   hardcoding in Rust.
//! - Operators: Composes hardened `git diff` (`--staged` / `--rev`), universal Tree-Sitter
//!   `ast-grep` (`ast_query`), bounded `slice` + token-scope AST verification, `value-flow` (`sink`),
//!   and `calls` (`callers`).
//! - Skeleton: 4-node SESE DAG (`workflows/code-adaptive-check.graph.json`) where Stage 3
//!   dynamically adjusts follow-up verification commands from intermediate tool receipts, scored
//!   by `op-diagnose-rank.nnbin` (`NNBIN v2` FiLM micro-chip) and logged to `decision_steps`
//!   for 2-hour unattended foundry harvesting.

use super::*;
use crate::ast_query::{query_ast_grep, AstMatchHit, AstQueryRequest};
use crate::encoder64::features_to_blob;
use crate::lexer::{tokenize, TokKind, Token};
use crate::modular_chips::{
    project_diagnose_check_boundary, CheckCandidateFeatures, OperatorId,
};
use glob::Pattern;
use pipeline_runtime::{Operator, OperatorContext, Registry, ValueType};
use serde::Deserialize;
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::sync::mpsc;

const DEFAULT_MAX_STEPS: usize = 128;
const MAX_ALLOWED_STEPS: usize = 512;
const MAX_CANDIDATES_PER_RUN: usize = 256;
const RAW_AST_SCAN_CAP: usize = 16_384;

// @table:protocols object=AdaptiveCheckArg module=nn-code protocol=check-v1
const CHECK_OPTIONS: &[(&str, bool)] = &[
    ("--repo", true),
    ("--scope", true),
    ("--rev", true),
    ("--config", true),
    ("--rule", true),
    ("--max-steps", true),
    ("--chips-dir", true),
    ("--foundry-dir", true),
    ("--db-path", true),
    ("--caller", true),
    ("--staged", false),
    ("--all-files", false),
    ("--compact", false),
    ("--with-trace", false),
];

// Built-in universal programming guard ruleset (pure declarative data, overridable via `.nncode/checks.toml`).
const BUILTIN_CHECKS_TOML: &str = r##"
use_defaults = true

[[rules]]
id = "silent-swallow"
severity = "error"
message = "Result or exception is silently discarded without handling or propagation"
hint = "Propagate the error with `?`, log/handle it explicitly, or return a typed error."
exclude_tests = true
patterns = [
  { lang = "rust", ast = "let _ = $EXPR;" },
  { lang = "typescript", ast = "try { $$$BODY } catch ($ERR) {}" },
  { lang = "javascript", ast = "try { $$$BODY } catch ($ERR) {}" },
]

[[rules]]
id = "panic-unwrap"
severity = "error"
message = "Unchecked panic/unwrap/expect in production code path"
hint = "Replace `.unwrap()` / `.expect()` / `panic!()` with `?`, `ok_or`, or explicit error handling."
exclude_tests = true
patterns = [
  { lang = "rust", ast = "$EXPR.unwrap()" },
  { lang = "rust", ast = "$EXPR.expect($MSG)" },
  { lang = "rust", ast = "panic!($$$ARGS)" },
]

[[rules]]
id = "allow-suppress"
severity = "warning"
message = "Lint or compiler warning suppression attribute introduced"
hint = "Resolve the underlying compiler/lint warning instead of adding `#[allow(...)]`."
exclude_tests = true
patterns = [
  { lang = "rust", ast = "#[allow($$$LINT)]" },
]

[[rules]]
id = "raw-git-exec"
severity = "error"
message = "Direct `git` subprocess spawn outside authorized read-only Git runner"
hint = "Route Git operations through the hardened read-only Git module (`git_readonly`)."
exclude_tests = true
allowed_scopes = ["**/git_readonly.rs", "scripts/native/git_readonly.rs", "**/flywheel.rs", "**/modular_chips.rs"]
trace_callers = true
patterns = [
  { lang = "rust", ast = "Command::new(\"git\")" },
]
"##;

#[derive(Clone, Debug, Deserialize)]
struct RawCheckConfigFile {
    #[serde(default = "default_true")]
    use_defaults: bool,
    #[serde(default)]
    rules: Vec<CheckRule>,
}

fn default_true() -> bool {
    true
}

fn default_severity() -> String {
    "error".to_string()
}

#[derive(Clone, Debug, Deserialize)]
pub struct RulePatternSpec {
    pub lang: String,
    pub ast: String,
}

#[derive(Clone, Debug, Deserialize)]
pub struct CheckRule {
    pub id: String,
    #[serde(default = "default_severity")]
    pub severity: String,
    pub message: String,
    #[serde(default)]
    pub hint: String,
    #[serde(default = "default_true")]
    pub exclude_tests: bool,
    #[serde(default)]
    pub allowed_scopes: Vec<String>,
    #[serde(default)]
    pub verify_flow_capture: Option<String>,
    #[serde(default)]
    pub trace_callers: bool,
    pub patterns: Vec<RulePatternSpec>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum TargetMode {
    StagedDiff,
    RevisionDiff,
    WorkingTreeDiff,
    AllFiles,
}

impl TargetMode {
    fn as_str(self) -> &'static str {
        match self {
            Self::StagedDiff => "staged_diff",
            Self::RevisionDiff => "git_diff",
            Self::WorkingTreeDiff => "working_diff",
            Self::AllFiles => "all_files",
        }
    }
}

#[derive(Clone, Debug)]
struct CheckRequest {
    repo_root: PathBuf,
    scopes: Vec<String>,
    mode: TargetMode,
    rev: Option<String>,
    config_rel: Option<String>,
    rule_filter: Vec<String>,
    max_steps: usize,
    chips_dir: Option<String>,
    foundry_dir: Option<String>,
    compact: bool,
    with_trace: bool,
    caller: String,
}

impl CheckRequest {
    fn parse(argv: &[String], default_caller: &str) -> Result<Self, String> {
        let mut repo_raw = ".".to_string();
        let mut scope_args = Vec::new();
        let mut rev: Option<String> = None;
        let mut config_raw: Option<String> = None;
        let mut rule_args = Vec::new();
        let mut max_steps = DEFAULT_MAX_STEPS;
        let mut chips_dir = None;
        let mut foundry_dir = None;
        let mut staged = false;
        let mut all_files = false;
        let mut compact = false;
        let mut with_trace = false;
        let mut caller = default_caller.to_string();

        let mut i = 0usize;
        while i < argv.len() {
            let flag = argv[i].as_str();
            let Some(&(_, takes_val)) = CHECK_OPTIONS.iter().find(|(name, _)| *name == flag) else {
                return Err(format!("unknown check flag: {flag}"));
            };
            if !takes_val {
                match flag {
                    "--staged" => staged = true,
                    "--all-files" => all_files = true,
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
                "--rev" => rev = Some(val.clone()),
                "--config" => config_raw = Some(val.clone()),
                "--rule" => rule_args.push(val.clone()),
                "--max-steps" => {
                    max_steps = val
                        .parse::<usize>()
                        .ok()
                        .filter(|n| (1..=MAX_ALLOWED_STEPS).contains(n))
                        .ok_or_else(|| format!("--max-steps must be in 1..={MAX_ALLOWED_STEPS}"))?;
                }
                "--chips-dir" => chips_dir = Some(val.clone()),
                "--foundry-dir" => foundry_dir = Some(val.clone()),
                "--caller" => caller = val.clone(),
                "--db-path" => {}
                _ => {}
            }
            i += 2;
        }

        if (usize::from(staged) + usize::from(all_files) + usize::from(rev.is_some())) > 1 {
            return Err("--staged, --rev, and --all-files are mutually exclusive".to_string());
        }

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

        let config_rel = match config_raw {
            Some(ref raw) => {
                if Path::new(raw).is_absolute() {
                    return Err("SANDBOX_ESCAPE: --config must be repo-relative".to_string());
                }
                let norm = normalize_rel_path(&repo_root, raw)
                    .ok_or_else(|| format!("SANDBOX_ESCAPE: --config escapes repo: {raw}"))?;
                let abs = verify_confined_rel_path(&repo_root, &norm)?;
                if !abs.is_file() {
                    return Err(format!("CONFIG_NOT_FOUND: {norm}"));
                }
                Some(norm)
            }
            None => {
                let default_rel = ".nncode/checks.toml";
                if verify_confined_rel_path(&repo_root, default_rel)
                    .ok()
                    .is_some_and(|p| p.is_file())
                {
                    Some(default_rel.to_string())
                } else {
                    None
                }
            }
        };

        let has_git = repo_root.join(".git").exists();
        let mode = if all_files || (!has_git && !staged && rev.is_none()) {
            TargetMode::AllFiles
        } else if staged {
            TargetMode::StagedDiff
        } else if rev.is_some() {
            TargetMode::RevisionDiff
        } else {
            TargetMode::WorkingTreeDiff
        };

        Ok(Self {
            repo_root,
            scopes,
            mode,
            rev,
            config_rel,
            rule_filter: split_csv(&rule_args),
            max_steps,
            chips_dir,
            foundry_dir,
            compact,
            with_trace,
            caller,
        })
    }
}

fn load_effective_rules(
    repo_root: &Path,
    config_rel: Option<&str>,
    rule_filter: &[String],
) -> Result<(Vec<CheckRule>, String), String> {
    let builtin: RawCheckConfigFile = toml::from_str(BUILTIN_CHECKS_TOML)
        .map_err(|e| format!("BUILTIN_CHECKS_PARSE_ERROR: {e}"))?;
    let mut by_id: BTreeMap<String, CheckRule> = BTreeMap::new();
    let mut order: Vec<String> = Vec::new();
    for r in builtin.rules {
        order.push(r.id.clone());
        by_id.insert(r.id.clone(), r);
    }

    let config_source = if let Some(rel) = config_rel {
        let abs = verify_confined_rel_path(repo_root, rel)?;
        let raw = fs::read_to_string(&abs)
            .map_err(|e| format!("CHECK_CONFIG_READ_FAILED ({rel}): {e}"))?;
        let user_cfg: RawCheckConfigFile = toml::from_str(&raw)
            .map_err(|e| format!("CHECK_CONFIG_PARSE_ERROR ({rel}): {e}"))?;
        if !user_cfg.use_defaults {
            by_id.clear();
            order.clear();
        }
        for r in user_cfg.rules {
            if !by_id.contains_key(&r.id) {
                order.push(r.id.clone());
            }
            by_id.insert(r.id.clone(), r);
        }
        rel.to_string()
    } else {
        "builtin:default".to_string()
    };

    let mut rules = Vec::new();
    for id in order {
        if !rule_filter.is_empty() && !rule_filter.iter().any(|f| f == &id) {
            continue;
        }
        if let Some(rule) = by_id.remove(&id) {
            for pat in &rule.patterns {
                if crate::ast_query::normalize_ast_lang(&pat.lang).is_none() {
                    return Err(format!(
                        "UNSUPPORTED_RULE_LANGUAGE: rule '{}' uses unknown language '{}'",
                        rule.id, pat.lang
                    ));
                }
            }
            rules.push(rule);
        }
    }
    if rules.is_empty() {
        return Err("NO_MATCHING_CHECK_RULES: rule filter matched 0 rules".to_string());
    }
    Ok((rules, config_source))
}

fn parse_unified_zero_ranges(diff_stdout: &str) -> BTreeMap<String, Vec<(usize, usize)>> {
    let mut map: BTreeMap<String, Vec<(usize, usize)>> = BTreeMap::new();
    let mut cur_file: Option<String> = None;
    for line in diff_stdout.lines() {
        if let Some(rest) = line.strip_prefix("+++ b/") {
            let trimmed = rest.trim();
            if trimmed != "/dev/null" && !trimmed.is_empty() {
                cur_file = Some(trimmed.to_string());
                map.entry(trimmed.to_string()).or_default();
            } else {
                cur_file = None;
            }
        } else if line.starts_with("+++ /dev/null") {
            cur_file = None;
        } else if let (Some(ref file), Some(after_at)) = (&cur_file, line.strip_prefix("@@ ")) {
            if let Some(plus_idx) = after_at.find('+') {
                let plus_part = &after_at[plus_idx + 1..];
                let range_tok = plus_part.split_whitespace().next().unwrap_or("");
                let (start_s, count_s) = match range_tok.split_once(',') {
                    Some((s, c)) => (s, c),
                    None => (range_tok, "1"),
                };
                if let (Ok(start), Ok(count)) = (start_s.parse::<usize>(), count_s.parse::<usize>())
                {
                    if count > 0 && start > 0 {
                        map.entry(file.clone())
                            .or_default()
                            .push((start, start + count - 1));
                    }
                }
            }
        }
    }
    map
}

fn is_allowed_by_rule_scopes(rel_path: &str, allowed_scopes: &[String]) -> bool {
    for pat_raw in allowed_scopes {
        if rel_path == pat_raw || rel_path.ends_with(pat_raw.trim_start_matches("**/")) {
            return true;
        }
        if let Ok(pat) = Pattern::new(pat_raw) {
            if pat.matches(rel_path) {
                return true;
            }
        }
    }
    false
}

pub(crate) fn is_path_obviously_test(rel_path: &str) -> bool {
    let low = rel_path.to_ascii_lowercase();
    low.starts_with("tests/")
        || low.contains("/tests/")
        || low.starts_with("test/")
        || low.contains("/test/")
        || low == "tests.rs"
        || low.ends_with("/tests.rs")
        || low == "test.rs"
        || low.ends_with("/test.rs")
        || low.ends_with("_test.rs")
        || low.ends_with("_tests.rs")
        || low.contains(".test.")
        || low.contains(".spec.")
        || low.rsplit('/').next().is_some_and(|f| f.starts_with("test_"))
}

const IDIOMATIC_RUST_DISCARD_EXPRS: &[(&str, &str)] = &[
    (".try_for_each(", ""),
    (".map(", ".map_err("),
];

fn is_idiomatic_discard(rule_id: &str, text: &str) -> bool {
    rule_id == "silent-swallow"
        && IDIOMATIC_RUST_DISCARD_EXPRS.iter().any(|&(needle, exclude)| {
            text.contains(needle) && (exclude.is_empty() || !text.contains(exclude))
        })
}

pub(crate) fn is_line_in_test_context(repo_root: &Path, rel_path: &str, target_line: usize) -> bool {
    if is_path_obviously_test(rel_path) {
        return true;
    }
    inspect_enclosing_scope(repo_root, rel_path, target_line)
        .map(|obs| obs.is_test_context)
        .unwrap_or(false)
}

struct EnclosingScopeObservation {
    is_test_context: bool,
    enclosing_symbol: Option<String>,
    excerpt: String,
    file_sha256: String,
}

fn matching_brace(tokens: &[Token], open_idx: usize) -> usize {
    let mut depth = 0i32;
    for (idx, tok) in tokens.iter().enumerate().skip(open_idx) {
        if tok.kind == TokKind::Punct('{') {
            depth += 1;
        } else if tok.kind == TokKind::Punct('}') {
            depth -= 1;
            if depth <= 0 {
                return idx;
            }
        }
    }
    tokens.len().saturating_sub(1)
}

fn inspect_enclosing_scope(
    repo_root: &Path,
    rel_path: &str,
    target_line: usize,
) -> Result<EnclosingScopeObservation, String> {
    let abs = verify_confined_rel_path(repo_root, rel_path)?;
    let bytes = fs::read(&abs).map_err(|e| format!("READ_FAILED ({rel_path}): {e}"))?;
    let file_sha256 = sha256::sha256_hex(&bytes);
    let src = String::from_utf8(bytes)
        .map_err(|_| format!("NON_UTF8_SOURCE ({rel_path})"))?;
    let lines: Vec<&str> = src.lines().collect();
    let start_l = target_line.saturating_sub(2).max(1);
    let end_l = (target_line + 2).min(lines.len().max(1));
    let excerpt = if lines.is_empty() {
        String::new()
    } else {
        lines[start_l - 1..end_l].join("\n")
    };

    let mut is_test = is_path_obviously_test(rel_path);
    let mut enclosing_symbol: Option<String> = None;
    let mut best_span = usize::MAX;

    let lang = Lang::detect_from_path(rel_path);
    let tokens = tokenize(lang.lexer_lang(), &src);

    let mut i = 0usize;
    let mut pending_test_attr_line: Option<usize> = None;
    while i < tokens.len() {
        if lang == Lang::Rust
            && tokens[i].kind == TokKind::Punct('#')
            && tokens.get(i + 1).map(|t| &t.kind) == Some(&TokKind::Punct('['))
        {
            let mut close = i + 1;
            while close < tokens.len() && tokens[close].kind != TokKind::Punct(']') {
                close += 1;
            }
            let attr_idents: Vec<&str> = tokens[i + 2..close.min(tokens.len())]
                .iter()
                .filter_map(|t| match &t.kind {
                    TokKind::Ident(s) => Some(s.as_str()),
                    _ => None,
                })
                .collect();
            let is_test_attr = attr_idents.contains(&"test")
                || (attr_idents.first().copied() == Some("cfg") && attr_idents.contains(&"test"));
            if is_test_attr {
                pending_test_attr_line = Some(pending_test_attr_line.unwrap_or(tokens[i].line));
            }
            i = (close + 1).min(tokens.len());
            continue;
        }

        if let TokKind::Ident(ref kw) = tokens[i].kind {
            if matches!(
                kw.as_str(),
                "fn" | "function" | "def" | "func" | "mod" | "impl" | "class" | "struct"
            ) {
                let name_opt = tokens.get(i + 1).and_then(|t| match &t.kind {
                    TokKind::Ident(s) => Some(s.clone()),
                    _ => None,
                });
                let item_start_line = pending_test_attr_line.unwrap_or(tokens[i].line);
                if lang == Lang::Python && kw == "def" {
                    let base_indent = tokens[i].indent;
                    let mut end_line = tokens[i].line;
                    for tok in tokens.iter().skip(i + 1) {
                        if tok.line > tokens[i].line
                            && !matches!(tok.kind, TokKind::Newline)
                            && tok.indent <= base_indent
                        {
                            break;
                        }
                        end_line = end_line.max(tok.line);
                    }
                    if target_line >= item_start_line && target_line <= end_line {
                        if let Some(ref nm) = name_opt {
                            if nm.starts_with("test_") {
                                is_test = true;
                            }
                            let span = end_line.saturating_sub(item_start_line);
                            if span <= best_span {
                                best_span = span;
                                enclosing_symbol = Some(nm.clone());
                            }
                        }
                    }
                } else {
                    let mut brace_open = None;
                    for (b_idx, b_tok) in tokens.iter().enumerate().skip(i + 1).take(96) {
                        if b_tok.kind == TokKind::Punct('{') {
                            brace_open = Some(b_idx);
                            break;
                        }
                        if b_tok.kind == TokKind::Punct(';') {
                            break;
                        }
                    }
                    if let Some(open_idx) = brace_open {
                        let close_idx = matching_brace(&tokens, open_idx);
                        let end_line = tokens[close_idx].line;
                        if target_line >= item_start_line && target_line <= end_line {
                            if pending_test_attr_line.is_some()
                                || (kw == "mod" && name_opt.as_deref() == Some("tests"))
                            {
                                is_test = true;
                            }
                            if kw != "mod" {
                                if let Some(ref nm) = name_opt {
                                    let span = end_line.saturating_sub(item_start_line);
                                    if span <= best_span {
                                        best_span = span;
                                        enclosing_symbol = Some(nm.clone());
                                    }
                                }
                            }
                        }
                    }
                }
                pending_test_attr_line = None;
            } else if matches!(lang, Lang::Ts | Lang::Js | Lang::Ets)
                && matches!(kw.as_str(), "describe" | "it" | "test")
                && tokens.get(i + 1).map(|t| &t.kind) == Some(&TokKind::Punct('('))
            {
                for (b_idx, b_tok) in tokens.iter().enumerate().skip(i + 1).take(32) {
                    if b_tok.kind == TokKind::Punct('{') {
                        let close_idx = matching_brace(&tokens, b_idx);
                        if target_line >= tokens[i].line && target_line <= tokens[close_idx].line {
                            is_test = true;
                        }
                        break;
                    }
                }
            }
        }
        i += 1;
    }

    Ok(EnclosingScopeObservation {
        is_test_context: is_test,
        enclosing_symbol,
        excerpt,
        file_sha256,
    })
}

#[derive(Clone, Debug)]
struct CheckCandidateSite {
    rule_id: String,
    severity: String,
    message: String,
    hint: String,
    exclude_tests: bool,
    verify_flow_capture: Option<String>,
    trace_callers: bool,
    hit: AstMatchHit,
    touched_in_diff: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum AdaptiveVerifyOp {
    ReadSliceScope,
    TraceValueFlowSink,
    TraceCallerBoundary,
    ConfirmViolation,
}

impl AdaptiveVerifyOp {
    fn as_str(self) -> &'static str {
        match self {
            Self::ReadSliceScope => "READ_SLICE",
            Self::TraceValueFlowSink => "VERIFY_REF_AT",
            Self::TraceCallerBoundary => "RG_CALLSITE",
            Self::ConfirmViolation => "VERIFY_DECL_AT",
        }
    }

    fn action_slot(self) -> usize {
        match self {
            Self::ReadSliceScope => 0,
            Self::ConfirmViolation => 1,
            Self::TraceValueFlowSink => 2,
            Self::TraceCallerBoundary => 3,
        }
    }
}

struct CheckRuntimeEnv<'a> {
    session: &'a mut CodeSession,
    req: CheckRequest,
    rules: Vec<CheckRule>,
    config_source: String,
    run_id: String,
    repo_id: String,
    diagnose_chip: Option<Model>,
    step_idx: usize,
    budget_steps_used: usize,
    child_run_ids: Vec<String>,
}

fn score_and_record_adaptive_choice(
    env: &mut CheckRuntimeEnv<'_>,
    site: &CheckCandidateSite,
    ops: &[AdaptiveVerifyOp],
    slice_observed: bool,
    is_test_ctx: bool,
    flow_checked: bool,
    callers_checked: bool,
    verified_so_far: usize,
    gaps_so_far: usize,
) -> Result<(AdaptiveVerifyOp, bool), String> {
    let steps_ratio = (env.budget_steps_used as f64) / (env.req.max_steps.max(1) as f64);
    let budget_tight = (env.req.max_steps.saturating_sub(env.budget_steps_used)) <= 3;

    let mut cand_feats = Vec::with_capacity(ops.len());
    for &op in ops {
        let io_norm = match op {
            AdaptiveVerifyOp::ReadSliceScope => 0.12,
            AdaptiveVerifyOp::ConfirmViolation => 0.05,
            AdaptiveVerifyOp::TraceValueFlowSink => 0.22,
            AdaptiveVerifyOp::TraceCallerBoundary => 0.25,
        };
        let needs_more = match op {
            AdaptiveVerifyOp::ReadSliceScope => !slice_observed,
            AdaptiveVerifyOp::TraceValueFlowSink => !flow_checked,
            AdaptiveVerifyOp::TraceCallerBoundary => !callers_checked,
            AdaptiveVerifyOp::ConfirmViolation => false,
        };
        cand_feats.push(CheckCandidateFeatures {
            action_slot: op.action_slot(),
            io_norm,
            closeness: if site.touched_in_diff { 1.0 } else { 0.7 },
            exact_span_match: true,
            is_vendor_or_generated: false,
            is_production_module: !is_path_obviously_test(&site.hit.file),
            is_test_context: is_test_ctx,
            touched_in_diff: site.touched_in_diff,
            has_panic_or_swallow_pattern: matches!(
                site.rule_id.as_str(),
                "silent-swallow" | "panic-unwrap"
            ),
            needs_flow_or_caller_check: needs_more,
            already_observed: slice_observed,
            slice_unobserved: !slice_observed,
        });
    }

    let (goal16, vectors64) = project_diagnose_check_boundary(
        env.req.mode != TargetMode::AllFiles,
        true,
        budget_tight,
        steps_ratio,
        verified_so_far,
        gaps_so_far,
        &cand_feats,
    );

    let mut used_micro_chip = false;
    let raw_scores: Vec<f64> = if let Some(ref chip) = env.diagnose_chip {
        let mut scores = Vec::with_capacity(ops.len());
        if nn_native::policy::rank64_film(
            chip,
            &goal16,
            vectors64.iter().map(Some),
            |_, score| scores.push(score),
        )
        .is_ok()
            && scores.len() == ops.len()
        {
            used_micro_chip = true;
            scores
        } else {
            vec![0.0; ops.len()]
        }
    } else {
        vec![0.0; ops.len()]
    };

    // Deterministic safety mask over scored pool: never confirm a violation before mandatory
    // unobserved scope/flow checks complete (guarantees 0 false-positive test leaks).
    let mandatory_next = if !slice_observed {
        Some(AdaptiveVerifyOp::ReadSliceScope)
    } else if site.verify_flow_capture.is_some() && !flow_checked {
        Some(AdaptiveVerifyOp::TraceValueFlowSink)
    } else if site.trace_callers && !callers_checked && !budget_tight {
        Some(AdaptiveVerifyOp::TraceCallerBoundary)
    } else {
        None
    };

    let chosen_idx = if let Some(req_op) = mandatory_next {
        ops.iter().position(|&o| o == req_op).unwrap_or(0)
    } else {
        raw_scores
            .iter()
            .enumerate()
            .max_by(|a, b| a.1.total_cmp(b.1))
            .map(|(idx, _)| idx)
            .unwrap_or(0)
    };

    let costs_entries: Vec<String> = ops
        .iter()
        .enumerate()
        .map(|(idx, _)| {
            if idx == chosen_idx {
                "{\"steps\":1}".to_string()
            } else {
                "null".to_string()
            }
        })
        .collect();
    let costs_json = format!("[{}]", costs_entries.join(","));

    for (c_idx, (&op, vec64)) in ops.iter().zip(vectors64.iter()).enumerate() {
        let cref = format!(
            "{}::{}:{}:{}",
            op.as_str(),
            site.rule_id,
            site.hit.file,
            site.hit.line
        );
        let targ = object!({
            "file": site.hit.file,
            "line": site.hit.line,
            "col": site.hit.col,
            "ruleId": site.rule_id,
        })
        .to_string();
        let blob = features_to_blob(vec64);
        let gate_refused = (mandatory_next.is_some() && c_idx != chosen_idx && op == AdaptiveVerifyOp::ConfirmViolation)
            .then_some("UNOBSERVED_CONTEXT_GUARD");
        let ins = env.session.db.prepare(
            "INSERT INTO decision_steps (
               run_id, step_idx, cand_idx, candidate_ref, op, target_arg,
               features_blob, model_score, is_selected, gate_refused, candidate_costs_json, label_status
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, 'unlabeled')",
        )?;
        ins.bind_text(1, &env.run_id)?
            .bind_i64(2, env.step_idx as i64)?
            .bind_i64(3, c_idx as i64)?
            .bind_text(4, &cref)?
            .bind_text(5, op.as_str())?
            .bind_text(6, &targ)?
            .bind_blob(7, &blob)?
            .bind_f64(8, raw_scores[c_idx])?
            .bind_i64(9, i64::from(c_idx == chosen_idx))?
            .bind_opt_text(10, gate_refused)?
            .bind_opt_text(11, (c_idx == 0).then_some(costs_json.as_str()))?
            .exec_done()?;
    }

    Ok((ops[chosen_idx], used_micro_chip))
}

fn record_check_receipt(
    db: &Db,
    run_id: &str,
    step_idx: usize,
    op_name: &str,
    target_arg: &Value,
    file_sha256: Option<&str>,
    payload: &Value,
) -> Result<String, String> {
    let rec_id = format!("{run_id}:step-{step_idx}:{op_name}");
    let ins = db.prepare(
        "INSERT INTO receipts (
           receipt_id, run_id, step_idx, op, target_arg, file_blake3,
           truncated, exit_code, raw_payload, created_at_ms
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0, 0, ?7, ?8)",
    )?;
    ins.bind_text(1, &rec_id)?
        .bind_text(2, run_id)?
        .bind_i64(3, step_idx as i64)?
        .bind_text(4, op_name)?
        .bind_text(5, &target_arg.to_string())?
        .bind_opt_text(6, file_sha256)?
        .bind_text(7, &payload.to_string())?
        .bind_i64(8, now_ms())?
        .exec_done()?;
    let up = db.prepare(
        "UPDATE decision_steps SET receipt_id = ?1 WHERE run_id = ?2 AND step_idx = ?3 AND is_selected = 1",
    )?;
    up.bind_text(1, &rec_id)?
        .bind_text(2, run_id)?
        .bind_i64(3, step_idx as i64)?
        .exec_done()?;
    Ok(rec_id)
}

fn stage_resolve_targets(env: &mut CheckRuntimeEnv<'_>, mut state: Value) -> Result<Value, String> {
    match env.req.mode {
        TargetMode::AllFiles => {
            state["diffActive"] = object!(false);
            state["diffTruncated"] = object!(false);
            state["targetScopes"] = object!(env.req.scopes);
            state["changedRanges"] = object!({});
        }
        TargetMode::StagedDiff => {
            let out =
                git_readonly::diff_staged_headers_ranges(&env.req.repo_root, &env.req.scopes)?;
            if out.exit_code != 0 {
                return Err(format!("GIT_STAGED_DIFF_FAILED: {}", out.stderr));
            }
            let ranges = parse_unified_zero_ranges(&out.stdout);
            let files: Vec<String> = ranges
                .keys()
                .filter(|f| verify_confined_rel_path(&env.req.repo_root, f).ok().is_some_and(|p| p.is_file()))
                .cloned()
                .collect();
            state["diffActive"] = object!(true);
            state["diffTruncated"] = object!(out.truncated);
            state["targetScopes"] = object!(files);
            state["changedRanges"] = serde_json::to_value(&ranges).map_err(|e| e.to_string())?;
        }
        TargetMode::RevisionDiff | TargetMode::WorkingTreeDiff => {
            let raw_rev = env.req.rev.as_deref().unwrap_or("HEAD");
            let (base, head) = match raw_rev.split_once("..") {
                Some((b, h)) => (b, h.trim_start_matches('.')),
                None => (raw_rev, ""),
            };
            let out =
                git_readonly::diff_headers_ranges(&env.req.repo_root, base, head, &env.req.scopes)?;
            if out.exit_code != 0 {
                return Err(format!("GIT_DIFF_FAILED: {}", out.stderr));
            }
            let mut diff_truncated = out.truncated;
            let mut ranges = parse_unified_zero_ranges(&out.stdout);
            if env.req.mode == TargetMode::WorkingTreeDiff {
                if let Ok(untracked) = git_readonly::untracked_files(&env.req.repo_root, &env.req.scopes) {
                    diff_truncated |= untracked.truncated;
                    if untracked.exit_code == 0 {
                        for line in untracked.stdout.lines() {
                            let trimmed = line.trim();
                            if !trimmed.is_empty() {
                                if let Some(norm) = normalize_rel_path(&env.req.repo_root, trimmed) {
                                    ranges.entry(norm).or_insert_with(|| vec![(1, 1_000_000)]);
                                }
                            }
                        }
                    }
                }
            }
            let files: Vec<String> = ranges
                .keys()
                .filter(|f| verify_confined_rel_path(&env.req.repo_root, f).ok().is_some_and(|p| p.is_file()))
                .cloned()
                .collect();
            state["diffActive"] = object!(true);
            state["diffTruncated"] = object!(diff_truncated);
            state["targetScopes"] = object!(files);
            state["changedRanges"] = serde_json::to_value(&ranges).map_err(|e| e.to_string())?;
        }
    }
    Ok(state)
}

fn stage_probe_ast(env: &mut CheckRuntimeEnv<'_>, mut state: Value) -> Result<Value, String> {
    let diff_active = state["diffActive"].as_bool().unwrap_or(false);
    let target_scopes: Vec<String> = state["targetScopes"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default();

    if diff_active && target_scopes.is_empty() {
        state["candidateCount"] = object!(0);
        state["candidates"] = object!([]);
        return Ok(state);
    }

    let changed_ranges: BTreeMap<String, Vec<(usize, usize)>> =
        serde_json::from_value(state["changedRanges"].clone()).unwrap_or_default();

    let mut candidates: Vec<Value> = Vec::new();
    let mut seen_keys: BTreeSet<(String, String, usize, usize)> = BTreeSet::new();
    let mut ast_truncated = false;

    for rule in env.rules.clone() {
        let effective_scopes: Vec<String> = if diff_active && rule.exclude_tests {
            target_scopes
                .iter()
                .filter(|f| !is_path_obviously_test(f))
                .cloned()
                .collect()
        } else {
            target_scopes.clone()
        };
        if diff_active && effective_scopes.is_empty() {
            continue;
        }
        for pat_spec in &rule.patterns {
            let Some(sg_lang) = crate::ast_query::normalize_ast_lang(&pat_spec.lang) else {
                continue;
            };
            let ast_req = AstQueryRequest {
                repo_root: env.req.repo_root.clone(),
                scopes: effective_scopes.clone(),
                pattern: pat_spec.ast.clone(),
                sg_lang: Some(sg_lang),
                selector: None,
                strictness: None,
                max_results: RAW_AST_SCAN_CAP,
                compact: false,
                with_trace: false,
            };
            let outcome = query_ast_grep(&ast_req)?;
            ast_truncated |= outcome.truncated;
            for hit in outcome.hits {
                if rule.exclude_tests && is_path_obviously_test(&hit.file) {
                    continue;
                }
                if is_allowed_by_rule_scopes(&hit.file, &rule.allowed_scopes) {
                    continue;
                }
                if is_idiomatic_discard(&rule.id, &hit.matched_text) {
                    continue;
                }
                let touched = if diff_active {
                    changed_ranges.get(&hit.file).is_some_and(| spans | {
                        spans
                            .iter()
                            .any(|&(s, e)| hit.line <= e && hit.end_line >= s)
                    })
                } else {
                    false
                };
                if diff_active && !touched {
                    continue;
                }
                if !seen_keys.insert((rule.id.clone(), hit.file.clone(), hit.line, hit.col)) {
                    continue;
                }
                candidates.push(object!({
                    "ruleId": rule.id,
                    "severity": rule.severity,
                    "message": rule.message,
                    "hint": rule.hint,
                    "excludeTests": rule.exclude_tests,
                    "verifyFlowCapture": rule.verify_flow_capture,
                    "traceCallers": rule.trace_callers,
                    "touchedInDiff": touched,
                    "file": hit.file,
                    "line": hit.line,
                    "col": hit.col,
                    "endLine": hit.end_line,
                    "endCol": hit.end_col,
                    "language": hit.language,
                    "matchedText": hit.matched_text,
                    "snippet": hit.snippet,
                    "captures": hit.captures,
                    "fileBlake3": hit.file_sha256,
                }));
                if candidates.len() >= MAX_CANDIDATES_PER_RUN {
                    ast_truncated = true;
                    break;
                }
            }
            if candidates.len() >= MAX_CANDIDATES_PER_RUN {
                break;
            }
        }
    }

    state["astTruncated"] = object!(ast_truncated);
    state["candidateCount"] = object!(candidates.len());
    state["candidates"] = Value::Array(candidates);
    Ok(state)
}

fn stage_adaptive_verify(env: &mut CheckRuntimeEnv<'_>, mut state: Value) -> Result<Value, String> {
    let raw_cands = state["candidates"].as_array().cloned().unwrap_or_default();
    let mut violations: Vec<Value> = Vec::new();
    let mut dismissed: Vec<Value> = Vec::new();
    let mut gaps: Vec<Value> = Vec::new();
    let mut any_chip_used = false;

    if state["diffTruncated"].as_bool() == Some(true) {
        gaps.push(object!({"code": "GIT_DIFF_TRUNCATED"}));
    }
    if state["astTruncated"].as_bool() == Some(true) {
        gaps.push(object!({"code": "CHECK_AST_CANDIDATE_LIMIT"}));
    }

    let mut scope_cache: BTreeMap<(String, usize), EnclosingScopeObservation> = BTreeMap::new();

    for item in raw_cands {
        let captures: BTreeMap<String, String> =
            serde_json::from_value(item["captures"].clone()).unwrap_or_default();
        let site = CheckCandidateSite {
            rule_id: item["ruleId"].as_str().unwrap_or("").to_string(),
            severity: item["severity"].as_str().unwrap_or("error").to_string(),
            message: item["message"].as_str().unwrap_or("").to_string(),
            hint: item["hint"].as_str().unwrap_or("").to_string(),
            exclude_tests: item["excludeTests"].as_bool().unwrap_or(true),
            verify_flow_capture: item["verifyFlowCapture"].as_str().map(str::to_string),
            trace_callers: item["traceCallers"].as_bool().unwrap_or(false),
            touched_in_diff: item["touchedInDiff"].as_bool().unwrap_or(false),
            hit: AstMatchHit {
                file: item["file"].as_str().unwrap_or("").to_string(),
                line: item["line"].as_u64().unwrap_or(1) as usize,
                col: item["col"].as_u64().unwrap_or(1) as usize,
                end_line: item["endLine"].as_u64().unwrap_or(1) as usize,
                end_col: item["endCol"].as_u64().unwrap_or(1) as usize,
                language: item["language"].as_str().unwrap_or("").to_string(),
                matched_text: item["matchedText"].as_str().unwrap_or("").to_string(),
                snippet: item["snippet"].as_str().unwrap_or("").to_string(),
                captures,
                file_sha256: item["fileBlake3"].as_str().unwrap_or("").to_string(),
            },
        };

        let mut slice_observed = false;
        let mut is_test_ctx = false;
        let mut enclosing_symbol: Option<String> = None;
        let mut slice_excerpt = String::new();
        let mut verified_sha = site.hit.file_sha256.clone();
        let mut flow_checked = site.verify_flow_capture.is_none();
        let mut callers_checked = !site.trace_callers;
        let mut verified_callers: Vec<Value> = Vec::new();
        let mut verification_steps: Vec<String> = vec!["AST_GREP".to_string()];
        let mut resolved = false;

        while !resolved {
            if env.budget_steps_used >= env.req.max_steps {
                gaps.push(object!({
                    "code": "CHECK_STEP_BUDGET_EXHAUSTED",
                    "file": site.hit.file,
                    "line": site.hit.line,
                    "ruleId": site.rule_id,
                }));
                break;
            }

            let mut legal_ops = Vec::new();
            if !slice_observed {
                legal_ops.push(AdaptiveVerifyOp::ReadSliceScope);
            }
            if site.verify_flow_capture.is_some() && !flow_checked {
                legal_ops.push(AdaptiveVerifyOp::TraceValueFlowSink);
            }
            if site.trace_callers && !callers_checked {
                legal_ops.push(AdaptiveVerifyOp::TraceCallerBoundary);
            }
            legal_ops.push(AdaptiveVerifyOp::ConfirmViolation);

            let (chosen_op, chip_used) = score_and_record_adaptive_choice(
                env,
                &site,
                &legal_ops,
                slice_observed,
                is_test_ctx,
                flow_checked,
                callers_checked,
                violations.len(),
                gaps.len(),
            )?;
            any_chip_used |= chip_used;

            let cur_step = env.step_idx;
            env.step_idx += 1;
            env.budget_steps_used += 1;

            match chosen_op {
                AdaptiveVerifyOp::ReadSliceScope => {
                    let key = (site.hit.file.clone(), site.hit.line);
                    if !scope_cache.contains_key(&key) {
                        let obs = inspect_enclosing_scope(
                            &env.req.repo_root,
                            &site.hit.file,
                            site.hit.line,
                        )?;
                        crate::rg_exec::record_file_blob(
                            &env.session.db,
                            &env.repo_id,
                            &env.req.repo_root,
                            &site.hit.file,
                        )?;
                        scope_cache.insert(key.clone(), obs);
                    }
                    if let Some(obs) = scope_cache.get(&key) {
                        is_test_ctx = obs.is_test_context;
                        enclosing_symbol = obs.enclosing_symbol.clone();
                        slice_excerpt = obs.excerpt.clone();
                        verified_sha = obs.file_sha256.clone();
                    }
                    slice_observed = true;
                    verification_steps.push("READ_SLICE_AST_SCOPE".to_string());

                    let rec_payload = object!({
                        "file": site.hit.file,
                        "line": site.hit.line,
                        "isTestContext": is_test_ctx,
                        "enclosingSymbol": enclosing_symbol,
                    });
                    record_check_receipt(
                        &env.session.db,
                        &env.run_id,
                        cur_step,
                        chosen_op.as_str(),
                        &object!({"file": site.hit.file, "line": site.hit.line}),
                        Some(&verified_sha),
                        &rec_payload,
                    )?;

                    // Dynamic adjustment 1: dismiss immediately if inside test scope and rule excludes tests.
                    // Test-only dismissals do not consume the production verification step budget.
                    if site.exclude_tests && is_test_ctx {
                        env.budget_steps_used = env.budget_steps_used.saturating_sub(1);
                        dismissed.push(object!({
                            "ruleId": site.rule_id,
                            "file": site.hit.file,
                            "line": site.hit.line,
                            "col": site.hit.col,
                            "enclosingSymbol": enclosing_symbol,
                            "reason": "exempt_test_context",
                        }));
                        resolved = true;
                    }
                }
                AdaptiveVerifyOp::TraceValueFlowSink => {
                    flow_checked = true;
                    let cap_key = site.verify_flow_capture.as_deref().unwrap_or("");
                    let ident = site
                        .hit
                        .captures
                        .get(cap_key)
                        .cloned()
                        .unwrap_or_default()
                        .trim()
                        .to_string();
                    let valid_ident = !ident.is_empty()
                        && ident != "_"
                        && ident
                            .chars()
                            .all(|c| c.is_ascii_alphanumeric() || c == '_');

                    let mut decl_line = site.hit.line;
                    let mut decl_end_col = 0usize;
                    if valid_ident {
                        for (offset, raw_line) in site.hit.matched_text.lines().enumerate() {
                            let bytes = raw_line.as_bytes();
                            let id_bytes = ident.as_bytes();
                            if bytes.len() >= id_bytes.len() {
                                let mut found_col = None;
                                for pos in 0..=(bytes.len() - id_bytes.len()) {
                                    let prev_ok = pos == 0
                                        || !(bytes[pos - 1].is_ascii_alphanumeric() || bytes[pos - 1] == b'_');
                                    let next_ok = pos + id_bytes.len() == bytes.len()
                                        || !(bytes[pos + id_bytes.len()].is_ascii_alphanumeric()
                                            || bytes[pos + id_bytes.len()] == b'_');
                                    if prev_ok && next_ok && &bytes[pos..pos + id_bytes.len()] == id_bytes {
                                        found_col = Some(pos + 1 + id_bytes.len());
                                        break;
                                    }
                                }
                                if let Some(end_c) = found_col {
                                    decl_line = site.hit.line + offset;
                                    decl_end_col = if offset == 0 {
                                        site.hit.col.saturating_sub(1) + end_c
                                    } else {
                                        end_c
                                    };
                                    break;
                                }
                            }
                        }
                    }

                    let mut sink_count = 0usize;
                    if valid_ident {
                        let mut pairs = vec![
                            "--repo".to_string(),
                            env.req.repo_root.to_string_lossy().into_owned(),
                            "--scope".to_string(),
                            site.hit.file.clone(),
                            "--symbol".to_string(),
                            ident.clone(),
                            "--direction".to_string(),
                            "sink".to_string(),
                            "--anchor-file".to_string(),
                            site.hit.file.clone(),
                            "--anchor-line".to_string(),
                            decl_line.to_string(),
                            "--max-steps".to_string(),
                            "32".to_string(),
                            "--caller".to_string(),
                            env.req.caller.clone(),
                        ];
                        if let Some(ref cdir) = env.req.chips_dir {
                            pairs.push("--chips-dir".to_string());
                            pairs.push(cdir.clone());
                        }
                        let (_, text) = telemetry::capture(|| {
                            dispatch_read_in(env.session, "value-flow", &pairs)
                        });
                        if let Ok(val) = serde_json::from_str::<Value>(text.trim()) {
                            if let Some(cid) = val["runId"].as_str() {
                                env.child_run_ids.push(cid.to_string());
                            }
                            if let Some(arr) = val["verifiedMatches"].as_array() {
                                sink_count = arr
                                    .iter()
                                    .filter(|m| {
                                        let ml = m["line"].as_u64().unwrap_or(0) as usize;
                                        let mc = m["col"].as_u64().unwrap_or(0) as usize;
                                        ml > decl_line || (ml == decl_line && mc > decl_end_col)
                                    })
                                    .count();
                            }
                        }
                    }
                    verification_steps.push(format!("VALUE_FLOW_SINK({ident}:{sink_count})"));
                    record_check_receipt(
                        &env.session.db,
                        &env.run_id,
                        cur_step,
                        chosen_op.as_str(),
                        &object!({"file": site.hit.file, "line": decl_line, "symbol": ident}),
                        Some(&verified_sha),
                        &object!({"symbol": ident, "anchorLine": decl_line, "sinkCount": sink_count}),
                    )?;

                    // Dynamic adjustment 2: if captured error/binding actually flows into >=1 downstream sink, dismiss!
                    if valid_ident && sink_count > 0 {
                        dismissed.push(object!({
                            "ruleId": site.rule_id,
                            "file": site.hit.file,
                            "line": site.hit.line,
                            "col": site.hit.col,
                            "symbol": ident,
                            "reason": "consumed_by_value_flow_sink",
                            "sinkCount": sink_count,
                        }));
                        resolved = true;
                    }
                }
                AdaptiveVerifyOp::TraceCallerBoundary => {
                    callers_checked = true;
                    if let Some(ref fn_name) = enclosing_symbol {
                        let scope_arg = env.req.scopes.join(",");
                        let detected_lang = Lang::detect_from_path(&site.hit.file);
                        let mut pairs = vec![
                            "--repo".to_string(),
                            env.req.repo_root.to_string_lossy().into_owned(),
                            "--scope".to_string(),
                            scope_arg,
                            "--symbol".to_string(),
                            fn_name.clone(),
                            "--direction".to_string(),
                            "callers".to_string(),
                            "--max-depth".to_string(),
                            "1".to_string(),
                            "--max-steps".to_string(),
                            "8".to_string(),
                            "--caller".to_string(),
                            env.req.caller.clone(),
                        ];
                        if detected_lang != Lang::ConfigOrOther {
                            pairs.push("--language".to_string());
                            pairs.push(detected_lang.as_str().to_string());
                        }
                        if let Some(ref cdir) = env.req.chips_dir {
                            pairs.push("--chips-dir".to_string());
                            pairs.push(cdir.clone());
                        }
                        let (_, text) =
                            telemetry::capture(|| dispatch_read_in(env.session, "calls", &pairs));
                        if let Ok(val) = serde_json::from_str::<Value>(text.trim()) {
                            if let Some(cid) = val["runId"].as_str() {
                                env.child_run_ids.push(cid.to_string());
                            }
                            let mut push_matches = |arr: &[Value]| {
                                for m in arr.iter().take(5) {
                                    if verified_callers.len() < 5 {
                                        verified_callers.push(object!({
                                            "file": m["file"],
                                            "line": m["line"],
                                            "caller": m["caller"],
                                        }));
                                    }
                                }
                            };
                            if let Some(arr) = val["verifiedMatches"].as_array() {
                                push_matches(arr);
                            } else if let Some(langs) = val["resultsByLanguage"].as_array() {
                                for lres in langs {
                                    if let Some(arr) = lres["verifiedMatches"].as_array() {
                                        push_matches(arr);
                                    }
                                }
                            }
                        }
                    }
                    verification_steps.push("TRACE_CALLER_BOUNDARY".to_string());
                    record_check_receipt(
                        &env.session.db,
                        &env.run_id,
                        cur_step,
                        chosen_op.as_str(),
                        &object!({"file": site.hit.file, "line": site.hit.line, "enclosingSymbol": enclosing_symbol}),
                        Some(&verified_sha),
                        &object!({"callerCount": verified_callers.len()}),
                    )?;
                }
                AdaptiveVerifyOp::ConfirmViolation => {
                    let rec_id = record_check_receipt(
                        &env.session.db,
                        &env.run_id,
                        cur_step,
                        chosen_op.as_str(),
                        &object!({"file": site.hit.file, "line": site.hit.line, "ruleId": site.rule_id}),
                        Some(&verified_sha),
                        &object!({"confirmed": true, "ruleId": site.rule_id}),
                    )?;

                    let site_key = format!(
                        "{}:{}:{}:{}",
                        site.hit.file, site.hit.line, site.hit.col, site.rule_id
                    );
                    let ins_sf = env.session.db.prepare(
                        "INSERT INTO site_facts (
                           run_id, site_key, rel_path, line, col, end_line, end_col,
                           fact_state, entity_kind, linked_symbol, caller_symbol, snippet, hop_depth, receipt_id
                         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'verified_match', ?8, ?9, ?10, ?11, 0, ?12)
                         ON CONFLICT(run_id, site_key) DO NOTHING",
                    )?;
                    ins_sf
                        .bind_text(1, &env.run_id)?
                        .bind_text(2, &site_key)?
                        .bind_text(3, &site.hit.file)?
                        .bind_i64(4, site.hit.line as i64)?
                        .bind_i64(5, site.hit.col as i64)?
                        .bind_i64(6, site.hit.end_line as i64)?
                        .bind_i64(7, site.hit.end_col as i64)?
                        .bind_text(8, &format!("violation:{}", site.rule_id))?
                        .bind_text(9, &site.rule_id)?
                        .bind_opt_text(10, enclosing_symbol.as_deref())?
                        .bind_text(11, &site.hit.matched_text)?
                        .bind_text(12, &rec_id)?
                        .exec_done()?;

                    if env.req.compact {
                        let mut v_obj = object!({
                            "rule": site.rule_id,
                            "sev": site.severity,
                            "f": site.hit.file,
                            "l": site.hit.line,
                            "c": site.hit.col,
                            "s": site.hit.matched_text,
                            "msg": site.message,
                        });
                        if let Some(ref sym) = enclosing_symbol {
                            v_obj["fn"] = sym.as_str().into();
                        }
                        let taken_callers = std::mem::take(&mut verified_callers);
                        if !taken_callers.is_empty() {
                            v_obj["callers"] = Value::Array(taken_callers);
                        }
                        violations.push(v_obj);
                    } else {
                        let taken_callers = std::mem::take(&mut verified_callers);
                        let taken_steps = std::mem::take(&mut verification_steps);
                        violations.push(object!({
                            "ruleId": site.rule_id,
                            "severity": site.severity,
                            "file": site.hit.file,
                            "line": site.hit.line,
                            "col": site.hit.col,
                            "endLine": site.hit.end_line,
                            "endCol": site.hit.end_col,
                            "language": site.hit.language,
                            "matchedText": site.hit.matched_text,
                            "enclosingSymbol": enclosing_symbol,
                            "message": site.message,
                            "hint": site.hint,
                            "touchedInDiff": site.touched_in_diff,
                            "verificationSteps": taken_steps,
                            "callers": taken_callers,
                            "sliceExcerpt": slice_excerpt,
                            "fileBlake3": verified_sha,
                        }));
                    }
                    resolved = true;
                    if resolved {
                        break;
                    }
                }
            }
        }
    }

    state["violations"] = Value::Array(violations);
    state["dismissed"] = Value::Array(dismissed);
    state["gaps"] = Value::Array(gaps);
    state["microChipUsed"] = object!(any_chip_used);
    state["adaptiveStepsExecuted"] = object!(env.step_idx);
    state["childRunIds"] = object!(env.child_run_ids);
    state["configSource"] = object!(env.config_source);
    Ok(state)
}

fn stage_emit_report(env: &mut CheckRuntimeEnv<'_>, state: Value) -> Result<Value, String> {
    let violations = state["violations"].as_array().cloned().unwrap_or_default();
    let dismissed = state["dismissed"].as_array().cloned().unwrap_or_default();
    let gaps = state["gaps"].as_array().cloned().unwrap_or_default();
    let incomplete = !gaps.is_empty();
    let status = if incomplete { "incomplete" } else { "achieved" };
    let passed = !incomplete && violations.is_empty();

    let mut report = object!({
        "schema": "nnanything.nn-code.check.v1",
        "runId": env.run_id,
        "status": status,
        "queryKind": "check",
        "passed": passed,
        "verdictAuthority": "deterministic_symbolic_receipts",
        "mode": env.req.mode.as_str(),
        "configSource": state["configSource"],
        "microChipUsed": state["microChipUsed"],
        "candidateCount": state["candidateCount"],
        "violationCount": violations.len(),
        "dismissedCount": dismissed.len(),
        "adaptiveStepsExecuted": state["adaptiveStepsExecuted"],
        "violations": violations,
        "gaps": gaps,
    });
    if !env.req.compact {
        report["dismissed"] = Value::Array(dismissed);
        report["childRunIds"] = state["childRunIds"].clone();
        report["provenanceCommand"] = format!("nn-code trace --run-id {}", env.run_id).into();
    }
    Ok(report)
}

type CheckStageFn = fn(&mut CheckRuntimeEnv<'_>, Value) -> Result<Value, String>;
type CheckInvocation = (
    CheckStageFn,
    Value,
    mpsc::SyncSender<Result<Value, String>>,
);

struct CheckStage(&'static str, CheckStageFn, mpsc::SyncSender<CheckInvocation>);

impl Operator for CheckStage {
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

fn execute_adaptive_check_dag(env: &mut CheckRuntimeEnv<'_>) -> Result<Value, String> {
    let graph = pipeline_runtime::parse_graph_json(include_str!(
        "../../workflows/code-adaptive-check.graph.json"
    ))
    .map_err(|e| e.to_string())?;
    let (sender, receiver) = mpsc::sync_channel::<CheckInvocation>(1);
    let compact = env.req.compact;
    let with_trace = env.req.with_trace;

    std::thread::scope(|scope| {
        let runtime = scope.spawn(move || -> Result<Value, String> {
            let mut registry = Registry::default();
            for (name, stage) in [
                ("nn-code.check-resolve-targets", stage_resolve_targets as CheckStageFn),
                ("nn-code.check-probe-ast", stage_probe_ast),
                ("nn-code.check-adaptive-verify", stage_adaptive_verify),
                ("nn-code.check-emit-report", stage_emit_report),
            ] {
                registry
                    .register(CheckStage(name, stage, sender.clone()))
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
                execution_id: format!("adaptive-check-{}", now_ms()),
                attempt_id: "1".into(),
            };
            let result = pipeline_runtime::Runtime::new(caps)
                .run(
                    &compiled,
                    identity,
                    HashMap::from([("adaptive_check_request".into(), object!({}))]),
                    &Default::default(),
                )
                .map_err(|e| format!("{e:?}"))?;
            let mut output = result.outputs["adaptive_check_report"].payload.clone();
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
            .map_err(|_| "ADAPTIVE_CHECK_RUNTIME_PANIC".to_string())?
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
    let req = match CheckRequest::parse(argv, &default_caller) {
        Ok(r) => r,
        Err(e) => return reject_json("ARGUMENTS_INVALID", &e),
    };
    let (rules, config_source) =
        match load_effective_rules(&req.repo_root, req.config_rel.as_deref(), &req.rule_filter) {
            Ok(v) => v,
            Err(e) => return reject_json("CHECK_CONFIG_INVALID", &e),
        };

    let chips_bundle = match session.modular_chips(req.chips_dir.as_deref(), "local_flywheel") {
        Ok(b) => b,
        Err(e) => return reject_json("POLICY_MODEL_INVALID", &e),
    };
    let diagnose_chip = chips_bundle
        .as_deref()
        .and_then(|b| b.get(OperatorId::DiagnoseRank))
        .map(|c| c.model.clone());

    let (model_id, model_digest) = match &diagnose_chip {
        Some(m) => (m.model_id.clone(), m.digest.clone()),
        None => (
            "deterministic_diagnose_guard".to_string(),
            "deterministic".to_string(),
        ),
    };
    session.context.source = if diagnose_chip.is_some() {
        "modular_chip"
    } else {
        "deterministic_scan"
    };
    session.context.digest = Some(model_digest.clone());

    if let Err(e) = ensure_write_schema(&session.db) {
        return reject_json("DB_WRITE_FAILED", &e);
    }

    let repo_id = short_id_hex(req.repo_root.to_string_lossy().as_bytes());
    let run_id = mint_run_id(started, &format!("check:{}:{}", req.mode.as_str(), config_source));
    let scopes_json = format!(
        "[{}]",
        req.scopes
            .iter()
            .map(|s| escape_json_str(s))
            .collect::<Vec<_>>()
            .join(",")
    );

    let init_ep = (|| -> Result<(), String> {
        let ins = session.db.prepare(
            "INSERT INTO episodes (
               run_id, repo_id, repo_root, query_kind, target_symbol, language_filter,
               authorized_scopes, result_mode, max_depth, max_steps, steps_executed,
               model_id, model_blake3, status, flywheel_queued, started_at_ms, duration_ms
             ) VALUES (?1, ?2, ?3, 'check', ?4, 'multi', ?5, 'all', 1, ?6, 0, ?7, ?8, 'running', 0, ?9, 0)",
        )?;
        ins.bind_text(1, &run_id)?
            .bind_text(2, &repo_id)?
            .bind_text(3, &req.repo_root.to_string_lossy())?
            .bind_text(4, &config_source)?
            .bind_text(5, &scopes_json)?
            .bind_i64(6, req.max_steps as i64)?
            .bind_text(7, &model_id)?
            .bind_text(8, &model_digest)?
            .bind_i64(9, started)?
            .exec_done()?;
        flywheel::record_worktree(&session.db, &run_id, &req.repo_root)?;
        Ok(())
    })();
    if let Err(e) = init_ep {
        return reject_json("DB_WRITE_FAILED", &e);
    }

    let foundry_opt = resolve_foundry_dir(req.foundry_dir.as_deref());
    let max_steps_req = req.max_steps;
    let mut env = CheckRuntimeEnv {
        session,
        req,
        rules,
        config_source,
        run_id: run_id.clone(),
        repo_id,
        diagnose_chip,
        step_idx: 0,
        budget_steps_used: 0,
        child_run_ids: Vec::new(),
    };

    let dag_res = execute_adaptive_check_dag(&mut env);
    let steps_used = env.step_idx;
    let dur = (now_ms() - started).max(0);

    match dag_res {
        Ok(mut report) => {
            let status = report["status"].as_str().unwrap_or("achieved").to_string();
            let violation_count = report["violationCount"].as_u64().unwrap_or(0);
            let incomplete = status == "incomplete";
            let first_gap_code = report["gaps"]
                .as_array()
                .and_then(|a| a.first())
                .and_then(|g| g["code"].as_str());
            let term_reason = if violation_count > 0 {
                Some("VIOLATIONS_DETECTED")
            } else if first_gap_code == Some("GIT_DIFF_TRUNCATED") {
                Some("GIT_DIFF_TRUNCATED")
            } else if first_gap_code == Some("CHECK_AST_CANDIDATE_LIMIT") {
                Some("CHECK_AST_CANDIDATE_LIMIT")
            } else if incomplete {
                Some("CHECK_STEP_BUDGET_EXHAUSTED")
            } else {
                None
            };
            let flywheel_queued = incomplete;
            let exit_u8 = if violation_count > 0 {
                1u8
            } else if incomplete {
                2u8
            } else {
                0u8
            };
            report["durationMs"] = dur.into();
            let report_str = report.to_string();

            let finalize = (|| -> Result<(), String> {
                let summary_rec_id = format!("{run_id}:summary:ADAPTIVE_CHECK");
                let ins_r = env.session.db.prepare(
                    "INSERT INTO receipts (
                       receipt_id, run_id, step_idx, op, target_arg, truncated, exit_code, raw_payload, created_at_ms
                     ) VALUES (?1, ?2, ?3, 'ADAPTIVE_CHECK', '{}', ?4, ?5, ?6, ?7)",
                )?;
                ins_r
                    .bind_text(1, &summary_rec_id)?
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
                    if flywheel_queued || steps_used >= 2 || max_steps_req <= 4 {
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
            let code = if err.starts_with(crate::ast_query::AST_MISSING) {
                crate::ast_query::AST_MISSING
            } else {
                "CHECK_EXECUTION_FAILED"
            };
            if let Ok(up) = env.session.db.prepare(
                "UPDATE episodes SET status = 'rejected', terminal_reason = ?1, duration_ms = ?2 WHERE run_id = ?3",
            ) {
                up.bind_text(1, code)
                    .and_then(|s| s.bind_i64(2, dur))
                    .and_then(|s| s.bind_text(3, &run_id))
                    .and_then(|s| s.exec_done())
                    .ok();
            }
            env.session.context.stamp(&env.session.db, &run_id).ok();
            let rej = rejection(code, &err);
            env.session.context.emit(&rej);
            ExitCode::from(4)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unified_zero_diff_parser_extracts_added_and_modified_line_ranges() {
        let diff = "\
diff --git a/src/lib.rs b/src/lib.rs
index 1111111..2222222 100644
--- a/src/lib.rs
+++ b/src/lib.rs
@@ -10,0 +11,3 @@ fn alpha()
+    let _ = foo();
@@ -42,2 +45 @@ fn beta()
+    bar().unwrap();
";
        let ranges = parse_unified_zero_ranges(diff);
        assert_eq!(ranges.get("src/lib.rs"), Some(&vec![(11, 13), (45, 45)]));
    }

    #[test]
    fn builtin_checks_toml_parses_and_filters_cleanly() {
        let (all_rules, src) = load_effective_rules(Path::new("."), None, &[]).unwrap();
        assert_eq!(src, "builtin:default");
        assert!(all_rules.len() >= 4);
        let (filtered, _) =
            load_effective_rules(Path::new("."), None, &["panic-unwrap".to_string()]).unwrap();
        assert_eq!(filtered.len(), 1);
        assert_eq!(filtered[0].id, "panic-unwrap");
    }
}
