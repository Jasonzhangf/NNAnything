//! Sole read-only Git runner. Composition root owns Context and record_scan.
use std::{collections::BTreeMap, fs, io::Read, path::{Path, PathBuf}, process::{Command, Stdio}, thread, time::{Duration, Instant}};
use super::{normalize_rel_path, verify_confined_rel_path};

pub const MAX_BYTES: usize = 64 * 1024;
pub const MODE: (&str, &str, &str, &str) = ("GIT_READONLY", "git-readonly-receipt", "deterministic_scan", "git");
const PREFIX: &[&str] = &["-c", "core.fsmonitor=false", "--no-pager", "-c", "diff.external=", "--no-optional-locks"];
const ENV: &[(&str, &str)] = &[("LC_ALL","C"),("PAGER","cat"),("GIT_PAGER","cat"),("GIT_CONFIG_NOSYSTEM","1"),("GIT_ATTR_NOSYSTEM","1"),("GIT_OPTIONAL_LOCKS","0"),("GIT_CONFIG_GLOBAL","/dev/null"),("GIT_TERMINAL_PROMPT","0"),("GIT_LITERAL_PATHSPECS","1")];
// @table:protocols object=GitRead module=nn-code protocol=git-readonly-v1
const COMMANDS: &[(&str, &[&str], bool, bool)] = &[
    ("status", &["--porcelain=v1", "--untracked-files=normal", "--ignore-submodules=all"], false, true),
    ("diff", &["--no-ext-diff", "--no-textconv", "--no-color", "--no-renames", "--ignore-submodules=all"], true, true),
    ("log", &["--no-ext-diff", "--no-textconv", "--no-color", "--format=%H%x09%an%x09%aI%x09%s"], true, false),
    ("show", &["--no-ext-diff", "--no-textconv", "--no-color", "--no-renames", "--ignore-submodules=all"], true, false),
    ("blame", &["--no-textconv", "--line-porcelain"], true, false),
];
#[derive(Debug)]
pub struct GitOutput {
    pub stdout: String,
    pub stderr: String,
    pub truncated: bool,
    pub exit_code: i32,
    pub argv: Vec<String>,
}
impl GitOutput {
    pub fn result_code(&self) -> u8 { match (self.exit_code == 0, self.truncated) { (false, _) => 4, (true, true) => 2, (true, false) => 0 } }
    pub fn status(&self) -> &'static str { ["achieved", "incomplete", "rejected"][match self.result_code() { 0 => 0, 2 => 1, _ => 2 }] }
}
#[derive(Debug)]
pub struct GitRequest {
    pub repo: PathBuf,
    pub subcmd: String,
    pub rev: Option<String>,
    pub paths: Vec<String>,
    pub max_entries: usize,
    pub compact: bool,
    pub caller: Option<String>,
    pub db_path: Option<String>,
}
fn err(e: impl std::fmt::Display) -> String { e.to_string() }
fn revision(s: &str) -> Result<(), String> {
    if s.is_empty() || s.starts_with('-') || s.chars().any(char::is_control) { return Err("REV_INVALID".into()); }
    Ok(())
}
fn paths(repo: &Path, items: &[String]) -> Result<Vec<String>, String> {
    items.iter().map(|p| {
        if p.is_empty() || Path::new(p).is_absolute() || p.chars().any(char::is_control) { return Err("PATH_INVALID".into()); }
        let rel = normalize_rel_path(repo, p).ok_or("SANDBOX_ESCAPE")?;
        verify_confined_rel_path(repo, &rel)?;
        Ok(rel)
    }).collect()
}
impl GitRequest {
    pub fn parse(argv: &[String]) -> Result<Self, String> {
        let subcmd = argv.first().ok_or("missing git subcommand")?;
        let spec = COMMANDS.iter().find(|r| r.0 == subcmd).ok_or("GIT_SUBCOMMAND_INVALID")?;
        const OPTIONS: &[(&str, bool)] = &[("--repo",true),("--rev",true),("--path",true),("--max-entries",true),("--compact",false),("--caller",true),("--db-path",true)];
        let mut map = BTreeMap::new();
        let mut it = argv[1..].iter();
        while let Some(k) = it.next() {
            let row = OPTIONS.iter().find(|r| r.0 == k).ok_or_else(|| format!("unknown flag: {k}"))?;
            let v = match row.1 { true => it.next().filter(|s| !s.starts_with("--")).ok_or("missing flag value")?.as_str(), false => "" };
            if map.insert(k.as_str(),v).is_some() { return Err(format!("duplicate {k}")); }
        }
        let repo = fs::canonicalize(map.get("--repo").ok_or("missing --repo")?).map_err(err)?;
        if !repo.is_dir() { return Err("expected directory".into()); }
        let rev = map.get("--rev").map(|s| s.to_string());
        if let Some(r) = &rev { revision(r)?; if !spec.2 { return Err("revision unsupported for status".into()); } }
        let paths = paths(&repo, &map.get("--path").map(|s| s.split(',').map(str::to_owned).collect::<Vec<_>>()).unwrap_or_default())?;
        if subcmd == "blame" && paths.len() != 1 { return Err("blame requires exactly one --path".into()); }
        if map.contains_key("--max-entries") && subcmd != "log" { return Err("--max-entries only for log".into()); }
        let max_entries = map.get("--max-entries").map_or(Ok(20), |s| s.parse::<usize>().ok().filter(|n| (1..=200).contains(n)).ok_or("max entries must be 1..200"))?;
        Ok(Self { repo, subcmd:subcmd.clone(), rev, paths, max_entries, compact:map.contains_key("--compact"), caller:map.get("--caller").map(|s|s.to_string()), db_path:map.get("--db-path").map(|s|s.to_string()) })
    }
    pub fn execute(&self) -> Result<GitOutput, String> {
        let spec = COMMANDS.iter().find(|r| r.0 == self.subcmd).ok_or("GIT_SUBCOMMAND_INVALID")?;
        // Re-parse public typed fields at the trust boundary.
        let confined = paths(&self.repo, &self.paths)?;
        if let Some(r) = &self.rev { revision(r)?; if !spec.2 { return Err("revision unsupported".into()); } }
        if !(1..=200).contains(&self.max_entries) { return Err("max entries must be 1..200".into()); }
        if self.subcmd == "blame" && confined.len() != 1 { return Err("blame requires one path".into()); }
        let mut argv = hardened(&self.repo, spec.3)?;
        argv.push(self.subcmd.clone()); argv.extend(spec.1.iter().map(|s| s.to_string()));
        if self.subcmd == "log" { argv.push(format!("--max-count={}",self.max_entries)); }
        argv.extend(self.rev.iter().cloned()); argv.push("--".into()); argv.extend(confined);
        run(&self.repo, argv)
    }
}
fn command(repo: &Path) -> Command {
    let mut c = Command::new("git");
    c.current_dir(repo).env_clear().envs(ENV.iter().copied()).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    for key in ["PATH", "HOME"] { if let Some(v) = std::env::var_os(key) { c.env(key,v); } }
    c
}
fn capture(mut r: impl Read, max: usize) -> Result<(Vec<u8>, bool), String> {
    let mut kept = Vec::new(); let mut truncated = false; let mut buf = [0;8192];
    loop { let n = r.read(&mut buf).map_err(err)?; if n == 0 { break; }
        let take = n.min(max.saturating_sub(kept.len())); kept.extend_from_slice(&buf[..take]); truncated |= take < n;
    }
    Ok((kept,truncated))
}
fn run(repo: &Path, argv: Vec<String>) -> Result<GitOutput, String> {
    let mut child = command(repo).args(&argv).spawn().map_err(err)?;
    let stdout = child.stdout.take().ok_or("missing stdout")?;
    let stderr = child.stderr.take().ok_or("missing stderr")?;
    let out = thread::spawn(move || capture(stdout, MAX_BYTES-4096));
    let errors = thread::spawn(move || capture(stderr,4096));
    let start = Instant::now();
    let waited = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Ok(status),
            Ok(None) if start.elapsed() < Duration::from_secs(15) => thread::sleep(Duration::from_millis(5)),
            Ok(None) => { let killed = child.kill().map_err(err); let reaped = child.wait().map_err(err); break killed.and(reaped).and_then(|_| Err("GIT_TIMEOUT".into())); },
            Err(e) => break Err(err(e)),
        }
    };
    let out = out.join().map_err(|_| "stdout reader failed")?;
    let errors = errors.join().map_err(|_| "stderr reader failed")?;
    let status = waited?; let (stdout,a) = out?; let (stderr,b) = errors?;
    // Lossy decoding can expand output, so trim again at UTF-8 boundaries.
    fn text(raw: &[u8], cap: usize) -> String { let mut s=String::from_utf8_lossy(raw).into_owned(); let mut n=cap.min(s.len()); while !s.is_char_boundary(n) { n-=1; } s.truncate(n); s }
    Ok(GitOutput { stdout:text(&stdout, MAX_BYTES-4096), stderr:text(&stderr,4096), truncated:a||b, exit_code:status.code().unwrap_or(4), argv })
}
fn hardened(repo: &Path, worktree: bool) -> Result<Vec<String>, String> {
    let mut argv: Vec<_> = PREFIX.iter().map(|s|s.to_string()).collect();
    if worktree {
        let mut query = argv.clone(); query.extend(["config".into(),"--get-regexp".into(),r"^filter\..*\.(clean|smudge|process|required)$".into()]);
        let config = run(repo,query)?;
        if config.truncated || !(config.exit_code == 0 || config.exit_code == 1 && config.stdout.is_empty() && config.stderr.is_empty()) { return Err("GIT_FILTER_CONFIG_FAILED".into()); }
        let drivers: std::collections::BTreeSet<_> = config.stdout.lines().filter_map(|line| line.split_whitespace().next()).filter_map(|key| key.strip_prefix("filter.")?.rsplit_once('.').map(|r|r.0)).collect();
        for driver in drivers {
            for (key,value) in [("clean","cat"),("smudge","cat"),("process",""),("required","")] {
                argv.extend(["-c".into(),format!("filter.{driver}.{key}={value}")]);
            }
        }
    }
    Ok(argv)
}
pub const MAX_DIFF_HEADER_BYTES: usize = 4 * 1024 * 1024;

fn effective_diff_header_cap() -> usize {
    std::env::var("NN_CODE_MAX_DIFF_HEADER_BYTES")
        .ok()
        .and_then(|v| v.parse::<usize>().ok())
        .map(|n| n.clamp(128, MAX_DIFF_HEADER_BYTES))
        .unwrap_or(MAX_DIFF_HEADER_BYTES)
}

/// Streams `git diff --unified=0` stdout in O(1) memory, keeping only structural header lines
/// (`diff `, `--- `, `+++ `, `@@ `) so multi-megabyte lockfiles or text snapshots never starve
/// downstream source-file hunks. Sets `truncated = true` if even pure headers exceed `max`.
fn capture_diff_headers(mut r: impl Read, max: usize) -> Result<(Vec<u8>, bool), String> {
    let mut kept = Vec::new();
    let mut truncated = false;
    let mut buf = [0u8; 8192];
    let mut prefix = [0u8; 4];
    let mut prefix_len = 0usize;
    let mut decided = false;
    let mut keep_line = false;

    let is_header_prefix = |p: &[u8]| -> bool {
        p.starts_with(b"diff")
            || p.starts_with(b"+++ ")
            || p.starts_with(b"--- ")
            || p.starts_with(b"@@ ")
    };

    loop {
        let n = r.read(&mut buf).map_err(err)?;
        if n == 0 {
            if !decided && prefix_len > 0 && is_header_prefix(&prefix[..prefix_len]) {
                let take = prefix_len.min(max.saturating_sub(kept.len()));
                kept.extend_from_slice(&prefix[..take]);
                truncated |= take < prefix_len;
            }
            break;
        }
        for &b in &buf[..n] {
            if !decided {
                if b == b'\n' {
                    if is_header_prefix(&prefix[..prefix_len]) {
                        let need = prefix_len + 1;
                        if kept.len() + need <= max {
                            kept.extend_from_slice(&prefix[..prefix_len]);
                            kept.push(b'\n');
                        } else {
                            truncated = true;
                        }
                    }
                    prefix_len = 0;
                    continue;
                }
                prefix[prefix_len] = b;
                prefix_len += 1;
                if prefix_len == 4 {
                    decided = true;
                    keep_line = is_header_prefix(&prefix);
                    if keep_line {
                        if kept.len() + 4 <= max {
                            kept.extend_from_slice(&prefix);
                        } else {
                            let take = max.saturating_sub(kept.len());
                            kept.extend_from_slice(&prefix[..take]);
                            truncated = true;
                        }
                    }
                }
            } else {
                if keep_line {
                    if kept.len() < max {
                        kept.push(b);
                    } else {
                        truncated = true;
                    }
                }
                if b == b'\n' {
                    prefix_len = 0;
                    decided = false;
                    keep_line = false;
                }
            }
        }
    }
    Ok((kept, truncated))
}

fn run_with_cap(repo: &Path, argv: Vec<String>, stdout_cap: usize, headers_only: bool) -> Result<GitOutput, String> {
    let mut child = command(repo).args(&argv).spawn().map_err(err)?;
    let stdout = child.stdout.take().ok_or("missing stdout")?;
    let stderr = child.stderr.take().ok_or("missing stderr")?;
    let out = thread::spawn(move || {
        if headers_only {
            capture_diff_headers(stdout, stdout_cap)
        } else {
            capture(stdout, stdout_cap)
        }
    });
    let errors = thread::spawn(move || capture(stderr, 4096));
    let start = Instant::now();
    let waited = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Ok(status),
            Ok(None) if start.elapsed() < Duration::from_secs(15) => thread::sleep(Duration::from_millis(5)),
            Ok(None) => {
                let killed = child.kill().map_err(err);
                let reaped = child.wait().map_err(err);
                break killed.and(reaped).and_then(|_| Err("GIT_TIMEOUT".into()));
            }
            Err(e) => break Err(err(e)),
        }
    };
    let out = out.join().map_err(|_| "stdout reader failed")?;
    let errors = errors.join().map_err(|_| "stderr reader failed")?;
    let status = waited?;
    let (stdout_raw, a) = out?;
    let (stderr_raw, b) = errors?;
    fn text(raw: &[u8], cap: usize) -> String {
        let mut s = String::from_utf8_lossy(raw).into_owned();
        let mut n = cap.min(s.len());
        while !s.is_char_boundary(n) {
            n -= 1;
        }
        s.truncate(n);
        s
    }
    Ok(GitOutput {
        stdout: text(&stdout_raw, stdout_cap),
        stderr: text(&stderr_raw, 4096),
        truncated: a || b,
        exit_code: status.code().unwrap_or(4),
        argv,
    })
}

/// Raw zero-context diff for S7. Empty head means base -> current working tree.
/// No receipt/DB or fallback revision is created here.
pub fn diff_ranges(repo: &Path, base: &str, head: &str, selected: &[String]) -> Result<GitOutput, String> {
    revision(base)?; if !head.is_empty() { revision(head)?; }
    let repo = fs::canonicalize(repo).map_err(err)?;
    let selected = paths(&repo,selected)?;
    let mut argv = hardened(&repo,head.is_empty())?;
    argv.extend(["diff","--no-ext-diff","--no-textconv","--unified=0","--no-color","--no-renames","--ignore-submodules=all"].iter().map(|s|s.to_string()));
    argv.push(base.into()); if !head.is_empty() { argv.push(head.into()); }
    argv.push("--".into()); argv.extend(selected);
    run(&repo,argv)
}

/// Streaming header-only zero-context revision/working-tree diff for `nn-code check`.
pub fn diff_headers_ranges(repo: &Path, base: &str, head: &str, selected: &[String]) -> Result<GitOutput, String> {
    revision(base)?;
    if !head.is_empty() {
        revision(head)?;
    }
    let repo = fs::canonicalize(repo).map_err(err)?;
    let selected = paths(&repo, selected)?;
    let mut argv = hardened(&repo, head.is_empty())?;
    argv.extend(
        [
            "diff",
            "--no-ext-diff",
            "--no-textconv",
            "--unified=0",
            "--no-color",
            "--no-renames",
            "--ignore-submodules=all",
        ]
        .iter()
        .map(|s| s.to_string()),
    );
    argv.push(base.into());
    if !head.is_empty() {
        argv.push(head.into());
    }
    argv.push("--".into());
    argv.extend(selected);
    run_with_cap(&repo, argv, effective_diff_header_cap(), true)
}

/// Streaming header-only zero-context staged (`--cached`) diff for `nn-code check --staged`.
pub fn diff_staged_headers_ranges(repo: &Path, selected: &[String]) -> Result<GitOutput, String> {
    let repo = fs::canonicalize(repo).map_err(err)?;
    let selected = paths(&repo, selected)?;
    let mut argv = hardened(&repo, false)?;
    argv.extend(
        [
            "diff",
            "--cached",
            "--no-ext-diff",
            "--no-textconv",
            "--unified=0",
            "--no-color",
            "--no-renames",
            "--ignore-submodules=all",
        ]
        .iter()
        .map(|s| s.to_string()),
    );
    argv.push("--".into());
    argv.extend(selected);
    run_with_cap(&repo, argv, effective_diff_header_cap(), true)
}

/// Hardened untracked file discovery for pre-add `nn-code check` working-tree scans.
pub fn untracked_files(repo: &Path, selected: &[String]) -> Result<GitOutput, String> {
    let repo = fs::canonicalize(repo).map_err(err)?;
    let selected = paths(&repo, selected)?;
    let mut argv = hardened(&repo, false)?;
    argv.extend(["ls-files", "--others", "--exclude-standard", "--"].iter().map(|s| s.to_string()));
    argv.extend(selected);
    run_with_cap(&repo, argv, 1024 * 1024, false)
}
