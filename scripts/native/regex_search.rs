//! Regex and extended literal searches. One rg invocation and one budget across all scopes.
use crate::encoder64::Lang;
use crate::rg_exec::{apply_rg_scope, normalize_rel_path, verify_confined_rel_path, RgMatchMode};
use serde::Deserialize;
use serde_json::{json, Value};
use std::io::{self, BufRead, BufReader, Read};
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

const BYTE_LIMIT: u64 = 4 * 1024 * 1024;
const TIMEOUT: Duration = Duration::from_secs(5);
const FAILED: &str = "SEARCH_RG_FAILED";
type Failure = (&'static str, String);
type Search = Result<(Vec<Value>, Option<&'static str>, String), Failure>;

#[derive(Clone, Copy, PartialEq)]
pub enum Output {
    Matches,
    Files,
    Count,
}

// @table:protocols object=SearchOutput module=nn-code protocol=rg-output
// files-only, count, permits context, wire format, native flags
const OUTPUTS: &[(bool, bool, bool, Output, &[&str])] = &[
    (false, false, true, Output::Matches, &["--json"]),
    (
        true,
        false,
        false,
        Output::Files,
        &["--files-with-matches", "--null"],
    ),
    (
        false,
        true,
        false,
        Output::Count,
        &["--count", "--with-filename", "--null"],
    ),
];
#[derive(Clone, Copy)]
pub struct Options {
    pub mode: RgMatchMode,
    pub multiline: bool,
    output: Output,
    flags: &'static [&'static str],
}
impl Options {
    pub fn resolve(
        mode: RgMatchMode,
        files: bool,
        count: bool,
        multiline: bool,
        radius: usize,
    ) -> Option<Self> {
        OUTPUTS
            .iter()
            .find(|r| (r.0, r.1) == (files, count) && (radius == 0 || r.2))
            .map(|r| Self {
                mode,
                multiline,
                output: r.3,
                flags: r.4,
            })
    }
    pub fn trace(self) -> Value {
        json!({"filesOnly":self.output==Output::Files,"count":self.output==Output::Count,"multiline":self.multiline})
    }
}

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
    hits: &mut Vec<Value>,
    output: Output,
) -> Result<bool, Failure> {
    let mut reader = BufReader::new(out).take(BYTE_LIMIT);
    let mut record = Vec::new();
    let mut remaining = BYTE_LIMIT as usize;
    // -0 frames paths independently of colons, newlines and optional counts.
    let delimiter = [b'\n', 0][usize::from(output != Output::Matches)];
    loop {
        record.clear();
        if reader.read_until(delimiter, &mut record).map_err(failed)? == 0 {
            return Ok(false);
        }
        if reader.limit() == 0 {
            return Ok(true);
        }
        if output != Output::Matches {
            if hits.len() == max {
                return Ok(true);
            }
            if record.pop() != Some(0) {
                return Err(failed("unterminated rg path"));
            }
            let path = std::str::from_utf8(&record).map_err(failed)?;
            let file =
                normalize_rel_path(root, path).ok_or_else(|| failed("RG_SCOPE_PATH_INVALID"))?;
            verify_confined_rel_path(root, &file).map_err(failed)?;
            let mut row = json!({"file":file});
            if output == Output::Count {
                record.clear();
                reader.read_until(b'\n', &mut record).map_err(failed)?;
                if reader.limit() == 0 {
                    return Ok(true);
                }
                let count = std::str::from_utf8(&record)
                    .map_err(failed)?
                    .trim_end()
                    .parse::<u64>()
                    .map_err(failed)?;
                row["count"] = count.into();
            }
            hits.push(row);
            continue;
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
        let mut line = line_number;
        for Start { start } in submatches {
            if hits.len() == max || cost > remaining {
                return Ok(true);
            }
            remaining -= cost;
            let segment = lines
                .text
                .get(offset..start)
                .ok_or_else(|| failed("invalid rg byte offset"))?;
            for ch in segment.chars() {
                if ch == '\n' {
                    line += 1;
                    col = 1;
                } else {
                    col += 1;
                }
            }
            offset = start;
            hits.push(json!({"file":rel_path,"line":line,"col":col,"snippet":snippet}));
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
    options: Options,
) -> Search {
    let mut cmd =
        Command::new(crate::rg_exec::resolve_rg_bin().map_err(|e| (crate::rg_exec::MISSING, e))?);
    // Keep the historical argv prefix so existing executionTrace contracts stay identical.
    cmd.current_dir(root)
        .arg("--no-config")
        .args(options.flags)
        .arg("--line-buffered")
        .args(options.mode.spec().1)
        .args(options.multiline.then_some("--multiline"));
    let paths = scopes
        .iter()
        .map(|s| verify_confined_rel_path(root, s))
        .collect::<Result<Vec<_>, _>>()
        .map_err(failed)?;
    // Default extended searches inherit rg traversal; legacy regex and typed scopes keep globs.
    let native_scope = lang == Lang::ConfigOrOther
        && (options.output != Output::Matches || options.multiline);
    apply_rg_scope(&mut cmd, lang, native_scope || paths.iter().all(|p| p.is_file()));
    cmd.arg("-e").arg(pattern).arg("--").args(paths);
    execute(root, cmd, scopes, max_results, TIMEOUT, options)
}

fn execute(
    root: &Path,
    mut cmd: Command,
    scopes: &[String],
    max: usize,
    timeout: Duration,
    options: Options,
) -> Search {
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
        let reader = threads.spawn(|| collect(root, out, max, &mut hits, options.output));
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
    .map(|(gap, code)| {
        (
            hits,
            gap,
            crate::rg_exec::rg_trace(&cmd, options.mode, scopes, code),
        )
    })
}
