//! Deterministic, ordered read windows. The root is canonicalized by the CLI.
use crate::rg_exec::verify_confined_rel_path;
use appsdk_table_engine::{decide, eval_deny_guards, DenyGuard, Mode};
use nn_native::sha256::sha256_hex;
use serde::Serialize;
use std::collections::BTreeMap;
use std::fs::File;
use std::io::Read;
use std::path::Path;

// @table:protocols object=ReadOnlySlice module=nn-code protocol=slice
const PROTOCOLS: &[(&str, usize, u64)] = &[
    ("nnanything.nn-code.slice.v1", 400, 2 * 1024 * 1024),
];
pub const SCHEMA: &str = PROTOCOLS[0].0;
pub const DEFAULT_LINES: usize = PROTOCOLS[0].1;
const MAX_BYTES: u64 = PROTOCOLS[0].2;

// @table:decisions object=ReadOnlySlice module=nn-code
const REQUEST: &[DenyGuard<(usize, usize)>] = &[
    (|&(n, _)| !(1..=20).contains(&n), "INVALID_RANGE_COUNT"),
    (|&(_, n)| !(1..=1000).contains(&n), "INVALID_LINE_BUDGET"),
];
const RANGE: &[DenyGuard<(bool, usize, usize)>] = &[
    (|&(relative, _, _)| !relative, "INVALID_PATH"),
    (
        |&(_, start, end)| start == 0 || end < start,
        "INVALID_RANGE",
    ),
];
const FILE: &[DenyGuard<(bool, u64)>] = &[
    (|&(regular, _)| !regular, "NOT_REGULAR_FILE"),
    (|&(_, size)| size > MAX_BYTES, "FILE_TOO_LARGE"),
];
// (any accepted, errors or budget cut, status, exit code)
const OUTCOME: &[(bool, bool, &str, u8)] = &[
    (false, true, "rejected", 4),
    (true, true, "incomplete", 2),
    (true, false, "achieved", 0),
];

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadOnlySlice<'a> {
    file: &'a str,
    start_line: Option<usize>,
    end_line: Option<usize>,
    total_lines: Option<usize>,
    sha256: Option<String>,
    text: Option<String>,
    truncated: bool,
    error_code: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Report<'a> {
    schema: &'static str,
    pub status: &'static str,
    pub slices: Vec<ReadOnlySlice<'a>>,
    pub total_lines_returned: usize,
    pub truncated: bool,
    #[serde(skip)]
    pub exit_code: u8,
}

struct Snapshot {
    source: String,
    digest: String,
    lines: usize,
}

fn snapshot(root: &Path, file: &str) -> Result<Snapshot, String> {
    let path = verify_confined_rel_path(root, file).map_err(|_| "PATH_REJECTED")?;
    let meta = path.metadata().map_err(|_| "STAT_FAILED")?;
    eval_deny_guards(&(meta.is_file(), meta.len()), FILE)?;
    let mut bytes = Vec::with_capacity(meta.len() as usize);
    File::open(path)
        .map_err(|_| "OPEN_FAILED")?
        .take(MAX_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "READ_FAILED")?;
    eval_deny_guards(&(true, bytes.len() as u64), FILE)?;
    (!bytes.contains(&0)).then_some(()).ok_or("BINARY_FILE")?;
    let source = String::from_utf8(bytes).map_err(|_| "INVALID_UTF8")?;
    let digest = sha256_hex(source.as_bytes());
    let lines = source.split_inclusive('\n').count();
    Ok(Snapshot {
        source,
        digest,
        lines,
    })
}

fn bounds(raw: &str) -> Option<(usize, usize)> {
    let (first, last) = raw.split_once('-')?;
    Some((first.parse().ok()?, last.parse().ok()?))
}

pub fn execute<'a>(root: &Path, ranges: &'a [String], budget: usize) -> Result<Report<'a>, String> {
    eval_deny_guards(&(ranges.len(), budget), REQUEST)?;
    let mut cache = BTreeMap::new();
    let mut remaining = budget;
    let slices: Vec<_> = ranges
        .iter()
        .map(|raw| {
            let (file, span) = raw.rsplit_once(':').unwrap_or((raw.as_str(), ""));
            let parsed = bounds(span);
            let mut row = ReadOnlySlice {
                file,
                start_line: parsed.map(|p| p.0),
                end_line: parsed.map(|p| p.1),
                total_lines: None,
                sha256: None,
                text: None,
                truncated: false,
                error_code: None,
            };
            let result =
                parsed
                    .ok_or_else(|| "INVALID_RANGE".to_string())
                    .and_then(|(start, end)| {
                        let relative = !file.is_empty() && Path::new(file).is_relative();
                        eval_deny_guards(&(relative, start, end), RANGE)?;
                        let snap = cache
                            .entry(file)
                            .or_insert_with(|| snapshot(root, file))
                            .as_ref()
                            .map_err(String::clone)?;
                        let offset = start - 1;
                        let available = end.min(snap.lines).saturating_sub(offset);
                        let count = available.min(remaining);
                        // Keep LF, CRLF and unterminated final lines byte-for-byte intact.
                        row.text = Some(
                            snap.source
                                .split_inclusive('\n')
                                .skip(offset)
                                .take(count)
                                .collect(),
                        );
                        row.sha256 = Some(snap.digest.clone());
                        row.total_lines = Some(snap.lines);
                        row.truncated = count < available;
                        remaining -= count;
                        Ok(())
                    });
            row.error_code = result.err();
            row
        })
        .collect();
    let accepted = slices.iter().filter(|row| row.error_code.is_none()).count();
    let truncated = slices.iter().any(|row| row.truncated);
    let incomplete = truncated || accepted < slices.len();
    let (status, exit_code) = decide(
        OUTCOME,
        Mode::Unique,
        |r| (r.0, r.1) == (accepted > 0, incomplete),
        |r| Ok((r.2, r.3)),
    )?[0];
    Ok(Report {
        schema: SCHEMA,
        status,
        slices,
        total_lines_returned: budget - remaining,
        truncated,
        exit_code,
    })
}

pub fn run(argv: &[String]) -> std::process::ExitCode {
    match crate::open_command_session(argv) {
        Ok(mut session) => run_in(&mut session, argv),
        Err(e) => crate::reject_json("DB_OPEN_FAILED", &e),
    }
}
pub(crate) fn run_in(session: &mut crate::CodeSession, argv: &[String]) -> std::process::ExitCode {
    use crate::{now_ms, record_scan, reject_json, short_id_hex, Lang};
    use serde_json::json;
    let started = now_ms();
    let mut args = argv.iter().map(String::as_str);
    let mut ranges = Vec::new();
    let mut repo = ".";
    let mut budget = DEFAULT_LINES;
    while let Some(flag) = args.next() {
        if flag == "--compact" {
            continue;
        }
        let Some(value) = args.next() else {
            return reject_json("ARGUMENTS_INVALID", flag);
        };
        match flag {
            "--repo" => repo = value,
            "--db-path" => {},
            "--caller" => session.context.caller = value.to_owned(),
            "--range" => ranges.push(value.to_owned()),
            "--max-total-lines" => budget = value.parse().unwrap_or(0),
            _ => return reject_json("ARGUMENTS_INVALID", flag),
        }
    }
    let root = match Path::new(repo).canonicalize() {
        Ok(path) if path.is_dir() => path,
        _ => return reject_json("INVALID_REPO", "--repo must be an accessible directory"),
    };
    let crate::CodeSession { context, db, .. } = session;
    context.source = "deterministic_scan";
    let (report, error) = match execute(&root, &ranges, budget) {
        Ok(report) => (report, None),
        Err(e) => (
            Report {
                schema: SCHEMA,
                status: "rejected",
                slices: vec![],
                total_lines_returned: 0,
                truncated: false,
                exit_code: 4,
            },
            Some(e),
        ),
    };
    let reason = error
        .as_deref()
        .or_else(|| report.slices.iter().find_map(|s| s.error_code.as_deref()))
        .or(report.truncated.then_some("LINE_LIMIT"));
    let scopes: Vec<_> = report
        .slices
        .iter()
        .filter(|s| s.error_code.is_none())
        .map(|s| s.file.to_owned())
        .collect();
    let mut out = json!(report);
    if let Some(code) = reason {
        out["reasonCode"] = json!(code);
    }
    match record_scan(
        &context,
        &db,
        ("SLICE", "deterministic_scan", "deterministic_scan", "slice"),
        &short_id_hex(root.to_string_lossy().as_bytes()),
        &root,
        &scopes,
        Lang::ConfigOrOther,
        "",
        started,
        report.status,
        reason,
        report.truncated,
        report.exit_code.into(),
        &json!({"ranges":ranges,"maxTotalLines":budget}),
        &out.to_string(),
    ) {
        Ok(id) => out["runId"] = json!(id),
        Err(e) => context.failure = Some(e),
    }
    context.emit(&out.to_string());
    report.exit_code.into()
}
