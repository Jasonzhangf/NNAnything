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
    let started = now_ms();
    let a = match parse(argv) {
        Ok(a) => a,
        Err(e) => return reject_json("ARGUMENTS_INVALID", &e),
    };
    let req = match Inventory::new(&a) {
        Ok(r) => r,
        Err(e) => return reject_json("ARGUMENTS_INVALID", &e),
    };
    let mut ctx = telemetry::Context::new(
        resolve_db_path(a.get("--db-path").copied()),
        a.get("--caller").map(|s| s.to_string()),
    );
    ctx.source = MODE.2;
    let db = match ctx.open() {
        Ok(d) => d,
        Err(e) => return reject_json("DB_OPEN_FAILED", &e),
    };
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
