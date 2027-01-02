#![allow(dead_code)]
// Unified Table-Driven `nn-code` Native Engine (Rust + SQLite WAL + 64-dim NNBIN001 MLP + 12 Atomic RG/AST Ops + Self-Evolving Flywheel)
// Zero Node/Python/Shell bypasses. Every state transition, tool receipt, training vector, and 2-hour self-evolution cycle lives in one SQLite database.

mod ast_verify;
mod code_chips;
mod cpp_call_verify;
mod encoder64;
mod flywheel;
use nn_native::{json, nnbin, sha256};
mod lexer;
mod rg_exec;
mod regex_search;
mod struct_query;
mod code_slice;
mod files;
mod git_readonly;
mod diff_impact;
mod symbol_list;
mod sqlite;
mod table_policy;
mod locate_read;
mod modular_chips;
mod state_retention;
mod ast_query;
mod adaptive_check;
mod unused_verify;
mod telemetry;

use encoder64::{Lang, QueryKind};
use flywheel::{
    bootstrap_baseline_policy, daemon_run_loop, daemon_start, daemon_status_json, daemon_stop,
    ensure_periodic_daemon_alive, query_flywheel_history, query_flywheel_status,
    run_flywheel_label, run_flywheel_tick_with_foundry, run_flywheel_train_outcome,
    DEFAULT_FLYWHEEL_INTERVAL_SEC,
};
use json::escape_json_str;
use nnbin::Model;

const CODE_MODEL_ID: &str = "nn-code-single-table-policy";
fn load_nnbin(path: &std::path::Path) -> Result<Model, String> {
    nnbin::load_policy(path, CODE_MODEL_ID, nnbin::SINGLE_TABLE_ENCODER_VERSION)
}
use rg_exec::{
    normalize_rel_path, run_rg_json, run_rg_loose, RgMatchMode,
    verify_confined_rel_path, EpisodeMeta,
};
use sha256::short_id_hex;
use sqlite::{Db, SQLITE_ROW};
use std::collections::{BTreeMap, BTreeSet};
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::time::{SystemTime, UNIX_EPOCH};

// @table:protocols object=ScanLimit module=nn-code protocol=result-limits
// (list, streaming search), default, maximum; ordinary queries do not take --max-results.
const RESULT_LIMITS: &[((bool, bool), usize, usize)] = &[
    ((false, false), 0, 0), ((true, false), 200, 1000), ((false, true), 100, 500),
];

const CLI_VERSION: &str = "2.0.0-single-table";
const LITERAL_SEARCH_RECEIPT: &str = "rg-literal-receipt";
const REGEX_SEARCH_RECEIPT: &str = "rg-regex-receipt";

use serde_json::{json as object, Value};

// @table:protocols object=SearchOutcome module=nn-code protocol=search-result
// (interrupted, empty), status, exit
const SEARCH_OUTCOMES: &[((bool, bool), &str, u8)] = &[
    ((false, false), "achieved", 0), ((false, true), "not_found", 1),
    ((true, false), "incomplete", 2), ((true, true), "incomplete", 2),
];

// Lowest to highest priority. A success overrides not_found but never a gap.
const EXIT_PRIORITY: &[u8] = &[1, 0, 2, 4];

struct OutputSpec {
    flags: (bool, bool), // compact, full
    trace: bool,
    fields: Option<&'static [&'static str]>,
    unverified: usize,
    loose_sample: usize,
    loose_display: usize,
    indexed_queries: &'static [&'static str],
}

// @table:protocols object=DirectionPolicy module=nn-code protocol=direction-support
// (effective kind, allowed directions, default direction)
const DIRECTION_TARGETS: &[(&str, &[&str], &str)] = &[
    ("calls", &["callers", "callees", "both"], "callers"),
    ("call-depth", &["callers", "callees", "both"], "callers"),
    ("value-flow", &["origin", "sink", "both"], "origin"),
];

#[derive(Clone, Copy, PartialEq, Eq)]
enum CallDirection {
    Callers,
    Callees,
    Both,
}

// @table:protocols object=CallDirection module=nn-code protocol=direction
const CALL_DIRECTIONS: &[(&str, CallDirection)] = &[
    ("callers", CallDirection::Callers),
    ("callees", CallDirection::Callees),
    ("both", CallDirection::Both),
];

#[derive(Clone, Copy, PartialEq, Eq)]
enum FlowDirection {
    Origin,
    Sink,
    Both,
}

// @table:protocols object=FlowDirection module=nn-code protocol=direction
const VALUE_FLOW_DIRECTIONS: &[(&str, FlowDirection)] = &[
    ("origin", FlowDirection::Origin),
    ("sink", FlowDirection::Sink),
    ("both", FlowDirection::Both),
];

// @table:protocols object=OutputSpec module=nn-code protocol=output-mode
const OUTPUT_MODE_SPECS: &[OutputSpec] = &[
    OutputSpec { flags: (false, false), trace: false, fields: None, unverified: usize::MAX, loose_sample: 20, loose_display: 20, indexed_queries: &[] },
    OutputSpec { flags: (false, true), trace: true, fields: None, unverified: usize::MAX, loose_sample: 20, loose_display: 20, indexed_queries: &[] },
    OutputSpec { flags: (true, false), trace: false, unverified: 10, loose_sample: 20, loose_display: 5, indexed_queries: &["calls", "symbols", "value_flow_origin", "value_flow_sink", "value_flow_both"], fields: Some(&[
        "schema", "runId", "calleeRunId", "status", "queryKind", "direction", "symbol", "language", "stepsExecuted", "durationMs",
        "terminalReason", "verifiedCount", "verifiedMatches", "gaps", "unverifiedCandidates",
        "diagnosticHint", "skippedExtensions", "executionTrace", "provenanceCommand", "looseMatches", "looseCount", "pattern", "matches", "matchCount", "matchTruncated", "regex", "resolvedAnchor", "candidateAnchors", "mode", "symbolCount", "symbols", "skippedFiles", "truncated",
        "violationCount", "violations", "dismissedCount", "dismissed", "candidateCount", "microChipUsed", "configSource", "verdictAuthority",
        "allUnused", "unusedCount", "inUseCount", "notFoundCount", "incompleteCount", "ignoreTests", "includePublicApi", "results",
    ]) },
];

// Command eligibility follows the original verb, while dictionary encoding
// follows the effective query kind (including aliases and --kind overrides).
const BODY_COMMANDS: &[&str] = &["symbols", "discover-verify"];
const BODY_KINDS: &[&str] = &["declaration"];
const BODY_LIMIT: usize = 120;
const CONTEXT_LIMIT: usize = 400;

// @table:protocols object=OutputView module=nn-code protocol=output-rows
// collection, inline source, short keys
const OUTPUT_ROWS: &[(&str, bool, bool)] = &[
    ("verifiedMatches", true, true), ("matches", true, true),
    ("gaps", false, false), ("unverifiedCandidates", false, false),
];

#[derive(Clone, Copy)]
struct BodyPlan {
    status: Option<&'static str>,
    read: bool,
}

// @table:decisions object=BodyPlan module=nn-code
// requested, supported kind, ordered span, initial projection
const BODY_RULES: &[(bool, Option<bool>, Option<bool>, BodyPlan)] = &[
    (false, None, None, BodyPlan { status: None, read: false }),
    (true, Some(false), None, BodyPlan { status: Some("not_declaration"), read: false }),
    (true, Some(true), Some(false), BodyPlan { status: Some("span_unavailable"), read: false }),
    (true, Some(true), Some(true), BodyPlan { status: Some("span_unavailable"), read: true }),
];

// Missing digest, invalid text and out-of-file spans retain span_unavailable.
const BODY_READ_ERRORS: &[(&str, &str)] = &[("stale_since_verify", "stale_since_verify")];
const BODY_COMPLETE: [(bool, &str); 2] = [(false, "ok"), (true, "truncated")];

struct OutputView {
    spec: &'static OutputSpec,
    body: bool,
    radius: usize,
    remaining: usize,
    with_trace: bool,
}

fn confined_bytes(root: &Path, file: &str) -> Result<Vec<u8>, &'static str> {
    let path = verify_confined_rel_path(root, file).map_err(|_| "stale_since_verify")?;
    fs::read(path).map_err(|_| "stale_since_verify")
}

// rg supplies full matching lines, not file digests. Bind each group to a single
// confined snapshot only if its reported lines still agree with that snapshot.
fn bind_search_snapshots(root: &Path, items: &mut [Value]) {
    let mut files = BTreeMap::<String, Vec<&mut Value>>::new();
    for item in items {
        if let Some(file) = item["file"].as_str() {
            files.entry(file.to_owned()).or_default().push(item);
        }
    }
    for (file, hits) in files {
        let snapshot = confined_bytes(root, &file).and_then(|bytes| {
            let text = std::str::from_utf8(&bytes).map_err(|_| "span_unavailable")?;
            let lines: Vec<_> = text.lines().collect();
            for hit in &hits {
                let index = hit["line"].as_u64().and_then(|n| n.checked_sub(1)).ok_or("span_unavailable")?;
                let line = lines.get(index as usize).ok_or("stale_since_verify")?;
                if Some(line.trim_end_matches('\r')) != hit["snippet"].as_str() {
                    return Err("stale_since_verify");
                }
            }
            Ok(sha256::sha256_hex(&bytes))
        });
        for hit in hits {
            match &snapshot {
                Ok(digest) => hit["fileBlake3"] = digest.as_str().into(),
                Err(status) => hit["contextStatus"] = (*status).into(),
            }
        }
    }
}

fn verified_source(root: &Path, item: &Value) -> Result<String, &'static str> {
    let digest = item["fileBlake3"].as_str().filter(|s| !s.is_empty()).ok_or("digest_unavailable")?;
    let bytes = confined_bytes(root, item["file"].as_str().ok_or("span_unavailable")?)?;
    (sha256::sha256_hex(&bytes) == digest).then_some(()).ok_or("stale_since_verify")?;
    String::from_utf8(bytes).map_err(|_| "span_unavailable")
}

// Output policy is shared by live responses and replay. It never executes tools.
fn decorate_trace(out: &mut Value) {
    let status = out["status"].as_str().unwrap_or("").to_owned();
    let target = out["pattern"].as_str().or_else(|| out["symbol"].as_str()).unwrap_or("").to_owned();
    let query = out["queryKind"].as_str().unwrap_or("search").to_owned();
    let trace = out.as_object_mut().unwrap().entry("executionTrace").or_insert_with(|| object!({"steps":[]}));
    let trace = trace.as_object_mut().unwrap();
    trace.entry("skippedExtensions").or_insert_with(|| object!([]));
    trace.entry("mode").or_insert_with(|| object!("not_executed"));
    trace.entry("resolvedScopes").or_insert_with(|| object!([]));
    trace.entry("languageGlobs").or_insert_with(|| object!([]));
    trace.entry("rgExitCode").or_insert(Value::Null);
    trace.insert("commandSummary".into(), object!(format!("{} resolvedScopes={} languageGlobs={} rgExitCode={} skippedExtensions={}",
        trace["mode"].as_str().unwrap(), trace["resolvedScopes"], trace["languageGlobs"], trace["rgExitCode"], trace["skippedExtensions"])));
    if let Some(args) = trace.get("args").and_then(Value::as_array) {
        trace.insert("commandLine".into(), object!(format!("rg {}", args.iter().map(Value::to_string).collect::<Vec<_>>().join(" "))));
    }
    if let Some(id) = out["runId"].as_str() { out["provenanceCommand"] = format!("nn-code trace --run-id {id}").into(); }
    if status == "not_found" && out["regex"] != true {
        let rows = out.as_object_mut().unwrap().entry("looseMatches").or_insert_with(|| object!([]));
        if let Some(rows) = rows.as_array_mut() { rows.truncate(5); }
        out["diagnosticHint"] = diagnostic_hint(&query, &target).into();
    }
}
// @table:decisions object=DiagnosticHint module=nn-code protocol=miss-diagnosis
fn diagnostic_hint(query: &str, target: &str) -> &'static str {
    let rows = [
        (query == "search" && ["|", ".*", ".+", "\\.", "\\(", "\\b", "\\s", "^", "$"].iter().any(|s| target.contains(s)), "Literal search: use --regex for regex syntax."),
        (query == "symbols" && (target.contains('*') || target.contains('?')), "Pass a concrete identifier to symbols, or use symbols --list or nn-code files instead of wildcards."),
        (query == "symbols" && target.chars().any(char::is_whitespace), "Pass an identifier to symbols, or use search for a code fragment."),
        (true, "Check the effective scopes, language and exact identifier or pattern."),
    ];
    rows.iter().find(|r| r.0).unwrap().1
}

impl OutputView {
    fn inline(&mut self, root: &Path, item: &mut Value) -> Result<bool, String> {
        let start = item["line"].as_u64().unwrap_or_default() as usize;
        let end = item["endLine"].as_u64().unwrap_or_default() as usize;
        if end == 0 && item.get("endLine").is_some() { item["endLine"] = start.into(); }
        let supported = item["kind"].as_str().is_some_and(|k| BODY_KINDS.contains(&k));
        let ordered = start > 0 && end >= start;
        let body = appsdk_table_engine::decide(BODY_RULES, appsdk_table_engine::Mode::Unique,
            |r| r.0 == self.body && r.1.is_none_or(|v| v == supported) && r.2.is_none_or(|v| v == ordered),
            |r| Ok(r.3))?[0];
        let context = self.radius > 0;
        if let Some(status) = body.status {
            item["bodyTruncated"] = false.into();
            item["bodyStatus"] = status.into();
        }
        if !body.read && !context { return Ok(false); }
        let text = match verified_source(root, item) {
            Ok(text) => text,
            Err(status) => {
                if context { item["contextStatus"] = status.into(); }
                if let Some(&(_, label)) = BODY_READ_ERRORS.iter().find(|r| body.read && r.0 == status) {
                    item["bodyStatus"] = label.into();
                }
                return Ok(false);
            }
        };
        let lines: Vec<_> = text.split_inclusive('\n').collect();
        if body.read && end <= lines.len() {
            let last = end.min(start + BODY_LIMIT - 1);
            item["body"] = lines[start - 1..last].concat().into();
            item["bodyStartLine"] = start.into();
            item["bodyEndLine"] = last.into();
            let (truncated, status) = BODY_COMPLETE[(last < end) as usize];
            item["bodyTruncated"] = truncated.into();
            item["bodyStatus"] = status.into();
        }
        if !context { return Ok(false); }
        let search = item.get("snippet").is_some() && item.get("kind").is_none();
        let before = if search { self.radius.min(20) } else { self.radius };
        let first = start.saturating_sub(before + 1);
        let requested = (end.max(start) + self.radius).min(lines.len());
        let budget = if search { self.remaining.min(40) } else { self.remaining };
        let last = requested.min(first + budget);
        if first < last {
            item["contextStartLine"] = (first + 1).into();
            item["contextEndLine"] = last.into();
            item["contextLines"] = lines[first..last].iter().map(|s| s.trim_end_matches(['\r','\n'])).collect();
            self.remaining -= last - first;
        }
        Ok(last < requested)
    }

    fn project(&mut self, root: &Path, raw: String) -> Result<String, String> {
        let mut out: Value = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
        if (self.spec.fields.is_some() || self.with_trace) && out["executionTrace"].get("graphId").is_none() {
            decorate_trace(&mut out);
        } else if out["status"].as_str() == Some("not_found") && out["regex"] != true && out.get("diagnosticHint").is_none() {
            let query = if out.get("pattern").is_some() { "search" } else { out["queryKind"].as_str().unwrap_or("") };
            let target = out["pattern"].as_str().or_else(|| out["symbol"].as_str()).unwrap_or("");
            out["diagnosticHint"] = diagnostic_hint(query, target).into();
        }
        let indexed = out["queryKind"].as_str().is_some_and(|q| self.spec.indexed_queries.contains(&q));
        let indexed_matches = self.spec.fields.is_some() && out.get("matches").and_then(Value::as_array).is_some();
        let compact_indexed = indexed || indexed_matches;
        let mut truncated = false;
        let mut dictionaries = [Vec::new(), Vec::new(), Vec::new()];
        if let Some(fields) = self.spec.fields {
            let achieved = out["status"].as_str() == Some("achieved");
            let obj = out.as_object_mut().unwrap();
            obj.retain(|key, _| fields.contains(&key.as_str()));
            obj.insert("compact".into(), true.into());
            for (key, flag, limit) in [("unverifiedCandidates", "unverifiedTruncated", self.spec.unverified),
                                        ("looseMatches", "looseTruncated", self.spec.loose_display)] {
                if let Some(items) = obj.get_mut(key).and_then(Value::as_array_mut) {
                    let cut = items.len() > limit;
                    items.truncate(limit);
                    obj.insert(flag.into(), cut.into());
                }
            }
            if achieved {
                for key in ["executionTrace", "schema", "provenanceCommand"] {
                    if key == "schema" || !self.with_trace { obj.remove(key); }
                }
                if obj.get("terminalReason").is_some_and(Value::is_null) {
                    obj.remove("terminalReason");
                }
                for key in ["gaps", "unverifiedCandidates", "looseMatches"] {
                    if obj.get(key).and_then(Value::as_array).is_some_and(Vec::is_empty) {
                        obj.remove(key);
                    }
                }
                for key in ["unverifiedTruncated", "looseTruncated", "matchTruncated"] {
                    if obj.get(key).and_then(Value::as_bool) == Some(false) {
                        obj.remove(key);
                    }
                }
            }
        }
        for &(key, inline, short) in OUTPUT_ROWS {
            let Some(items) = out.get_mut(key).and_then(Value::as_array_mut) else { continue };
            let search = key == "matches" && self.radius > 0;
            if search { bind_search_snapshots(root, items); }
            for item in items {
                if inline && item.get("contextStatus").is_none() { truncated |= self.inline(root, item)?; }
                if self.spec.fields.is_none() { continue; }
                let row = item.as_object_mut().unwrap();
                row.remove("receiptId");
                row.remove("fileBlake3");
                if !short { continue; }
                if row.get("endLine").is_some() && row.get("endLine") == row.get("line") {
                    row.remove("endLine");
                    row.remove("endCol");
                }
                for (long, short_key) in [("line", "l"), ("col", "c"), ("snippet", "s")] {
                    if let Some(value) = row.remove(long) {
                        row.insert(short_key.into(), value);
                    }
                }
                for ((long, short_key), dict) in [("file", "f"), ("kind", "k"), ("caller", "fn")].into_iter().zip(&mut dictionaries) {
                    let Some(value) = row.remove(long) else { continue };
                    if value.is_null() { continue; }
                    let wire = if compact_indexed {
                        dict.iter().position(|v| v == &value).unwrap_or_else(|| { dict.push(value); dict.len() - 1 }).into()
                    } else { value };
                    row.insert(short_key.into(), wire);
                }
            }
        }
        if truncated { out["contextTruncated"] = true.into(); }
        if compact_indexed {
            out["compactFormat"] = "short_keys_indexed".into();
            out["files"] = std::mem::take(&mut dictionaries[0]).into();
            if indexed {
                for (key, values) in ["kinds", "callers"].into_iter().zip(dictionaries[1..].iter()) {
                    if !values.is_empty() {
                        out[key] = values.clone().into();
                    }
                }
            }
        }
        Ok(out.to_string())
    }
}

const SCAN_RECEIPTS: &[&str] = &[LITERAL_SEARCH_RECEIPT, REGEX_SEARCH_RECEIPT];

fn is_scan_receipt(model_id: &str) -> bool {
    SCAN_RECEIPTS.contains(&model_id)
}

fn recorded_query_kind<'a>(kind: &'a str, model_id: &str) -> &'a str {
    [(files::MODE.1, files::MODE.3), (ast_query::MODE.1, ast_query::MODE.3), ("struct", "struct"),
     (LITERAL_SEARCH_RECEIPT, "search"), (REGEX_SEARCH_RECEIPT, "search")]
        .into_iter().find(|r| r.0 == model_id).map_or(kind, |r| r.1)
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

// Single owner for run ids. Batch execution runs many requests per process in one
// millisecond, so the discriminator must include a monotonic process-local
// sequence: timestamps and payload keywords alone collide and violate
// `episodes.run_id` UNIQUE.
fn mint_run_id(started: i64, discriminator: &str) -> String {
    static SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let seq = SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let seed = format!("{started}:{}:{seq}:{discriminator}", std::process::id());
    format!("nn-code-{started}-{}", &short_id_hex(seed.as_bytes())[..8])
}

fn resolve_home_dir() -> PathBuf {
    if let Some(h) = env::var_os("NN_CODE_USER_HOME") {
        return PathBuf::from(h);
    }
    if let Some(h) = env::var_os("HOME") {
        let pb = PathBuf::from(&h);
        let s = pb.to_string_lossy();
        if let Some(idx) = s.find("/.gemini/") {
            let real_home = PathBuf::from(&s[..idx]);
            if real_home.is_dir() {
                return real_home;
            }
        }
        return pb;
    }
    PathBuf::from(".")
}

fn resolve_nn_node_home() -> PathBuf {
    if let Some(p) = env::var_os("NN_NODE_HOME").or_else(|| env::var_os("NN_CODE_HOME")) {
        return PathBuf::from(p);
    }
    resolve_home_dir().join(".nn-node")
}

fn default_global_db_path() -> PathBuf {
    resolve_nn_node_home().join("nn_code_state.sqlite3")
}

fn default_global_model_path() -> PathBuf {
    resolve_nn_node_home().join("models").join("nn-code-policy.nnbin")
}

fn default_global_chips_dir() -> PathBuf {
    resolve_nn_node_home().join("models").join("chips")
}

fn resolve_chips_dir(explicit: Option<&str>) -> (PathBuf, bool) {
    if let Some(p) = explicit {
        let trimmed = p.trim();
        if !trimmed.is_empty() {
            return (PathBuf::from(trimmed), true);
        }
    }
    if let Some(p) = env::var_os("NN_CODE_CHIPS_DIR") {
        if !p.is_empty() {
            return (PathBuf::from(p), true);
        }
    }
    (default_global_chips_dir(), false)
}

fn resolve_foundry_dir(explicit: Option<&str>) -> Option<PathBuf> {
    if let Some(p) = explicit {
        let trimmed = p.trim();
        if !trimmed.is_empty() {
            return Some(PathBuf::from(trimmed));
        }
    }
    env::var_os("NN_CODE_FOUNDRY_DIR")
        .filter(|p| !p.is_empty())
        .map(PathBuf::from)
}

fn is_using_default_global_db(explicit: Option<&str>) -> bool {
    explicit.map(|s| s.trim().is_empty()).unwrap_or(true)
        && env::var_os("NN_CODE_DB_PATH")
            .map(|s| s.is_empty())
            .unwrap_or(true)
}

fn resolve_db_path(explicit: Option<&str>) -> PathBuf {
    if let Some(p) = explicit {
        if !p.trim().is_empty() {
            return PathBuf::from(p.trim());
        }
    }
    if let Some(p) = env::var_os("NN_CODE_DB_PATH") {
        if !p.is_empty() {
            return PathBuf::from(p);
        }
    }
    default_global_db_path()
}

fn resolve_model_path(explicit: Option<&str>) -> Result<PathBuf, String> {
    let (_,path) = policy_file(explicit)?;
    path.is_file().then(|| path.clone()).ok_or_else(|| format!("POLICY_MODEL_NOT_FOUND: {}",path.display()))
}

const EMBEDDED: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/nn-code.nnbin"));

fn policy_file(explicit: Option<&str>) -> Result<(&'static str, PathBuf), String> {
    let path = explicit.map(PathBuf::from).or_else(|| env::var_os("NN_CODE_MODEL").map(PathBuf::from));
    let local = default_global_model_path();
    let exists = !local.symlink_metadata().is_err_and(|e| [std::io::ErrorKind::NotFound, std::io::ErrorKind::NotADirectory].contains(&e.kind()));
    // @table:decisions object=PolicyFile module=nn-code protocol=file-resolution
    const SOURCES: &[(bool, Option<bool>, &str)] = &[
        (true, None, "explicit_file"), (false, Some(true), "local_flywheel"), (false, Some(false), "embedded"),
    ];
    let source = appsdk_table_engine::decide(SOURCES, appsdk_table_engine::Mode::Unique,
        |r| r.0 == path.is_some() && r.1.is_none_or(|v| v == exists), |r| Ok(r.2))?[0];
    Ok((source, path.unwrap_or(local)))
}

fn read_policy(source: &str, path: &Path) -> Result<Model, String> {
    if source == "embedded" { return nnbin::parse_nnbin_bytes(EMBEDDED); }
    let model = load_nnbin(path)?;
    if source == "local_flywheel" && model.digest != env!("APPROVED_CODE_SHA") {
        let db = Db::open_readonly(&default_global_db_path())?;
        let stmt = db.prepare("SELECT active_model_hash FROM flywheel_cycles WHERE promoted=1 ORDER BY cycle_id DESC LIMIT 1")?;
        if stmt.step()? != SQLITE_ROW || stmt.col_text(0) != model.digest {
            return Err("local policy checksum mismatch".into());
        }
    }
    Ok(model)
}

fn split_csv(items: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    for raw in items {
        for part in raw.split(',') {
            let t = part.trim();
            if !t.is_empty() && !out.iter().any(|x| x == t) {
                out.push(t.to_string());
            }
        }
    }
    out
}

fn print_help() {
    println!(
        "nn-code {CLI_VERSION} — Single-Table Driven Neural Code Reasoning & 2-Hour Self-Evolving Flywheel

Usage:
  nn-code git             <status|diff|log|show|blame> --repo <dir> [--rev <spec>] [--path <rel_path[,...]>] [--max-entries <1..200>] [--compact]
  nn-code diff-impact     --repo <dir> [--rev <base[..head]>] [--scope <rel_path[,...]>] [--max-depth <1..3>] [--compact]
  nn-code struct          --repo <dir> --file <rel_path> --path <pointer|dotted> [--format auto|json|toml|yaml]
  nn-code slice           --repo <dir> --range <rel_path:start-end> [--range ...] [--max-total-lines <1..1000>] [--compact]
  nn-code files           --repo <dir> --scope <rel_path[,...]> [--glob <pattern>] [--ext <csv>] [--depth 1..20] [--tree] [--stat] [--hidden] [--max-results 1..5000] [--compact]
  nn-code discover-verify --repo <dir> --scope <rel_path> [--language <lang>] --symbol <name[,name2]> [options]
  nn-code symbols         --repo <dir> --scope <rel_path> [--language <lang>] --symbol <name[,name2]> [--declarations-only]
  nn-code calls           --repo <dir> --scope <rel_path> [--language <lang>] --symbol <callee> [--direction <callers|callees|both>] [--max-depth <n>]
  nn-code value-flow      --repo <dir> --scope <rel_path> [--language <lang>] --symbol <var> [--direction <origin|sink|both>]
  nn-code ast             --repo <dir> [--scope <rel_path[,...]>] --pattern <ast_pat> [--language <lang>] [--selector <kind>] [--strictness <mode>] [--max-results <1..500>] [--compact]
  nn-code check           --repo <dir> [--staged | --rev <spec> | --all-files] [--scope <rel_path[,...]>] [--config <rel_toml>] [--rule <id[,...]>] [--max-steps <1..512>] [--compact]
  nn-code unused          --repo <dir> [--scope <rel_path[,...]>] --symbol <name[,name2]> [--language <lang>] [--anchor-file <rel_path>] [--anchor-line <n>] [--ignore-tests] [--include-public-api] [--max-steps <1..256>] [--compact]
  nn-code search          --repo <dir> --scope <rel_path> --pattern <text> [--regex | --word] [--language <lang>]
  nn-code symbols         --scope <rel_path> --list [--max-results <n>]
  nn-code trace           <--run-id <run_id>|--last [--repo <dir>] [--caller <app>]> [--compact]
  nn-code table           <status|query|episodes|forget> [--repo <dir>] [--file <rel_path>] [--symbol <name>] [--limit <n>]
  nn-code state           <status|compact> [--db-path <sqlite3>] [--max-labeled <n>] [--max-unlabeled <n>] [--retention-days <n>] [--max-receipt-episodes <n>] [--no-vacuum]
  nn-code flywheel        <status|history|tick|daemon|label|train|bootstrap|chips-status|sync-chips|harvest-foundry> [options]
  nn-code telemetry summary [--since-hours 24] [--caller APP]
  nn-code --version

Core Query Options:
  --repo <dir>                   Repository root (default: .)
  --scope <path[,path2]>         Authorized repo-relative directory or file scope(s) (default: .)
  --symbol <name[,name2]>        Target symbol name (aliases: --entry-symbol, --anchor-symbol, --pattern)
  --language <ts|js|rust|python|cpp|swift|ets|dart> (auto-detect by extension when omitted)
  --list                         List top-level symbols without a model
  --word                         Match whole words instead of literal substrings
  --regex                        Search by ripgrep regex
  --files-only | --count         Matching files or per-file counts; no positive context
  --multiline                    Allow matches across lines (rg -U)
  --max-results <n>              --list: 1..1000 (default 200); regex or extended search: 1..500 (default 100)
  --auto-anchor                  Resolve a unique local declaration for value-flow
  --kind <symbols|calls|value-flow>
  --direction <dir>              calls: callers|callees|both (default callers); value-flow: origin|sink|both (default origin)
  --result-mode <all|one>        Closure mode (default: all)
  --anchor-file <rel_path>       Optional repo-relative anchor file
  --anchor-line <line>           Optional 1-based anchor line
  --anchor-column <column>       1-based declaration column for same-line TS/JS block bindings
  --max-depth <n>                Call / import hop depth (default: 2)
  --max-steps <n>                Maximum model-driven atomic tool steps (default: 48)
  calls/symbols: unanchored Rust call syntax inside unexpanded macros can return exit 0
    with macroContexts, status=incomplete and coverageComplete=false. Use discover-verify for proof.
  --declarations-only            Filter verifiedMatches to declarations & re-export bindings
  --compact                      Short keys f/l/c/k/fn; calls index files/kinds/callers from zero
  --context-lines <0..40>        Inline surrounding source (400 lines total)
  --include-body                 Inline declarations (symbols/discover-verify, 120 lines each)
  --with-trace                   Keep executionTrace and provenanceCommand with --compact
  --full                         Include full per-step decision vectors, scores, and raw receipts inline
  --model <path.nnbin>           Explicit 64-dim NNBIN001 policy weights
  --candidate-model <path.nnbin> Evaluate an unapplied candidate policy model
  --chips-dir <dir>              Per-operator NNBIN v2 FiLM micro-chip directory (default: ~/.nn-node/models/chips)
  --foundry-dir <dir>            Optional modular foundry root for live Git-blob & daily shard harvesting
  --db-path <sqlite3>            Override unified SQLite WAL database path

Self-Evolving Flywheel & Modular Foundry Options:
  nn-code flywheel status                           Inspect sample pool, buckets, active model & 2h daemon state
  nn-code flywheel history [--limit <n>]            Inspect periodic 2-hour check & training cycle history
  nn-code flywheel tick [--promote-local] [--no-foundry-harvest]
                                                    Run atomic check -> label -> zero-reg train -> 2h foundry harvest & blessed chip sync
  nn-code flywheel daemon <start|stop|status> [--interval-sec 7200]
  nn-code flywheel label [--force-train-bucket]     Run offline Counterfactual Exhaustive Oracle auto-labeling
  nn-code flywheel train [--promote-local]          Run inherited L_group post-training with zero-regression gate
  nn-code flywheel chips-status [--chips-dir <dir>] Inspect installed NNBIN v2 per-operator micro-chips
  nn-code flywheel sync-chips --foundry-dir <dir>   Atomically install 5-gate blessed foundry micro-chips
  nn-code flywheel harvest-foundry --foundry-dir <dir> [--run-id <id>] [--limit <n>]
                                                    Freeze immutable Git blobs & append daily conflict shards
  --force-train-bucket                             label/tick/train: isolated diagnostic samples only, never promoted"
    );
}

// @table:protocols object=ScanReceipt module=nn-code protocol=scan-receipt
// receipt operation, model id, non-model marker, query kind
const SCAN_MODES: &[ScanMode] = &[
    ("RG_EXACT", LITERAL_SEARCH_RECEIPT, "literal", "symbols"),
    ("RG_REGEX", REGEX_SEARCH_RECEIPT, "regex", "symbols"),
    ("SYMBOL_LIST", "deterministic_scan", "deterministic_scan", "symbol_list"),
    ("CALL_CALLEES", "deterministic_scan", "deterministic_scan", "calls"),
];
type ScanMode = (&'static str, &'static str, &'static str, &'static str);
const LITERAL_SCAN: ScanMode = SCAN_MODES[0];
const REGEX_SCAN: ScanMode = SCAN_MODES[1];
const SYMBOL_SCAN: ScanMode = SCAN_MODES[2];
const CALLEE_SCAN: ScanMode = SCAN_MODES[3];
const SEARCH_SCAN_BY_REGEX: [(bool, ScanMode); 2] = [(false, LITERAL_SCAN), (true, REGEX_SCAN)];

fn record_scan(
    context: &telemetry::Context,
    db: &Db, (op, model_id, marker, kind): ScanMode, repo_id: &str, repo_canon: &Path,
    norm_scopes: &[String], lang: Lang, sym: &str, started: i64, status: &str,
    terminal_reason: Option<&str>, truncated: bool, receipt_exit: i64, args: &Value, receipt_payload: &str,
) -> Result<String, String> {
    ensure_write_schema(db)?;
    let dur = (now_ms() - started).max(0);
    let run_id = mint_run_id(started, &format!("search:{sym}:{kind}"));
    let scopes_json = format!(
        "[{}]",
        norm_scopes.iter().map(|s| escape_json_str(s)).collect::<Vec<_>>().join(",")
    );
    db.with_tx(|| {
        let ins = db.prepare(
            "INSERT INTO episodes (run_id, repo_id, repo_root, query_kind, target_symbol, language_filter, authorized_scopes, result_mode, max_depth, max_steps, steps_executed, model_id, model_blake3, status, terminal_reason, flywheel_queued, started_at_ms, duration_ms)
             VALUES (?1, ?2, ?3, ?12, ?4, ?5, ?6, 'all', 1, 1, 1, ?7, ?13, ?8, ?9, 0, ?10, ?11)",
        )?;
        ins.bind_text(1, &run_id)?
            .bind_text(2, &repo_id)?
            .bind_text(3, &repo_canon.to_string_lossy())?
            .bind_text(4, sym)?
            .bind_text(5, lang.as_str())?
            .bind_text(6, &scopes_json)?
            .bind_text(7, model_id)?
            .bind_text(8, status)?
            .bind_opt_text(9, terminal_reason)?
            .bind_i64(10, started)?
            .bind_i64(11, dur)?
            .bind_text(12, kind)?
            .bind_text(13, marker)?
            .exec_done()?;
        let rec_id = format!("{run_id}:step-0:{op}");
        let ins_r = db.prepare(
            "INSERT INTO receipts (receipt_id, run_id, step_idx, op, target_arg, truncated, exit_code, raw_payload, created_at_ms)
             VALUES (?1, ?2, 0, ?8, ?3, ?4, ?5, ?6, ?7)",
        )?;
        ins_r
            .bind_text(1, &rec_id)?
            .bind_text(2, &run_id)?
            .bind_text(3, &args.to_string())?
            .bind_i64(4, i64::from(truncated))?
            .bind_i64(5, receipt_exit)?
            .bind_text(6, &receipt_payload)?
            .bind_i64(7, now_ms())?
            .bind_text(8, op)?
            .exec_done()?;
        context.stamp(db, &run_id)?;
        Ok(run_id)
    })
}

fn rejection(code: &str, msg: &str) -> String {
    let mut out = object!({"schema":"nnanything.nn-code.single-table.v1", "status":"rejected", "reasonCode":code, "message":msg});
    decorate_trace(&mut out);
    out.to_string()
}

fn reject_json(code: &str, msg: &str) -> ExitCode {
    let mut out: Value = serde_json::from_str(&rejection(code, msg)).unwrap();
    decorate_trace(&mut out);
    telemetry::output_line(&out.to_string());
    ExitCode::from(4)
}

// Single write-entry owner for the unified state schema. Every nn-code command
// that writes episodes, receipts or decision steps calls this first, so a new
// store always carries the four unified tables plus the incremental columns
// before its first row. The migration runs in its own writer transaction and
// fails closed: a rejected migration aborts the write instead of degrading to a
// legacy schema.
fn ensure_write_schema(db: &Db) -> Result<(), String> {
    flywheel::nn_code_state_migration::migrate_nn_code_state(db).map(|_| ())
}

// A boundary belongs to the run, not to a candidate. The next decision
// consumes the same observation as the preceding tool's post-state.
fn save_policy_state(db: &Db, run: &str, boundary: usize, g: &encoder64::TableGlobalStats) -> Result<(), String> {
    let stats = format!(
        concat!(
            r#"{{"stepsExecuted":{},"maxSteps":{},"hasFullExactRg":{},"latestRgTruncated":{},"#,
            r#""totalRgHits":{},"unverifiedHits":{},"sliceObservedHits":{},"verifiedMatches":{},"#,
            r#""verifiedNonMatches":{},"pendingDepHops":{},"frontierCallHops":{},"configObserved":{},"#,
            r#""blockingGaps":{},"unrelatedGaps":{},"anchorVerified":{},"remainingDepthRatio":{},"priorRefusalOnStop":{}}}"#
        ),
        g.steps_executed, g.max_steps, g.has_full_exact_rg, g.latest_rg_truncated,
        g.total_rg_hits, g.unverified_hits, g.slice_observed_hits, g.verified_matches,
        g.verified_non_matches, g.pending_dep_hops, g.frontier_call_hops, g.config_observed,
        g.blocking_gaps, g.unrelated_gaps, g.anchor_verified, g.remaining_depth_ratio, g.prior_refusal_on_stop,
    );
    db.prepare("INSERT INTO policy_states (run_id, boundary_idx, stats_json) VALUES (?1, ?2, ?3)")?
        .bind_text(1, run)?.bind_i64(2, boundary as i64)?.bind_text(3, &stats)?.exec_done()
}

#[allow(clippy::too_many_arguments)]
fn run_single_symbol_episode_raw<'a>(
    context: &telemetry::Context,
    inference: &code_chips::Inference<'a>,
    db: &'a Db,
    db_path: &Path,
    model: &'a Model,
    chips: Option<&'a modular_chips::OperatorChipBundle>,
    foundry_dir: Option<&'a Path>,
    repo_root: &Path,
    repo_id: &str,
    query_kind: QueryKind,
    symbol: &str,
    lang: Lang,
    scopes: &[String],
    result_mode_all: bool,
    anchor_file: Option<String>,
    anchor_line: Option<usize>,
    anchor_col: Option<usize>,
    max_depth: usize,
    max_steps: usize,
    declarations_only: bool,
    resolved_anchor: Option<(usize, usize)>,
    view: &OutputView,
    context_consumer: bool,
) -> Result<(String, u8), String> {
    let started = now_ms();
    let run_id = mint_run_id(started, &format!("{symbol}:{}:{}", query_kind.as_str(), lang.as_str()));
    let scopes_json = format!(
        "[{}]",
        scopes.iter().map(|s| escape_json_str(s)).collect::<Vec<_>>().join(",")
    );

    // Write entry gate: `decision_steps` is written below by the policy stage and
    // later by cost attribution, so the unified incremental columns must exist
    // before the first write. A failed migration refuses the episode; it never
    // falls back to a partial schema. Opening the database stays read-only.
    ensure_write_schema(db)?;

    {
        let ins = db.prepare(
            "INSERT INTO episodes (
               run_id, repo_id, repo_root, query_kind, target_symbol, language_filter,
               authorized_scopes, result_mode, anchor_file, anchor_line, anchor_col,
               max_depth, max_steps, steps_executed, model_id, model_blake3,
               status, flywheel_queued, started_at_ms, duration_ms, declarations_only
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, 0, ?14, ?15, 'running', 0, ?16, 0, ?17)",
        )?;
        ins.bind_text(1, &run_id)?
            .bind_text(2, repo_id)?
            .bind_text(3, &repo_root.to_string_lossy())?
            .bind_text(4, query_kind.as_str())?
            .bind_text(5, symbol)?
            .bind_text(6, lang.as_str())?
            .bind_text(7, &scopes_json)?
            .bind_text(8, if result_mode_all { "all" } else { "one" })?
            .bind_opt_text(9, anchor_file.as_deref())?
            .bind_opt_i64(10, anchor_line.map(|v| v as i64))?
            .bind_opt_i64(11, anchor_col.map(|v| v as i64))?
            .bind_i64(12, max_depth as i64)?
            .bind_i64(13, max_steps as i64)?
            .bind_text(14, &model.model_id)?
            .bind_text(15, &model.digest)?
            .bind_i64(16, started)?
            .bind_i64(17, i64::from(declarations_only))?
            .exec_done()?;
    }

    flywheel::record_worktree(db, &run_id, repo_root)?;
    let ep = EpisodeMeta {
        run_id: run_id.clone(),
        repo_id: repo_id.to_string(),
        repo_root: repo_root.to_path_buf(),
        query_kind,
        target_symbol: symbol.to_string(),
        lang,
        authorized_scopes: scopes.to_vec(),
        result_mode_all,
        anchor_file,
        anchor_line,
        anchor_col,
        max_depth,
        max_steps,
        steps_executed: 0,
    };

    let mut query = code_chips::Query {
        db,
        model,
        chips,
        foundry_dir,
        declarations_only,
        ep,
    };
    let mut previous = None;
    let (final_status, terminal_reason, state_error) = loop {
        if query.ep.steps_executed >= query.ep.max_steps {
            break ("incomplete", Some("STEP_BUDGET_EXHAUSTED"), None);
        }
        match inference.run(&query, previous) {
            Ok(code_chips::Outcome::Next(post)) => {
                query.ep.steps_executed += 1;
                previous = Some(post);
            }
            Ok(code_chips::Outcome::Stop(status, reason)) => break (status, reason, None),
            Ok(code_chips::Outcome::StateFailed { executed, error }) => {
                query.ep.steps_executed += usize::from(executed);
                break ("rejected", Some("POLICY_STATE_FAILED"), Some(error));
            }
            Err(error) => break ("rejected", Some(rg_code(&error,"EPISODE_EXECUTION_FAILED")), Some(error)),
        }
    };
    let ep = query.ep;

    // A correct abstention still carries an unresolved site for later learning.
    let (exit_u8, flywheel_queued) = match final_status {
        "achieved" => (0, false),
        "not_found" => (1, false),
        "incomplete" => (2, true),
        "rejected" => (4, false),
        _ => return Err(format!("invalid final query status: {final_status}")),
    };
    let duration_ms = (now_ms() - started).max(0);
    {
        let up_ep = db.prepare(
            "UPDATE episodes
             SET steps_executed = ?1, status = ?2, terminal_reason = ?3, flywheel_queued = ?4, duration_ms = ?5
             WHERE run_id = ?6",
        )?;
        up_ep
            .bind_i64(1, ep.steps_executed as i64)?
            .bind_text(2, final_status)?
            .bind_opt_text(3, terminal_reason)?
            .bind_i64(4, if flywheel_queued { 1 } else { 0 })?
            .bind_i64(5, duration_ms)?
            .bind_text(6, &ep.run_id)?
            .exec_done()?;
    }

    context.stamp(db, &ep.run_id)?;
    if let Some(error) = state_error {
        return Ok((format!(
            r#"{{"schema":"nnanything.nn-code.single-table.v1","runId":{},"status":"rejected","reasonCode":{},"message":{}}}"#,
            escape_json_str(&ep.run_id), escape_json_str(terminal_reason.unwrap()), escape_json_str(&error),
        ), exit_u8));
    }
    if let Some(fdir) = foundry_dir {
        if flywheel_queued || ep.steps_executed >= 4 {
            modular_chips::harvest_episodes_to_foundry(db, fdir, Some(&ep.run_id), 1)?;
        }
    }
    let mut json_out = render_episode_response(db, db_path, &ep.run_id, view.spec.trace, view.body)?;
    if let Some((line, col)) = resolved_anchor {
        if json_out.ends_with('}') {
            json_out.pop();
            json_out.push_str(&format!(r#","resolvedAnchor":{{"file":{},"line":{line},"col":{col},"autoResolved":true}}}}"#, escape_json_str(&ep.anchor_file.clone().unwrap_or_default())));
        }
    }
    if final_status == "not_found" {
        let loose_items = collect_loose_matches_json(repo_root, scopes, lang, &ep.target_symbol, 5);
        let loose = format!("[{}]", loose_items.join(","));
        let st = db.prepare("UPDATE receipts SET raw_payload=json_set(raw_payload,'$.looseMatches',json(?1)) WHERE receipt_id=(SELECT receipt_id FROM receipts WHERE run_id=?2 ORDER BY step_idx LIMIT 1)")?;
        st.bind_text(1, &loose)?.bind_text(2, &ep.run_id)?.exec_done()?;
        let mut value: Value = serde_json::from_str(&json_out).map_err(|e| e.to_string())?;
        value["looseMatches"] = serde_json::from_str(&loose).map_err(|e| e.to_string())?;
        value["looseCount"] = loose_items.len().into();
        json_out = value.to_string();
    }
    let context = context_consumer && !declarations_only && ep.anchor_file.is_none()
        && matches!(ep.query_kind, QueryKind::Calls | QueryKind::Symbols)
        && terminal_reason == Some("BLOCKING_SITE_GAP_PRESENT")
        && table_policy::context_only(db, &ep)?;
    Ok((json_out, if context { 0 } else { exit_u8 }))
}

#[allow(clippy::too_many_arguments)]
fn run_single_symbol_episode<'a>(
    context: &telemetry::Context,
    inference: &code_chips::Inference<'a>,
    db: &'a Db,
    db_path: &Path,
    model: &'a Model,
    chips: Option<&'a modular_chips::OperatorChipBundle>,
    foundry_dir: Option<&'a Path>,
    repo_root: &Path,
    repo_id: &str,
    query_kind: QueryKind,
    symbol: &str,
    lang: Lang,
    scopes: &[String],
    result_mode_all: bool,
    anchor_file: Option<String>,
    anchor_line: Option<usize>,
    anchor_col: Option<usize>,
    max_depth: usize,
    max_steps: usize,
    declarations_only: bool,
    resolved_anchor: Option<(usize, usize)>,
    batch_sites: Option<&mut BTreeSet<(String, u64, u64)>>,
    view: &mut OutputView,
    context_consumer: bool,
) -> Result<(String, u8), String> {
    let (mut json_out, exit_u8) = run_single_symbol_episode_raw(
        context, inference, db, db_path, model, chips, foundry_dir, repo_root, repo_id, query_kind, symbol, lang,
        scopes, result_mode_all, anchor_file, anchor_line, anchor_col, max_depth, max_steps,
        declarations_only, resolved_anchor, view, context_consumer,
    )?;
    if let Some(sites) = batch_sites {
        let mut entry: Value = serde_json::from_str(&json_out).map_err(|e| e.to_string())?;
        if let Some(rows) = entry.get_mut("verifiedMatches").and_then(Value::as_array_mut) {
            rows.retain(|m| sites.insert((m["file"].to_string(), m["line"].as_u64().unwrap(), m["col"].as_u64().unwrap())));
            entry["verifiedCount"] = rows.len().into();
            json_out = entry.to_string();
        }
    }
    Ok((view.project(repo_root, json_out)?, exit_u8))
}

#[allow(clippy::too_many_arguments)]
fn collect_callees_raw(
    context: &telemetry::Context,
    db: &Db,
    repo_id: &str,
    repo_canon: &Path,
    norm_scopes: &[String],
    lang: Lang,
    sym: &str,
    norm_anchor_file: Option<&str>,
    anchor_line: Option<usize>,
    max_depth: usize,
    max_steps: usize,
) -> Result<(String, u8), String> {
    let started = now_ms();
    let depth_cap = max_depth.max(1);
    let expansion_cap = max_steps.min(32).max(1);
    let mut file_cache: BTreeMap<String, (String, String)> = BTreeMap::new();
    let mut visited_syms: BTreeSet<String> = BTreeSet::new();
    let mut queue: std::collections::VecDeque<(String, Option<usize>, usize)> = std::collections::VecDeque::new();
    let mut seen_edges: BTreeSet<(String, usize, usize, String)> = BTreeSet::new();
    let mut rows: Vec<Value> = Vec::new();
    let mut trace_steps: Vec<Value> = Vec::new();
    let mut truncated = false;
    let mut steps_executed: usize = 0;

    visited_syms.insert(sym.to_string());
    queue.push_back((sym.to_string(), anchor_line, 0));

    while let Some((cur_sym, cur_anchor, depth)) = queue.pop_front() {
        let mut candidate_files: BTreeSet<String> = BTreeSet::new();
        if depth == 0 {
            if let Some(af) = norm_anchor_file {
                candidate_files.insert(af.to_string());
            }
        }
        if candidate_files.is_empty() {
            for sc in norm_scopes {
                steps_executed += 1;
                let (hits, sc_trunc, sc_exit, _) = run_rg_json(repo_canon, sc, lang, RgMatchMode::LiteralWord, &cur_sym)?;
                truncated |= sc_trunc;
                trace_steps.push(object!({"op": "RG_EXACT", "scope": sc, "params":{"scope":sc,"symbol":cur_sym}, "rgExitCode": sc_exit}));
                for h in hits {
                    candidate_files.insert(h.rel_path);
                }
            }
        }
        for rel in candidate_files {
            if !file_cache.contains_key(&rel) {
                let path = match verify_confined_rel_path(repo_canon, &rel) {
                    Ok(p) if p.is_file() => p,
                    _ => continue,
                };
                let bytes = match fs::read(&path) {
                    Ok(b) => b,
                    Err(_) => continue,
                };
                let text = match String::from_utf8(bytes) {
                    Ok(t) => t,
                    Err(_) => continue,
                };
                let digest = sha256::sha256_hex(text.as_bytes());
                file_cache.insert(rel.clone(), (text, digest));
            }
            let Some((text, digest)) = file_cache.get(&rel) else { continue };
            let detected = Lang::detect_from_path(&rel);
            let file_lang = if detected == Lang::ConfigOrOther { lang } else { detected };
            let sites = ast_verify::extract_callees_in_fn(text, file_lang, &cur_sym, cur_anchor);
            if sites.is_empty() {
                continue;
            }
            for s in sites {
                if !seen_edges.insert((rel.clone(), s.line, s.col, s.callee.clone())) {
                    continue;
                }
                if depth + 1 < depth_cap
                    && visited_syms.len() < expansion_cap
                    && visited_syms.insert(s.callee.clone())
                {
                    queue.push_back((s.callee.clone(), None, depth + 1));
                }
                rows.push(object!({
                    "file": rel,
                    "line": s.line,
                    "col": s.col,
                    "endLine": s.end_line,
                    "endCol": s.end_col,
                    "kind": "callee_edge",
                    "caller": s.caller,
                    "callee": s.callee,
                    "fileBlake3": digest,
                }));
            }
        }
    }

    let (status, term_reason, exit_u8) = if !rows.is_empty() {
        ("achieved", None, 0u8)
    } else if truncated {
        ("incomplete", Some("RG_HIT_LIMIT"), 2u8)
    } else {
        ("not_found", None, 1u8)
    };
    let gaps = if truncated {
        vec![object!({"code": "RG_HIT_LIMIT"})]
    } else {
        Vec::new()
    };
    let args = object!({"symbol": sym, "scopes": norm_scopes, "direction": "callees", "maxDepth": depth_cap});
    let receipt_payload = object!({"hitCount": rows.len(), "matches": rows, "gaps": gaps}).to_string();
    let run_id = record_scan(
        context,
        db,
        CALLEE_SCAN,
        repo_id,
        repo_canon,
        norm_scopes,
        lang,
        sym,
        started,
        status,
        term_reason,
        truncated,
        i64::from(exit_u8),
        &args,
        &receipt_payload,
    )?;
    let rec_id = format!("{run_id}:step-0:CALL_CALLEES");
    for row in &mut rows {
        row["receiptId"] = rec_id.as_str().into();
    }
    let dur = (now_ms() - started).max(0);
    let mut out = object!({
        "schema": "nnanything.nn-code.single-table.v1",
        "runId": run_id,
        "status": status,
        "queryKind": "calls",
        "direction": "callees",
        "symbol": sym,
        "language": lang.as_str(),
        "stepsExecuted": steps_executed,
        "durationMs": dur,
        "terminalReason": term_reason,
        "verifiedCount": rows.len(),
        "verifiedMatches": rows,
        "gaps": gaps,
        "unverifiedCandidates": [],
        "provenanceCommand": format!("nn-code trace --run-id {run_id}"),
    });
    {
        out["executionTrace"] = object!({"steps": trace_steps, "direction": "callees"});
    }
    Ok((out.to_string(), exit_u8))
}

fn merge_direction_payloads(
    primary_raw: String,
    primary_exit: u8,
    secondary_raw: String,
    secondary_exit: u8,
    merged_query_kind: &str,
    direction_label: &str,
    secondary_run_id_key: Option<&str>,
    dedup_include_callee: bool,
) -> Result<(String, u8), String> {
    let mut p: Value = serde_json::from_str(&primary_raw).map_err(|e| e.to_string())?;
    let s: Value = serde_json::from_str(&secondary_raw).map_err(|e| e.to_string())?;

    let mut seen_m: BTreeSet<(String, u64, u64, String, String)> = BTreeSet::new();
    let mut merged_matches: Vec<Value> = Vec::new();
    for src in [&p, &s] {
        if let Some(arr) = src.get("verifiedMatches").and_then(Value::as_array) {
            for item in arr {
                let key = (
                    item["file"].as_str().unwrap_or("").to_string(),
                    item["line"].as_u64().unwrap_or(0),
                    item["col"].as_u64().unwrap_or(0),
                    item["kind"].as_str().unwrap_or("").to_string(),
                    if dedup_include_callee {
                        item["callee"].as_str().unwrap_or("").to_string()
                    } else {
                        String::new()
                    },
                );
                if seen_m.insert(key) {
                    merged_matches.push(item.clone());
                }
            }
        }
    }

    let mut seen_g: BTreeSet<(String, u64, u64, String)> = BTreeSet::new();
    let mut merged_gaps: Vec<Value> = Vec::new();
    for src in [&p, &s] {
        if let Some(arr) = src.get("gaps").and_then(Value::as_array) {
            for item in arr {
                let key = (
                    item["file"].as_str().unwrap_or("").to_string(),
                    item["line"].as_u64().unwrap_or(0),
                    item["col"].as_u64().unwrap_or(0),
                    item["code"].as_str().unwrap_or("").to_string(),
                );
                if seen_g.insert(key) {
                    merged_gaps.push(item.clone());
                }
            }
        }
    }

    let mut seen_u: BTreeSet<(String, u64, u64)> = BTreeSet::new();
    let mut merged_unverified: Vec<Value> = Vec::new();
    for src in [&p, &s] {
        if let Some(arr) = src.get("unverifiedCandidates").and_then(Value::as_array) {
            for item in arr {
                let key = (
                    item["file"].as_str().unwrap_or("").to_string(),
                    item["line"].as_u64().unwrap_or(0),
                    item["col"].as_u64().unwrap_or(0),
                );
                if seen_u.insert(key) {
                    merged_unverified.push(item.clone());
                }
            }
        }
    }

    let exit_u8 = EXIT_PRIORITY
        .iter()
        .rev()
        .find(|c| **c == primary_exit || **c == secondary_exit)
        .copied()
        .unwrap_or(primary_exit);
    let status = match exit_u8 {
        0 => "achieved",
        1 => "not_found",
        2 => "incomplete",
        _ => "rejected",
    };

    p["queryKind"] = merged_query_kind.into();
    p["direction"] = direction_label.into();
    p["status"] = status.into();
    p["verifiedCount"] = merged_matches.len().into();
    p["verifiedMatches"] = Value::Array(merged_matches);
    p["gaps"] = Value::Array(merged_gaps);
    p["unverifiedCandidates"] = Value::Array(merged_unverified);
    p["stepsExecuted"] = (p["stepsExecuted"].as_u64().unwrap_or(0) + s["stepsExecuted"].as_u64().unwrap_or(0)).into();
    p["durationMs"] = (p["durationMs"].as_u64().unwrap_or(0) + s["durationMs"].as_u64().unwrap_or(0)).into();
    if status == "achieved" {
        p["terminalReason"] = Value::Null;
    } else if p.get("terminalReason").is_none_or(Value::is_null) {
        if let Some(r) = s.get("terminalReason").filter(|v| !v.is_null()) {
            p["terminalReason"] = r.clone();
        }
    }
    if p.get("executionTrace").is_none() && status != "achieved" {
        if let Some(t) = s.get("executionTrace") {
            p["executionTrace"] = t.clone();
        }
    }
    if let Some(key) = secondary_run_id_key {
        if let Some(rid) = s.get("runId").filter(|v| !v.is_null()) {
            p[key] = rid.clone();
        }
    }
    Ok((p.to_string(), exit_u8))
}

fn collect_loose_matches_json(
    repo_root: &Path,
    scopes: &[String],
    lang: Lang,
    sym: &str,
    limit: usize,
) -> Vec<String> {
    let mut out = Vec::new();
    for sc in scopes {
        if let Ok(hits) = run_rg_loose(repo_root, sc, lang, sym, limit) {
            for (h, rel) in hits {
                out.push(format!(
                    "{{\"file\":{},\"line\":{},\"col\":{},\"snippet\":{},\"matchTier\":\"loose\",\"relevance\":{rel}}}",
                    escape_json_str(&h.rel_path),
                    h.line,
                    h.col,
                    escape_json_str(&h.snippet),
                ));
                if out.len() >= limit {
                    return out;
                }
            }
        }
    }
    out
}

fn render_episode_response(
    db: &Db,
    db_path: &Path,
    run_id: &str,
    include_full_trace: bool,
    require_span: bool,
) -> Result<String, String> {
    let ep_st = db.prepare(
        "SELECT repo_root, query_kind, target_symbol, language_filter, authorized_scopes, result_mode,
                steps_executed, model_id, model_blake3, status, terminal_reason, flywheel_queued, duration_ms,
                declarations_only, anchor_file, anchor_line, anchor_col, max_depth, max_steps
         FROM episodes WHERE run_id = ?1",
    )?;
    ep_st.bind_text(1, run_id)?;
    if ep_st.step()? != SQLITE_ROW {
        return Err(format!("run_id not found: {run_id}"));
    }
    let repo_root = ep_st.col_text(0);
    let qk = ep_st.col_text(1);
    let sym = ep_st.col_text(2);
    let lang = ep_st.col_text(3);
    if qk == "locate-read" {
        let receipt=db.prepare("SELECT raw_payload FROM receipts WHERE run_id=?1 AND op='LOCATE_READ'")?;
        receipt.bind_text(1,run_id)?;
        if receipt.step()? != SQLITE_ROW {return Err("missing LOCATE_READ receipt".into())}
        let mut value:Value=serde_json::from_str(&receipt.col_text(0)).map_err(|e|e.to_string())?;
        value["runId"]=serde_json::json!(run_id);
        return Ok(value.to_string());
    }
    if qk == "ast" {
        let receipt = db.prepare("SELECT raw_payload FROM receipts WHERE run_id=?1 AND op='AST_GREP' ORDER BY step_idx DESC LIMIT 1")?;
        receipt.bind_text(1, run_id)?;
        if receipt.step()? != SQLITE_ROW { return Err("missing AST_GREP receipt".into()); }
        let mut value: Value = serde_json::from_str(&receipt.col_text(0)).map_err(|e| e.to_string())?;
        value["runId"] = serde_json::json!(run_id);
        value["provenanceCommand"] = serde_json::json!(format!("nn-code trace --run-id {run_id}"));
        return Ok(value.to_string());
    }
    if qk == "check" || qk == "unused" {
        let op_name = if qk == "check" { "ADAPTIVE_CHECK" } else { "UNUSED_VERIFY" };
        let receipt = db.prepare(&format!("SELECT raw_payload FROM receipts WHERE run_id=?1 AND op='{op_name}' ORDER BY step_idx DESC LIMIT 1"))?;
        receipt.bind_text(1, run_id)?;
        if receipt.step()? != SQLITE_ROW { return Err(format!("missing {op_name} receipt")); }
        let mut value: Value = serde_json::from_str(&receipt.col_text(0)).map_err(|e| e.to_string())?;
        value["runId"] = serde_json::json!(run_id);
        value["provenanceCommand"] = serde_json::json!(format!("nn-code trace --run-id {run_id}"));
        if include_full_trace {
            let mut dsteps = Vec::new();
            let st = db.prepare(
                "SELECT step_idx, candidate_ref, op, target_arg, model_score, is_selected, receipt_id FROM decision_steps WHERE run_id = ?1 ORDER BY step_idx ASC, cand_idx ASC",
            )?;
            st.bind_text(1, run_id)?;
            while st.step()? == SQLITE_ROW {
                let targ: Value = serde_json::from_str(&st.col_text(3)).unwrap_or(Value::Null);
                dsteps.push(object!({
                    "stepIdx": st.col_i64(0),
                    "candidateRef": st.col_text(1),
                    "op": st.col_text(2),
                    "targetArg": targ,
                    "score": st.col_f64(4),
                    "selected": st.col_i64(5) != 0,
                    "receiptId": st.col_opt_text(6),
                }));
            }
            let mut recs = Vec::new();
            let rst = db.prepare(
                "SELECT receipt_id, step_idx, op, target_arg, file_blake3, truncated, exit_code, raw_payload FROM receipts WHERE run_id = ?1 ORDER BY step_idx ASC",
            )?;
            rst.bind_text(1, run_id)?;
            while rst.step()? == SQLITE_ROW {
                let targ: Value = serde_json::from_str(&rst.col_text(3)).unwrap_or(Value::Null);
                let pay: Value = serde_json::from_str(&rst.col_text(7)).unwrap_or(Value::Null);
                recs.push(object!({
                    "receiptId": rst.col_text(0),
                    "stepIdx": rst.col_i64(1),
                    "op": rst.col_text(2),
                    "targetArg": targ,
                    "fileBlake3": rst.col_opt_text(4),
                    "truncated": rst.col_i64(5) != 0,
                    "exitCode": rst.col_i64(6),
                    "payload": pay,
                }));
            }
            value["decisionPath"] = Value::Array(dsteps);
            value["receipts"] = Value::Array(recs);
        }
        return Ok(value.to_string());
    }
    let scopes_json = ep_st.col_text(4);
    let mode = ep_st.col_text(5);
    let steps_exec = ep_st.col_i64(6);
    let model_id = ep_st.col_text(7);
    let model_hash = ep_st.col_text(8);
    let status = ep_st.col_text(9);
    let term_reason = ep_st.col_opt_text(10);
    let fw_queued = ep_st.col_i64(11) != 0;
    let dur = ep_st.col_i64(12);
    let declarations_only = ep_st.col_opt_i64(13).map(|v| v != 0);

    let mut verified_items = Vec::new();
    let mut ast_verified_sites = 0;
    let mut blocking_gaps = Vec::new();
    let mut contexts = Vec::new();
    let mut unrelated_gaps = Vec::new();
    let mut unverified_cands = Vec::new();

    {
        let st = db.prepare(
            "SELECT sf.rel_path, sf.line, sf.col, sf.end_line, COALESCE(sf.end_col, sf.col),
                    sf.fact_state, COALESCE(sf.entity_kind, ''), sf.caller_symbol, sf.gap_code,
                    sf.receipt_id, CASE WHEN r.op='VERIFY_CALL_AT' AND json_extract(r.target_arg,'$.sameHop')=1
                    THEN (SELECT json_extract(value,'$.fileBlake3') FROM json_each(r.raw_payload,'$.sites')
                          WHERE json_extract(value,'$.file')=sf.rel_path LIMIT 1)
                    ELSE r.file_blake3 END, COALESCE(sf.snippet, '')
             FROM site_facts sf
             JOIN receipts r ON r.receipt_id = sf.receipt_id
             WHERE sf.run_id = ?1
             ORDER BY sf.rel_path ASC, sf.line ASC, sf.col ASC",
        )?;
        st.bind_text(1, run_id)?;
        while st.step()? == SQLITE_ROW {
            let file = st.col_text(0);
            let line = st.col_i64(1);
            let col = st.col_i64(2);
            let end_line = st.col_opt_i64(3).unwrap_or([line, 0][require_span as usize]);
            let end_col = st.col_i64(4);
            let fstate = st.col_text(5);
            let ekind = st.col_text(6);
            let caller = st.col_opt_text(7);
            let gcode = st.col_opt_text(8);
            let rec_id = st.col_text(9);
            let fhash = st.col_opt_text(10);
            let snip = st.col_text(11);

            match fstate.as_str() {
                "verified_match" => {
                    ast_verified_sites += 1;
                    if declarations_only == Some(true) && ekind != "declaration" && ekind != "reexport_binding" {
                        continue;
                    }
                    verified_items.push(format!(
                        "{{\"file\":{},\"line\":{line},\"col\":{col},\"endLine\":{end_line},\"endCol\":{end_col},\"kind\":{},\"caller\":{},\"receiptId\":{},\"fileBlake3\":{}}}",
                        escape_json_str(&file),
                        escape_json_str(&ekind),
                        caller.as_ref().map(|c| escape_json_str(c)).unwrap_or_else(|| "null".to_string()),
                        escape_json_str(&rec_id),
                        fhash.as_ref().map(|h| escape_json_str(h)).unwrap_or_else(|| "null".to_string()),
                    ));
                }
                "blocking_gap" => {
                    if matches!(ekind.as_str(), "macro_call_context" | "macro_interior_site") {
                        contexts.push(format!(r#"{{"file":{},"line":{line},"col":{col},"kind":{},"snippet":{},"receiptId":{}}}"#,
                            escape_json_str(&file), escape_json_str(&ekind), escape_json_str(&snip), escape_json_str(&rec_id)));
                    }
                    blocking_gaps.push(format!(
                        "{{\"file\":{},\"line\":{line},\"col\":{col},\"code\":{},\"receiptId\":{}}}",
                        escape_json_str(&file),
                        escape_json_str(gcode.as_deref().unwrap_or("SITE_GAP")),
                        escape_json_str(&rec_id),
                    ));
                }
                "unrelated_gap" => {
                    unrelated_gaps.push(format!(
                        "{{\"file\":{},\"line\":{line},\"code\":{},\"receiptId\":{}}}",
                        escape_json_str(&file),
                        escape_json_str(gcode.as_deref().unwrap_or("UNRELATED_GAP")),
                        escape_json_str(&rec_id),
                    ));
                }
                "rg_unverified" | "slice_observed" => {
                    unverified_cands.push(format!(
                        "{{\"file\":{},\"line\":{line},\"col\":{col},\"snippet\":{},\"receiptId\":{}}}",
                        escape_json_str(&file),
                        escape_json_str(&snip),
                        escape_json_str(&rec_id),
                    ));
                }
                _ => {}
            }
        }
    }

    let mut boundaries = BTreeSet::new();
    let mut states = Vec::new();
    let state_ref = |idx: i64| escape_json_str(&format!("{run_id}:state-{idx}"));
    if include_full_trace {
        let st = db.prepare("SELECT boundary_idx, stats_json FROM policy_states WHERE run_id = ?1 ORDER BY boundary_idx")?;
        st.bind_text(1, run_id)?;
        while st.step()? == SQLITE_ROW {
            let idx = st.col_i64(0);
            boundaries.insert(idx);
            states.push(format!(r#"{{"stateRef":{},"stats":{}}}"#, state_ref(idx), st.col_text(1)));
        }
    }
    let mut refusals = Vec::new();
    let mut trace_steps = Vec::new();
    {
        let st = db.prepare(
            "SELECT step_idx, candidate_ref, op, target_arg, model_score, is_selected, gate_refused, receipt_id, oracle_allowed, partition_bucket
             FROM decision_steps WHERE run_id = ?1 ORDER BY step_idx ASC, cand_idx ASC",
        )?;
        st.bind_text(1, run_id)?;
        while st.step()? == SQLITE_ROW {
            let s_idx = st.col_i64(0);
            let cref = st.col_text(1);
            let op = st.col_text(2);
            let targ = st.col_text(3);
            let sc = st.col_f64(4);
            let sel = st.col_i64(5) != 0;
            let gref = st.col_opt_text(6);
            let rec = st.col_opt_text(7);
            let oa = st.col_opt_i64(8);
            let pb = st.col_opt_text(9);
            if let Some(ref gr) = gref {
                refusals.push(format!("{{\"stepIdx\":{s_idx},\"op\":{},\"refusalCode\":{}}}", escape_json_str(&op), escape_json_str(gr)));
            }
            if include_full_trace || sel {
                let references = if include_full_trace && sel {
                    let pre = if boundaries.contains(&s_idx) { state_ref(s_idx) } else { "null".into() };
                    let post = if rec.is_some() && boundaries.contains(&(s_idx + 1)) {
                        state_ref(s_idx + 1)
                    } else { "null".into() };
                    format!(r#","preStateRef":{pre},"postStateRef":{post}"#)
                } else { String::new() };
                trace_steps.push(format!(
                    "{{\"stepIdx\":{s_idx},\"candidateRef\":{},\"op\":{},\"targetArg\":{targ},\"score\":{sc:.6},\"selected\":{sel},\"gateRefused\":{},\"receiptId\":{},\"oracleAllowed\":{},\"partitionBucket\":{}{references}}}",
                    escape_json_str(&cref),
                    escape_json_str(&op),
                    gref.as_ref().map(|s| escape_json_str(s)).unwrap_or_else(|| "null".to_string()),
                    rec.as_ref().map(|s| escape_json_str(s)).unwrap_or_else(|| "null".to_string()),
                    oa.map(|v| v.to_string()).unwrap_or_else(|| "null".to_string()),
                    pb.as_ref().map(|s| escape_json_str(s)).unwrap_or_else(|| "null".to_string()),
                ));
            }
        }
    }

    let mut execution_trace = String::new();
    if !is_scan_receipt(&model_id) {
        let st = db.prepare("SELECT op, target_arg, exit_code, raw_payload FROM receipts WHERE run_id = ?1 ORDER BY step_idx")?;
        st.bind_text(1, run_id)?;
        let mut steps = Vec::new();
        let mut rg_evidence = None;
        while st.step()? == SQLITE_ROW {
            let op = st.col_text(0);
            let arg: Value = serde_json::from_str(&st.col_text(1)).map_err(|e| format!("TRACE_RESULT_INVALID:{e}"))?;
            let code = op.starts_with("RG_").then(|| st.col_opt_i64(2));
            let payload: Value = serde_json::from_str(&st.col_text(3)).map_err(|e| format!("TRACE_RESULT_INVALID:{e}"))?;
            let mut params = arg.clone();
            if let Some(actual) = payload.get("executionTrace") {
                params["executionTrace"] = actual.clone();
                params["pattern"] = payload["pattern"].clone();
                if rg_evidence.is_none() { rg_evidence = Some(actual.clone()); }
            }
            steps.push(object!({"op":op, "scope":arg["scope"], "params":params, "rgExitCode":code}));
        }
        let mut trace = object!({"mode":"not_executed", "resolvedScopes":serde_json::from_str::<Value>(&scopes_json).map_err(|e| format!("TRACE_RESULT_INVALID:{e}"))?, "languageGlobs":[], "rgExitCode":steps.iter().rev().find_map(|s| s["rgExitCode"].as_i64()), "steps":steps, "declarationsOnly":declarations_only, "astVerifiedSites":ast_verified_sites});
        if let Some(actual) = rg_evidence { trace.as_object_mut().unwrap().append(&mut actual.as_object().unwrap().clone()); }
        execution_trace = format!(r#","executionTrace":{trace}"#);
    }
    let mut receipts_out = Vec::new();
    if include_full_trace {
        let st = db.prepare(
            "SELECT receipt_id, step_idx, op, target_arg, file_blake3, truncated, exit_code, raw_payload
             FROM receipts WHERE run_id = ?1 ORDER BY step_idx ASC",
        )?;
        st.bind_text(1, run_id)?;
        while st.step()? == SQLITE_ROW {
            receipts_out.push(format!(
                "{{\"receiptId\":{},\"stepIdx\":{},\"op\":{},\"targetArg\":{},\"fileBlake3\":{},\"truncated\":{},\"exitCode\":{},\"payload\":{}}}",
                escape_json_str(&st.col_text(0)),
                st.col_i64(1),
                escape_json_str(&st.col_text(2)),
                st.col_text(3),
                st.col_opt_text(4).map(|s| escape_json_str(&s)).unwrap_or_else(|| "null".to_string()),
                st.col_i64(5) != 0,
                st.col_i64(6),
                st.col_text(7),
            ));
        }
    }

    let context_field = if contexts.is_empty() { String::new() } else {
        format!(r#","coverageComplete":false,"macroContexts":[{}]"#, contexts.join(","))
    };
    let trace_cmd = format!("nn-code trace --run-id {run_id}");
    let receipts_field = if include_full_trace {
        format!(
            ",\"declarationsOnly\":{},\"anchorFile\":{},\"anchorLine\":{},\"anchorColumn\":{},\"maxDepth\":{},\"maxSteps\":{},\"receipts\":[{}],\"policyStates\":[{}]",
            declarations_only.map(|v| v.to_string()).unwrap_or_else(|| "null".into()),
            ep_st.col_opt_text(14).map(|s| escape_json_str(&s)).unwrap_or_else(|| "null".into()),
            ep_st.col_opt_i64(15).map(|v| v.to_string()).unwrap_or_else(|| "null".into()),
            ep_st.col_opt_i64(16).map(|v| v.to_string()).unwrap_or_else(|| "null".into()),
            ep_st.col_i64(17), ep_st.col_i64(18), receipts_out.join(","), states.join(","),
        )
    } else {
        String::new()
    };

    let rendered = format!(
        "{{\"schema\":\"nnanything.nn-code.single-table.v1\",\"runId\":{},\"status\":{},\"queryKind\":{},\"symbol\":{},\"language\":{},\"authorizedScopes\":{scopes_json},\"resultMode\":{},\"repoRoot\":{},\"dbPath\":{},\"model\":{{\"modelId\":{},\"blake3\":{},\"encoderVersion\":\"nnanything.nn-code.single-table.encoder.v1\"}},\"stepsExecuted\":{steps_exec},\"durationMs\":{dur},\"terminalReason\":{},\"flywheelQueued\":{fw_queued},\"gateRefusals\":[{}],\"verifiedCount\":{},\"verifiedMatches\":[{}],\"gaps\":[{}],\"unrelatedGaps\":[{}],\"unverifiedCandidates\":[{}],\"decisionPath\":[{}]{context_field}{receipts_field}{execution_trace},\"provenanceCommand\":{}}}",
        escape_json_str(run_id),
        escape_json_str(&status),
        escape_json_str(recorded_query_kind(&qk, &model_id)),
        escape_json_str(&sym),
        escape_json_str(&lang),
        escape_json_str(&mode),
        escape_json_str(&repo_root),
        escape_json_str(&db_path.to_string_lossy()),
        escape_json_str(&model_id),
        escape_json_str(&model_hash),
        term_reason.as_ref().map(|r| escape_json_str(r)).unwrap_or_else(|| "null".to_string()),
        refusals.join(","),
        verified_items.len(),
        verified_items.join(","),
        blocking_gaps.join(","),
        unrelated_gaps.join(","),
        unverified_cands.join(","),
        trace_steps.join(","),
        escape_json_str(&trace_cmd),
    );
    let mut out: Value = serde_json::from_str(&rendered).map_err(|e| format!("TRACE_RESULT_INVALID:{e}"))?;
    // Scan results retain their stored semantics and use the common episode/receipt projection.
    if is_scan_receipt(&model_id) {
        let st = db.prepare("SELECT raw_payload FROM receipts WHERE run_id=?1 ORDER BY step_idx DESC LIMIT 1")?;
        st.bind_text(1, run_id)?;
        if st.step()? != SQLITE_ROW { return Err("missing scan receipt".into()); }
        let payload: Value = serde_json::from_str(&st.col_text(0)).map_err(|e| format!("TRACE_RESULT_INVALID:{e}"))?;
        out.as_object_mut().unwrap().extend(payload.as_object().unwrap().clone());
        out["runId"] = run_id.into();
        out["status"] = status.as_str().into();
        out["pattern"] = sym.into();
        out["matchCount"] = out["matches"].as_array().map(Vec::len).unwrap_or(0).into();
        out["provenanceCommand"] = format!("nn-code trace --run-id {run_id}").into();
    }
    if status == "not_found" {
        let st = db.prepare("SELECT json_extract(raw_payload,'$.looseMatches') FROM receipts WHERE run_id=?1 AND json_type(raw_payload,'$.looseMatches')='array' ORDER BY step_idx LIMIT 1")?;
        st.bind_text(1, run_id)?;
        if st.step()? == SQLITE_ROW { out["looseMatches"] = serde_json::from_str(&st.col_text(0)).map_err(|e| format!("TRACE_RESULT_INVALID:{e}"))?; }
    }
    Ok(out.to_string())
}

// @table:protocols object=GitView module=nn-code protocol=git-v1
// (subcommand, projection): entries are typed where the raw line is structured.
const GIT_VIEWS: &[(&str, &str)] = &[
    ("status", "entries"), ("log", "entries"), ("diff", "hunks"), ("show", "hunks"), ("blame", "lines"),
];
// Diff-impact receipt scan metadata; a single ScanMode constant.
const DIFF_IMPACT_SCAN: ScanMode = ("DIFF_IMPACT", "diff-impact-receipt", "deterministic_scan", "diff-impact");

/// Typed projection of raw Git stdout. Unknown subcommands keep raw lines only.
fn git_entries(subcmd: &str, stdout: &str) -> Value {
    let project = |line: &str| match subcmd {
        "status" => {
            let code = line.get(..2).unwrap_or("").trim();
            object!({"status": code, "path": line.get(3..).unwrap_or("").trim()})
        }
        "log" => {
            let mut parts = line.splitn(4, '\t');
            object!({
                "commit": parts.next().unwrap_or(""),
                "author": parts.next().unwrap_or(""),
                "date": parts.next().unwrap_or(""),
                "subject": parts.next().unwrap_or(""),
            })
        }
        _ => object!({"text": line}),
    };
    Value::Array(stdout.lines().filter(|l| !l.is_empty()).map(project).collect())
}
fn git_hunks(subcmd: &str, stdout: &str) -> Value {
    let view = GIT_VIEWS.iter().find(|r| r.0 == subcmd).map(|r| r.1);
    if view != Some("hunks") { return Value::Null; }
    let mut file = String::new();
    let mut hunks = Vec::new();
    for line in stdout.lines() {
        match line.strip_prefix("+++ b/") {
            Some(rel) => file = rel.to_string(),
            None if line.starts_with("@@") => hunks.push(object!({"file": file, "header": line})),
            None => {}
        }
    }
    Value::Array(hunks)
}

/// S5: the only public Git entry. Borrows the one session connection.
fn cmd_git(argv: &[String]) -> ExitCode {
    match open_command_session(argv) {
        Ok(mut session) => cmd_git_in(&mut session, argv),
        Err(e) => reject_json("DB_OPEN_FAILED", &e),
    }
}
fn cmd_git_in(session: &mut CodeSession, argv: &[String]) -> ExitCode {
    let started = now_ms();
    let request = match git_readonly::GitRequest::parse(argv) {
        Ok(request) => request,
        Err(e) => return reject_json("GIT_REQUEST_INVALID", &e),
    };
    let result = match request.execute() {
        Ok(result) => result,
        Err(e) => return reject_json("GIT_EXECUTION_FAILED", &e),
    };
    let rc = result.result_code();
    let status = result.status();
    let terminal_reason = match (rc, result.truncated) {
        (4, _) => Some("GIT_FAILED"),
        (_, true) => Some("GIT_OUTPUT_LIMIT"),
        _ => None,
    };
    let mut output = object!({
        "schema": "nnanything.nn-code.git.v1",
        "subcmd": request.subcmd,
        "status": status,
        "entries": git_entries(&request.subcmd, &result.stdout),
        "hunks": git_hunks(&request.subcmd, &result.stdout),
        "lines": result.stdout.lines().collect::<Vec<_>>(),
        "truncated": result.truncated,
        "executionTrace": {
            "argv": result.argv,
            "exitCode": result.exit_code,
            "stderr": result.stderr,
        },
    });
    let args = object!({
        "subcmd": request.subcmd, "rev": request.rev, "paths": request.paths,
        "maxEntries": request.max_entries, "compact": request.compact,
    });
    let repo_id = short_id_hex(request.repo.to_string_lossy().as_bytes());
    let run_id = match record_scan(
        &session.context, &session.db, git_readonly::MODE, &repo_id, &request.repo, &request.paths,
        Lang::ConfigOrOther, &request.subcmd, started, status, terminal_reason, result.truncated,
        i64::from(rc), &args, &output.to_string(),
    ) {
        Ok(run_id) => run_id,
        Err(e) => {
            session.context.failure = Some(e.clone());
            session.context.emit(&rejection("DB_WRITE_FAILED", &e));
            return ExitCode::from(4);
        }
    };
    output["runId"] = run_id.into();
    session.context.emit(&output.to_string());
    ExitCode::from(rc)
}

/// S7 adapters. Git and child queries borrow the same session; persistence stays
/// at this composition root, never in the S7 module.
struct SessionBackend<'a> {
    session: &'a mut CodeSession,
}
impl diff_impact::Backend for SessionBackend<'_> {
    fn diff_ranges(&mut self, request: &diff_impact::Request) -> Result<diff_impact::DiffReceipt, String> {
        let started = now_ms();
        let out = git_readonly::diff_ranges(&request.repo, &request.base, &request.head, &request.scopes)?;
        let (status, rc) = (out.status(), out.result_code());
        let args = object!({"node": "GitDiffRanges", "base": request.base, "head": request.head, "scopes": request.scopes});
        let repo_id = short_id_hex(request.repo.to_string_lossy().as_bytes());
        let receipt = object!({"stdout": out.stdout, "truncated": out.truncated, "exitCode": out.exit_code});
        let run_id = record_scan(
            &self.session.context, &self.session.db, DIFF_IMPACT_SCAN, &repo_id, &request.repo,
            &request.scopes, Lang::ConfigOrOther, "diff", started, status,
            (rc == 4).then_some("GIT_DIFF_FAILED"), out.truncated, i64::from(rc), &args, &receipt.to_string(),
        )?;
        Ok(diff_impact::DiffReceipt { stdout: out.stdout, truncated: out.truncated, run_id: Some(run_id), gaps: Vec::new() })
    }
    fn query(&mut self, query: &diff_impact::ChildQuery<'_>) -> Result<diff_impact::ChildReceipt, String> {
        let (cmd, direction) = match query.kind {
            diff_impact::QueryKind::Callers => ("calls", "callers"),
            diff_impact::QueryKind::ValueFlow => ("value-flow", "origin"),
        };
        let pairs = vec![
            "--repo".to_string(), query.repo.to_string_lossy().into_owned(),
            "--scope".to_string(), query.declaration.file.clone(),
            "--symbol".to_string(), query.declaration.name.clone(),
            "--direction".to_string(), direction.to_string(),
            "--max-depth".to_string(), query.depth.max(1).to_string(),
            "--max-steps".to_string(), query.max_steps.to_string(),
        ];
        let (_, text) = telemetry::capture(|| dispatch_read_in(self.session, cmd, &pairs));
        let entry: Value = serde_json::from_str(text.trim()).map_err(|e| format!("CHILD_RESULT_INVALID:{e}"))?;
        if entry["status"] == "rejected" {
            return Err(format!("CHILD_REJECTED:{}", entry["reasonCode"].as_str().unwrap_or("unknown")));
        }
        let run_id = entry["runId"].as_str().ok_or("CHILD_RUN_ID_REQUIRED")?.to_string();
        let steps_used = entry["stepsExecuted"].as_u64().ok_or("CHILD_STEPS_MISSING")? as usize;
        if steps_used == 0 {
            return Err("CHILD_STEPS_MISSING".into());
        }
        let mut edges = Vec::new();
        for row in entry["verifiedMatches"].as_array().into_iter().flatten() {
            let Some(caller) = row["caller"].as_str() else { continue };
            let (Some(file), Some(line)) = (row["file"].as_str(), row["line"].as_u64()) else { continue };
            edges.push(diff_impact::CallEdge {
                caller: diff_impact::Declaration { file: file.to_string(), line: line as usize, name: caller.to_string() },
                callee: query.declaration.clone(),
            });
        }
        let gaps: Vec<String> = entry["gaps"].as_array().into_iter().flatten()
            .filter_map(|g| g["code"].as_str().or_else(|| g.as_str()))
            .map(|code| format!("child_gap:{code}"))
            .collect();
        Ok(diff_impact::ChildReceipt {
            run_id,
            edges,
            gaps,
            coverage_complete: entry["status"].as_str() == Some("achieved"),
            steps_used,
        })
    }
}

// @table:protocols object=DiffImpactArg module=nn-code protocol=diff-impact-v1
const DIFF_IMPACT_OPTIONS: &[(&str, bool)] = &[
    ("--repo", true), ("--rev", true), ("--scope", true), ("--max-depth", true), ("--compact", false),
    ("--db-path", true), ("--caller", true),
];
fn diff_impact_request(argv: &[String]) -> Result<(diff_impact::Request, bool), String> {
    let mut map = BTreeMap::new();
    let mut it = argv.iter();
    while let Some(key) = it.next() {
        let &(_, takes) = DIFF_IMPACT_OPTIONS.iter().find(|r| r.0 == key)
            .ok_or_else(|| format!("unknown flag: {key}"))?;
        let value = if takes {
            it.next().filter(|v| !v.is_empty() && !v.starts_with("--"))
                .ok_or_else(|| format!("missing {key}"))?
                .as_str()
        } else { "" };
        if map.insert(key.as_str(), value).is_some() { return Err(format!("duplicate {key}")); }
    }
    let repo = fs::canonicalize(map.get("--repo").ok_or("missing --repo")?).map_err(|e| e.to_string())?;
    let raw_rev = map.get("--rev").map(|s| s.to_string()).unwrap_or_else(|| "HEAD".into());
    let (base, head) = match raw_rev.split_once("..") {
        Some((base, head)) => (base.to_string(), head.trim_start_matches('.').to_string()),
        None => (raw_rev, String::new()),
    };
    let scopes = map.get("--scope").map(|s| s.split(',').map(str::to_owned).collect()).unwrap_or_default();
    let max_depth = map.get("--max-depth").map_or(Ok(2usize), |v| {
        v.parse::<usize>().ok().filter(|n| (1..=3).contains(n)).ok_or("max depth must be 1..3")
    })?;
    Ok((diff_impact::Request {
        repo, base, head, scopes, max_depth,
        max_declarations: diff_impact::DECLARATION_CAP,
        max_steps_per_declaration: diff_impact::STEP_CAP,
        include_flow: false,
    }, map.contains_key("--compact")))
}
fn cmd_diff_impact(argv: &[String]) -> ExitCode {
    match open_command_session(argv) {
        Ok(mut session) => cmd_diff_impact_in(&mut session, argv),
        Err(e) => reject_json("DB_OPEN_FAILED", &e),
    }
}
fn cmd_diff_impact_in(session: &mut CodeSession, argv: &[String]) -> ExitCode {
    let started = now_ms();
    let (request, compact) = match diff_impact_request(argv) {
        Ok(value) => value,
        Err(e) => return reject_json("ARGUMENTS_INVALID", &e),
    };
    let report = {
        let mut backend = SessionBackend { session };
        match diff_impact::execute(&request, &mut backend) {
            Ok(report) => report,
            Err(e) => return reject_json("DIFF_IMPACT_FAILED", &e),
        }
    };
    let status = if report.coverage_complete { "achieved" } else { "incomplete" };
    let rc: u8 = if report.coverage_complete { 0 } else { 2 };
    let mut output = match serde_json::to_value(&report) {
        Ok(value) => value,
        Err(e) => return reject_json("DIFF_IMPACT_FAILED", &e.to_string()),
    };
    let mut shim = SessionBackend { session };
    output["status"] = status.into();
    output["changedRangeCount"] = report.changed_ranges.len().into();
    output["declarationCount"] = report.declarations.len().into();
    output["edgeCount"] = report.edges.len().into();
    if compact {
        for key in ["changedRanges", "declarations", "edges", "executedNodes"] {
            if let Some(map) = output.as_object_mut() { map.remove(key); }
        }
    }
    let args = object!({
        "node": "MergeImpactReport", "base": request.base, "head": request.head,
        "scopes": request.scopes, "maxDepth": request.max_depth,
        "maxDeclarations": request.max_declarations, "maxStepsPerDeclaration": request.max_steps_per_declaration,
    });
    let repo_id = short_id_hex(request.repo.to_string_lossy().as_bytes());
    let run_id = match record_scan(
        &shim.session.context, &shim.session.db, DIFF_IMPACT_SCAN, &repo_id, &request.repo,
        &request.scopes, Lang::ConfigOrOther, "diff-impact", started, status,
        (!report.coverage_complete).then_some("BOUNDED_OR_UNCOVERED"), false, i64::from(rc),
        &args, &output.to_string(),
    ) {
        Ok(run_id) => run_id,
        Err(e) => {
            shim.session.context.failure = Some(e.clone());
            shim.session.context.emit(&rejection("DB_WRITE_FAILED", &e));
            return ExitCode::from(4);
        }
    };
    output["runId"] = run_id.into();
    shim.session.context.emit(&output.to_string());
    ExitCode::from(rc)
}

fn handle_table_subcommand(args: &[String]) -> ExitCode {
    let action = args.first().map(String::as_str).unwrap_or("status");
    let mut repo_raw: Option<String> = None;
    let mut file_raw: Option<String> = None;
    let mut sym_raw: Option<String> = None;
    let mut db_raw: Option<String> = None;
    let mut limit: i64 = 20;

    let mut i = 1usize;
    while i < args.len() {
        match args[i].as_str() {
            "--repo" if i + 1 < args.len() => { repo_raw = Some(args[i + 1].clone()); i += 2; }
            "--file" if i + 1 < args.len() => { file_raw = Some(args[i + 1].clone()); i += 2; }
            "--symbol" if i + 1 < args.len() => { sym_raw = Some(args[i + 1].clone()); i += 2; }
            "--db-path" if i + 1 < args.len() => { db_raw = Some(args[i + 1].clone()); i += 2; }
            "--limit" if i + 1 < args.len() => { limit = args[i + 1].parse().unwrap_or(20); i += 2; }
            other => {
                return reject_json("ARGUMENTS_INVALID", &format!("unrecognized or incomplete table flag: {other}"));
            }
        }
    }

    let db_path = resolve_db_path(db_raw.as_deref());
    if is_using_default_global_db(db_raw.as_deref()) {
        if let Ok(mp) = resolve_model_path(None) {
            ensure_periodic_daemon_alive(&db_path, &mp);
        }
    }
    let db = match Db::open_unified(&db_path) {
        Ok(d) => d,
        Err(e) => return reject_json("DB_OPEN_FAILED", &e),
    };

    let repo_id_opt = repo_raw.as_ref().and_then(|r| {
        fs::canonicalize(r).ok().map(|c| (c.clone(), short_id_hex(c.to_string_lossy().as_bytes())))
    });

    match action {
        "status" => {
            let count_of = |sql: &str| -> i64 {
                db.prepare(sql)
                    .ok()
                    .and_then(|s| if s.step().ok() == Some(SQLITE_ROW) { Some(s.col_i64(0)) } else { None })
                    .unwrap_or(0)
            };
            println!(
                "{{\"schema\":\"nnanything.nn-code.table-status.v1\",\"status\":\"ready\",\"dbPath\":{},\"fileBlobs\":{},\"episodes\":{},\"receipts\":{},\"verifiedFacts\":{},\"flywheelQueued\":{},\"flywheelCycles\":{}}}",
                escape_json_str(&db_path.to_string_lossy()),
                count_of("SELECT COUNT(*) FROM file_blobs"),
                count_of("SELECT COUNT(*) FROM episodes"),
                count_of("SELECT COUNT(*) FROM receipts"),
                count_of("SELECT COUNT(*) FROM site_facts WHERE fact_state = 'verified_match'"),
                count_of("SELECT COUNT(*) FROM episodes WHERE flywheel_queued = 1"),
                count_of("SELECT COUNT(*) FROM flywheel_cycles"),
            );
            ExitCode::SUCCESS
        }
        "query" => {
            let Some((repo_canon, repo_id)) = repo_id_opt else {
                return reject_json("INVALID_REPO", "--repo <valid_dir> is required for table query");
            };
            // A fact is one (run_id, site_key) observation. Its version belongs to
            // its receipt, never to the replaceable file_blobs cache. This view
            // reads current bytes without writing snapshots or historical evidence.
            struct VersionRule {
                key: u8,
                state: &'static str,
                fact: &'static str,
                op: &'static str,
                escalation: &'static str,
            }
            // key bits: current bytes available, receipt version present, equal.
            // @table:decisions object=RecordedSiteFact module=nn-code-current-facts
            const VERSION_RULES: &[VersionRule] = &[
                VersionRule { key: 0, state: "Recorded", fact: "NoSourceNoVersion", op: "Exclude", escalation: "SOURCE_UNAVAILABLE" },
                VersionRule { key: 2, state: "Recorded", fact: "NoSource", op: "Exclude", escalation: "SOURCE_UNAVAILABLE" },
                VersionRule { key: 1, state: "Recorded", fact: "NoReceiptVersion", op: "Exclude", escalation: "RECEIPT_VERSION_MISSING" },
                VersionRule { key: 3, state: "Recorded", fact: "VersionChanged", op: "Exclude", escalation: "SOURCE_VERSION_CHANGED" },
                VersionRule { key: 7, state: "Recorded", fact: "VersionMatches", op: "Include", escalation: "" },
            ];
            let norm_f = match file_raw.as_deref() {
                Some(raw) => match normalize_rel_path(&repo_canon, raw) {
                    Some(norm) if !Path::new(raw).is_absolute() => Some(norm),
                    _ => return reject_json("ARGUMENTS_INVALID", "--file must be a confined repository-relative path"),
                },
                None => None,
            };
            let project = || -> Result<String, String> {
                let mut blobs = Vec::new();
                let mut facts = Vec::new();
                let mut gaps = Vec::new();
                let mut current = std::collections::BTreeMap::new();
                let read_current = |rel: &str| -> Result<(String, usize), String> {
                    let path = verify_confined_rel_path(&repo_canon, rel)?;
                    if !path.is_file() { return Err(format!("NOT_A_FILE: {rel}")); }
                    let bytes = fs::read(path).map_err(|e| format!("READ_FAILED {rel}: {e}"))?;
                    // Reuse the digest algorithm that receipts actually record.
                    Ok((sha256::sha256_hex(&bytes), bytes.len()))
                };
                let st = db.prepare(
                    "SELECT rel_path, language, size_bytes, blake3_hex FROM file_blobs
                     WHERE repo_id = ?1 AND (?2 IS NULL OR rel_path = ?2) ORDER BY rel_path ASC",
                )?;
                st.bind_text(1, &repo_id)?.bind_opt_text(2, norm_f.as_deref())?;
                while st.step()? == SQLITE_ROW {
                    let rel = st.col_text(0);
                    let observed = read_current(&rel);
                    let digest = observed.as_ref().ok().map(|(d, _)| escape_json_str(d)).unwrap_or_else(|| "null".to_string());
                    if let Err(ref error) = observed {
                        gaps.push(format!("{{\"file\":{},\"code\":\"SOURCE_UNAVAILABLE\",\"message\":{}}}", escape_json_str(&rel), escape_json_str(error)));
                    }
                    blobs.push(format!(
                        "{{\"file\":{},\"language\":{},\"sizeBytes\":{},\"blake3\":{digest},\"recordedBlake3\":{},\"recordedSizeBytes\":{}}}",
                        escape_json_str(&rel), escape_json_str(&st.col_text(1)),
                        observed.as_ref().ok().map(|(_, size)| size.to_string()).unwrap_or_else(|| "null".to_string()),
                        escape_json_str(&st.col_text(3)), st.col_i64(2),
                    ));
                    current.insert(rel, observed);
                }
                if norm_f.is_some() && current.is_empty() {
                    gaps.push(format!("{{\"file\":{},\"code\":\"FILE_NOT_RECORDED\"}}", escape_json_str(norm_f.as_deref().unwrap())));
                }
                let st = db.prepare(
                    "SELECT sf.rel_path, sf.line, sf.col, COALESCE(sf.entity_kind,''), COALESCE(sf.linked_symbol,''), sf.caller_symbol, sf.receipt_id, CASE WHEN r.op='VERIFY_CALL_AT' AND json_extract(r.target_arg,'$.sameHop')=1
                    THEN (SELECT json_extract(value,'$.fileBlake3') FROM json_each(r.raw_payload,'$.sites')
                          WHERE json_extract(value,'$.file')=sf.rel_path LIMIT 1)
                    ELSE r.file_blake3 END, sf.run_id
                     FROM site_facts sf JOIN episodes e ON e.run_id = sf.run_id
                     JOIN receipts r ON r.receipt_id = sf.receipt_id AND r.run_id = sf.run_id
                     WHERE e.repo_id = ?1 AND sf.fact_state = 'verified_match'
                       AND (?2 IS NULL OR sf.rel_path = ?2)
                       AND (?3 IS NULL OR sf.linked_symbol = ?3 OR e.target_symbol = ?3)
                     ORDER BY e.started_at_ms DESC, sf.run_id, sf.site_key",
                )?;
                st.bind_text(1, &repo_id)?.bind_opt_text(2, norm_f.as_deref())?.bind_opt_text(3, sym_raw.as_deref())?;
                let mut examined = 0usize;
                let mut omitted = 0usize;
                while st.step()? == SQLITE_ROW {
                    examined += 1;
                    let rel = st.col_text(0);
                    let observed = current.entry(rel.clone()).or_insert_with(|| read_current(&rel));
                    let live = observed.as_ref().ok().map(|(digest, _)| digest.as_str());
                    let version = st.col_opt_text(7).filter(|v| !v.is_empty());
                    let key = u8::from(live.is_some()) | (u8::from(version.is_some()) << 1)
                        | (u8::from(live.is_some() && live == version.as_deref()) << 2);
                    let rule = VERSION_RULES.iter().find(|r| r.key == key).ok_or("UNDEFINED_FACT_VERSION_STATE")?;
                    if rule.op == "Exclude" {
                        gaps.push(format!(
                            "{{\"file\":{},\"receiptId\":{},\"runId\":{},\"code\":{},\"fileBlake3\":{},\"currentBlake3\":{}}}",
                            escape_json_str(&rel), escape_json_str(&st.col_text(6)), escape_json_str(&st.col_text(8)), escape_json_str(rule.escalation),
                            version.as_ref().map(|v| escape_json_str(v)).unwrap_or_else(|| "null".to_string()),
                            live.map(escape_json_str).unwrap_or_else(|| "null".to_string()),
                        ));
                        continue;
                    }
                    if facts.len() == 200 { omitted += 1; continue; }
                    facts.push(format!(
                        "{{\"file\":{},\"line\":{},\"col\":{},\"kind\":{},\"symbol\":{},\"caller\":{},\"receiptId\":{},\"fileBlake3\":{},\"runId\":{}}}",
                        escape_json_str(&rel), st.col_i64(1), st.col_i64(2), escape_json_str(&st.col_text(3)), escape_json_str(&st.col_text(4)),
                        st.col_opt_text(5).map(|s| escape_json_str(&s)).unwrap_or_else(|| "null".to_string()),
                        escape_json_str(&st.col_text(6)), escape_json_str(version.as_deref().unwrap()), escape_json_str(&st.col_text(8)),
                    ));
                }
                if omitted > 0 {
                    gaps.push(format!("{{\"code\":\"TABLE_FACT_LIMIT\",\"omittedCurrentFacts\":{omitted}}}"));
                }
                Ok(format!(
                    "{{\"schema\":\"nnanything.nn-code.table-query.v1\",\"repoId\":{},\"dbPath\":{},\"files\":[{}],\"verifiedFacts\":[{}],\"gaps\":[{}],\"coverage\":{{\"basis\":\"recorded_receipts\",\"repositoryComplete\":false,\"dependencyVersionsVerified\":false,\"recordedFilesExamined\":{},\"recordedFactsExamined\":{examined},\"factLimit\":200,\"truncated\":{}}}}}",
                    escape_json_str(&repo_id), escape_json_str(&db_path.to_string_lossy()), blobs.join(","), facts.join(","), gaps.join(","), current.len(), omitted > 0,
                ))
            };
            match project() {
                Ok(output) => { println!("{output}"); ExitCode::SUCCESS }
                Err(error) => reject_json("TABLE_QUERY_FAILED", &error),
            }
        }
        "episodes" => {
            let mut rows = Vec::new();
            if let Ok(st) = db.prepare(
                "SELECT run_id, query_kind, target_symbol, language_filter, status, steps_executed, flywheel_queued, duration_ms, model_id
                 FROM episodes ORDER BY started_at_ms DESC LIMIT ?1",
            ) {
                let _ = st.bind_i64(1, limit.max(1));
                while st.step().ok() == Some(SQLITE_ROW) {
                    rows.push(format!(
                        "{{\"runId\":{},\"queryKind\":{},\"symbol\":{},\"language\":{},\"status\":{},\"steps\":{},\"flywheelQueued\":{},\"durationMs\":{}}}",
                        escape_json_str(&st.col_text(0)),
                        escape_json_str(recorded_query_kind(&st.col_text(1), &st.col_text(8))),
                        escape_json_str(&st.col_text(2)),
                        escape_json_str(&st.col_text(3)),
                        escape_json_str(&st.col_text(4)),
                        st.col_i64(5),
                        st.col_i64(6) != 0,
                        st.col_i64(7),
                    ));
                }
            }
            println!("{{\"schema\":\"nnanything.nn-code.table-episodes.v1\",\"episodes\":[{}]}}", rows.join(","));
            ExitCode::SUCCESS
        }
        "forget" => {
            if let Some((_, repo_id)) = repo_id_opt {
                if let Ok(s1) = db.prepare("DELETE FROM episodes WHERE repo_id = ?1") {
                    let _ = s1.bind_text(1, &repo_id).and_then(|s| s.exec_done());
                }
                if let Ok(s2) = db.prepare("DELETE FROM file_blobs WHERE repo_id = ?1") {
                    let _ = s2.bind_text(1, &repo_id).and_then(|s| s.exec_done());
                }
                println!("{{\"status\":\"ok\",\"forgottenRepoId\":{}}}", escape_json_str(&repo_id));
                ExitCode::SUCCESS
            } else {
                reject_json("INVALID_REPO", "--repo <valid_dir> is required for table forget")
            }
        }
        _ => reject_json("UNKNOWN_TABLE_ACTION", &format!("unknown table action: {action} (valid: status, query, episodes, forget)")),
    }
}

fn handle_state_subcommand(args: &[String]) -> ExitCode {
    let action = args.first().map(String::as_str).unwrap_or("status");
    let mut db_raw: Option<String> = None;
    let mut opts = state_retention::CompactionOptions::explicit_compact();

    let mut i = 1usize;
    while i < args.len() {
        match args[i].as_str() {
            "--db-path" if i + 1 < args.len() => {
                db_raw = Some(args[i + 1].clone());
                i += 2;
            }
            "--max-labeled" if i + 1 < args.len() => {
                opts.max_labeled_steps = args[i + 1].parse().unwrap_or(opts.max_labeled_steps);
                i += 2;
            }
            "--max-unlabeled" if i + 1 < args.len() => {
                opts.max_unlabeled_steps = args[i + 1].parse().unwrap_or(opts.max_unlabeled_steps);
                i += 2;
            }
            "--retention-days" if i + 1 < args.len() => {
                opts.retention_days = args[i + 1].parse().unwrap_or(opts.retention_days);
                i += 2;
            }
            "--max-receipt-episodes" if i + 1 < args.len() => {
                opts.max_receipt_episodes = args[i + 1].parse().unwrap_or(opts.max_receipt_episodes);
                i += 2;
            }
            "--no-vacuum" => {
                opts.vacuum = false;
                i += 1;
            }
            other => {
                return reject_json(
                    "ARGUMENTS_INVALID",
                    &format!("unrecognized or incomplete state flag: {other}"),
                );
            }
        }
    }

    let db_path = resolve_db_path(db_raw.as_deref());
    let db = match Db::open_unified(&db_path) {
        Ok(d) => d,
        Err(e) => return reject_json("DB_OPEN_FAILED", &e),
    };
    match action {
        "status" => match state_retention::query_state_status(&db, &db_path) {
            Ok(j) => {
                println!("{j}");
                ExitCode::SUCCESS
            }
            Err(e) => reject_json("STATE_STATUS_FAILED", &e),
        },
        "compact" => match state_retention::compact_code_state(&db, now_ms(), &opts) {
            Ok(rep) => {
                println!("{}", rep.to_json(&db_path));
                ExitCode::SUCCESS
            }
            Err(e) => reject_json("STATE_COMPACT_FAILED", &e),
        },
        _ => reject_json(
            "UNKNOWN_STATE_ACTION",
            &format!("unknown state action: {action} (valid: status, compact)"),
        ),
    }
}

fn handle_flywheel_subcommand(args: &[String]) -> ExitCode {
    let action = args.first().map(String::as_str).unwrap_or("status");
    let mut daemon_sub_action: Option<String> = None;
    let mut db_raw: Option<String> = None;
    let mut out_raw: Option<String> = None;
    let mut pkg_raw: Option<String> = None;
    let mut base_raw: Option<String> = None;
    let mut run_id_raw: Option<String> = None;
    let mut chips_raw: Option<String> = None;
    let mut foundry_raw: Option<String> = None;
    let mut interval_sec: u64 = DEFAULT_FLYWHEEL_INTERVAL_SEC;
    let mut limit: i64 = 20;
    let mut limit_supplied = false;
    let mut promote_local = false;
    let mut force_train = false;
    let mut force_train_bucket = false;
    let mut no_foundry_harvest = false;
    let mut scheduled_trigger = false;

    let mut i = 1usize;
    if action == "daemon" {
        if let Some(sub) = args.get(1) {
            if !sub.starts_with("--") {
                daemon_sub_action = Some(sub.clone());
                i = 2;
            }
        }
    }

    while i < args.len() {
        match args[i].as_str() {
            "--db-path" if i + 1 < args.len() => { db_raw = Some(args[i + 1].clone()); i += 2; }
            "--out" if i + 1 < args.len() => { out_raw = Some(args[i + 1].clone()); i += 2; }
            "--package-out" if i + 1 < args.len() => { pkg_raw = Some(args[i + 1].clone()); i += 2; }
            "--base-model" if i + 1 < args.len() => { base_raw = Some(args[i + 1].clone()); i += 2; }
            "--run-id" if i + 1 < args.len() => { run_id_raw = Some(args[i + 1].clone()); i += 2; }
            "--chips-dir" if i + 1 < args.len() => { chips_raw = Some(args[i + 1].clone()); i += 2; }
            "--foundry-dir" if i + 1 < args.len() => { foundry_raw = Some(args[i + 1].clone()); i += 2; }
            "--interval-sec" if i + 1 < args.len() => {
                interval_sec = args[i + 1].parse().unwrap_or(DEFAULT_FLYWHEEL_INTERVAL_SEC).max(1);
                i += 2;
            }
            "--limit" if i + 1 < args.len() => {
                limit = args[i + 1].parse().unwrap_or(20).max(1);
                limit_supplied = true;
                i += 2;
            }
            "--promote-local" => { promote_local = true; i += 1; }
            "--force-train" => { force_train = true; i += 1; }
            "--force-train-bucket" => { force_train_bucket = true; i += 1; }
            "--no-foundry-harvest" => { no_foundry_harvest = true; i += 1; }
            "--scheduled" => { scheduled_trigger = true; i += 1; }
            other => {
                return reject_json("ARGUMENTS_INVALID", &format!("unrecognized or incomplete flywheel flag: {other}"));
            }
        }
    }

    match action {
        "bootstrap" => {
            let out_path = out_raw
                .map(PathBuf::from)
                .unwrap_or_else(default_global_model_path);
            let pkg_path = pkg_raw.map(PathBuf::from);
            match bootstrap_baseline_policy(&out_path, pkg_path.as_deref()) {
                Ok(j) => {
                    println!("{j}");
                    ExitCode::SUCCESS
                }
                Err(e) => reject_json("BOOTSTRAP_FAILED", &e),
            }
        }
        "status" => {
            let db_path = resolve_db_path(db_raw.as_deref());
            let db = match Db::open_unified(&db_path) {
                Ok(d) => d,
                Err(e) => return reject_json("DB_OPEN_FAILED", &e),
            };
            let active_m = resolve_model_path(base_raw.as_deref()).ok();
            match query_flywheel_status(&db, &db_path, active_m.as_deref()) {
                Ok(j) => {
                    println!("{j}");
                    ExitCode::SUCCESS
                }
                Err(e) => reject_json("FLYWHEEL_STATUS_FAILED", &e),
            }
        }
        "history" => {
            let db_path = resolve_db_path(db_raw.as_deref());
            let db = match Db::open_unified(&db_path) {
                Ok(d) => d,
                Err(e) => return reject_json("DB_OPEN_FAILED", &e),
            };
            match query_flywheel_history(&db, limit) {
                Ok(j) => {
                    println!("{j}");
                    ExitCode::SUCCESS
                }
                Err(e) => reject_json("FLYWHEEL_HISTORY_FAILED", &e),
            }
        }
        "tick" => {
            let db_path = resolve_db_path(db_raw.as_deref());
            let base_path = match resolve_model_path(base_raw.as_deref()) {
                Ok(p) => p,
                Err(e) => return reject_json("BASE_MODEL_NOT_FOUND", &e),
            };
            let (chips_dir, _) = resolve_chips_dir(chips_raw.as_deref());
            let foundry_target = match modular_chips::resolve_auto_foundry_target(
                resolve_foundry_dir(foundry_raw.as_deref()),
                no_foundry_harvest,
                is_using_default_global_db(db_raw.as_deref()),
            ) {
                Ok(t) => t,
                Err(e) => return reject_json("FOUNDRY_TARGET_INVALID", &e),
            };
            let harvest_limit = if limit_supplied { limit as usize } else { 100 };
            let foundry_opts = flywheel::TickFoundryOptions {
                foundry_target: &foundry_target,
                chips_dir: &chips_dir,
                only_run_id: run_id_raw.as_deref(),
                harvest_limit,
            };
            let trigger = if scheduled_trigger {
                flywheel::ReplayTrigger::Periodic
            } else {
                flywheel::ReplayTrigger::Manual
            };
            match run_flywheel_tick_with_foundry(
                &db_path,
                &base_path,
                trigger,
                promote_local,
                force_train,
                force_train_bucket,
                &foundry_opts,
            ) {
                Ok(j) => {
                    println!("{j}");
                    ExitCode::SUCCESS
                }
                Err(e) => reject_json("FLYWHEEL_TICK_FAILED", &e),
            }
        }
        "daemon" => {
            let sub_act = daemon_sub_action.as_deref().unwrap_or("status");
            let db_path = resolve_db_path(db_raw.as_deref());
            match sub_act {
                "status" => {
                    let db = match Db::open_unified(&db_path) {
                        Ok(d) => d,
                        Err(e) => return reject_json("DB_OPEN_FAILED", &e),
                    };
                    println!(
                        "{{\"schema\":\"nnanything.nn-code.flywheel-daemon.v1\",\"daemon\":{}}}",
                        daemon_status_json(&db, &db_path)
                    );
                    ExitCode::SUCCESS
                }
                "start" => {
                    let base_path = match resolve_model_path(base_raw.as_deref()) {
                        Ok(p) => p,
                        Err(e) => return reject_json("BASE_MODEL_NOT_FOUND", &e),
                    };
                    match daemon_start(&db_path, &base_path, interval_sec) {
                        Ok(j) => {
                            println!("{j}");
                            ExitCode::SUCCESS
                        }
                        Err(e) => reject_json("DAEMON_START_FAILED", &e),
                    }
                }
                "stop" => match daemon_stop(&db_path) {
                    Ok(j) => {
                        println!("{j}");
                        ExitCode::SUCCESS
                    }
                    Err(e) => reject_json("DAEMON_STOP_FAILED", &e),
                },
                "run" => {
                    let base_path = match resolve_model_path(base_raw.as_deref()) {
                        Ok(p) => p,
                        Err(e) => return reject_json("BASE_MODEL_NOT_FOUND", &e),
                    };
                    match daemon_run_loop(&db_path, &base_path, interval_sec) {
                        Ok(()) => ExitCode::SUCCESS,
                        Err(e) => reject_json("DAEMON_RUN_FAILED", &e),
                    }
                }
                other => reject_json(
                    "UNKNOWN_DAEMON_ACTION",
                    &format!("unknown daemon action: {other} (valid: start, stop, status)"),
                ),
            }
        }
        "label" => {
            let db_path = resolve_db_path(db_raw.as_deref());
            let db = match Db::open_unified(&db_path) {
                Ok(d) => d,
                Err(e) => return reject_json("DB_OPEN_FAILED", &e),
            };
            match run_flywheel_label(&db, run_id_raw.as_deref(), force_train_bucket) {
                Ok(j) => {
                    println!("{j}");
                    ExitCode::SUCCESS
                }
                Err(e) => reject_json("FLYWHEEL_LABEL_FAILED", &e),
            }
        }
        "train" => {
            let db_path = resolve_db_path(db_raw.as_deref());
            let db = match Db::open_unified(&db_path) {
                Ok(d) => d,
                Err(e) => return reject_json("DB_OPEN_FAILED", &e),
            };
            let base_path = match resolve_model_path(base_raw.as_deref()) {
                Ok(p) => p,
                Err(e) => return reject_json("BASE_MODEL_NOT_FOUND", &e),
            };
            let cand_out = out_raw.map(PathBuf::from).unwrap_or_else(|| {
                flywheel::candidate_model_path_for(&default_global_db_path(), force_train_bucket)
            });
            let cand_pkg = pkg_raw.map(PathBuf::from).or_else(|| {
                Some(cand_out.with_extension("package.json"))
            });
            let promote_target = if promote_local {
                Some(base_path.clone())
            } else {
                None
            };
            match run_flywheel_train_outcome(
                &db,
                &db_path,
                &base_path,
                &cand_out,
                cand_pkg.as_deref(),
                promote_target.as_deref(),
                force_train_bucket,
            ) {
                Ok(result) => {
                    println!("{}", result.json);
                    ExitCode::SUCCESS
                }
                Err(e) => reject_json("FLYWHEEL_TRAIN_FAILED", &e),
            }
        }
        "chips-status" => {
            let (chips_dir, _) = resolve_chips_dir(chips_raw.as_deref());
            match modular_chips::inspect_installed_chips(&chips_dir) {
                Ok(j) => {
                    println!("{j}");
                    ExitCode::SUCCESS
                }
                Err(e) => reject_json("CHIPS_STATUS_FAILED", &e),
            }
        }
        "sync-chips" => {
            let Some(foundry_dir) = resolve_foundry_dir(foundry_raw.as_deref()) else {
                return reject_json(
                    "ARGUMENTS_INVALID",
                    "--foundry-dir <dir> (or NN_CODE_FOUNDRY_DIR) is required for flywheel sync-chips",
                );
            };
            let (chips_dir, _) = resolve_chips_dir(chips_raw.as_deref());
            match modular_chips::sync_foundry_blessed_chips(&foundry_dir, &chips_dir) {
                Ok(j) => {
                    println!("{j}");
                    ExitCode::SUCCESS
                }
                Err(e) => reject_json("CHIPS_SYNC_FAILED", &e),
            }
        }
        "harvest-foundry" => {
            let Some(foundry_dir) = resolve_foundry_dir(foundry_raw.as_deref()) else {
                return reject_json(
                    "ARGUMENTS_INVALID",
                    "--foundry-dir <dir> (or NN_CODE_FOUNDRY_DIR) is required for flywheel harvest-foundry",
                );
            };
            let db_path = resolve_db_path(db_raw.as_deref());
            let db = match Db::open_unified(&db_path) {
                Ok(d) => d,
                Err(e) => return reject_json("DB_OPEN_FAILED", &e),
            };
            let harvest_limit = if limit_supplied { limit as usize } else { 100 };
            match modular_chips::harvest_episodes_to_foundry(
                &db,
                &foundry_dir,
                run_id_raw.as_deref(),
                harvest_limit,
            ) {
                Ok(summary) => {
                    println!("{}", summary.to_json(&foundry_dir));
                    ExitCode::SUCCESS
                }
                Err(e) => reject_json("FOUNDRY_HARVEST_FAILED", &e),
            }
        }
        _ => reject_json(
            "UNKNOWN_FLYWHEEL_ACTION",
            &format!("unknown flywheel action: {action} (valid: status, history, tick, daemon, label, train, bootstrap, chips-status, sync-chips, harvest-foundry)"),
        ),
    }
}

fn rg_code(message:&str, default:&'static str)->&'static str {
    [default,rg_exec::MISSING][usize::from(message.starts_with(rg_exec::MISSING))]
}

pub(crate) struct CodeSession {
    pub context: telemetry::Context,
    pub db: Db,
    pub fallback: Option<String>,
    caller: String,
    model: Option<(PathBuf, &'static str, std::rc::Rc<Model>)>,
    chips: Option<(PathBuf, bool, std::rc::Rc<modular_chips::OperatorChipBundle>)>,
}
impl CodeSession {
    pub fn open(path: PathBuf, caller: Option<String>) -> Result<Self, String> {
        let mut context = telemetry::Context::new(path, caller);
        let db = context.open()?;
        let (fallback, caller) = (context.failure.clone(), context.caller.clone());
        Ok(Self { context, db, fallback, caller, model: None, chips: None })
    }
    fn policy(&mut self, explicit: Option<&str>) -> Result<(&'static str, PathBuf, std::rc::Rc<Model>), String> {
        let (source, path) = policy_file(explicit)?;
        if let Some((cached_path, cached_source, model)) = &self.model {
            if *cached_path == path && *cached_source == source {
                return Ok((source, path, model.clone()));
            }
        }
        let model = std::rc::Rc::new(read_policy(source, &path)?);
        self.model = Some((path.clone(), source, model.clone()));
        Ok((source, path, model))
    }
    fn modular_chips(
        &mut self,
        explicit_chips_dir: Option<&str>,
        model_source: &str,
    ) -> Result<Option<std::rc::Rc<modular_chips::OperatorChipBundle>>, String> {
        let (chips_dir, explicit_dir) = resolve_chips_dir(explicit_chips_dir);
        let enabled = modular_chips::should_enable_modular_chips(
            explicit_dir,
            model_source == "explicit_file",
        )?;
        if !enabled {
            return Ok(None);
        }
        if let Some((cached_dir, cached_explicit, bundle)) = &self.chips {
            if *cached_dir == chips_dir && *cached_explicit == explicit_dir {
                return Ok(Some(bundle.clone()));
            }
        }
        let bundle = std::rc::Rc::new(modular_chips::OperatorChipBundle::load_from_dir(
            chips_dir.clone(),
            explicit_dir,
        )?);
        self.chips = Some((chips_dir, explicit_dir, bundle.clone()));
        Ok(Some(bundle))
    }
}
fn open_command_session(argv: &[String]) -> Result<CodeSession, String> {
    let option = |flag: &str| argv.windows(2).find(|w| w[0] == flag).map(|w| w[1].as_str());
    CodeSession::open(resolve_db_path(option("--db-path")), option("--caller").map(str::to_owned))
}
pub(crate) fn dispatch_read_in(session: &mut CodeSession, cmd: &str, argv: &[String]) -> ExitCode {
    session.context.source = "unknown";
    session.context.digest = None;
    session.context.failure = session.fallback.clone();
    session.context.caller = session.caller.clone();
    if let Some(caller) = argv.windows(2).find(|w| w[0] == "--caller").map(|w| w[1].as_str()) {
        session.context.caller = caller.to_owned();
    }
    type Read = fn(&mut CodeSession, &[String]) -> ExitCode;
    const READS: &[(&str, Read)] = &[
        ("git", cmd_git_in), ("diff-impact", cmd_diff_impact_in),
        ("ast", ast_query::run_in), ("check", adaptive_check::run_in), ("unused", unused_verify::run_in),
        ("files", files::run_in), ("slice", code_slice::run_in), ("struct", struct_query::run_in),
        ("locate-read", locate_read::run_in),
    ];
    if let Some((_, run)) = READS.iter().find(|(name, _)| *name == cmd) {
        return run(session, argv);
    }
    if !["search", "symbols", "calls", "value-flow", "discover-verify"].contains(&cmd) {
        return reject_json("UNSUPPORTED_SUBCOMMAND", &format!("unsupported batch command: {cmd}"));
    }
    let mut args = vec![cmd.to_owned()];
    args.extend_from_slice(argv);
    command_main(args, Some(session))
}
fn main() -> ExitCode {
    command_main(env::args().skip(1).collect(), None)
}
fn command_main(argv: Vec<String>, supplied: Option<&mut CodeSession>) -> ExitCode {
    if argv.is_empty() || matches!(argv[0].as_str(), "--help" | "-h" | "help") {
        print_help();
        return ExitCode::SUCCESS;
    }
    if matches!(argv[0].as_str(), "--version" | "-V" | "version") {
        let (source,path)=match policy_file(argv.windows(2).find(|w| w[0]=="--model").map(|w| w[1].as_str())) {Ok(v)=>v,Err(e)=>return reject_json("POLICY_MODEL_INVALID",&e)};
        let model=match read_policy(source,&path) {Ok(m)=>m,Err(e)=>return reject_json("POLICY_MODEL_INVALID",&e)};
        println!("{}",object!({"name":"nn-code","version":CLI_VERSION,"architecture":"single-sqlite-table+64dim-nnbin-mlp+12-atomic-ops+2h-flywheel","binaryVersion":telemetry::version(),"modelSource":source,"modelDigest":model.digest}));
        return ExitCode::SUCCESS;
    }
    if argv[0]=="telemetry" {
        return match telemetry::summary(&argv[1..]) {
            Ok(value)=>{println!("{value}");ExitCode::SUCCESS},
            Err(e)=>reject_json("SUMMARY_FAILED",&e),
        };
    }

    let sub = argv[0].as_str();
    if argv.get(1).is_some_and(|a| a == "--help" || a == "-h") {
        print_help();
        return ExitCode::SUCCESS;
    }

    type ReadCommand = fn(&[String]) -> ExitCode;
    const READ_COMMANDS: &[(&str, ReadCommand)] = &[
        ("git", cmd_git), ("diff-impact", cmd_diff_impact),
        ("ast", ast_query::run), ("check", adaptive_check::run), ("unused", unused_verify::run),
        ("files", files::run), ("slice", code_slice::run), ("struct", struct_query::run), ("batch", files::batch), ("locate-read", locate_read::run),
    ];
    if let Some((_, run)) = READ_COMMANDS.iter().find(|(name, _)| *name == sub) {
        return run(&argv[1..]);
    }

    if sub == "table" {
        if argv.get(1).is_some_and(|a| a == "index" || a == "audit") {
            let script = match env::current_exe().and_then(fs::canonicalize) {
                Ok(exe) => exe.parent().and_then(Path::parent).and_then(Path::parent)
                    .map(|root| root.join("application/repository-table/cli.mjs")),
                Err(_) => None,
            };
            let Some(script) = script else {
                return reject_json("TABLE_ENTRY_UNAVAILABLE", "Cannot locate repository table CLI beside the local build");
            };
            return match std::process::Command::new("node").arg(script).args(&argv[1..]).status() {
                Ok(status) => ExitCode::from(status.code().unwrap_or(4) as u8),
                Err(error) => reject_json("TABLE_ENTRY_FAILED", &error.to_string()),
            };
        }
        return handle_table_subcommand(&argv[1..]);
    }
    if sub == "state" {
        return handle_state_subcommand(&argv[1..]);
    }
    if sub == "flywheel" {
        return handle_flywheel_subcommand(&argv[1..]);
    }
    if sub == "trace" {
        let mut run_id: Option<String> = None;
        let mut db_raw = None;
        let mut repo = None;
        let mut caller = None;
        let mut last = false;
        let mut compact = false;
        let mut i = 1;
        while i < argv.len() {
            match argv[i].as_str() {
                "--last" => { last = true; i += 1; }
                "--compact" => { compact = true; i += 1; }
                "--run-id" | "--db-path" | "--repo" | "--caller" if i + 1 < argv.len() => {
                    let value = Some(argv[i+1].clone());
                    match argv[i].as_str() {
                        "--run-id" => run_id = value,
                        "--db-path" => db_raw = value,
                        "--repo" => repo = value,
                        _ => caller = value,
                    }
                    i += 2;
                }
                arg if !arg.starts_with("--") && run_id.is_none() => { run_id = Some(arg.into()); i += 1; }
                other => return reject_json("ARGUMENTS_INVALID", &format!("unrecognized trace flag: {other}")),
            }
        }
        if last == run_id.is_some() || (!last && (repo.is_some() || caller.is_some())) {
            return reject_json("ARGUMENTS_INVALID", "choose --last [--repo DIR] [--caller APP] or --run-id ID");
        }
        let db_path = resolve_db_path(db_raw.as_deref());
        let replay = || -> Result<(), String> {
            let session = CodeSession::open(db_path.clone(), caller.clone())?;
            let db = &session.db;
            let root = repo.as_ref().map(fs::canonicalize).transpose().map_err(|e| e.to_string())?;
            let rid = if last {
                let st = db.prepare("SELECT run_id FROM episodes WHERE (?1='' OR repo_root=?1) AND (?2='' OR caller_app=?2) ORDER BY started_at_ms DESC, rowid DESC LIMIT 1")?;
                st.bind_text(1, &root.as_ref().map(|p| p.to_string_lossy().into_owned()).unwrap_or_default())?;
                st.bind_text(2, caller.as_deref().unwrap_or(""))?;
                if st.step()? != SQLITE_ROW { return Err("no matching episode".into()); }
                st.col_text(0)
            } else { run_id.clone().unwrap() };
            let raw = render_episode_response(&db, &db_path, &rid, !compact, false)?;
            let mut view = OutputView {spec: &OUTPUT_MODE_SPECS[usize::from(compact)*2], body:false, radius:0, remaining:CONTEXT_LIMIT, with_trace:true};
            let json = view.project(root.as_deref().unwrap_or(Path::new(".")), raw)?;
            let meta = db.prepare("SELECT caller_app,model_source,binary_version,model_blake3 FROM episodes WHERE run_id=?1 AND binary_version IS NOT NULL")?;
            meta.bind_text(1, &rid)?;
            if meta.step()? == SQLITE_ROW {
                telemetry::emit(&json, &db_path, &meta.col_text(0), &meta.col_text(1), &meta.col_text(2), meta.col_opt_text(3).as_deref(), None);
            } else {
                println!("{json}");
            }
            Ok(())
        };
        return match replay() { Ok(()) => ExitCode::SUCCESS, Err(e) => reject_json(if e.starts_with("TRACE_RESULT_INVALID:") { "TRACE_RESULT_INVALID" } else { "TRACE_NOT_FOUND" }, &e) };
    }

    if !matches!(
        sub,
        "discover-verify" | "query" | "symbols" | "calls" | "call-depth" | "value-flow" | "search"
    ) {
        return reject_json("UNSUPPORTED_SUBCOMMAND", &format!("unsupported subcommand: {sub}"));
    }

    let mut repo_raw = ".".to_string();
    let mut scope_args: Vec<String> = Vec::new();
    let mut symbol_args: Vec<String> = Vec::new();
    let mut pattern_raw: Option<String> = None;
    let mut list = false;
    let mut regex = false;
    let (mut files_only, mut count, mut multiline) = (false, false, false);
    let mut word = false;
    let mut auto_anchor = false;
    let mut max_results = None;
    let mut lang_raw: Option<String> = None;
    let mut kind_raw: Option<String> = None;
    let mut direction_raw: Option<String> = None;
    let mut result_mode_all = true;
    let mut anchor_file: Option<String> = None;
    let mut anchor_line: Option<usize> = None;
    let mut anchor_col: Option<usize> = None;
    let mut resolved_anchor: Option<(usize, usize)> = None;
    let mut max_depth: usize = 2;
    let mut max_steps: usize = 48;
    let mut caller=None;
    let mut model_raw: Option<String> = None;
    let mut chips_raw: Option<String> = None;
    let mut foundry_raw: Option<String> = None;
    let mut db_raw: Option<String> = None;
    let mut declarations_only = false;
    let mut modes = (false, false);
    let mut with_trace = false;
    let mut body = false;
    let mut radius = 0;

    let mut i = 1usize;
    while i < argv.len() {
        match argv[i].as_str() {
            "--repo" if i + 1 < argv.len() => { repo_raw = argv[i + 1].clone(); i += 2; }
            "--scope" if i + 1 < argv.len() => { scope_args.push(argv[i + 1].clone()); i += 2; }
            "--pattern" if i + 1 < argv.len() && pattern_raw.is_none() => {
                pattern_raw = Some(argv[i + 1].clone());
                i += 2;
            }
            "--list" if sub == "symbols" => { list = true; i += 1; }
            "--files-only" if sub == "search" => { files_only = true; i += 1; }
            "--count" if sub == "search" => { count = true; i += 1; }
            "--multiline" if sub == "search" => { multiline = true; i += 1; }
            "--regex" if sub == "search" => { regex = true; i += 1; }
            "--word" if sub == "search" => { word = true; i += 1; }
            "--auto-anchor" if sub == "value-flow" => { auto_anchor = true; i += 1; }
            "--max-results" if i + 1 < argv.len() && max_results.is_none() => {
                let raw = &argv[i + 1];
                let Some(n) = raw.parse::<usize>().ok().filter(|&n| n > 0 && raw.bytes().all(|b| b.is_ascii_digit())) else {
                    return reject_json("ARGUMENTS_INVALID", "--max-results requires a positive integer");
                };
                max_results = Some(n);
                i += 2;
            }
            "--symbol" | "--entry-symbol" | "--anchor-symbol" if i + 1 < argv.len() => {
                symbol_args.push(argv[i + 1].clone());
                i += 2;
            }
            "--language" if i + 1 < argv.len() => { lang_raw = Some(argv[i + 1].clone()); i += 2; }
            "--kind" if i + 1 < argv.len() => { kind_raw = Some(argv[i + 1].clone()); i += 2; }
            "--direction" if i + 1 < argv.len() => { direction_raw = Some(argv[i + 1].clone()); i += 2; }
            "--result-mode" if i + 1 < argv.len() => {
                result_mode_all = argv[i + 1] != "one";
                i += 2;
            }
            "--anchor-file" if i + 1 < argv.len() => { anchor_file = Some(argv[i + 1].clone()); i += 2; }
            "--anchor-line" if i + 1 < argv.len() => { anchor_line = argv[i + 1].parse().ok(); i += 2; }
            "--anchor-column" | "--anchor-col" if i + 1 < argv.len() => {
                anchor_col = argv[i + 1].parse().ok();
                i += 2;
            }
            "--max-depth" if i + 1 < argv.len() => { max_depth = argv[i + 1].parse().unwrap_or(2); i += 2; }
            "--max-steps" | "--max-bridge-steps" if i + 1 < argv.len() => {
                max_steps = argv[i + 1].parse().unwrap_or(48).max(1);
                i += 2;
            }
            "--caller" if i+1<argv.len()=>{ caller=Some(argv[i+1].clone()); i+=2; }
            "--model" | "--candidate-model" if i + 1 < argv.len() => {
                model_raw = Some(argv[i + 1].clone());
                i += 2;
            }
            "--chips-dir" if i + 1 < argv.len() => {
                chips_raw = Some(argv[i + 1].clone());
                i += 2;
            }
            "--foundry-dir" if i + 1 < argv.len() => {
                foundry_raw = Some(argv[i + 1].clone());
                i += 2;
            }
            "--db-path" if i + 1 < argv.len() => { db_raw = Some(argv[i + 1].clone()); i += 2; }
            "--declarations-only" => { declarations_only = true; i += 1; }
            "--full" => { modes.1 = true; i += 1; }
            "--compact" => { modes.0 = true; i += 1; }
            "--with-trace" => { with_trace = true; i += 1; }
            "--include-body" => { body = true; i += 1; }
            "--context-lines" if i + 1 < argv.len() => {
                let value = &argv[i + 1];
                let Some(n) = value.parse::<usize>().ok().filter(|&n| n <= 40 && value.bytes().all(|b| b.is_ascii_digit())) else {
                    return reject_json("ARGUMENTS_INVALID", "--context-lines requires an integer in 0..=40");
                };
                radius = n;
                i += 2;
            }
            "--include-references" | "--no-log" | "--fixed-strings" | "--case-sensitive" | "--loose" => {
                i += 1;
            }
            other => {
                return reject_json("ARGUMENTS_INVALID", &format!("unrecognized or incomplete flag: {other}"));
            }
        }
    }

    let Some(spec) = OUTPUT_MODE_SPECS.iter().find(|s| s.flags == modes) else {
        return reject_json("ARGUMENTS_INVALID", "--compact and --full are mutually exclusive");
    };
    let mut view = OutputView { spec, body: body && BODY_COMMANDS.contains(&sub), radius, remaining: CONTEXT_LIMIT, with_trace };
    let repo_canon = match fs::canonicalize(&repo_raw) {
        Ok(p) if p.is_dir() => p,
        Ok(_) => return reject_json("INVALID_REPO", "--repo must be a directory"),
        Err(e) => return reject_json("INVALID_REPO", &format!("cannot access --repo {repo_raw}: {e}")),
    };
    let repo_id = short_id_hex(repo_canon.to_string_lossy().as_bytes());

    let raw_scopes = if scope_args.is_empty() {
        vec![".".to_string()]
    } else {
        split_csv(&scope_args)
    };
    let mut norm_scopes = Vec::new();
    for sc in &raw_scopes {
        let Some(ns) = normalize_rel_path(&repo_canon, sc) else {
            return reject_json("SANDBOX_ESCAPE", &format!("scope escapes repo: {sc}"));
        };
        if let Err(e) = verify_confined_rel_path(&repo_canon, &ns) {
            return reject_json("INVALID_SCOPE", &e);
        }
        if !norm_scopes.contains(&ns) {
            norm_scopes.push(ns);
        }
    }

    let mut norm_anchor_file = match anchor_file {
        Some(ref af) => match normalize_rel_path(&repo_canon, af) {
            Some(nf) if verify_confined_rel_path(&repo_canon, &nf).is_ok() => Some(nf),
            _ => return reject_json("INVALID_ANCHOR_FILE", &format!("invalid --anchor-file: {af}")),
        },
        None => None,
    };

    let streaming = regex || files_only || count || multiline;
    let Some(&(_, limit, ceiling)) = RESULT_LIMITS.iter().find(|row| row.0 == (list, streaming)) else {
        return reject_json("ARGUMENTS_INVALID", "invalid scan mode");
    };
    let limit = max_results.unwrap_or(limit);
    if limit > ceiling {
        return reject_json("ARGUMENTS_INVALID", "--max-results requires --list (1..=1000) or regex/extended search (1..=500)");
    }
    if (pattern_raw.is_some() && !symbol_args.is_empty()) || (auto_anchor && (norm_anchor_file.is_some() || anchor_line.is_some() || anchor_col.is_some())) {
        return reject_json("ARGUMENTS_INVALID", "use one target and one anchor mode");
    }
    let symbols = pattern_raw.map(|s| vec![s]).unwrap_or_else(|| split_csv(&symbol_args));
    if symbols.is_empty() && !list {
        return reject_json("MISSING_SYMBOL", "--symbol (or --pattern) is required");
    }

    let explicit_lang = lang_raw.as_deref().and_then(Lang::from_alias).filter(|l| *l != Lang::ConfigOrOther);
    if lang_raw.is_some() && explicit_lang.is_none() && (sub != "search" || regex) {
        return reject_json("UNSUPPORTED_LANGUAGE", "supported: ts, js, rust, python, cpp, swift, ets, dart");
    }
    let db_path = resolve_db_path(db_raw.as_deref());
    let Some(match_mode) = RgMatchMode::search(regex, word) else {
        return reject_json("ARGUMENTS_INVALID", "--word conflicts with --regex");
    };
    let Some(options) = regex_search::Options::resolve(match_mode, files_only, count, multiline, radius) else {
        return reject_json("ARGUMENTS_INVALID", "--files-only, --count and positive --context-lines are mutually exclusive");
    };
    let effective_kind_str = kind_raw.as_deref().unwrap_or(match sub {
        "calls" | "call-depth" => "calls",
        "value-flow" => "value-flow",
        _ => "symbols",
    });
    let direction_norm = match DIRECTION_TARGETS.iter().find(|r| r.0 == effective_kind_str) {
        Some(&(_, allowed, default_dir)) => {
            let chosen = direction_raw
                .as_deref()
                .unwrap_or(default_dir)
                .to_ascii_lowercase();
            if !allowed.contains(&chosen.as_str()) {
                return reject_json(
                    "ARGUMENTS_INVALID",
                    &format!("invalid --direction '{chosen}' for {effective_kind_str} (valid: {})", allowed.join(", ")),
                );
            }
            Some(chosen)
        }
        None => {
            if direction_raw.is_some() {
                return reject_json(
                    "ARGUMENTS_INVALID",
                    &format!("--direction is not supported for {sub}"),
                );
            }
            None
        }
    };
    let call_dir = if matches!(effective_kind_str, "calls" | "call-depth") {
        let d = direction_norm.as_deref().unwrap_or("callers");
        CALL_DIRECTIONS.iter().find(|r| r.0 == d).map(|r| r.1)
    } else {
        None
    };
    let flow_dir = if effective_kind_str == "value-flow" {
        let d = direction_norm.as_deref().unwrap_or("origin");
        VALUE_FLOW_DIRECTIONS.iter().find(|r| r.0 == d).map(|r| r.1)
    } else {
        None
    };
    let query_kind = match effective_kind_str {
        "symbols" => QueryKind::Symbols,
        "calls" | "call-depth" => QueryKind::Calls,
        "value-flow" => match flow_dir.unwrap_or(FlowDirection::Origin) {
            FlowDirection::Sink => QueryKind::ValueFlowSink,
            FlowDirection::Origin | FlowDirection::Both => QueryKind::ValueFlowOrigin,
        },
        other => return reject_json("INVALID_QUERY_KIND", &format!("unsupported --kind: {other}")),
    };
    let inference = if sub == "search" || list || match_mode == RgMatchMode::Regex {
        None
    } else {
        match code_chips::Inference::bind() {
            Ok(plan) => Some(plan),
            Err(error) => return reject_json("INVALID_QUERY_POLICY", &error),
        }
    };
    let mut owned;
    let session = match supplied {
        Some(session) => session,
        None => {
            owned = match CodeSession::open(db_path.clone(), caller.clone()) {
                Ok(session) => session, Err(e) => return reject_json("DB_OPEN_FAILED", &e),
            };
            &mut owned
        }
    };
    let policy = session.policy(model_raw.as_deref());
    let chips_res = match &policy {
        Ok((src, _, _)) => Some(session.modular_chips(chips_raw.as_deref(), src)),
        Err(_) => None,
    };
    let active_foundry_dir = resolve_foundry_dir(foundry_raw.as_deref()).or_else(|| {
        is_using_default_global_db(db_raw.as_deref())
            .then(|| PathBuf::from(modular_chips::DEFAULT_EXTERNAL_FOUNDRY_DIR))
            .filter(|p| p.join("blobs").is_dir())
    });
    let CodeSession { context, db, .. } = session;
    if let Some(caller) = caller { context.caller = caller; }
    let fail=|context:&mut telemetry::Context,code:&str,error:&str| {
        let out=rejection(code,error);
        let mode:ScanMode=if sub=="search" { SEARCH_SCAN_BY_REGEX[usize::from(match_mode == RgMatchMode::Regex)].1 } else { ("QUERY_ERROR","unavailable","unavailable",query_kind.as_str()) };
        if let Err(e)=record_scan(context,&db,mode,&repo_id,&repo_canon,&norm_scopes,explicit_lang.unwrap_or(Lang::ConfigOrOther),symbols.first().map(String::as_str).unwrap_or(""),now_ms(),"rejected",Some(code),false,4,&object!({}),&out){context.failure=Some(e);}
        context.emit(&out);ExitCode::from(4)
    };
    let (source, model_path, model) = match policy {
        Ok(value) => value, Err(e) => return fail(context, "POLICY_MODEL_INVALID", &e),
    };
    let chips_bundle = match chips_res.unwrap_or(Ok(None)) {
        Ok(value) => value,
        Err(e) => return fail(context, "POLICY_MODEL_INVALID", &e),
    };
    context.source = source;
    context.digest = Some(model.digest.clone());
    if list || streaming {
        let started = now_ms();
        let lang = explicit_lang.unwrap_or(Lang::ConfigOrOther);
        let target = symbols.first().map(String::as_str).unwrap_or("");
        let result = if list {
            symbol_list::scan(&repo_canon, &norm_scopes, explicit_lang, limit)
                .map(|out| {
                    let truncated = out["truncated"] == true;
                    (out.to_string(), "achieved", truncated.then_some("SYMBOL_LIMIT"), 0, truncated)
                })
                .map_err(|e| ("SYMBOL_SCAN_FAILED", e))
        } else if symbols.len() != 1 {
            Err(("ARGUMENTS_INVALID", "streaming search requires one pattern".to_string()))
        } else {
            regex_search::run(&repo_canon, &norm_scopes, lang, target, limit, options).and_then(|(rows, gap, trace)| {
                let &(_, status, exit) = SEARCH_OUTCOMES.iter().find(|r| r.0 == (gap.is_some(), rows.is_empty())).unwrap();
                let gaps: Vec<_> = gap.into_iter().map(|code| object!({"code":code})).collect();
                let mut trace: Value = serde_json::from_str(&trace).map_err(|e| ("SEARCH_RG_FAILED", e.to_string()))?;
                trace.as_object_mut().unwrap().append(options.trace().as_object_mut().unwrap());
                let raw = object!({
                    "schema":"nnanything.nn-code.search.v1", "status":status, "pattern":target, "regex":regex, "executionTrace":trace,
                    "matches":rows, "matchCount":rows.len(), "matchTruncated":gap.is_some(),
                    "gaps":gaps, "durationMs":(now_ms() - started).max(0),
                });
                Ok((raw.to_string(), status, gap, exit, gap.is_some()))
            })
        };
        let (mut out, status, reason, exit, truncated) = result.unwrap_or_else(|(code, message)| {
            (rejection(code, &message), "rejected", Some(code), 4, false)
        });
        let mode = [SEARCH_SCAN_BY_REGEX[usize::from(regex)].1, SYMBOL_SCAN][usize::from(list)];
        let args = object!({"symbol":target, "scopes":norm_scopes, "maxResults":limit, "regex":regex, "filesOnly":files_only, "count":count, "multiline":multiline});
        let recorded = record_scan(&context, &db, mode, &repo_id, &repo_canon, &norm_scopes, lang, target,
            started, status, reason, truncated, i64::from(exit), &args, &out);
        let id = match recorded { Ok(id) => id, Err(e) => return reject_json("DB_WRITE_FAILED", &e) };
        let mut raw: Value = serde_json::from_str(&out).unwrap();
        raw["runId"] = id.into();
        let out = match view.project(&repo_canon, raw.to_string()) { Ok(out) => out, Err(e) => return reject_json("OUTPUT_FAILED", &e) };
        context.emit(&out);
        return ExitCode::from(exit);
    }
    if !(list || sub == "search") && is_using_default_global_db(db_raw.as_deref()) && source == "local_flywheel" && context.failure.is_none() {
        ensure_periodic_daemon_alive(&db_path, &model_path);
    }

    let Some(inference) = inference else {
        let sym = &symbols[0];
        let lang = lang_raw
            .as_deref()
            .and_then(Lang::from_alias)
            .unwrap_or(Lang::ConfigOrOther);
        let started = now_ms();
        let mut all_hits = Vec::new();
        let mut truncated = false;
        let mut executions = Vec::new();
        for sc in &norm_scopes {
            let (hits, scope_truncated, scope_exit, cmd) = match run_rg_json(&repo_canon, sc, lang, match_mode, sym) {
                Ok(observation) => observation,
                Err(e) => return fail(context,rg_code(&e,"SEARCH_RG_FAILED"),&e),
            };
            all_hits.extend(hits);
            truncated |= scope_truncated;
            executions.push((scope_exit, rg_exec::rg_trace(&cmd, match_mode, std::slice::from_ref(sc), Some(scope_exit))));
        }
        let rg_exit = executions.iter().map(|(c, _)| *c).max_by_key(|c| (*c > 1, *c == 0)).unwrap_or(1);
        let trace = (|| -> Result<Value, String> {
            let invocations: Result<Vec<Value>, String> = executions.iter().map(|(_, raw_trace)|
                serde_json::from_str(raw_trace).map_err(|error| error.to_string())).collect();
            let invocations = invocations?;
            let mut trace = invocations.first().cloned().ok_or_else(|| "rg produced no invocations".to_string())?;
            if invocations.len() > 1 {
                trace["resolvedScopes"] = object!(norm_scopes);
                trace["args"] = Value::Array(invocations.iter().flat_map(|item| item["args"].as_array().into_iter().flatten().cloned()).collect());
                trace["languageGlobs"] = Value::Array(invocations.iter().flat_map(|item| item["languageGlobs"].as_array().into_iter().flatten().cloned()).fold(Vec::new(), |mut acc, glob| {
                    if !acc.contains(&glob) { acc.push(glob); }
                    acc
                }));
                trace["rgExitCode"] = Value::from(rg_exit);
                trace["invocations"] = Value::Array(invocations);
            }
            trace["filesOnly"] = Value::from(files_only);
            trace["count"] = Value::from(count);
            trace["multiline"] = Value::from(multiline);
            Ok(trace)
        })();
        let trace = match trace { Ok(value) => value, Err(error) => return reject_json("SEARCH_TRACE_FAILED", &error) };
        let gap_codes = [
            (!matches!(rg_exit, 0 | 1)).then_some("RG_SEARCH_NONZERO_EXIT"),
            truncated.then_some("RG_HIT_LIMIT"),
        ];
        let terminal_reason = gap_codes.iter().copied().flatten().next();
        let &(_, status, exit) = SEARCH_OUTCOMES.iter()
            .find(|r| r.0 == (terminal_reason.is_some(), all_hits.is_empty())).unwrap();
        let gaps_json = gap_codes.into_iter().flatten()
            .map(|code| format!("{{\"code\":{}}}", escape_json_str(code)))
            .collect::<Vec<_>>().join(",");
        let matches_json = all_hits.iter().map(|h| format!(
            "{{\"file\":{},\"line\":{},\"col\":{},\"snippet\":{}}}",
            escape_json_str(&h.rel_path), h.line, h.col, escape_json_str(&h.snippet)
        )).collect::<Vec<_>>().join(",");
        let loose_items = if status == "not_found" {
            collect_loose_matches_json(&repo_canon, &norm_scopes, lang, sym, view.spec.loose_sample.min(5))
        } else {
            Vec::new()
        };
        let loose_field = if loose_items.is_empty() {
            String::new()
        } else {
            format!(",\"looseCount\":{},\"looseMatches\":[{}]", loose_items.len(), loose_items.join(","))
        };
        let receipt_payload = format!(
            "{{\"hitCount\":{},\"matches\":[{matches_json}],\"gaps\":[{gaps_json}],\"executionTrace\":{trace}{loose_field}}}",
            all_hits.len(),
        );
        let dur = (now_ms() - started).max(0);
        let args = object!({"symbol":sym, "scopes":norm_scopes});
        let run_id = match record_scan(&context, &db, LITERAL_SCAN, &repo_id, &repo_canon, &norm_scopes, lang, sym,
            started, status, terminal_reason, truncated, i64::from(rg_exit), &args, &receipt_payload) {
            Ok(id) => id,
            Err(e) if e.starts_with("sqlite3_step failed (19):") => {
                context.failure=Some(e.clone());
                context.emit(&rejection("DB_WRITE_FAILED",&e));
                return ExitCode::from(4);
            }
            Err(e) => { context.failure=Some(e); String::new() },
        };
        let raw = format!(
            "{{\"schema\":\"nnanything.nn-code.search.v1\",\"runId\":{},\"status\":{},\"pattern\":{},\"dbPath\":{},\"matchCount\":{},\"matches\":[{matches_json}],\"gaps\":[{gaps_json}]{loose_field},\"executionTrace\":{trace},\"durationMs\":{dur}}}",
            escape_json_str(&run_id),
            escape_json_str(status),
            escape_json_str(sym),
            escape_json_str(&db_path.to_string_lossy()),
            all_hits.len(),
        );
        match view.project(&repo_canon, raw) {
            Ok(json) => context.emit(&json),
            Err(e) => return reject_json("EPISODE_EXECUTION_FAILED", &e),
        }
        return ExitCode::from(exit);
    };

    let (langs, skipped_extensions, auto_language) = if let Some(l) = explicit_lang {
        (vec![l], Vec::new(), false)
    } else if let Some(ref af) = norm_anchor_file {
        let dl = Lang::detect_from_path(af);
        (vec![if dl == Lang::ConfigOrOther { Lang::Ts } else { dl }], Vec::new(), false)
    } else if norm_scopes.len() == 1 && repo_canon.join(&norm_scopes[0]).is_file() {
        let dl = Lang::detect_from_path(&norm_scopes[0]);
        (vec![if dl == Lang::ConfigOrOther { Lang::Ts } else { dl }], Vec::new(), false)
    } else {
        match rg_exec::discover_languages(&repo_canon, &norm_scopes) {
            Ok((found, _)) if found.is_empty() => return reject_json("NO_SUPPORTED_LANGUAGE_FILES", "no supported language files in scope"),
            Ok((found, skipped)) => (found, skipped, true),
            Err(e) => return fail(context,rg_code(&e,"SCOPE_SCAN_FAILED"),&e),
        }
    };

    if query_kind == QueryKind::Calls {
        let explicit_files = norm_scopes.iter().map(String::as_str).filter(|path| repo_canon.join(path).is_file())
            .chain(norm_anchor_file.as_deref());
        if let Some(path) = explicit_files.into_iter().find(|path| langs.iter().any(|l| l.cpp_call_conflicts(Lang::detect_from_path(path)))) {
            return reject_json("CALL_FILE_LANGUAGE_CONFLICT", &format!("cannot verify C++ calls with this file language: {path}"));
        }
    }


    if auto_anchor {
        let lang = langs[0];
        let started = now_ms();
        if symbols.len() != 1 || norm_scopes.len() != 1 || !repo_canon.join(&norm_scopes[0]).is_file() {
            return reject_json("ARGUMENTS_INVALID", "--auto-anchor requires one symbol and one file scope");
        }
        let file = norm_scopes[0].clone();
        let src = match verify_confined_rel_path(&repo_canon, &file).and_then(|p| fs::read_to_string(p).map_err(|e| e.to_string())) {
            Ok(text) => text,
            Err(e) => return reject_json("INVALID_ANCHOR_FILE", &e),
        };
        let candidates: Vec<(usize, usize, String)> = ast_verify::local_anchors(&src, lang, &symbols[0]);
        if let [(line, col, _)] = candidates.as_slice() {
            norm_anchor_file = Some(file.clone());
            anchor_line = Some(*line);
            anchor_col = Some(*col);
            resolved_anchor = Some((*line, *col));
        } else {
            let rows: Vec<_> = candidates.iter().map(|(line, col, snippet)| object!({
                "file": file, "line": line, "col": col, "snippet": snippet.trim(),
            })).collect();
            let raw = object!({
                "schema":"nnanything.nn-code.single-table.v1", "queryKind":query_kind.as_str(),
                "symbol":symbols[0], "language":lang.as_str(), "status":"incomplete",
                "terminalReason":"BLOCKING_SITE_GAP_PRESENT",
                "verifiedMatches":[], "gaps":[], "resolvedAnchor": Value::Null, "candidateAnchors":rows,
            });
            let projected = match view.project(&repo_canon, raw.to_string()) {
                Ok(out) => out,
                Err(e) => return reject_json("EPISODE_EXECUTION_FAILED", &e),
            };
            let mode: ScanMode = ("AUTO_ANCHOR", "deterministic_scan", "deterministic_scan", query_kind.as_str());
            let args = object!({"symbol":symbols[0], "scopes":norm_scopes, "autoAnchor":true});
            if let Err(e) = record_scan(&context, &db, mode, &repo_id, &repo_canon, &norm_scopes, lang, &symbols[0],
                started, "incomplete", Some("BLOCKING_SITE_GAP_PRESENT"), false, 2, &args, &projected) {
                context.failure=Some(e);
            }
            context.emit(&projected);
            return ExitCode::from(2);
        }
    }
    let multi = langs.len() > 1;
    let execute = || {
        let mut entries = Vec::new();
        let mut sites = BTreeSet::new();
        let mut codes = BTreeSet::new();
        for &lang in &langs {
            let scopes: Vec<_> = norm_scopes.iter().filter(|scope| !auto_language || repo_canon.join(scope).is_dir()
                || Lang::detect_from_path(scope) == lang).cloned().collect();
            for sym in &symbols {
                let (text, code) = match (call_dir, flow_dir) {
                    (Some(CallDirection::Callees), _) => {
                        match collect_callees_raw(
                            &context, &db, &repo_id, &repo_canon, &scopes, lang, sym,
                            norm_anchor_file.as_deref(), anchor_line, max_depth, max_steps,
                        ).and_then(|(raw, c)| {
                            let mut raw = raw;
                            if multi {
                                let mut entry: Value = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
                                if let Some(rows) = entry.get_mut("verifiedMatches").and_then(Value::as_array_mut) {
                                    rows.retain(|m| sites.insert((m["file"].to_string(), m["line"].as_u64().unwrap_or(0), m["col"].as_u64().unwrap_or(0))));
                                    entry["verifiedCount"] = rows.len().into();
                                    raw = entry.to_string();
                                }
                            }
                            view.project(&repo_canon, raw).map(|out| (out, c))
                        }) {
                            Ok(result) => result,
                            Err(e) => return reject_json("EPISODE_EXECUTION_FAILED", &e),
                        }
                    }
                    (Some(CallDirection::Both), _) => {
                        let callers_res = run_single_symbol_episode_raw(
                            &context, &inference, &db, &db_path, &model, chips_bundle.as_deref(), active_foundry_dir.as_deref(), &repo_canon, &repo_id, QueryKind::Calls, sym, lang,
                            &scopes, result_mode_all, norm_anchor_file.clone(), anchor_line, anchor_col,
                            max_depth, max_steps, declarations_only, resolved_anchor, &view, matches!(sub, "calls" | "symbols"),
                        );
                        let callees_res = collect_callees_raw(
                            &context, &db, &repo_id, &repo_canon, &scopes, lang, sym,
                            norm_anchor_file.as_deref(), anchor_line, max_depth, max_steps,
                        );
                        match callers_res.and_then(|(pr, pe)| {
                            callees_res.and_then(|(sr, se)| {
                                merge_direction_payloads(pr, pe, sr, se, "calls", "both", Some("calleeRunId"), true)
                            })
                        }).and_then(|(mut merged, c)| {
                            if multi {
                                let mut entry: Value = serde_json::from_str(&merged).map_err(|e| e.to_string())?;
                                if let Some(rows) = entry.get_mut("verifiedMatches").and_then(Value::as_array_mut) {
                                    rows.retain(|m| sites.insert((m["file"].to_string(), m["line"].as_u64().unwrap_or(0), m["col"].as_u64().unwrap_or(0))));
                                    entry["verifiedCount"] = rows.len().into();
                                    merged = entry.to_string();
                                }
                            }
                            view.project(&repo_canon, merged).map(|out| (out, c))
                        }) {
                            Ok(result) => result,
                            Err(e) => return reject_json("EPISODE_EXECUTION_FAILED", &e),
                        }
                    }
                    (_, Some(FlowDirection::Both)) => {
                        let origin_res = run_single_symbol_episode_raw(
                            &context, &inference, &db, &db_path, &model, chips_bundle.as_deref(), active_foundry_dir.as_deref(), &repo_canon, &repo_id, QueryKind::ValueFlowOrigin, sym, lang,
                            &scopes, result_mode_all, norm_anchor_file.clone(), anchor_line, anchor_col,
                            max_depth, max_steps, declarations_only, resolved_anchor, &view, false,
                        );
                        let sink_res = run_single_symbol_episode_raw(
                            &context, &inference, &db, &db_path, &model, chips_bundle.as_deref(), active_foundry_dir.as_deref(), &repo_canon, &repo_id, QueryKind::ValueFlowSink, sym, lang,
                            &scopes, result_mode_all, norm_anchor_file.clone(), anchor_line, anchor_col,
                            max_depth, max_steps, declarations_only, resolved_anchor, &view, false,
                        );
                        match origin_res.and_then(|(pr, pe)| {
                            sink_res.and_then(|(sr, se)| {
                                merge_direction_payloads(pr, pe, sr, se, "value_flow_both", "both", Some("sinkRunId"), false)
                            })
                        }).and_then(|(mut merged, c)| {
                            if multi {
                                let mut entry: Value = serde_json::from_str(&merged).map_err(|e| e.to_string())?;
                                if let Some(rows) = entry.get_mut("verifiedMatches").and_then(Value::as_array_mut) {
                                    rows.retain(|m| sites.insert((m["file"].to_string(), m["line"].as_u64().unwrap_or(0), m["col"].as_u64().unwrap_or(0))));
                                    entry["verifiedCount"] = rows.len().into();
                                    merged = entry.to_string();
                                }
                            }
                            view.project(&repo_canon, merged).map(|out| (out, c))
                        }) {
                            Ok(result) => result,
                            Err(e) => return reject_json("EPISODE_EXECUTION_FAILED", &e),
                        }
                    }
                    _ => {
                        match run_single_symbol_episode(
                            &context, &inference, &db, &db_path, &model, chips_bundle.as_deref(), active_foundry_dir.as_deref(), &repo_canon, &repo_id, query_kind, sym, lang,
                            &scopes, result_mode_all, norm_anchor_file.clone(), anchor_line, anchor_col,
                            max_depth, max_steps, declarations_only, resolved_anchor, multi.then_some(&mut sites), &mut view,
                            matches!(sub, "calls" | "symbols"),
                        ) {
                            Ok(result) => result,
                            Err(e) => return reject_json("EPISODE_EXECUTION_FAILED", &e),
                        }
                    }
                };
                codes.insert(code);
                let mut value: Value = match serde_json::from_str(&text) { Ok(v) => v, Err(e) => return reject_json("OUTPUT_FAILED", &e.to_string()) };
                if let Some(trace) = value.get_mut("executionTrace") {
                    trace["skippedExtensions"] = object!(skipped_extensions);
                    decorate_trace(&mut value);
                }
                entries.push(value.to_string());
            }
        }
        let code = EXIT_PRIORITY.iter().rev().find(|c| codes.contains(*c)).unwrap();
        let output=if multi {
            let skipped: Vec<_> = skipped_extensions.iter().map(|e| format!(".{e}")).collect();
            format!(r#"{{"schema":"nnanything.nn-code.multi-lang-batch.v1","resultsByLanguage":[{}],"skippedExtensions":{},"totalVerified":{}}}"#,
                entries.join(","), object!(skipped), sites.len())
        } else if entries.len() == 1 {
            entries.remove(0)
        } else {
            format!(r#"{{"schema":"nnanything.nn-code.single-table-batch.v1","count":{},"results":[{}]}}"#,
                entries.len(), entries.join(","))
        };
        context.emit(&output);
        ExitCode::from(*code)
    };
    rg_exec::with_auto_language(auto_language, execute)
}

#[cfg(test)]
mod output_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn projection_contract_keeps_sampling_separate_from_display() {
        for spec in OUTPUT_MODE_SPECS {
            assert_eq!(spec.loose_sample, 20);
            assert_eq!(spec.loose_display, if spec.flags.0 { 5 } else { 20 });
        }
        let mut view = OutputView { spec: &OUTPUT_MODE_SPECS[0], body: true, radius: 0, remaining: 400, with_trace: false };
        for (kind, end, status) in [("reference", 2, "not_declaration"), ("declaration", 0, "span_unavailable"), ("declaration", 2, "span_unavailable")] {
            let mut item = json!({"kind":kind, "line":1, "endLine":end});
            view.inline(Path::new("."), &mut item).unwrap();
            assert_eq!(item["bodyStatus"], status);
            assert_eq!(item["bodyTruncated"], false);
            assert!(item.get("body").is_none());
        }
    }

    #[test]
    fn source_slice_requires_unchanged_confined_bytes() {
        let root = env::temp_dir().join(format!("nn-code-view-{}", std::process::id()));
        fs::create_dir(&root).unwrap();
        let root = root.canonicalize().unwrap();
        let path = root.join("data.ts");
        let bytes = b"first\r\n  second";
        fs::write(&path, bytes).unwrap();
        let receipt = json!({"file":"data.ts", "fileBlake3":sha256::sha256_hex(bytes),
            "kind":"declaration", "line":1, "endLine":2});
        let mut view = OutputView { spec: &OUTPUT_MODE_SPECS[0], body: true, radius: 3, remaining: 400, with_trace: false };
        let mut item = receipt.clone();
        view.inline(&root, &mut item).unwrap();
        assert_eq!(item["body"], "first\r\n  second");
        assert_eq!(item["contextLines"], json!(["first", "  second"]));
        fs::write(&path, "changed").unwrap();
        let mut stale = receipt.clone();
        view.inline(&root, &mut stale).unwrap();
        assert_eq!(stale["bodyStatus"], "stale_since_verify");
        assert_eq!(stale["contextStatus"], "stale_since_verify");
        assert!(stale.get("body").is_none() && stale.get("contextLines").is_none());
        #[cfg(unix)]
        {
            fs::write(&path, bytes).unwrap();
            let link = root.join("link.ts");
            std::os::unix::fs::symlink(&path, &link).unwrap();
            let mut linked = receipt;
            linked["file"] = "link.ts".into();
            assert!(verified_source(&root, &linked).is_err());
            fs::remove_file(link).unwrap();
        }
        fs::remove_file(path).unwrap();
        fs::remove_dir(root).unwrap();
    }
}

#[cfg(test)]
#[test]
fn snapshot_search_projection() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR"));
    let mut view = OutputView { spec: &OUTPUT_MODE_SPECS[0], body: false, radius: 2, remaining: CONTEXT_LIMIT, with_trace: false };
    let raw = object!({"matches": [{"file":"Cargo.toml", "line":1, "snippet":"[package]"}]});
    let result: Value = serde_json::from_str(&view.project(root, raw.to_string()).unwrap()).unwrap();
    let hit = &result["matches"][0];
    assert_eq!(hit["contextLines"][0], "[package]");
    let mut stale = hit.clone();
    stale["fileBlake3"] = "different".into();
    assert_eq!(verified_source(root, &stale), Err("stale_since_verify"));
}

#[cfg(test)]
#[test]
fn diagnostic_hint_covers_regex_metachars_and_symbols_wildcards() {
    for pat in ["^.+", r"foo\.bar", r"foo\(bar", r"\bword\b", r"\s+", "end$", "|", ".*"] {
        assert!(
            diagnostic_hint("search", pat).contains("--regex"),
            "expected --regex hint for search pattern {pat:?}, got {:?}",
            diagnostic_hint("search", pat)
        );
    }
    for sym in ["*", "foo*bar", "foo?"] {
        assert!(
            diagnostic_hint("symbols", sym).contains("--list"),
            "expected --list hint for symbols target {sym:?}, got {:?}",
            diagnostic_hint("symbols", sym)
        );
    }
}
