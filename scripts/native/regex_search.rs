//! Explicit regex searches only. One rg invocation and one budget across all scopes.
use crate::encoder64::Lang;
use crate::rg_exec::{apply_rg_scope, normalize_rel_path, verify_confined_rel_path, RgHit};
use serde::Deserialize;
use std::io::{self, BufRead, BufReader, Read};
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

const BYTE_LIMIT: u64 = 4 * 1024 * 1024;
const TIMEOUT: Duration = Duration::from_secs(5);
const FAILED: &str = "SEARCH_RG_FAILED";
type Failure = (&'static str, String);
type Search = Result<(Vec<RgHit>, Option<&'static str>, String), Failure>;

fn failed(e: impl ToString) -> Failure {
    (FAILED, e.to_string())
}

#[derive(Deserialize)]
#[serde(tag = "type")]
enum Event {
    #[serde(rename = "match")]
    Match { data: MatchData },
    #[serde(other)]
    Other,
}
#[derive(Deserialize)]
struct MatchData {
    path: Text,
    line_number: usize,
    lines: Text,
    submatches: Vec<Start>,
}
#[derive(Deserialize)]
struct Text {
    text: String,
}
#[derive(Deserialize)]
struct Start {
    start: usize,
}

// Bound the reader before framing: a single unterminated JSON record can exceed the cap.
fn collect(
    root: &Path,
    out: impl Read,
    max: usize,
    hits: &mut Vec<RgHit>,
) -> Result<bool, Failure> {
    let mut reader = BufReader::new(out).take(BYTE_LIMIT);
    let mut record = Vec::new();
    let mut remaining = BYTE_LIMIT as usize;
    loop {
        record.clear();
        if reader.read_until(b'\n', &mut record).map_err(failed)? == 0 {
            return Ok(false);
        }
        if reader.limit() == 0 {
            return Ok(true);
        }
        let Event::Match {
            data:
                MatchData {
                    path,
                    line_number,
                    lines,
                    submatches,
                },
        } = serde_json::from_slice(&record).map_err(failed)?
        else {
            continue;
        };
        let rel_path =
            normalize_rel_path(root, &path.text).ok_or_else(|| failed("RG_SCOPE_PATH_INVALID"))?;
        verify_confined_rel_path(root, &rel_path).map_err(failed)?;
        let snippet = lines.text.trim_end_matches(['\r', '\n']);
        // Multiple matches share a line on the wire, but each result owns its snippet.
        let cost = rel_path.len() + snippet.len();
        let mut offset = 0;
        let mut col = 1;
        for Start { start } in submatches {
            if hits.len() == max || cost > remaining {
                return Ok(true);
            }
            remaining -= cost;
            col += lines
                .text
                .get(offset..start)
                .ok_or_else(|| failed("invalid rg byte offset"))?
                .chars()
                .count();
            offset = start;
            hits.push(RgHit {
                rel_path: rel_path.clone(),
                line: line_number,
                col,
                snippet: snippet.to_owned(),
            });
        }
    }
}

fn diagnostic(mut err: impl Read) -> io::Result<String> {
    let mut summary = Vec::new();
    err.by_ref().take(4096).read_to_end(&mut summary)?;
    io::copy(&mut err, &mut io::sink())?;
    Ok(String::from_utf8_lossy(&summary).trim().to_owned())
}

pub fn run(
    root: &Path,
    scopes: &[String],
    lang: Lang,
    pattern: &str,
    max_results: usize,
) -> Search {
    let mut cmd = Command::new(crate::rg_exec::resolve_rg_bin().map_err(|e| (crate::rg_exec::MISSING,e))?);
    cmd.current_dir(root)
        .args(["--no-config", "--json", "--line-buffered"]);
    let paths = scopes
        .iter()
        .map(|s| verify_confined_rel_path(root, s))
        .collect::<Result<Vec<_>, _>>()
        .map_err(failed)?;
    apply_rg_scope(&mut cmd, lang, paths.iter().all(|p| p.is_file()));
    cmd.arg("-e").arg(pattern).arg("--").args(paths);
    execute(root, cmd, scopes, max_results, TIMEOUT)
}

fn execute(root: &Path, mut cmd: Command, scopes: &[String], max: usize, timeout: Duration) -> Search {
    let deadline = Instant::now() + timeout;
    let mut child = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| (crate::rg_exec::MISSING, crate::rg_exec::unavailable(e)))?;
    let out = child.stdout.take().unwrap();
    let err = child.stderr.take().unwrap();
    let mut hits = Vec::new();
    std::thread::scope(|threads| {
        let stderr = threads.spawn(|| diagnostic(err));
        let reader = threads.spawn(|| collect(root, out, max, &mut hits));
        // stdout EOF does not imply process exit. Keep the deadline active until both finish.
        let mut status = None;
        let mut truncated = None;
        let mut stream = None;
        let mut reader = Some(reader);
        loop {
            if reader.as_ref().is_some_and(|h| h.is_finished()) {
                stream = Some(reader.take().unwrap().join().unwrap());
                if !matches!(stream, Some(Ok(false))) {
                    break;
                }
            }
            if status.is_none() {
                status = child.try_wait().map_err(failed)?;
            }
            if status.is_some() && stream.is_some() {
                break;
            }
            if Instant::now() >= deadline {
                truncated = Some("RG_TIMEOUT");
                break;
            }
            std::thread::sleep(Duration::from_millis(2));
        }
        if status.is_none() {
            let kill = child.kill();
            status = Some(child.wait().map_err(failed)?);
            kill.map_err(failed)?;
        }
        let summary = stderr.join().unwrap().map_err(failed)?;
        if let Some(handle) = reader {
            stream = Some(handle.join().unwrap());
        }
        let code = status.unwrap().code();
        if truncated.is_some() {
            return Ok((truncated, code));
        }
        if stream.unwrap()? {
            return Ok((Some("RG_HIT_LIMIT"), code));
        }
        match code {
            Some(0 | 1) => Ok((None, code)),
            _ => {
                let parse_error = ["rg: regex parse error:", "regex parse error:"]
                    .iter()
                    .any(|s| summary.starts_with(s));
                let reason = [FAILED, "INVALID_REGEX"][usize::from(code == Some(2) && parse_error)];
                Err((reason, format!("rg {}: {summary}", status.unwrap())))
            }
        }
    })
    .map(|(gap, code)| (hits, gap, crate::rg_exec::rg_trace(&cmd, crate::rg_exec::RgMatchMode::Regex, scopes, code)))
}
