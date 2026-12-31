//! Universal read-only Tree-Sitter AST structural search operator (`nn-code ast`) backed by `ast-grep`.
//! Strictly read-only (`run --json=stream` only; rewrite/update flags are structurally unreachable).

use super::*;
use std::io::{BufRead, BufReader, Read};
use std::os::unix::fs::MetadataExt;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

pub(super) const MODE: ScanMode = (
    "AST_GREP",
    "ast-grep-receipt",
    "deterministic_scan",
    "ast",
);

pub const AST_MISSING: &str = "AST_GREP_BINARY_NOT_FOUND";
const AST_STREAM_BYTE_LIMIT: u64 = 8 * 1024 * 1024;
const AST_STREAM_TIMEOUT: Duration = Duration::from_secs(15);
const DEFAULT_AST_MAX_RESULTS: usize = 100;
const MAX_AST_MAX_RESULTS: usize = 500;

// @table:protocols object=AstGrepArg module=nn-code protocol=ast-v1
const AST_OPTIONS: &[(&str, bool)] = &[
    ("--repo", true),
    ("--scope", true),
    ("--pattern", true),
    ("--language", true),
    ("--lang", true),
    ("--selector", true),
    ("--strictness", true),
    ("--max-results", true),
    ("--caller", true),
    ("--db-path", true),
    ("--compact", false),
    ("--with-trace", false),
];

// @table:protocols object=AstStrictness module=nn-code protocol=ast-v1
// (accepted strictness wire value, canonical ast-grep --strictness value)
const AST_STRICTNESS_MODES: &[(&str, &str)] = &[
    ("cst", "cst"),
    ("smart", "smart"),
    ("ast", "ast"),
    ("relaxed", "relaxed"),
    ("signature", "signature"),
    ("template", "template"),
];

// @table:protocols object=AstGrepLangMap module=nn-code protocol=ast-v1
// (accepted alias, canonical ast-grep --lang identifier)
const AST_LANG_ALIASES: &[(&str, &str)] = &[
    ("ts", "typescript"),
    ("typescript", "typescript"),
    ("tsx", "tsx"),
    ("ets", "typescript"),
    ("arkts", "typescript"),
    ("js", "javascript"),
    ("javascript", "javascript"),
    ("jsx", "javascript"),
    ("rust", "rust"),
    ("rs", "rust"),
    ("python", "python"),
    ("py", "python"),
    ("cpp", "cpp"),
    ("c++", "cpp"),
    ("cc", "cpp"),
    ("cxx", "cpp"),
    ("hpp", "cpp"),
    ("h", "cpp"),
    ("c", "c"),
    ("swift", "swift"),
    ("dart", "dart"),
    ("flutter", "dart"),
    ("go", "go"),
    ("java", "java"),
    ("kotlin", "kotlin"),
    ("kt", "kotlin"),
];

pub fn normalize_ast_lang(raw: &str) -> Option<&'static str> {
    let key = raw.trim().to_ascii_lowercase();
    AST_LANG_ALIASES
        .iter()
        .find(|(alias, _)| *alias == key)
        .map(|(_, canonical)| *canonical)
}

fn is_executable_file(path: &Path) -> bool {
    path.metadata()
        .is_ok_and(|m| m.is_file() && (m.mode() & 0o111) != 0)
}

fn find_in_env_path(bin_name: &str) -> Option<PathBuf> {
    let path_os = env::var_os("PATH")?;
    for dir in env::split_paths(&path_os) {
        if dir.as_os_str().is_empty() {
            continue;
        }
        let candidate = dir.join(bin_name);
        if is_executable_file(&candidate) {
            return Some(candidate);
        }
    }
    None
}

fn ast_unavailable(detail: impl std::fmt::Display) -> String {
    format!(
        "{AST_MISSING}: {detail}; install ast-grep into ~/.nn-node/bin/ast-grep or via brew install ast-grep"
    )
}

type AstGrepBinaryResolver = fn(Option<std::ffi::OsString>) -> Result<PathBuf, String>;

// @table:decisions object=AstGrepBinarySource module=nn-code protocol=ast-binary-source
// (explicit override supplied, resolver action); an invalid override never falls through.
const AST_BINARY_SOURCES: &[(bool, AstGrepBinaryResolver)] = &[
    (true, resolve_ast_grep_override),
    (false, probe_ast_grep_bin),
];

pub fn resolve_ast_grep_bin() -> Result<PathBuf, String> {
    let raw = env::var_os("NN_AST_GREP_BIN");
    let resolver = appsdk_table_engine::decide(
        AST_BINARY_SOURCES,
        appsdk_table_engine::Mode::Unique,
        |row| row.0 == raw.is_some(),
        |row| Ok(row.1),
    )
    .map_err(ast_unavailable)?[0];
    resolver(raw)
}

fn resolve_ast_grep_override(raw: Option<std::ffi::OsString>) -> Result<PathBuf, String> {
    let p = PathBuf::from(raw.expect("override resolver requires NN_AST_GREP_BIN"));
    if is_executable_file(&p) {
        return std::path::absolute(&p).map_err(ast_unavailable);
    }
    Err(ast_unavailable(format!(
        "invalid NN_AST_GREP_BIN: {}",
        p.display()
    )))
}

fn probe_ast_grep_bin(_raw: Option<std::ffi::OsString>) -> Result<PathBuf, String> {
    // Ordered deterministic probes: sibling -> ~/.nn-node/bin -> system/PATH.
    let nn_bin = resolve_nn_node_home().join("bin");
    let mut candidates = Vec::new();
    if let Ok(exe) = env::current_exe() {
        candidates.push(exe.with_file_name("ast-grep"));
        candidates.push(exe.with_file_name("sg"));
    }
    candidates.push(nn_bin.join("ast-grep"));
    candidates.push(nn_bin.join("sg"));
    candidates.push(PathBuf::from("/opt/homebrew/bin/ast-grep"));
    candidates.push(PathBuf::from("/opt/homebrew/bin/sg"));
    candidates.push(PathBuf::from("/usr/local/bin/ast-grep"));
    candidates.push(PathBuf::from("/usr/local/bin/sg"));

    for cand in candidates {
        if is_executable_file(&cand) {
            return std::path::absolute(&cand).map_err(ast_unavailable);
        }
    }
    for name in ["ast-grep", "sg"] {
        if let Some(found) = find_in_env_path(name) {
            return std::path::absolute(&found).map_err(ast_unavailable);
        }
    }
    Err(ast_unavailable("ast-grep executable not found"))
}

fn is_ignored_artifact_rel_path(rel: &str) -> bool {
    for prefix in [
        "node_modules/",
        ".git/",
        "dist/",
        "target/",
        "__pycache__/",
        "artifacts/",
        "build/",
        "coverage/",
    ] {
        if rel.starts_with(prefix) || rel.contains(&format!("/{prefix}")) {
            return true;
        }
    }
    false
}

#[derive(Clone, Debug)]
pub struct AstMatchHit {
    pub file: String,
    pub line: usize,
    pub col: usize,
    pub end_line: usize,
    pub end_col: usize,
    pub language: String,
    pub matched_text: String,
    pub snippet: String,
    pub captures: BTreeMap<String, String>,
    pub file_sha256: String,
}

#[derive(Clone, Debug)]
pub struct AstQueryOutcome {
    pub hits: Vec<AstMatchHit>,
    pub truncated: bool,
    pub exit_code: i32,
    pub argv: Vec<String>,
    pub stderr: String,
}

#[derive(Clone, Debug)]
pub struct AstQueryRequest {
    pub repo_root: PathBuf,
    pub scopes: Vec<String>,
    pub pattern: String,
    pub sg_lang: Option<&'static str>,
    pub selector: Option<String>,
    pub strictness: Option<&'static str>,
    pub max_results: usize,
    pub compact: bool,
    pub with_trace: bool,
}

impl AstQueryRequest {
    pub fn parse(argv: &[String]) -> Result<Self, String> {
        let mut repo_raw = ".".to_string();
        let mut scope_args = Vec::new();
        let mut pattern: Option<String> = None;
        let mut lang_raw: Option<String> = None;
        let mut selector: Option<String> = None;
        let mut strictness_raw: Option<String> = None;
        let mut max_results = DEFAULT_AST_MAX_RESULTS;
        let mut compact = false;
        let mut with_trace = false;

        let mut i = 0usize;
        while i < argv.len() {
            let flag = argv[i].as_str();
            let Some(&(_, takes_val)) = AST_OPTIONS.iter().find(|(name, _)| *name == flag) else {
                return Err(format!("unknown ast flag: {flag}"));
            };
            if !takes_val {
                match flag {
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
                "--pattern" => {
                    if pattern.is_some() {
                        return Err("duplicate --pattern".to_string());
                    }
                    pattern = Some(val.clone());
                }
                "--language" | "--lang" => lang_raw = Some(val.clone()),
                "--selector" => selector = Some(val.clone()),
                "--strictness" => strictness_raw = Some(val.clone()),
                "--max-results" => {
                    let parsed = val
                        .parse::<usize>()
                        .ok()
                        .filter(|n| (1..=MAX_AST_MAX_RESULTS).contains(n))
                        .ok_or_else(|| {
                            format!("--max-results must be in 1..={MAX_AST_MAX_RESULTS}")
                        })?;
                    max_results = parsed;
                }
                "--caller" | "--db-path" => {}
                _ => {}
            }
            i += 2;
        }

        let pat = pattern
            .filter(|p| !p.trim().is_empty())
            .ok_or_else(|| "--pattern <ast_pattern> is required".to_string())?;
        if pat.contains('\0') {
            return Err("NUL byte forbidden in --pattern".to_string());
        }

        let sg_lang = match lang_raw {
            Some(ref raw) => Some(normalize_ast_lang(raw).ok_or_else(|| {
                format!("unsupported --language '{raw}' for ast-grep")
            })?),
            None => None,
        };

        if let Some(ref sel) = selector {
            if sel.is_empty()
                || !sel
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
            {
                return Err("--selector must be a valid syntax node kind identifier".to_string());
            }
        }

        let strictness = match strictness_raw {
            Some(ref st) => {
                let low = st.trim().to_ascii_lowercase();
                Some(
                    appsdk_table_engine::find_rule(AST_STRICTNESS_MODES, |row| row.0 == low)
                        .map_err(str::to_owned)?
                        .map(|row| row.1)
                        .ok_or_else(|| {
                            format!(
                                "invalid --strictness '{st}' (valid: {})",
                                AST_STRICTNESS_MODES
                                    .iter()
                                    .map(|row| row.0)
                                    .collect::<Vec<_>>()
                                    .join(", ")
                            )
                        })?,
                )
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

        Ok(Self {
            repo_root,
            scopes,
            pattern: pat,
            sg_lang,
            selector,
            strictness,
            max_results,
            compact,
            with_trace,
        })
    }
}

fn parse_ast_stream_record(
    repo_root: &Path,
    explicit_file_scopes: &BTreeSet<String>,
    file_hashes: &mut BTreeMap<String, String>,
    raw_line: &str,
) -> Option<AstMatchHit> {
    let trimmed = raw_line.trim();
    if trimmed.is_empty() {
        return None;
    }
    let v: Value = serde_json::from_str(trimmed).ok()?;
    let raw_file = v.get("file")?.as_str()?;
    let rel = normalize_rel_path(repo_root, raw_file)?;
    if !explicit_file_scopes.contains(&rel) && is_ignored_artifact_rel_path(&rel) {
        return None;
    }
    let abs = verify_confined_rel_path(repo_root, &rel).ok()?;
    let file_sha256 = if let Some(h) = file_hashes.get(&rel) {
        h.clone()
    } else {
        let bytes = fs::read(&abs).ok()?;
        let digest = sha256::sha256_hex(&bytes);
        file_hashes.insert(rel.clone(), digest.clone());
        digest
    };

    let range = v.get("range")?;
    let start = range.get("start")?;
    let end = range.get("end")?;
    let line = (start.get("line")?.as_u64()? as usize) + 1;
    let col = (start.get("column")?.as_u64()? as usize) + 1;
    let end_line = (end.get("line")?.as_u64()? as usize) + 1;
    let end_col = (end.get("column")?.as_u64()? as usize) + 1;

    let matched_text = v
        .get("text")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let snippet = v
        .get("lines")
        .and_then(Value::as_str)
        .unwrap_or(&matched_text)
        .trim_end_matches(&['\r', '\n'][..])
        .to_string();
    let language = v
        .get("language")
        .and_then(Value::as_str)
        .unwrap_or("unknown")
        .to_ascii_lowercase();

    let mut captures = BTreeMap::new();
    if let Some(meta) = v.get("metaVariables") {
        if let Some(single) = meta.get("single").and_then(Value::as_object) {
            for (k, node) in single {
                if let Some(txt) = node.get("text").and_then(Value::as_str) {
                    captures.insert(k.clone(), txt.to_string());
                }
            }
        }
        if let Some(multi) = meta.get("multi").and_then(Value::as_object) {
            for (k, arr) in multi {
                if let Some(items) = arr.as_array() {
                    let joined = items
                        .iter()
                        .filter_map(|n| n.get("text").and_then(Value::as_str))
                        .collect::<Vec<_>>()
                        .join(", ");
                    if !joined.is_empty() {
                        captures.insert(k.clone(), joined);
                    }
                }
            }
        }
    }

    Some(AstMatchHit {
        file: rel,
        line,
        col,
        end_line,
        end_col,
        language,
        matched_text,
        snippet,
        captures,
        file_sha256,
    })
}

pub fn query_ast_grep(req: &AstQueryRequest) -> Result<AstQueryOutcome, String> {
    let bin = resolve_ast_grep_bin()?;
    let mut argv = vec![
        "run".to_string(),
        "--json=stream".to_string(),
        "--pattern".to_string(),
        req.pattern.clone(),
    ];
    if let Some(lang) = req.sg_lang {
        argv.push("--lang".to_string());
        argv.push(lang.to_string());
    }
    if let Some(ref sel) = req.selector {
        argv.push("--selector".to_string());
        argv.push(sel.clone());
    }
    if let Some(st) = req.strictness {
        argv.push("--strictness".to_string());
        argv.push(st.to_string());
    }
    argv.push("--".to_string());
    for sc in &req.scopes {
        argv.push(sc.clone());
    }

    let explicit_file_scopes: BTreeSet<String> = req
        .scopes
        .iter()
        .filter(|sc| req.repo_root.join(sc).is_file())
        .cloned()
        .collect();

    let deadline = Instant::now() + AST_STREAM_TIMEOUT;
    let mut child = Command::new(&bin)
        .current_dir(&req.repo_root)
        .args(&argv)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(ast_unavailable)?;

    let out = child
        .stdout
        .take()
        .ok_or_else(|| ast_unavailable("missing ast-grep stdout pipe"))?;
    let mut err = child
        .stderr
        .take()
        .ok_or_else(|| ast_unavailable("missing ast-grep stderr pipe"))?;

    let mut hits = Vec::new();
    let mut file_hashes = BTreeMap::new();
    let (truncated, exit_code, stderr_summary) = std::thread::scope(|scope| {
        let err_handle = scope.spawn(move || -> String {
            let mut buf = Vec::new();
            err.by_ref().take(4096).read_to_end(&mut buf).ok();
            std::io::copy(&mut err, &mut std::io::sink()).ok();
            String::from_utf8_lossy(&buf).trim().to_string()
        });

        let reader_handle = scope.spawn(|| -> Result<bool, String> {
            let mut reader = BufReader::new(out).take(AST_STREAM_BYTE_LIMIT);
            let mut line_buf = Vec::new();
            loop {
                line_buf.clear();
                let n = reader
                    .read_until(b'\n', &mut line_buf)
                    .map_err(|e| format!("AST_STREAM_READ_FAILED: {e}"))?;
                if n == 0 {
                    return Ok(false);
                }
                if reader.limit() == 0 && !line_buf.ends_with(b"\n") {
                    return Ok(true);
                }
                let line_str = String::from_utf8_lossy(&line_buf);
                if let Some(hit) = parse_ast_stream_record(
                    &req.repo_root,
                    &explicit_file_scopes,
                    &mut file_hashes,
                    &line_str,
                ) {
                    if hits.len() >= req.max_results {
                        return Ok(true);
                    }
                    hits.push(hit);
                }
                if reader.limit() == 0 {
                    return Ok(true);
                }
            }
        });

        let mut reader_opt = Some(reader_handle);
        let mut trunc_res: Option<Result<bool, String>> = None;
        let mut status_opt = None;
        let mut timed_out = false;
        loop {
            if reader_opt.as_ref().is_some_and(|h| h.is_finished()) {
                if let Some(h) = reader_opt.take() {
                    let res = h
                        .join()
                        .unwrap_or_else(|_| Err("AST_READER_PANICKED".to_string()));
                    let stop_early = !matches!(res, Ok(false));
                    trunc_res = Some(res);
                    if stop_early {
                        child.kill().ok();
                        status_opt = child.wait().ok();
                        break;
                    }
                }
            }
            if status_opt.is_none() {
                match child.try_wait() {
                    Ok(Some(st)) => {
                        status_opt = Some(st);
                        if reader_opt.is_none() {
                            break;
                        }
                    }
                    Ok(None) => {}
                    Err(_) => {
                        child.kill().ok();
                        child.wait().ok();
                        break;
                    }
                }
            } else if reader_opt.is_none() {
                break;
            }
            if Instant::now() >= deadline {
                timed_out = true;
                child.kill().ok();
                status_opt = child.wait().ok();
                break;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        if let Some(h) = reader_opt {
            if let Ok(res) = h.join() {
                if trunc_res.is_none() {
                    trunc_res = Some(res);
                }
            }
        }
        let stderr_txt = err_handle.join().unwrap_or_default();
        let code = status_opt.and_then(|s| s.code()).unwrap_or(0);
        let trunc = timed_out || trunc_res.unwrap_or(Ok(false)).unwrap_or(true);
        (trunc, if trunc { 0 } else { code }, stderr_txt)
    });

    // ast-grep returns 0 when matches exist, 1 when 0 matches exist (like grep/rg), and >=2 on invalid syntax/CLI error.
    if !truncated && !matches!(exit_code, 0 | 1) {
        return Err(format!(
            "AST_GREP_PATTERN_OR_EXEC_ERROR (exit {exit_code}): {stderr_summary}"
        ));
    }

    Ok(AstQueryOutcome {
        hits,
        truncated,
        exit_code,
        argv,
        stderr: stderr_summary,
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
    let req = match AstQueryRequest::parse(argv) {
        Ok(r) => r,
        Err(e) => return reject_json("ARGUMENTS_INVALID", &e),
    };
    session.context.source = MODE.2;

    let outcome = match query_ast_grep(&req) {
        Ok(o) => o,
        Err(e) => {
            let code = if e.starts_with(AST_MISSING) {
                AST_MISSING
            } else {
                "AST_QUERY_FAILED"
            };
            let rej = rejection(code, &e);
            let repo_id = short_id_hex(req.repo_root.to_string_lossy().as_bytes());
            if let Err(db_err) = record_scan(
                &session.context,
                &session.db,
                MODE,
                &repo_id,
                &req.repo_root,
                &req.scopes,
                Lang::ConfigOrOther,
                &req.pattern,
                started,
                "rejected",
                Some(code),
                false,
                4,
                &object!({"pattern": req.pattern, "scopes": req.scopes}),
                &rej,
            ) {
                session.context.failure = Some(db_err);
            }
            session.context.emit(&rej);
            return ExitCode::from(4);
        }
    };

    let &(_, status, exit_u8) = SEARCH_OUTCOMES
        .iter()
        .find(|r| r.0 == (outcome.truncated, outcome.hits.is_empty()))
        .unwrap_or(&SEARCH_OUTCOMES[1]);

    let matches_json: Vec<Value> = outcome
        .hits
        .iter()
        .map(|h| {
            if req.compact {
                let mut row = object!({
                    "f": h.file,
                    "l": h.line,
                    "c": h.col,
                    "el": h.end_line,
                    "ec": h.end_col,
                    "s": h.matched_text,
                });
                if !h.captures.is_empty() {
                    row["cap"] = object!(h.captures);
                }
                row
            } else {
                object!({
                    "file": h.file,
                    "line": h.line,
                    "col": h.col,
                    "endLine": h.end_line,
                    "endCol": h.end_col,
                    "language": h.language,
                    "matchedText": h.matched_text,
                    "snippet": h.snippet,
                    "captures": h.captures,
                    "fileBlake3": h.file_sha256,
                })
            }
        })
        .collect();

    let gaps: Vec<Value> = outcome
        .truncated
        .then(|| object!({"code": "AST_RESULT_LIMIT"}))
        .into_iter()
        .collect();

    let trace_obj = object!({
        "backend": "ast-grep",
        "argv": outcome.argv,
        "resolvedScopes": req.scopes,
        "exitCode": outcome.exit_code,
    });

    let mut out = object!({
        "schema": "nnanything.nn-code.ast.v1",
        "status": status,
        "queryKind": "ast",
        "pattern": req.pattern,
        "language": req.sg_lang,
        "matchCount": matches_json.len(),
        "matches": matches_json,
        "truncated": outcome.truncated,
        "gaps": gaps,
        "durationMs": (now_ms() - started).max(0),
    });
    if !req.compact || req.with_trace || status != "achieved" {
        out["executionTrace"] = trace_obj;
    }

    let args = object!({
        "pattern": req.pattern,
        "language": req.sg_lang,
        "selector": req.selector,
        "strictness": req.strictness,
        "scopes": req.scopes,
        "maxResults": req.max_results,
    });
    let repo_id = short_id_hex(req.repo_root.to_string_lossy().as_bytes());
    let reason = outcome.truncated.then_some("AST_RESULT_LIMIT");
    match record_scan(
        &session.context,
        &session.db,
        MODE,
        &repo_id,
        &req.repo_root,
        &req.scopes,
        Lang::ConfigOrOther,
        &req.pattern,
        started,
        status,
        reason,
        outcome.truncated,
        i64::from(exit_u8),
        &args,
        &out.to_string(),
    ) {
        Ok(run_id) => {
            out["runId"] = run_id.clone().into();
            if !req.compact || req.with_trace || status != "achieved" {
                out["provenanceCommand"] = format!("nn-code trace --run-id {run_id}").into();
            }
        }
        Err(e) => {
            session.context.failure = Some(e.clone());
            session.context.emit(&rejection("DB_WRITE_FAILED", &e));
            return ExitCode::from(4);
        }
    }

    session.context.emit(&out.to_string());
    ExitCode::from(exit_u8)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ast_lang_aliases_cover_all_supported_languages() {
        assert_eq!(normalize_ast_lang("rs"), Some("rust"));
        assert_eq!(normalize_ast_lang("Rust"), Some("rust"));
        assert_eq!(normalize_ast_lang("ts"), Some("typescript"));
        assert_eq!(normalize_ast_lang("tsx"), Some("tsx"));
        assert_eq!(normalize_ast_lang("ArkTS"), Some("typescript"));
        assert_eq!(normalize_ast_lang("py"), Some("python"));
        assert_eq!(normalize_ast_lang("c++"), Some("cpp"));
        assert_eq!(normalize_ast_lang("swift"), Some("swift"));
        assert_eq!(normalize_ast_lang("dart"), Some("dart"));
        assert_eq!(normalize_ast_lang("unknown-lang"), None);
    }

    #[test]
    fn ast_request_rejects_escape_and_invalid_strictness() {
        let bad_scope = vec![
            "--repo".to_string(),
            ".".to_string(),
            "--scope".to_string(),
            "../outside".to_string(),
            "--pattern".to_string(),
            "$X.unwrap()".to_string(),
        ];
        assert!(AstQueryRequest::parse(&bad_scope).is_err());

        let bad_strict = vec![
            "--repo".to_string(),
            ".".to_string(),
            "--pattern".to_string(),
            "$X.unwrap()".to_string(),
            "--strictness".to_string(),
            "loose_invalid".to_string(),
        ];
        assert!(AstQueryRequest::parse(&bad_strict).is_err());
    }
}
