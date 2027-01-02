//! Deterministic repo inventory. Filter after enumeration: rg -g overrides ignore rules.
use super::*;
use glob::{MatchOptions, Pattern};
use std::io::{BufRead, BufReader, Read};
use std::process::{Command, Stdio};

pub(super) const MODE: ScanMode = (
    "RG_FILES",
    "rg-files-receipt",
    "deterministic_scan",
    "files",
);
const MAX_BYTES: u64 = 2 * 1024 * 1024;
// @table:protocols object=FilesArg module=nn-code protocol=files-v1
const OPTIONS: &[(&str, bool)] = &[
    ("--repo", true),
    ("--scope", true),
    ("--glob", true),
    ("--ext", true),
    ("--depth", true),
    ("--max-results", true),
    ("--caller", true),
    ("--db-path", true),
    ("--hidden", false),
    ("--stat", false),
    ("--tree", false),
    ("--compact", false),
];

type Args<'a> = BTreeMap<&'a str, &'a str>;
fn parse(argv: &[String]) -> Result<Args<'_>, String> {
    let mut args = Args::new();
    let mut iter = argv.iter();
    while let Some(key) = iter.next() {
        let &(_, takes) = OPTIONS
            .iter()
            .find(|r| r.0 == key)
            .ok_or_else(|| format!("unknown flag: {key}"))?;
        let value = if takes {
            iter.next()
                .filter(|v| !v.is_empty() && !v.starts_with("--"))
                .ok_or_else(|| format!("missing {key}"))?
                .as_str()
        } else {
            ""
        };
        if args.insert(key, value).is_some() {
            return Err(format!("duplicate {key}"));
        }
    }
    Ok(args)
}
fn error(e: impl std::fmt::Display) -> String {
    e.to_string()
}

fn stat(path: &Path, row: &mut Value) -> Result<(), String> {
    let len = fs::metadata(path).map_err(error)?.len();
    row["bytes"] = len.into();
    if len > MAX_BYTES {
        row["statSkippedReason"] = "FILE_TOO_LARGE".into();
        return Ok(());
    }
    let mut reader = BufReader::new(fs::File::open(path).map_err(error)?.take(MAX_BYTES + 1));
    let mut line = String::new();
    let mut count = 0u64;
    let mut read = 0;
    loop {
        line.clear();
        match reader.read_line(&mut line) {
            Ok(0) => break,
            Ok(n) if !line.contains('\0') => {
                read += n as u64;
                count += u64::from(line.ends_with('\n'));
            }
            Err(e) if e.kind() != std::io::ErrorKind::InvalidData => return Err(error(e)),
            _ => {
                row["binary"] = true.into();
                row["statSkippedReason"] = "BINARY".into();
                return Ok(());
            }
        }
    }
    if read != len {
        return Err(format!("size changed: {}", path.display()));
    }
    row["lines"] = count.into();
    Ok(())
}

struct Inventory {
    root: PathBuf,
    scopes: Vec<String>,
    limit: usize,
    rg: Vec<String>,
    patterns: Vec<Pattern>,
    ext: Vec<String>,
}
impl Inventory {
    fn new(a: &Args) -> Result<Self, String> {
        let root = fs::canonicalize(a.get("--repo").unwrap_or(&".")).map_err(error)?;
        if !root.is_dir() {
            return Err("expected directory".into());
        }
        let scopes = split_csv(&[a.get("--scope").unwrap_or(&".").to_string()])
            .into_iter()
            .map(|s| {
                if Path::new(&s).is_absolute() {
                    return Err("expected relative scope".into());
                }
                let rel = normalize_rel_path(&root, &s).ok_or("SANDBOX_ESCAPE")?;
                verify_confined_rel_path(&root, &rel)?;
                Ok(rel)
            })
            .collect::<Result<Vec<_>, String>>()?;
        if scopes.is_empty() {
            return Err("empty scope".into());
        }
        let mut rg = vec!["--files".into(), "--no-config".into(), "--null".into()];
        if a.contains_key("--hidden") {
            rg.push("--hidden".into())
        }
        // @table:decisions object=FilesBudget module=nn-code protocol=files-v1
        const LIMITS: &[(&str, usize, usize)] = &[("--depth", 0, 20), ("--max-results", 500, 5000)];
        let [depth, limit] = [LIMITS[0], LIMITS[1]].map(|(key, default, max)| {
            a.get(key).map_or(Ok(default), |s| {
                s.parse()
                    .ok()
                    .filter(|n| (1..=max).contains(n))
                    .ok_or_else(|| format!("{key} must be 1..{max}"))
            })
        });
        let depth = depth?;
        if depth != 0 {
            rg.extend(["--max-depth".into(), depth.to_string()])
        }
        rg.push("--".into());
        rg.extend(scopes.iter().cloned());
        let patterns = a
            .get("--glob")
            .map(|p| Pattern::new(p).map_err(error))
            .transpose()?
            .into_iter()
            .collect();
        let ext = a
            .get("--ext")
            .into_iter()
            .flat_map(|s| s.split(','))
            .map(|s| s.trim().trim_start_matches('.'))
            .map(|s| {
                (!s.is_empty())
                    .then(|| s.to_owned())
                    .ok_or("empty extension")
            })
            .collect::<Result<_, _>>()?;
        Ok(Self {
            root,
            scopes,
            limit: limit?,
            rg,
            patterns,
            ext,
        })
    }
    fn paths(&self, reader: impl BufRead) -> Result<BTreeSet<String>, String> {
        let mut paths = BTreeSet::new();
        for raw in reader.split(0) {
            let raw = String::from_utf8(raw.map_err(error)?).map_err(error)?;
            let rel = normalize_rel_path(&self.root, &raw).ok_or("SANDBOX_ESCAPE")?;
            let path = Path::new(&rel);
            let glob_ok = self.patterns.iter().all(|p| {
                let target = [path.file_name().map(Path::new).unwrap_or(path), path]
                    [usize::from(p.as_str().contains('/'))];
                p.matches_path_with(
                    target,
                    MatchOptions {
                        require_literal_separator: true,
                        ..MatchOptions::new()
                    },
                )
            });
            let ext_ok = self.ext.is_empty()
                || path
                    .extension()
                    .is_some_and(|x| self.ext.iter().any(|e| x == e.as_str()));
            if glob_ok && ext_ok {
                paths.insert(rel);
                if paths.len() > self.limit {
                    break;
                }
            }
        }
        Ok(paths)
    }
    fn scan(&self, a: &Args) -> Result<(Value, &'static str, u8, bool), String> {
        let mut child = Command::new(rg_exec::resolve_rg_bin()?)
            .current_dir(&self.root)
            .args(&self.rg)
            .stdout(Stdio::piped())
            .spawn()
            .map_err(error)?;
        let found = self.paths(BufReader::new(child.stdout.take().unwrap()));
        let code = child.wait().map_err(error)?;
        let mut paths = found?;
        let truncated = paths.len() > self.limit;
        if truncated {
            paths.pop_last();
        } else if !matches!(code.code(), Some(0 | 1)) {
            return Err(format!("rg --files: {code}"));
        }
        let mut tree = object!({});
        let mut files = Vec::new();
        for rel in paths {
            let path = verify_confined_rel_path(&self.root, &rel)?;
            let mut row = object!({"path":rel});
            if !a.contains_key("--compact") {
                row["kind"] = "file".into()
            }
            if a.contains_key("--stat") {
                stat(&path, &mut row)?
            }
            if a.contains_key("--tree") {
                let mut cursor = &mut tree;
                for part in rel.split('/') {
                    cursor = &mut cursor[part];
                }
            }
            files.push(row);
        }
        let &(_, status, exit) = SEARCH_OUTCOMES
            .iter()
            .find(|r| r.0 == (truncated, files.is_empty()))
            .unwrap();
        let gaps: Vec<_> = truncated
            .then(|| object!({"code":"FILES_LIMIT"}))
            .into_iter()
            .collect();
        let mut out = object!({"schema":"nnanything.nn-code.files.v1","status":status,"files":files,"fileCount":files.len(),"truncated":truncated,"gaps":gaps,"executionTrace":{"args":self.rg,"exitCode":code.code()}});
        if a.contains_key("--tree") {
            out["tree"] = tree
        }
        Ok((out, status, exit, truncated))
    }
}

pub(super) fn run(argv: &[String]) -> ExitCode {
    match open_command_session(argv) {
        Ok(mut session) => run_in(&mut session, argv),
        Err(e) => reject_json("DB_OPEN_FAILED", &e),
    }
}
pub(crate) fn run_in(session: &mut CodeSession, argv: &[String]) -> ExitCode {
    let started = now_ms();
    let a = match parse(argv) {
        Ok(a) => a,
        Err(e) => return reject_json("ARGUMENTS_INVALID", &e),
    };
    let req = match Inventory::new(&a) {
        Ok(r) => r,
        Err(e) => return reject_json("ARGUMENTS_INVALID", &e),
    };
    let CodeSession { context: ctx, db, .. } = session;
    ctx.source = MODE.2;
    let (mut out, status, exit, truncated) = match req.scan(&a) {
        Ok(r) => r,
        Err(e) => (
            object!({"status":"rejected","reasonCode":rg_code(&e,"FILES_FAILED"),"message":e}),
            "rejected",
            4,
            false,
        ),
    };
    out["action"] = MODE.3.into();
    let reason = truncated
        .then_some("FILES_LIMIT")
        .or_else(|| out["reasonCode"].as_str());
    match record_scan(
        &ctx,
        &db,
        MODE,
        &short_id_hex(req.root.to_string_lossy().as_bytes()),
        &req.root,
        &req.scopes,
        Lang::ConfigOrOther,
        MODE.3,
        started,
        status,
        reason,
        truncated,
        exit.into(),
        &object!(a),
        &out.to_string(),
    ) {
        Ok(id) => out["runId"] = id.into(),
        Err(e) => ctx.failure = Some(e),
    }
    ctx.emit(&out.to_string());
    ExitCode::from(exit)
}


/// One session owns the WAL connection and lazy policy for the ordered batch.
pub(super) fn batch(argv: &[String]) -> ExitCode {
    use std::io::Read;
    if !argv.iter().any(|arg| arg == "--stdin") {
        return reject_json("ARGUMENTS_INVALID", "batch requires --stdin");
    }
    let mut stdin = Vec::new();
    if std::io::stdin()
        .take(256 * 1024 + 1)
        .read_to_end(&mut stdin)
        .is_err()
    {
        return reject_json("STDIN_READ_FAILED", "cannot read batch stdin");
    }
    if stdin.len() > 256 * 1024 {
        return reject_json("BATCH_INPUT_TOO_LARGE", "stdin exceeds 256 KB");
    }
    let requests: Vec<Value> = match serde_json::from_slice(&stdin) {
        Ok(value) => value,
        Err(error) => return reject_json("INVALID_BATCH_JSON", &error.to_string()),
    };
    if requests.len() > 32 {
        return reject_json("BATCH_REQUEST_LIMIT", "batch exceeds 32 requests");
    }
    let mut max_requests = 32usize;
    let mut continue_on_error = false;
    let mut repo = ".".to_owned();
    let mut db_path: Option<String> = None;
    let mut i = 0;
    while i < argv.len() {
        match argv[i].as_str() {
            "--continue-on-error" => {
                continue_on_error = true;
                i += 1;
            }
            "--max-requests" => {
                let Some(value) = argv.get(i + 1).and_then(|v| v.parse().ok()) else {
                    return reject_json("ARGUMENTS_INVALID", "invalid --max-requests");
                };
                max_requests = value;
                i += 2;
            }
            "--repo" => {
                let Some(value) = argv.get(i + 1) else {
                    return reject_json("ARGUMENTS_INVALID", "missing --repo");
                };
                repo = value.clone();
                i += 2;
            }
            "--db-path" => {
                let Some(value) = argv.get(i + 1) else {
                    return reject_json("ARGUMENTS_INVALID", "missing --db-path");
                };
                db_path = Some(value.clone());
                i += 2;
            }
            "--stdin" => i += 1,
            other => {
                return reject_json("ARGUMENTS_INVALID", &format!("unknown batch flag: {other}"))
            }
        }
    }
    if !(1..=32).contains(&max_requests) || requests.len() > max_requests {
        return reject_json(
            "BATCH_REQUEST_LIMIT",
            "request count exceeds --max-requests",
        );
    }
    let state = resolve_db_path(db_path.as_deref());
    let started = now_ms();
    let mut session = match CodeSession::open(state.clone(), None) {
        Ok(session) => session,
        Err(e) => return reject_json("DB_OPEN_FAILED", &e),
    };
    let mut results = Vec::with_capacity(requests.len());
    for request in requests {
        let id = request.get("id").cloned().unwrap_or(Value::Null);
        let Some(cmd) = request.get("cmd").and_then(Value::as_str) else {
            results.push(object!({"id":id,"ok":false,"errorCode":"INVALID_REQUEST"}));
            if !continue_on_error {
                break;
            }
            continue;
        };
        let Some(args) = request.get("args").and_then(Value::as_object) else {
            results.push(object!({"id":id,"ok":false,"errorCode":"INVALID_REQUEST"}));
            if !continue_on_error {
                break;
            }
            continue;
        };

        let mut pairs = Vec::<String>::new();
        for positional_key in ["subcommand", "action"] {
            if let Some(sub) = args.get(positional_key).and_then(Value::as_str) {
                pairs.push(sub.into());
            }
        }
        let mut add = |flag: &str, value: &Value| {
            if let Some(text) = value.as_str() {
                pairs.push(flag.into());
                pairs.push(text.into());
            } else if let Some(values) = value.as_array() {
                for item in values {
                    if let Some(text) = item.as_str() {
                        pairs.push(flag.into());
                        pairs.push(text.into());
                    }
                }
            } else if value.is_number() {
                pairs.push(flag.into());
                pairs.push(value.to_string());
            } else if let Some(value) = value.as_bool() {
                if value {
                    pairs.push(flag.into());
                }
            }
        };
        for (key, value) in args {
            if matches!(key.as_str(), "subcommand" | "action") {
                continue;
            }
            let flag = format!("--{}", key.replace('_', "-"));
            add(&flag, value);
        }
        if !args.contains_key("repo") {
            pairs.extend(["--repo".into(), repo.clone()]);
        }
        if !args.contains_key("db-path") {
            pairs.extend(["--db-path".into(), state.to_string_lossy().into_owned()]);
        }
        let (rc, text) = telemetry::capture(|| dispatch_read_in(&mut session, cmd, &pairs));
        let parsed = match serde_json::from_str::<Value>(&text) {
            Ok(value) => value,
            Err(error) => {
                results.push(object!({"id":id,"ok":false,"errorCode":"INVALID_RESULT","message":error.to_string()}));
                if !continue_on_error { break; }
                continue;
            }
        };
        let ok = rc == ExitCode::SUCCESS;
        let mut row = object!({"id":id,"ok":ok,"result":parsed});
        if !ok {
            row["errorCode"] = row["result"]["errorCode"].as_str()
                .or_else(|| row["result"]["reasonCode"].as_str())
                .unwrap_or("REQUEST_FAILED").into();
        }
        results.push(row);
        if !ok && !continue_on_error {
            break;
        }
    }
    let ok_count = results.iter().filter(|r| r["ok"] == true).count();
    let failed_count = results.len() - ok_count;
    let telemetry = match session.fallback.as_deref() {
        None => object!({"status":"persisted","dbPath":state}),
        Some(e) => object!({"status":"write_failed","dbPath":state,"error":e}),
    };
    telemetry::output_line(&object!({"schema":"nnanything.nn-code.batch.v1","count":results.len(),"okCount":ok_count,"failedCount":failed_count,"durationMs":(now_ms()-started).max(0),"results":results,"telemetry":telemetry}).to_string());
    if failed_count > 0 {
        ExitCode::from(1)
    } else {
        ExitCode::SUCCESS
    }
}
