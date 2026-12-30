// Pure atomic operator executors (RG_EXACT, RG_DECL_PATTERN, RG_IMPORT_EXPORT, RG_CALLSITE, RG_CONFIG,
// READ_SLICE, VERIFY_DECL_AT, VERIFY_REF_AT, VERIFY_CALL_AT) writing immutable receipts into SQLite.

use crate::ast_verify::{verify_prepared_site_ast, PreparedSiteAst};
use crate::cpp_call_verify::verify_cpp_call_batch;
use crate::encoder64::{AtomicOp, CandidateTargetFeatures, Lang, QueryKind, LANG_SPEC_TABLE};
use crate::json::{escape_json_str, parse_json, JsonVal};
use crate::sha256::sha256_hex;
use crate::sqlite::{Db, SQLITE_ROW};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};

const RG_HIT_CAP: usize = 512;
const RG_STREAM_BYTE_LIMIT: u64 = 8 * 1024 * 1024;
const RG_TOTAL_SNIPPET_BYTES: usize = 4 * 1024 * 1024;
const RG_SNIPPET_MAX_BYTES: usize = 4096;
const RG_MAX_SUBMATCHES_PER_LINE: usize = 64;
const RG_STREAM_TIMEOUT: Duration = Duration::from_secs(10);
const RG_COMPLETE_BYTE_LIMIT: u64 = 16 * 1024 * 1024;
const RG_COMPLETE_SNIPPET_BYTES: usize = 8 * 1024 * 1024;
const RG_COMPLETE_TIMEOUT: Duration = Duration::from_secs(15);
const RG_LOOSE_BYTE_LIMIT: u64 = 4 * 1024 * 1024;
const RG_LOOSE_HIT_CAP: usize = 256;
const RG_LOOSE_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_SCOPE_FILE_BYTES: u64 = 32 * 1024 * 1024;
const MAX_RECEIPT_PAYLOAD_BYTES: usize = 65_536;
const CPP_CALL_DISCOVERY_LINE_SPLICE: &str = "CPP_CALL_DISCOVERY_LINE_SPLICE";

#[allow(clippy::too_many_arguments)]
fn cap_rg_receipt_payload(
    full_payload: String,
    pattern: &str,
    scope: &str,
    scope_key: &str,
    hit_count: usize,
    total_hits: usize,
    file_versions: &BTreeMap<String, String>,
    hit_files: &BTreeSet<&str>,
    scope_gaps: &str,
) -> String {
    if full_payload.len() <= MAX_RECEIPT_PAYLOAD_BYTES {
        return full_payload;
    }
    let original_bytes = full_payload.len();
    let base_prefix = format!(
        "{{\"pattern\":{},\"scope\":{},\"coverageVersion\":1,\"scopeKey\":{},\"hitCount\":{hit_count},\"totalHits\":{total_hits},\"truncated\":true,\"payloadTruncated\":true,\"originalBytes\":{original_bytes},\"fileVersions\":[",
        escape_json_str(pattern),
        escape_json_str(scope),
        escape_json_str(scope_key),
    );
    let format_fv = |file: &str, version: &str| {
        format!("{{\"file\":{},\"version\":{}}}", escape_json_str(file), escape_json_str(version))
    };

    let all_fv_suffix = format!("]{scope_gaps}}}");
    if base_prefix.len() + all_fv_suffix.len() <= MAX_RECEIPT_PAYLOAD_BYTES {
        let all_fv_budget = MAX_RECEIPT_PAYLOAD_BYTES - base_prefix.len() - all_fv_suffix.len();
        let mut all_fv = String::new();
        let mut all_fit = true;
        for (idx, (file, version)) in file_versions.iter().enumerate() {
            let item = format_fv(file, version);
            let sep = usize::from(idx > 0);
            if all_fv.len() + sep + item.len() > all_fv_budget {
                all_fit = false;
                break;
            }
            if sep == 1 {
                all_fv.push(',');
            }
            all_fv.push_str(&item);
        }
        if all_fit {
            return format!("{base_prefix}{all_fv}{all_fv_suffix}");
        }
    }

    let trunc_suffix = format!(
        "],\"fileVersionsCount\":{},\"fileVersionsTruncated\":true{scope_gaps}}}",
        file_versions.len()
    );
    if base_prefix.len() + trunc_suffix.len() <= MAX_RECEIPT_PAYLOAD_BYTES {
        let hit_budget = MAX_RECEIPT_PAYLOAD_BYTES - base_prefix.len() - trunc_suffix.len();
        let mut hit_fv = String::new();
        let mut count = 0usize;
        for &file in hit_files {
            let Some(version) = file_versions.get(file) else { continue };
            let item = format_fv(file, version);
            let sep = usize::from(count > 0);
            if hit_fv.len() + sep + item.len() > hit_budget {
                break;
            }
            if sep == 1 {
                hit_fv.push(',');
            }
            hit_fv.push_str(&item);
            count += 1;
        }
        return format!("{base_prefix}{hit_fv}{trunc_suffix}");
    }

    format!(
        "{{\"coverageVersion\":1,\"hitCount\":{hit_count},\"totalHits\":{total_hits},\"truncated\":true,\"payloadTruncated\":true,\"originalBytes\":{original_bytes},\"fileVersions\":[],\"fileVersionsCount\":{},\"fileVersionsTruncated\":true}}",
        file_versions.len()
    )
}

fn cap_generic_receipt_payload(op: &str, full_payload: String, total_hits: usize) -> String {
    if full_payload.len() <= MAX_RECEIPT_PAYLOAD_BYTES {
        return full_payload;
    }
    let original_bytes = full_payload.len();
    format!(
        "{{\"op\":{},\"totalHits\":{total_hits},\"truncated\":true,\"payloadTruncated\":true,\"originalBytes\":{original_bytes}}}",
        escape_json_str(op),
    )
}

#[derive(Clone, Debug)]
pub struct CandidateAction {
    pub op: AtomicOp,
    pub target_arg: String,
    pub candidate_ref: String,
    pub target_features: CandidateTargetFeatures,
}

#[derive(Clone, Debug)]
pub struct EpisodeMeta {
    pub run_id: String,
    pub repo_id: String,
    pub repo_root: PathBuf,
    pub query_kind: QueryKind,
    pub target_symbol: String,
    pub lang: Lang,
    pub authorized_scopes: Vec<String>,
    pub result_mode_all: bool,
    pub anchor_file: Option<String>,
    pub anchor_line: Option<usize>,
    pub anchor_col: Option<usize>,
    pub max_depth: usize,
    pub max_steps: usize,
    pub steps_executed: usize,
}

pub const MISSING: &str = "RG_BINARY_NOT_FOUND";
pub fn unavailable(error: impl std::fmt::Display) -> String {
    format!("{MISSING}: {error}; install ripgrep (brew install ripgrep or distro package manager)")
}

pub fn resolve_rg_bin() -> Result<PathBuf, String> {
    type Source = (&'static str, bool, fn() -> Option<PathBuf>);
    // @table:decisions object=RgBinarySource module=nn-code protocol=rg-binary-source
    const SOURCES: &[Source] = &[
        ("NN_RG_BIN", true, || std::env::var_os("NN_RG_BIN").map(PathBuf::from)),
        ("sibling", false, || std::env::current_exe().ok().map(|p| p.with_file_name("rg"))),
        ("homebrew", false, || Some("/opt/homebrew/bin/rg".into())),
        ("local", false, || Some("/usr/local/bin/rg".into())),
        ("system", false, || Some("/usr/bin/rg".into())),
        ("PATH", false, || Some("rg".into())),
    ];
    SOURCES.iter().find_map(|&(name, required, get)| {
        let path = get()?;
        if name == "PATH" { return Some(Ok(path)); }
        let executable = path.metadata().is_ok_and(|m| m.is_file() && m.mode() & 0o111 != 0);
        if executable { return Some(std::path::absolute(path).map_err(unavailable)); }
        required.then(|| Err(unavailable(format!("invalid {name}: {}", path.display()))))
    }).unwrap()
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RgMatchMode {
    LiteralSubstring,
    LiteralWord,
    Regex,
}

// @table:protocols object=RgMatchMode module=nn-code protocol=rg-match-mode
const RG_MATCH_MODES: &[((bool, bool), RgMatchMode, &str, &[&str])] = &[
    ((false, false), RgMatchMode::LiteralSubstring, "literal_substring", &["-F"]),
    ((false, true), RgMatchMode::LiteralWord, "literal_word", &["-F", "-w"]),
    ((true, false), RgMatchMode::Regex, "regex", &[]),
];

impl RgMatchMode {
    pub fn search(regex: bool, word: bool) -> Option<Self> {
        RG_MATCH_MODES.iter().find(|row| row.0 == (regex, word)).map(|row| row.1)
    }

    pub(crate) fn spec(self) -> (&'static str, &'static [&'static str]) {
        let (_, _, name, flags) = RG_MATCH_MODES.iter().find(|row| row.1 == self).unwrap();
        (name, flags)
    }
}

// @table:protocols object=RgSelectionPolicy module=nn-code protocol=rg-selection-policy
const RG_SELECTION_POLICIES: &[((bool, bool), bool, bool)] = &[
    ((false, false), true, false), // directory recursion without positive globs: rg defaults
    ((true, false), false, true),  // positive globs override ignore and include hidden entries
    ((false, true), false, true),  // explicit file targets bypass ignore and hidden filters
    ((true, true), false, true),
];


pub(crate) fn rg_trace(cmd: &Command, mode: RgMatchMode, scopes: &[String], code: Option<i32>) -> String {
    let args: Vec<_> = cmd.get_args().map(|a| a.to_string_lossy().into_owned()).collect();
    let globs: Vec<_> = args.windows(2).take_while(|w| !matches!(w[0].as_str(), "--" | "-e"))
        .filter(|w| matches!(w[0].as_str(), "-g" | "--iglob") && !w[1].starts_with('!'))
        .map(|w| w[1].clone()).collect();
    let targets = scopes;
    let cwd = cmd.get_current_dir().map(Path::to_path_buf).unwrap_or_default();
    let all_targets_are_files = !targets.is_empty() && targets.iter().all(|t|
        fs::symlink_metadata(cwd.join(t)).map(|m| m.is_file()).unwrap_or(false));
    let join = |xs: &[String]| xs.iter().map(|x| escape_json_str(x)).collect::<Vec<_>>().join(",");
    let selection = RG_SELECTION_POLICIES.iter().find(|row| row.0 == (!globs.is_empty(), all_targets_are_files)).unwrap();
    let code = code.map(|c| c.to_string()).unwrap_or_else(|| "null".to_string());
    format!(
        "{{\"backend\":\"rg\",\"mode\":{},\"args\":[{}],\"resolvedScopes\":[{}],\"languageGlobs\":[{}],\"respectsGitignore\":{},\"hiddenIncluded\":{},\"rgExitCode\":{}}}",
        escape_json_str(mode.spec().0), join(&args), join(scopes), join(&globs), selection.1, selection.2, code
    )
}

pub fn verify_confined_rel_path(repo_root: &Path, rel: &str) -> Result<PathBuf, String> {
    if rel.is_empty() || rel == "." {
        return Ok(repo_root.to_path_buf());
    }
    let clean = rel.trim_start_matches("./");
    if clean.is_empty() {
        return Ok(repo_root.to_path_buf());
    }
    let mut cur = repo_root.to_path_buf();
    for seg in clean.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            return Err(format!("SANDBOX_ESCAPE: parent traversal in {rel}"));
        }
        cur.push(seg);
        let meta = fs::symlink_metadata(&cur)
            .map_err(|e| format!("PATH_NOT_FOUND {}: {e}", cur.display()))?;
        if meta.file_type().is_symlink() {
            return Err(format!("SYMLINK_REJECTED: {rel}"));
        }
    }
    let canon = fs::canonicalize(&cur).map_err(|e| format!("CANONICALIZE_FAILED {rel}: {e}"))?;
    if !canon.starts_with(repo_root) {
        return Err(format!("SANDBOX_ESCAPE: {rel} escapes repo root"));
    }
    Ok(canon)
}

pub fn normalize_rel_path(repo_root: &Path, raw_path: &str) -> Option<String> {
    let p = Path::new(raw_path);
    let rel = if p.is_absolute() {
        p.strip_prefix(repo_root).ok()?
    } else {
        p
    };
    let mut parts = Vec::new();
    for comp in rel.components() {
        let s = comp.as_os_str().to_string_lossy();
        if s == "." || s.is_empty() {
            continue;
        }
        if s == ".." {
            return None;
        }
        parts.push(s.into_owned());
    }
    if parts.is_empty() {
        Some(".".to_string())
    } else {
        Some(parts.join("/"))
    }
}

pub fn record_file_blob(
    db: &Db,
    repo_id: &str,
    repo_root: &Path,
    rel_path: &str,
) -> Result<(String, String), String> {
    let (digest, bytes) = record_file_blob_bytes(db, repo_id, repo_root, rel_path)?;
    Ok((digest, String::from_utf8_lossy(&bytes).into_owned()))
}

fn record_file_blob_bytes(
    db: &Db,
    repo_id: &str,
    repo_root: &Path,
    rel_path: &str,
) -> Result<(String, Vec<u8>), String> {
    let abs = verify_confined_rel_path(repo_root, rel_path)?;
    let meta = fs::symlink_metadata(&abs).map_err(|e| format!("stat {rel_path}: {e}"))?;
    if !meta.is_file() {
        return Err(format!("NOT_A_FILE: {rel_path}"));
    }
    let size_bytes = meta.len() as i64;
    let mtime_ns = meta.mtime_nsec() ^ (meta.mtime().wrapping_mul(1_000_000_000));

    let bytes = fs::read(&abs).map_err(|e| format!("read {rel_path}: {e}"))?;
    // Snapshot identity must describe these bytes, including same-size/mtime edits.
    let digest = sha256_hex(&bytes);
    let lang = Lang::detect_from_path(rel_path);
    let up = db.prepare(
        "INSERT INTO file_blobs (repo_id, rel_path, language, size_bytes, mtime_ns, blake3_hex)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)
         ON CONFLICT(repo_id, rel_path) DO UPDATE SET
           language = excluded.language,
           size_bytes = excluded.size_bytes,
           mtime_ns = excluded.mtime_ns,
           blake3_hex = excluded.blake3_hex",
    )?;
    up.bind_text(1, repo_id)?
        .bind_text(2, rel_path)?
        .bind_text(3, lang.as_str())?
        .bind_i64(4, size_bytes)?
        .bind_i64(5, mtime_ns)?
        .bind_text(6, &digest)?
        .exec_done()?;

    Ok((digest, bytes))
}

// Scope the directory glob policy to this synchronous CLI invocation only.
thread_local! {
    static AUTO_LANGUAGE: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

pub fn with_auto_language<T>(enabled: bool, run: impl FnOnce() -> T) -> T {
    struct Restore(bool);
    impl Drop for Restore {
        fn drop(&mut self) { AUTO_LANGUAGE.set(self.0); }
    }
    let _restore = Restore(AUTO_LANGUAGE.replace(enabled));
    run()
}

// Enumeration and search must use one scope identity and the same glob order.
pub fn rg_scope_key(repo_root: &Path, scope: &str, lang: Lang) -> Result<String, String> {
    let target = verify_confined_rel_path(repo_root, scope)?;
    let rel = normalize_rel_path(repo_root, target.to_str().ok_or("RG_SCOPE_PATH_INVALID")?)
        .ok_or("RG_SCOPE_PATH_INVALID")?;
    Ok(format!("{}:{rel}", lang.as_str()))
}

pub(crate) fn apply_rg_scope(cmd: &mut Command, lang: Lang, skip_globs: bool) {
    cmd.arg("--no-config");
    if !skip_globs {
        cmd.args(["--max-filesize", "32M"]);
        let auto = AUTO_LANGUAGE.get() && lang != Lang::ConfigOrOther;
        if lang == Lang::ConfigOrOther {
            cmd.args(["-g", "*"]);
        }
        for suffix in lang.spec().extensions {
            cmd.arg(if auto { "--iglob" } else { "-g" }).arg(format!("*{suffix}"));
        }
        if auto {
            for name in LANG_SPEC_TABLE.iter().flat_map(|spec| spec.exact_names) {
                cmd.arg("--iglob").arg(format!("!{name}"));
            }
        }
        for g in [
            "!node_modules/**",
            "!.git/**",
            "!dist/**",
            "!target/**",
            "!__pycache__/**",
            "!artifacts/**",
            "!build/**",
            "!coverage/**",
            "!*.sqlite*",
            "!*.log",
        ] {
            cmd.arg("-g").arg(g);
        }
    }
}

pub fn observe_rg_scope(
    repo_root: &Path, scope: &str, lang: Lang,
) -> Result<BTreeMap<String, String>, String> {
    inspect_rg_scope(repo_root, scope, lang, |_, _| Ok(()))
}

fn cpp_call_splice_site(bytes: &[u8]) -> Option<(usize, usize)> {
    bytes.split_inclusive(|b| *b == b'\n')
        .enumerate()
        .find_map(|(index, line)| {
            let body = line.strip_suffix(b"\n")?;
            let end = body.iter().rposition(|b| !b.is_ascii_whitespace())?;
            if body[end] != b'\\' {
                return None;
            }
            // The public column counts characters. The boundary itself is ASCII.
            let col = String::from_utf8_lossy(&body[..end]).chars().count() + 1;
            Some((index + 1, col))
        })
}

fn cpp_call_source_gap(bytes: &[u8]) -> Option<(usize, usize, &'static str)> {
    if let Some((line, col)) = cpp_call_splice_site(bytes) {
        return Some((line, col, CPP_CALL_DISCOVERY_LINE_SPLICE));
    }
    let Ok(source) = std::str::from_utf8(bytes) else {
        return Some((1, 1, "CPP_CALL_DISCOVERY_ENCODING_UNVERIFIED"));
    };
    if let Some((offset, _)) = source.as_bytes().iter().enumerate()
        .find(|(i, b)| **b == b'\r' && source.as_bytes().get(i + 1) != Some(&b'\n'))
    {
        let prefix = &source[..offset];
        let line = prefix.bytes().filter(|b| *b == b'\n').count() + 1;
        let col = prefix.rsplit('\n').next().unwrap_or_default().chars().count() + 1;
        return Some((line, col, "CPP_SOURCE_LINE_ENDING_UNSUPPORTED"));
    }
    const BOUNDARIES: &[&str] = &["#", "%:", "??=", "\\u", "\\U", "_Pragma", "__pragma", "import ", "module "];
    source.lines().enumerate().find_map(|(index, line)| {
        let offset = BOUNDARIES.iter().filter_map(|boundary| line.find(boundary)).min()?;
        Some((index + 1, line[..offset].chars().count() + 1, "CPP_CALL_DISCOVERY_PREPROCESSING_UNVERIFIED"))
    })
}

// All callers consume normalized paths from the same no-follow enumeration.
pub fn enumerate_files(
    repo_root: &Path, scopes: &[String], language: Option<Lang>,
) -> Result<Vec<String>, String> {
    let mut files = BTreeSet::new();
    for scope in scopes {
        files.extend(scope_files(repo_root, scope, language.unwrap_or(Lang::ConfigOrOther))?);
    }
    files.into_iter().map(|file| {
        verify_confined_rel_path(repo_root, &file)?;
        Ok(file)
    }).collect()
}

pub fn discover_languages(
    repo_root: &Path, scopes: &[String],
) -> Result<(Vec<Lang>, Vec<String>), String> {
    let mut languages = Vec::new();
    let mut skipped = BTreeSet::new();
    for file in enumerate_files(repo_root, scopes, None)? {
        let lang = Lang::detect_from_path(&file);
        if lang == Lang::ConfigOrOther {
            if let Some(ext) = Path::new(&file).extension() {
                skipped.insert(ext.to_string_lossy().to_ascii_lowercase());
            }
        } else if !languages.contains(&lang) {
            languages.push(lang);
        }
    }
    Ok((languages, skipped.into_iter().collect()))
}

fn scope_files(repo_root: &Path, scope: &str, lang: Lang) -> Result<Vec<String>, String> {
    let target = verify_confined_rel_path(repo_root, scope)?;
    let mut cmd = Command::new(resolve_rg_bin()?);
    cmd.current_dir(repo_root).args(["--files", "-0"]);
    apply_rg_scope(&mut cmd, lang, target.is_file());
    let output = cmd.arg("--").arg(if scope.is_empty() { "." } else { scope }).output()
        .map_err(unavailable)?;
    if !matches!(output.status.code(), Some(0 | 1)) {
        return Err(format!("RG_SCOPE_READ_FAILED: {scope}: {}", String::from_utf8_lossy(&output.stderr)));
    }
    let mut files = Vec::new();
    for raw in output.stdout.split(|&b| b == 0).filter(|p| !p.is_empty()) {
        let raw = std::str::from_utf8(raw).map_err(|e| format!("RG_SCOPE_PATH_INVALID: {e}"))?;
        let file = normalize_rel_path(repo_root, raw).ok_or("RG_SCOPE_PATH_INVALID")?;
        files.push(file);
    }
    Ok(files)
}

fn inspect_rg_scope(
    repo_root: &Path, scope: &str, lang: Lang,
    mut inspect: impl FnMut(&str, &[u8]) -> Result<(), String>,
) -> Result<BTreeMap<String, String>, String> {
    let mut versions = BTreeMap::new();
    for file in scope_files(repo_root, scope, lang)? {
        let path = verify_confined_rel_path(repo_root, &file)?;
        let meta = fs::symlink_metadata(&path)
            .map_err(|e| format!("RG_SCOPE_READ_FAILED: {file}: {e}"))?;
        if meta.len() > MAX_SCOPE_FILE_BYTES {
            return Err(format!("RG_SCOPE_FILE_TOO_LARGE: {file} ({} bytes)", meta.len()));
        }
        let bytes = fs::read(path).map_err(|e| format!("RG_SCOPE_READ_FAILED: {file}: {e}"))?;
        inspect(&file, &bytes)?;
        versions.insert(file, sha256_hex(&bytes));
    }
    Ok(versions)
}

fn regex_escape(lit: &str) -> String {
    let mut out = String::with_capacity(lit.len() + 8);
    for c in lit.chars() {
        if matches!(c, '.' | '+' | '*' | '?' | '^' | '$' | '(' | ')' | '[' | ']' | '{' | '}' | '|' | '\\') {
            out.push('\\');
        }
        out.push(c);
    }
    out
}

type SearchSyntax = (&'static [Lang], &'static str, &'static str);
// @table:protocols object=SearchSyntax module=nn-code protocol=language-regex-templates
const SEARCH_SYNTAX: &[SearchSyntax] = &[
    (&[Lang::Rust], r"\b(fn|struct|enum|trait|type|const|static|mod|macro_rules!)\s+{s}\b", r"\b(pub\s+)?(use|mod)\b.*{s}"),
    (&[Lang::Python], r"\b(def|class)\s+{s}\b|\b{s}\s*=", r"\b(from|import)\b.*{s}"),
    (&[Lang::Ts, Lang::Js, Lang::Ets], r"\b(function|class|interface|type|enum|const|let|var)\s+{s}\b|\b{s}\s*\(", r"\b(import|export|require)\b.*{s}"),
    (&[Lang::Dart], r"\b(class|enum|mixin|extension|typedef|const|var)\s+{s}\b|\b{s}\s*\(", r"\b(import|export|part)\b.*{s}"),
    (&[Lang::Cpp], r"\b(class|struct|enum|namespace|using|typedef)\s+{s}\b|\b{s}\s*\(", r"#\s*include\b.*{s}"),
    (&[Lang::Swift], r"\b(func|struct|class|enum|protocol|typealias|let|var)\s+{s}\b", r"\bimport\b.*{s}"),
    (&[Lang::ConfigOrOther], r"\b{s}\b", r"{s}"),
];

fn search_syntax(lang: Lang) -> &'static SearchSyntax {
    SEARCH_SYNTAX.iter().find(|row| row.0.contains(&lang)).unwrap()
}

fn decl_regex_for(lang: Lang, sym: &str) -> String {
    search_syntax(lang).1.replace("{s}", &regex_escape(sym))
}

fn import_export_regex_for(lang: Lang, stem_or_sym: &str) -> String {
    search_syntax(lang).2.replace("{s}", &regex_escape(stem_or_sym))
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RgHit {
    pub rel_path: String,
    pub line: usize,
    pub col: usize,
    pub snippet: String,
}

fn truncate_snippet(raw: &str) -> String {
    let trimmed = raw.trim_end_matches(&['\r', '\n'][..]);
    if trimmed.len() <= RG_SNIPPET_MAX_BYTES {
        return trimmed.to_string();
    }
    let mut end = RG_SNIPPET_MAX_BYTES;
    while end > 0 && !trimmed.is_char_boundary(end) {
        end -= 1;
    }
    trimmed[..end].to_string()
}

fn char_column_bounded(raw_text: &str, byte_start: usize) -> usize {
    let limit = byte_start.min(raw_text.len());
    if raw_text.is_ascii() || limit > RG_SNIPPET_MAX_BYTES * 4 {
        return limit + 1;
    }
    raw_text
        .get(..limit)
        .map(|s| s.chars().count() + 1)
        .unwrap_or(limit + 1)
}

fn drain_stderr_summary(mut err: impl Read) -> io::Result<String> {
    let mut summary = Vec::new();
    err.by_ref().take(4096).read_to_end(&mut summary)?;
    io::copy(&mut err, &mut io::sink())?;
    Ok(String::from_utf8_lossy(&summary).trim().to_owned())
}

fn run_rg_stream_cmd(
    repo_root: &Path,
    cmd: &mut Command,
    source_file: Option<&str>,
    max_hits: usize,
    byte_limit: u64,
    snippet_budget: usize,
    timeout: Duration,
) -> Result<(Vec<RgHit>, bool, i32, bool), String> {
    let deadline = Instant::now() + timeout;
    let mut child = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(unavailable)?;
    let out = child.stdout.take().ok_or_else(|| unavailable("missing rg stdout pipe"))?;
    let err = child.stderr.take().ok_or_else(|| unavailable("missing rg stderr pipe"))?;

    let mut hits = Vec::new();
    let mut total_snippet_bytes = 0usize;
    let (stream_res, exit_code, timed_out) = thread::scope(|scope| {
        let stderr_handle = scope.spawn(move || drain_stderr_summary(err));
        let reader_handle = scope.spawn(|| -> Result<bool, String> {
            let mut reader = BufReader::new(out).take(byte_limit);
            let mut record = Vec::new();
            loop {
                record.clear();
                let n = reader.read_until(b'\n', &mut record).map_err(unavailable)?;
                if n == 0 {
                    return Ok(false);
                }
                if reader.limit() == 0 && !record.ends_with(b"\n") {
                    return Ok(true);
                }
                let line = String::from_utf8_lossy(&record);
                if parse_rg_hit_line(
                    repo_root,
                    &line,
                    source_file,
                    &mut hits,
                    &mut total_snippet_bytes,
                    max_hits,
                    snippet_budget,
                    if max_hits == usize::MAX {
                        usize::MAX
                    } else {
                        RG_MAX_SUBMATCHES_PER_LINE
                    },
                )? {
                    return Ok(true);
                }
                if reader.limit() == 0 {
                    return Ok(true);
                }
            }
        });

        let mut reader_opt = Some(reader_handle);
        let mut stream_done: Option<Result<bool, String>> = None;
        let mut status_opt = None;
        let mut hit_timeout = false;
        loop {
            if reader_opt.as_ref().is_some_and(|h| h.is_finished()) {
                let res = reader_opt
                    .take()
                    .unwrap()
                    .join()
                    .unwrap_or_else(|_| Err("RG_READER_PANICKED".to_string()));
                let should_kill = !matches!(res, Ok(false));
                stream_done = Some(res);
                if should_kill {
                    let _ = child.kill();
                    status_opt = child.wait().ok();
                    break;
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
                    Err(e) => {
                        let _ = child.kill();
                        let _ = child.wait();
                        stream_done = Some(Err(unavailable(e)));
                        break;
                    }
                }
            } else if reader_opt.is_none() {
                break;
            }
            if Instant::now() >= deadline {
                hit_timeout = true;
                let _ = child.kill();
                status_opt = child.wait().ok();
                break;
            }
            thread::sleep(Duration::from_millis(10));
        }
        if let Some(h) = reader_opt {
            let res = h
                .join()
                .unwrap_or_else(|_| Err("RG_READER_PANICKED".to_string()));
            if stream_done.is_none() {
                stream_done = Some(res);
            }
        }
        let _ = stderr_handle.join();
        let code = status_opt.and_then(|s| s.code()).unwrap_or(0);
        (stream_done.unwrap_or(Ok(false)), code, hit_timeout)
    });

    if timed_out {
        return Ok((hits, true, 0, true));
    }
    let truncated = stream_res?;
    let effective_exit = if truncated { 0 } else { exit_code };
    Ok((hits, truncated, effective_exit, false))
}

pub fn run_rg_json(
    repo_root: &Path,
    scope: &str,
    lang: Lang,
    mode: RgMatchMode,
    pattern: &str,
) -> Result<(Vec<RgHit>, bool, i32, Command), String> {
    let target = verify_confined_rel_path(repo_root, scope)?;
    let target_is_file = fs::symlink_metadata(&target).map(|m| m.is_file()).unwrap_or(false);

    let mut cmd = Command::new(resolve_rg_bin()?);
    cmd.current_dir(repo_root)
        .arg("--json")
        .arg("--line-number")
        .arg("--column")
        .arg("--no-messages");

    apply_rg_scope(&mut cmd, lang, target_is_file);

    cmd.args(mode.spec().1).arg("--").arg(pattern);
    cmd.arg(if scope.is_empty() { "." } else { scope });

    let (hits, truncated, exit_code, timed_out) = run_rg_stream_cmd(
        repo_root,
        &mut cmd,
        None,
        RG_HIT_CAP,
        RG_STREAM_BYTE_LIMIT,
        RG_TOTAL_SNIPPET_BYTES,
        RG_STREAM_TIMEOUT,
    )?;
    Ok((hits, truncated || timed_out, exit_code, cmd))
}

fn run_rg_json_complete(
    repo_root: &Path,
    scope: &str,
    lang: Lang,
    mode: RgMatchMode,
    pattern: &str,
) -> Result<(Vec<RgHit>, i32, Command), String> {
    let target = verify_confined_rel_path(repo_root, scope)?;
    let target_is_file = fs::symlink_metadata(&target).map(|m| m.is_file()).unwrap_or(false);

    let mut cmd = Command::new(resolve_rg_bin()?);
    cmd.current_dir(repo_root)
        .arg("--json")
        .arg("--line-number")
        .arg("--column")
        .arg("--no-messages");

    apply_rg_scope(&mut cmd, lang, target_is_file);

    cmd.args(mode.spec().1).arg("--").arg(pattern);
    cmd.arg(if scope.is_empty() { "." } else { scope });

    let (hits, truncated, exit_code, timed_out) = run_rg_stream_cmd(
        repo_root,
        &mut cmd,
        None,
        usize::MAX,
        RG_COMPLETE_BYTE_LIMIT,
        RG_COMPLETE_SNIPPET_BYTES,
        RG_COMPLETE_TIMEOUT,
    )?;
    if timed_out {
        return Err("RG_TIMEOUT: rg exceeded 15s limit".to_string());
    }
    if truncated {
        return Err("RG_OUTPUT_LIMIT: rg output exceeded memory guard".to_string());
    }
    Ok((hits, exit_code, cmd))
}

const LOOSE_MIN_RELEVANCE: f64 = 0.5;

pub fn normalize_loose_query(raw: &str) -> String {
    let mut s = raw.trim();
    for kw in [
        "pub(crate)", "pub(super)", "pub", "export", "default", "async",
        "struct", "enum", "trait", "impl", "class", "interface", "type",
        "const", "let", "var", "fn", "def", "func", "fun", "function",
    ] {
        if let Some(rest) = s.strip_prefix(kw) {
            if rest.starts_with(char::is_whitespace) {
                s = rest.trim_start();
            }
        }
    }
    s = s.trim_end_matches(';').trim_end_matches("()").trim_end_matches("::").trim();
    if let Some((_, tail)) = s.rsplit_once("::") {
        if !tail.trim().is_empty() {
            s = tail.trim();
        }
    }
    s.to_string()
}

pub fn extract_loose_tokens(query: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut cur = String::new();
    let mut prev_lower_or_digit = false;
    for ch in query.chars() {
        if ch.is_alphanumeric() {
            let is_upper = ch.is_uppercase();
            if is_upper && prev_lower_or_digit && !cur.is_empty() {
                let lower = cur.to_lowercase();
                if lower.len() >= 2 && !tokens.contains(&lower) {
                    tokens.push(lower);
                }
                cur.clear();
            }
            cur.push(ch);
            prev_lower_or_digit = ch.is_lowercase() || ch.is_ascii_digit();
        } else {
            if !cur.is_empty() {
                let lower = cur.to_lowercase();
                if lower.len() >= 2 && !tokens.contains(&lower) {
                    tokens.push(lower);
                }
                cur.clear();
            }
            prev_lower_or_digit = false;
        }
    }
    if !cur.is_empty() {
        let lower = cur.to_lowercase();
        if lower.len() >= 2 && !tokens.contains(&lower) {
            tokens.push(lower);
        }
    }
    tokens
}

pub fn run_rg_loose(
    repo_root: &Path,
    scope: &str,
    lang: Lang,
    raw_query: &str,
    limit: usize,
) -> Result<Vec<(RgHit, f64)>, String> {
    let norm = normalize_loose_query(raw_query);
    if norm.is_empty() {
        return Ok(Vec::new());
    }
    let target = verify_confined_rel_path(repo_root, scope)?;
    let target_is_file = fs::symlink_metadata(&target).map(|m| m.is_file()).unwrap_or(false);

    if norm != raw_query.trim() && !norm.contains(char::is_whitespace) {
        let (hits, _, _, _) = run_rg_json(repo_root, scope, lang, RgMatchMode::LiteralWord, &norm)?;
        if !hits.is_empty() {
            return Ok(hits.into_iter().take(limit).map(|h| (h, 0.95)).collect());
        }
    }

    let tokens = extract_loose_tokens(&norm);
    let Some(anchor) = tokens.iter().max_by_key(|t| t.len()) else {
        return Ok(Vec::new());
    };
    let mut cmd = Command::new(resolve_rg_bin()?);
    cmd.current_dir(repo_root)
        .args(["--json", "--line-number", "--column", "--no-messages", "-i", "-F", "-m", "10"]);
    apply_rg_scope(&mut cmd, lang, target_is_file);
    cmd.arg("--").arg(anchor).arg(if scope.is_empty() { "." } else { scope });

    let (raw_hits, _truncated, exit_code, timed_out) = match run_rg_stream_cmd(
        repo_root,
        &mut cmd,
        None,
        RG_LOOSE_HIT_CAP,
        RG_LOOSE_BYTE_LIMIT,
        RG_TOTAL_SNIPPET_BYTES / 2,
        RG_LOOSE_TIMEOUT,
    ) {
        Ok(res) => res,
        Err(_) => return Ok(Vec::new()),
    };
    if timed_out || !matches!(exit_code, 0 | 1) {
        return Ok(Vec::new());
    }
    let mut scored: Vec<(RgHit, f64)> = Vec::new();
    let mut seen = BTreeSet::new();
    for hit in raw_hits {
        let hay = format!("{} {}", hit.snippet, hit.rel_path).to_lowercase();
        let matched = tokens.iter().filter(|t| hay.contains(t.as_str())).count();
        let rel = (matched as f64) / (tokens.len() as f64);
        if rel < LOOSE_MIN_RELEVANCE {
            continue;
        }
        if seen.insert((hit.rel_path.clone(), hit.line, hit.col)) {
            scored.push((hit, (rel * 1000.0).round() / 1000.0));
        }
    }
    scored.sort_by(|a, b| b.1.total_cmp(&a.1).then_with(|| a.0.rel_path.cmp(&b.0.rel_path)).then_with(|| a.0.line.cmp(&b.0.line)));
    scored.truncate(limit);
    Ok(scored)
}

fn parse_rg_hit_line(
    repo_root: &Path,
    raw_line: &str,
    source_file: Option<&str>,
    hits: &mut Vec<RgHit>,
    total_snippet_bytes: &mut usize,
    max_hits: usize,
    snippet_budget: usize,
    max_submatches_per_line: usize,
) -> Result<bool, String> {
    let Ok(val) = parse_json(raw_line) else { return Ok(false) };
    if val.field_str("type") != Some("match") {
        return Ok(false);
    }
    let Some(data) = val.field("data") else { return Ok(false) };
    let Some(raw_path) = data.field("path").and_then(|p| p.field_str("text")) else {
        return Ok(false);
    };
    let Some(rel_path) = source_file.map(str::to_string).or_else(|| normalize_rel_path(repo_root, raw_path)) else {
        return Ok(false);
    };
    // Only live search supplies untrusted paths. A snapshot already has
    // a confined name and immutable bytes, even after a rename on disk.
    if source_file.is_none() {
        verify_confined_rel_path(repo_root, &rel_path)?;
    }
    let line_num = data.field_i64("line_number").unwrap_or(1).max(1) as usize;
    let raw_text = data
        .field("lines")
        .and_then(|l| l.field_str("text"))
        .unwrap_or("")
        .trim_end_matches(&['\r', '\n'][..]);
    let snippet = truncate_snippet(raw_text);
    let snippet_len = snippet.len();

    if let Some(subs) = data.field("submatches").and_then(JsonVal::as_arr) {
        if subs.is_empty() {
            if hits.len() >= max_hits || *total_snippet_bytes + snippet_len > snippet_budget {
                return Ok(true);
            }
            *total_snippet_bytes += snippet_len;
            hits.push(RgHit {
                rel_path,
                line: line_num,
                col: 1,
                snippet,
            });
        } else {
            let line_truncated = subs.len() > max_submatches_per_line;
            for sub in subs.iter().take(max_submatches_per_line) {
                if hits.len() >= max_hits || *total_snippet_bytes + snippet_len > snippet_budget {
                    return Ok(true);
                }
                let byte_start = sub.field_i64("start").unwrap_or(0).max(0) as usize;
                let char_col = char_column_bounded(raw_text, byte_start);
                *total_snippet_bytes += snippet_len;
                hits.push(RgHit {
                    rel_path: rel_path.clone(),
                    line: line_num,
                    col: char_col,
                    snippet: snippet.clone(),
                });
            }
            if line_truncated {
                return Ok(true);
            }
        }
    }
    Ok(false)
}

fn parse_rg_hits_with_limits(
    repo_root: &Path,
    stdout: &[u8],
    source_file: Option<&str>,
    max_hits: usize,
    snippet_budget: usize,
    max_submatches_per_line: usize,
) -> Result<Vec<RgHit>, String> {
    let stdout = String::from_utf8_lossy(stdout);
    let mut hits = Vec::new();
    let mut total_snippet_bytes = 0usize;

    for raw_line in stdout.lines() {
        if parse_rg_hit_line(
            repo_root,
            raw_line,
            source_file,
            &mut hits,
            &mut total_snippet_bytes,
            max_hits,
            snippet_budget,
            max_submatches_per_line,
        )? {
            break;
        }
    }

    Ok(hits)
}

fn parse_rg_hits(repo_root: &Path, stdout: &[u8], source_file: Option<&str>) -> Result<Vec<RgHit>, String> {
    parse_rg_hits_with_limits(
        repo_root,
        stdout,
        source_file,
        RG_HIT_CAP,
        RG_TOTAL_SNIPPET_BYTES,
        RG_MAX_SUBMATCHES_PER_LINE,
    )
}

#[test]
fn loose_query_normalization_and_tokens() {
    assert_eq!(normalize_loose_query("struct V3Transport13ResponsesHttpRequest"), "V3Transport13ResponsesHttpRequest");
    assert_eq!(normalize_loose_query("V3TargetInterpreter::"), "V3TargetInterpreter");
    assert_eq!(normalize_loose_query("crate::foo::Bar::"), "Bar");
    let toks = extract_loose_tokens("resolve_cooldown_revival");
    assert_eq!(toks, vec!["resolve", "cooldown", "revival"]);
    let camel = extract_loose_tokens("V3TargetInterpreter");
    assert_eq!(camel, vec!["v3", "target", "interpreter"]);
}

#[test]
fn rg_hits_truncate_long_line_snippet_and_bound_memory() {
    let long_text = format!("receiver{}", "a".repeat(256 * 1024));
    let subs: Vec<String> = (0..200).map(|i| format!("{{\"start\":{i},\"end\":{}}}", i + 1)).collect();
    let line = format!(
        "{{\"type\":\"match\",\"data\":{{\"path\":{{\"text\":\"huge.jsonl\"}},\"lines\":{{\"text\":{}}},\"line_number\":1,\"submatches\":[{}]}}}}",
        escape_json_str(&long_text),
        subs.join(",")
    );
    let hits = parse_rg_hits(Path::new("/tmp"), line.as_bytes(), Some("huge.jsonl")).unwrap();
    assert!(!hits.is_empty());
    assert!(hits.len() <= 64, "too many hits from one line: {}", hits.len());
    let mut total = 0usize;
    for h in &hits {
        assert!(h.snippet.len() <= 4096, "snippet too large: {}", h.snippet.len());
        total += h.snippet.len();
    }
    assert!(total <= 4 * 1024 * 1024, "total snippet bytes too large: {total}");
}

#[test]
fn snapshot_hit_survives_missing_live_path() {
    // The source was removed after the caller read its bytes.
    let err = verify_rg_snapshot(Path::new("/"), "dev/null/removed.ts",
        b"seed();\n", RgMatchMode::LiteralWord, "seed", &[]).unwrap_err();
    assert!(err.starts_with("RG_SOURCE_VERSION_MISMATCH:"), "{err}");
}

// Search the exact bytes used for the version, not another disk observation.
// Drain stdout while feeding stdin so large files cannot deadlock the pipes.
fn verify_rg_snapshot(
    repo_root: &Path,
    file: &str,
    bytes: &[u8],
    mode: RgMatchMode,
    pattern: &str,
    expected: &[&RgHit],
) -> Result<(), String> {
    let mut cmd = Command::new(resolve_rg_bin()?);
    cmd.current_dir(repo_root).args(["--no-config", "--json", "--line-number", "--column", "--no-messages"]);
    cmd.args(mode.spec().1).arg("--").arg(pattern);
    let mut child = cmd.arg("-").stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped())
        .spawn().map_err(unavailable)?;
    let mut stdin = child.stdin.take().ok_or("RG_SNAPSHOT_STDIN_MISSING")?;
    let (output, write_result) = std::thread::scope(|scope| {
        let writer = scope.spawn(move || stdin.write_all(bytes));
        let output = child.wait_with_output();
        (output, writer.join())
    });
    let output = output.map_err(|e| format!("RG_SNAPSHOT_SEARCH_FAILED: {file}: {e}"))?;
    write_result.map_err(|_| "RG_SNAPSHOT_WRITER_PANICKED".to_string())?
        .map_err(|e| format!("RG_SNAPSHOT_WRITE_FAILED: {file}: {e}"))?;
    if !matches!(output.status.code(), Some(0 | 1)) {
        return Err(format!("RG_SNAPSHOT_SEARCH_FAILED: {file}: {}", String::from_utf8_lossy(&output.stderr)));
    }
    let actual = parse_rg_hits_with_limits(
        repo_root,
        &output.stdout,
        Some(file),
        usize::MAX,
        RG_COMPLETE_SNIPPET_BYTES,
        usize::MAX,
    )?;
    if actual.iter().collect::<Vec<_>>() != expected {
        return Err(format!("RG_SOURCE_VERSION_MISMATCH: {file}: discovery and recorded bytes have different complete hit sets"));
    }
    Ok(())
}

fn run_rg_config(repo_root: &Path, scope: &str) -> Result<(Vec<String>, i32), String> {
    let _ = verify_confined_rel_path(repo_root, scope)?;
    let mut cmd = Command::new(resolve_rg_bin()?);
    cmd.current_dir(repo_root).arg("--files").arg("--no-messages");
    for g in [
        "!node_modules/**",
        "!.git/**",
        "!dist/**",
        "!target/**",
        "Cargo.toml",
        "**/Cargo.toml",
        "tsconfig.json",
        "**/tsconfig.json",
        "jsconfig.json",
        "**/jsconfig.json",
        "package.json",
        "**/package.json",
        "pyproject.toml",
        "**/pyproject.toml",
        "CMakeLists.txt",
        "**/CMakeLists.txt",
        "Package.swift",
        "**/Package.swift",
    ] {
        cmd.arg("-g").arg(g);
    }
    let scope_dir = if scope.is_empty() || scope == "." {
        "."
    } else {
        let p = repo_root.join(scope);
        if p.is_file() {
            Path::new(scope)
                .parent()
                .and_then(|d| d.to_str())
                .filter(|s| !s.is_empty())
                .unwrap_or(".")
        } else {
            scope
        }
    };
    cmd.arg(scope_dir);
    let output = cmd.output().map_err(unavailable)?;
    let code = output.status.code().unwrap_or(2);
    let stdout = String::from_utf8_lossy(&output.stdout);
    let mut files = BTreeSet::new();
    for line in stdout.lines() {
        if let Some(rel) = normalize_rel_path(repo_root, line.trim()) {
            if verify_confined_rel_path(repo_root, &rel).is_ok() {
                files.insert(rel);
            }
        }
    }
    for root_cfg in ["Cargo.toml", "tsconfig.json", "jsconfig.json", "package.json", "pyproject.toml"] {
        if verify_confined_rel_path(repo_root, root_cfg).is_ok() {
            files.insert(root_cfg.to_string());
        }
    }
    Ok((files.into_iter().collect(), code))
}

pub fn execute_atomic_operator(
    db: &Db,
    ep: &EpisodeMeta,
    step_idx: usize,
    op: AtomicOp,
    target_arg: &str,
    now_ms: i64,
) -> Result<String, String> {
    let receipt_id = format!("{}:step-{}:{}", ep.run_id, step_idx, op.as_str());
    let parsed_arg = parse_json(target_arg).unwrap_or(JsonVal::Null);

    match op {
        AtomicOp::RgExact | AtomicOp::RgDeclPattern | AtomicOp::RgImportExport | AtomicOp::RgCallsite => {
            let scope = parsed_arg.field_str("scope").unwrap_or(".");
            let sym = parsed_arg.field_str("symbol").unwrap_or(ep.target_symbol.as_str());
            let hop = parsed_arg.field_i64("hop").unwrap_or(0).max(0);
            let (mode, pattern) = match op {
                AtomicOp::RgExact => (RgMatchMode::LiteralWord, sym.to_string()),
                AtomicOp::RgDeclPattern => (RgMatchMode::Regex, decl_regex_for(ep.lang, sym)),
                AtomicOp::RgImportExport => (RgMatchMode::Regex, import_export_regex_for(ep.lang, sym)),
                AtomicOp::RgCallsite => (RgMatchMode::Regex, format!(r"\b{}\s*(\(|::<|!\()", regex_escape(sym))),
                _ => unreachable!(),
            };

            let scope_key = rg_scope_key(&ep.repo_root, scope, ep.lang)?;
            let file_versions = observe_rg_scope(&ep.repo_root, scope, ep.lang)?;
            let (mut hits, exit_code, cmd) =
                run_rg_json_complete(&ep.repo_root, scope, ep.lang, mode, &pattern)?;

            let mut checked = BTreeSet::new();
            for h in &hits {
                if checked.insert(h.rel_path.clone()) {
                    let (digest, bytes) = record_file_blob_bytes(db, &ep.repo_id, &ep.repo_root, &h.rel_path)?;
                    if file_versions.get(&h.rel_path) != Some(&digest) {
                        return Err(format!("RG_SOURCE_VERSION_MISMATCH: {}", h.rel_path));
                    }
                    let expected: Vec<_> = hits.iter().filter(|hit| hit.rel_path == h.rel_path).collect();
                    verify_rg_snapshot(&ep.repo_root, &h.rel_path, &bytes, mode, &pattern, &expected)?;
                }
            }
            // Even equal inventories can bracket a transient edit. Prove absence
            // from the bytes we version. All four patterns require the literal
            // symbol. Let rg handle word boundaries, regexes and encoded input.
            let cpp_calls = ep.lang == Lang::Cpp && ep.query_kind == QueryKind::Calls;
            let mut cpp_source_gaps = BTreeMap::new();
            let after = inspect_rg_scope(&ep.repo_root, scope, ep.lang, |file, bytes| {
                // C++ removes physical line splices before recognizing identifiers.
                // Record the coverage boundary even when rg found no candidate.
                if cpp_calls {
                    if let Some(site) = cpp_call_source_gap(bytes) {
                        cpp_source_gaps.insert(file.to_owned(), site);
                    }
                }
                if checked.contains(file)
                    || std::str::from_utf8(bytes).is_ok_and(|text| !text.contains(sym)) {
                    return Ok(());
                }
                verify_rg_snapshot(&ep.repo_root, file, bytes, mode, &pattern, &[])
            }).map_err(|e| format!("RG_SOURCE_VERSION_MISMATCH: {scope}: {e}"))?;
            if after != file_versions {
                return Err(format!("RG_SOURCE_VERSION_MISMATCH: {scope}: scope inventory or bytes changed during search"));
            }
            let total_hits = hits.len();
            let truncated = total_hits > RG_HIT_CAP;
            hits.truncate(RG_HIT_CAP);

            let hits_json: Vec<String> = hits
                .iter()
                .map(|h| {
                    format!(
                        "{{\"file\":{},\"line\":{},\"col\":{},\"snippet\":{}}}",
                        escape_json_str(&h.rel_path),
                        h.line,
                        h.col,
                        escape_json_str(&h.snippet)
                    )
                })
                .collect();
            let outside_single_unit = cpp_calls && (ep.authorized_scopes.len() != 1 || ep.repo_root.join(scope).is_dir()
                || ep.anchor_file.as_deref().is_some_and(|anchor| anchor != scope));
            let scope_gap = (1, 1, "CPP_CALL_SCOPE_OUTSIDE_SINGLE_UNIT");
            let cpp_gaps = cpp_source_gaps.iter().map(|(file, gap)| (file.as_str(), gap))
                .chain(outside_single_unit.then_some((scope, &scope_gap)));
            let scope_gaps = cpp_calls.then(|| format!(",\"scopeGaps\":[{}]",
                cpp_gaps.clone().map(|(file, (line, col, code))| format!(
                    "{{\"file\":{},\"line\":{line},\"col\":{col},\"version\":{},\"code\":{}}}",
                    escape_json_str(file), file_versions.get(file).map(|version| escape_json_str(version))
                        .unwrap_or_else(|| "null".to_owned()),
                    escape_json_str(code)
                )).collect::<Vec<_>>().join(",")
            )).unwrap_or_default();
            let scope_gaps = format!("{scope_gaps},\"executionTrace\":{}", rg_trace(&cmd, mode, &[scope.into()], Some(exit_code)));
            let payload = format!(
                "{{\"pattern\":{},\"scope\":{},\"coverageVersion\":1,\"scopeKey\":{},\"hitCount\":{},\"truncated\":{},\"hits\":[{}],\"fileVersions\":[{}]{scope_gaps}}}",
                escape_json_str(&pattern),
                escape_json_str(scope),
                escape_json_str(&scope_key),
                hits.len(),
                truncated,
                hits_json.join(","),
                file_versions.iter().map(|(file, version)| format!(
                    "{{\"file\":{},\"version\":{}}}", escape_json_str(file), escape_json_str(version)
                )).collect::<Vec<_>>().join(",")
            );
            let hit_files: BTreeSet<&str> = hits.iter().map(|h| h.rel_path.as_str()).collect();
            let payload = cap_rg_receipt_payload(
                payload,
                &pattern,
                scope,
                &scope_key,
                hits.len(),
                total_hits,
                &file_versions,
                &hit_files,
                &scope_gaps,
            );

            db.with_tx(|| {
                let ins_r = db.prepare(
                    "INSERT INTO receipts (receipt_id, run_id, step_idx, op, target_arg, file_blake3, truncated, exit_code, raw_payload, created_at_ms)
                     VALUES (?1, ?2, ?3, ?4, ?5, NULL, ?6, ?7, ?8, ?9)",
                )?;
                ins_r
                    .bind_text(1, &receipt_id)?
                    .bind_text(2, &ep.run_id)?
                    .bind_i64(3, step_idx as i64)?
                    .bind_text(4, op.as_str())?
                    .bind_text(5, target_arg)?
                    .bind_i64(6, if truncated { 1 } else { 0 })?
                    .bind_i64(7, exit_code as i64)?
                    .bind_text(8, &payload)?
                    .bind_i64(9, now_ms)?
                    .exec_done()?;

                let clr = db.prepare(
                    "DELETE FROM site_facts WHERE run_id = ?1 AND fact_state = 'pending_dep_hop'
                     AND (rel_path = ?2 OR (rel_path = '*' AND linked_symbol = ?3))",
                )?;
                clr.bind_text(1, &ep.run_id)?
                    .bind_text(2, scope)?
                    .bind_text(3, sym)?
                    .exec_done()?;

                for (file, (line, col, code)) in cpp_gaps {
                    let site_key = format!("{file}:{line}:{col}:{code}");
                    let stmt = db.prepare(
                        "INSERT INTO site_facts (run_id, site_key, rel_path, line, col, fact_state, entity_kind, gap_code, hop_depth, receipt_id)
                         VALUES (?1, ?2, ?3, ?4, ?5, 'blocking_gap', 'cpp_call_discovery', ?6, ?7, ?8)
                         ON CONFLICT(run_id, site_key) DO NOTHING",
                    )?;
                    stmt.bind_text(1, &ep.run_id)?
                        .bind_text(2, &site_key)?
                        .bind_text(3, file)?
                        .bind_i64(4, *line as i64)?
                        .bind_i64(5, *col as i64)?
                        .bind_text(6, code)?
                        .bind_i64(7, hop)?
                        .bind_text(8, &receipt_id)?
                        .exec_done()?;
                }
                for h in &hits {
                    if cpp_source_gaps.contains_key(&h.rel_path) {
                        continue;
                    }
                    let site_key = format!("{}:{}:{}:hit", h.rel_path, h.line, h.col);
                    let stmt = db.prepare(
                        "INSERT INTO site_facts (run_id, site_key, rel_path, line, col, fact_state, linked_symbol, snippet, hop_depth, receipt_id)
                         VALUES (?1, ?2, ?3, ?4, ?5, 'rg_unverified', ?6, ?7, ?8, ?9)
                         ON CONFLICT(run_id, site_key) DO NOTHING",
                    )?;
                    stmt.bind_text(1, &ep.run_id)?
                        .bind_text(2, &site_key)?
                        .bind_text(3, &h.rel_path)?
                        .bind_i64(4, h.line as i64)?
                        .bind_i64(5, h.col as i64)?
                        .bind_text(6, sym)?
                        .bind_text(7, &h.snippet)?
                        .bind_i64(8, hop)?
                        .bind_text(9, &receipt_id)?
                        .exec_done()?;
                }
                Ok(())
            })?;
            Ok(receipt_id)
        }

        AtomicOp::RgConfig => {
            let scope = parsed_arg.field_str("scope").unwrap_or(".");
            let (cfg_files, exit_code) = run_rg_config(&ep.repo_root, scope)?;
            let mut hashed = Vec::new();
            for cf in &cfg_files {
                if let Ok((dig, _)) = record_file_blob(db, &ep.repo_id, &ep.repo_root, cf) {
                    hashed.push(format!(
                        "{{\"file\":{},\"blake3\":{}}}",
                        escape_json_str(cf),
                        escape_json_str(&dig)
                    ));
                }
            }
            let payload = cap_generic_receipt_payload(
                "RG_CONFIG",
                format!(
                    "{{\"scope\":{},\"configs\":[{}]}}",
                    escape_json_str(scope),
                    hashed.join(",")
                ),
                cfg_files.len(),
            );
            let ins_r = db.prepare(
                "INSERT INTO receipts (receipt_id, run_id, step_idx, op, target_arg, file_blake3, truncated, exit_code, raw_payload, created_at_ms)
                 VALUES (?1, ?2, ?3, 'RG_CONFIG', ?4, NULL, 0, ?5, ?6, ?7)",
            )?;
            ins_r
                .bind_text(1, &receipt_id)?
                .bind_text(2, &ep.run_id)?
                .bind_i64(3, step_idx as i64)?
                .bind_text(4, target_arg)?
                .bind_i64(5, exit_code as i64)?
                .bind_text(6, &payload)?
                .bind_i64(7, now_ms)?
                .exec_done()?;
            Ok(receipt_id)
        }

        AtomicOp::ReadSlice => {
            let rel_path = parsed_arg.field_str("file").ok_or("READ_SLICE missing file")?;
            let center_line = parsed_arg.field_i64("line").unwrap_or(1).max(1) as usize;
            let (digest, text) = record_file_blob(db, &ep.repo_id, &ep.repo_root, rel_path)?;
            let all_lines: Vec<&str> = text.lines().collect();
            let start_l = center_line.saturating_sub(25).max(1);
            let end_l = (center_line + 25).min(all_lines.len().max(1));
            let window_text = if all_lines.is_empty() {
                String::new()
            } else {
                all_lines[start_l - 1..end_l].join("\n")
            };

            let has_macro_cfg = window_text.contains("#[cfg") || window_text.contains("macro_rules!");
            let has_shadow = window_text.contains(&format!("let {}", ep.target_symbol))
                || window_text.contains(&format!("const {}", ep.target_symbol))
                || window_text.contains(&format!("({}:", ep.target_symbol));
            let has_star = window_text.contains("export *")
                || window_text.contains("use *")
                || window_text.contains("::*");
            let meta_json = format!(
                "{{\"macroCfg\":{},\"shadow\":{},\"star\":{},\"arityOk\":true}}",
                has_macro_cfg, has_shadow, has_star
            );
            let payload = cap_generic_receipt_payload(
                "READ_SLICE",
                format!(
                    "{{\"file\":{},\"startLine\":{start_l},\"endLine\":{end_l},\"meta\":{meta_json},\"excerpt\":{}}}",
                    escape_json_str(rel_path),
                    escape_json_str(&window_text)
                ),
                1,
            );

            db.with_tx(|| {
                let ins_r = db.prepare(
                    "INSERT INTO receipts (receipt_id, run_id, step_idx, op, target_arg, file_blake3, truncated, exit_code, raw_payload, created_at_ms)
                     VALUES (?1, ?2, ?3, 'READ_SLICE', ?4, ?5, 0, 0, ?6, ?7)",
                )?;
                ins_r
                    .bind_text(1, &receipt_id)?
                    .bind_text(2, &ep.run_id)?
                    .bind_i64(3, step_idx as i64)?
                    .bind_text(4, target_arg)?
                    .bind_text(5, &digest)?
                    .bind_text(6, &payload)?
                    .bind_i64(7, now_ms)?
                    .exec_done()?;

                let up = db.prepare(
                    "UPDATE site_facts
                     SET fact_state = 'slice_observed', slice_meta_json = ?1
                     WHERE run_id = ?2 AND rel_path = ?3 AND line BETWEEN ?4 AND ?5 AND fact_state = 'rg_unverified'",
                )?;
                up.bind_text(1, &meta_json)?
                    .bind_text(2, &ep.run_id)?
                    .bind_text(3, rel_path)?
                    .bind_i64(4, start_l as i64)?
                    .bind_i64(5, end_l as i64)?
                    .exec_done()?;
                Ok(())
            })?;
            Ok(receipt_id)
        }

        AtomicOp::VerifyDeclAt | AtomicOp::VerifyRefAt | AtomicOp::VerifyCallAt => {
            let rel_path = parsed_arg.field_str("file").ok_or("VERIFY_* missing file")?;
            let line = parsed_arg.field_i64("line").unwrap_or(1).max(1) as usize;
            let col = parsed_arg.field_i64("col").unwrap_or(1).max(1) as usize;
            let hop = parsed_arg.field_i64("hop").unwrap_or(0).max(0) as usize;

            let active_sym = {
                let st = db.prepare(
                    "SELECT COALESCE(linked_symbol, ?1) FROM site_facts WHERE run_id = ?2 AND rel_path = ?3 AND line = ?4 AND col = ?5 LIMIT 1",
                )?;
                st.bind_text(1, &ep.target_symbol)?
                    .bind_text(2, &ep.run_id)?
                    .bind_text(3, rel_path)?
                    .bind_i64(4, line as i64)?
                    .bind_i64(5, col as i64)?;
                if st.step()? == SQLITE_ROW {
                    let s = st.col_text(0);
                    if s.is_empty() { ep.target_symbol.clone() } else { s }
                } else {
                    ep.target_symbol.clone()
                }
            };

            let mut targets = vec![(rel_path.to_owned(), line, col)];
            if parsed_arg.field_bool("sameHop") == Some(true) {
                let peers = db.prepare("SELECT rel_path, line, col FROM site_facts
                    WHERE run_id=?1 AND rel_path!=?2 AND linked_symbol=?3 AND hop_depth=?4
                    AND fact_state IN ('rg_unverified','slice_observed') ORDER BY rel_path,line,col")?;
                peers.bind_text(1, &ep.run_id)?.bind_text(2, rel_path)?
                    .bind_text(3, &active_sym)?.bind_i64(4, hop as i64)?;
                while peers.step()? == SQLITE_ROW {
                    let path = peers.col_text(0);
                    if targets.last().unwrap().0 != path {
                        targets.push((path, peers.col_i64(1) as usize, peers.col_i64(2) as usize));
                    }
                }
            }
            let mut groups = Vec::new();
            let mut site_payloads = Vec::new();
            for (path, line, col) in targets {
            let rel_path = path.as_str();
            let (digest, text) = record_file_blob(db, &ep.repo_id, &ep.repo_root, rel_path)?;
            let file_lang = {
                let dl = Lang::detect_from_path(rel_path);
                if dl == Lang::ConfigOrOther { ep.lang } else { dl }
            };
            if ep.query_kind == QueryKind::Calls && ep.lang.cpp_call_conflicts(file_lang) {
                return Err(format!("CALL_FILE_LANGUAGE_CONFLICT: {rel_path}"));
            }

            // site_facts remains the only candidate source. The group key is
            // (run, file, actual source version, symbol, hop, query semantics).
            // VERIFY_DECL_AT/REF_AT already share the Symbols verifier; no model
            // actions or unobserved lexical positions are manufactured here.
            let mut sites = Vec::new();
            let mut source_receipts = BTreeMap::new();
            let source_lines: Vec<_> = text.lines().collect();
            let st = db.prepare(
                "SELECT sf.line, sf.col, r.file_blake3, r.raw_payload, sf.snippet, r.receipt_id
                 FROM site_facts sf JOIN receipts r ON r.receipt_id = sf.receipt_id
                 WHERE sf.run_id = ?1 AND sf.rel_path = ?2
                   AND sf.fact_state IN ('rg_unverified', 'slice_observed')
                   AND COALESCE(NULLIF(sf.linked_symbol, ''), ?3) = ?4 AND sf.hop_depth = ?5
                 ORDER BY sf.line, sf.col",
            )?;
            st.bind_text(1, &ep.run_id)?.bind_text(2, rel_path)?
                .bind_text(3, &ep.target_symbol)?.bind_text(4, &active_sym)?
                .bind_i64(5, hop as i64)?;
            while st.step()? == SQLITE_ROW {
                let site_line = st.col_i64(0).max(1) as usize;
                let site_col = st.col_i64(1).max(1) as usize;
                let payload = parse_json(&st.col_text(3))
                    .map_err(|_| "VERIFY_RECEIPT_PAYLOAD_INVALID".to_string())?;
                let version = st.col_opt_text(2).or_else(|| {
                    payload.field("fileVersions").and_then(JsonVal::as_arr)
                        .and_then(|rows| rows.iter().find(|row| row.field_str("file") == Some(rel_path)))
                        .and_then(|row| row.field_str("version")).map(str::to_string)
                });
                let snippet = st.col_opt_text(4);
                let same_line = snippet.as_deref().map(|s| {
                    source_lines.get(site_line - 1).map(|l| truncate_snippet(l)).as_deref() == Some(s)
                }).unwrap_or(false);
                if version.as_deref() == Some(digest.as_str()) && same_line {
                    sites.push((site_line, site_col));
                    source_receipts.insert((site_line, site_col), st.col_text(5));
                }
            }
            // Unknown or changed evidence is never promoted by batch reuse.
            if !sites.contains(&(line, col)) {
                return Err(format!("VERIFY_SOURCE_VERSION_UNRESOLVED: {rel_path}:{line}:{col}"));
            }
            let anchor_line = ep.anchor_line.filter(|_| active_sym == ep.target_symbol);
            let cpp_call = ep.lang == Lang::Cpp && ep.query_kind == QueryKind::Calls;
            let (analyses, anchor_version, cpp_evidence) = if cpp_call {
                let foreign_anchor = ep.anchor_file.as_deref().is_some_and(|file| file != rel_path);
                let mut batch = verify_cpp_call_batch(&text, &active_sym, &sites, anchor_line, ep.anchor_col, foreign_anchor);
                let still_current = verify_confined_rel_path(&ep.repo_root, rel_path).ok()
                    .and_then(|path| fs::read(path).ok())
                    .is_some_and(|bytes| bytes == text.as_bytes());
                if !still_current {
                    batch.invalidate(&active_sym, "CPP_CALL_SOURCE_CHANGED");
                }
                (batch.sites, None, Some(batch.evidence))
            } else {
                let prepared = PreparedSiteAst::new(&text, file_lang);
                let imported = ep.anchor_file.as_deref().filter(|a| *a != rel_path && anchor_line.is_some()
                    && ep.query_kind != QueryKind::Symbols && matches!(file_lang, Lang::Ts | Lang::Js)
                    && prepared.imports_from(&ep.repo_root, rel_path, file_lang, &active_sym, a))
                    .map(|a| record_file_blob(db, &ep.repo_id, &ep.repo_root, a)).transpose()?;
                let anchor_ast = imported.as_ref().map(|(_, src)| PreparedSiteAst::new(src, file_lang));
                let results = sites.iter().map(|&(site_line, site_col)| {
                    (site_line, site_col, verify_prepared_site_ast(
                        &ep.repo_root, rel_path, &prepared, file_lang, ep.query_kind, op,
                        &active_sym, site_line, site_col, ep.anchor_file.as_deref(), anchor_line,
                        ep.anchor_col, anchor_ast.as_ref(),
                    ))
                }).collect();
                (results, imported.map(|(version, _)| version), None)
            };
            site_payloads.extend(analyses.iter().map(|(l, c, a)| format!(
                "{{\"fileBlake3\":{},\"file\":{},\"line\":{l},\"col\":{c},\"endLine\":{},\"endCol\":{},\"symbol\":{},\"factState\":{},\"entityKind\":{},\"caller\":{},\"linkedSymbol\":{},\"depFiles\":[{}],\"gapCode\":{},\"unrelatedMacroLines\":[{}],\"sourceReceiptId\":{}}}",
                escape_json_str(&digest), escape_json_str(rel_path), a.end_line, a.end_col, escape_json_str(&active_sym),
                escape_json_str(a.fact_state), escape_json_str(&a.entity_kind),
                a.caller_symbol.as_ref().map(|s| escape_json_str(s)).unwrap_or_else(|| "null".to_string()),
                a.linked_symbol.as_ref().map(|s| escape_json_str(s)).unwrap_or_else(|| "null".to_string()),
                a.resolved_dep_files.iter().map(|d| escape_json_str(d)).collect::<Vec<_>>().join(","),
                a.gap_code.as_ref().map(|s| escape_json_str(s)).unwrap_or_else(|| "null".to_string()),
                a.unrelated_macro_lines.iter().map(usize::to_string).collect::<Vec<_>>().join(","),
                escape_json_str(&source_receipts[&(*l, *c)]),
            )));
            groups.push((path, digest, analyses, anchor_version, cpp_evidence));
            }
            let (_, digest, analyses, anchor_version, cpp_evidence) = &groups[0];
            let cpp_call = cpp_evidence.is_some();
            let analysis = &analyses.iter().find(|(l, c, _)| *l == line && *c == col).unwrap().2;

            let payload = format!(
                "{{\"file\":{},\"line\":{line},\"col\":{col},\"symbol\":{},\"factState\":{},\"entityKind\":{},\"caller\":{},\"depFiles\":[{}],\"gapCode\":{},\"unrelatedMacroCount\":{}}}",
                escape_json_str(rel_path),
                escape_json_str(&active_sym),
                escape_json_str(analysis.fact_state),
                escape_json_str(&analysis.entity_kind),
                analysis.caller_symbol.as_ref().map(|s| escape_json_str(s)).unwrap_or_else(|| "null".to_string()),
                analysis.resolved_dep_files.iter().map(|d| escape_json_str(d)).collect::<Vec<_>>().join(","),
                analysis.gap_code.as_ref().map(|s| escape_json_str(s)).unwrap_or_else(|| "null".to_string()),
                analysis.unrelated_macro_lines.len(),
            );
            let anchor_version = anchor_version.as_ref().map(|version| format!(",\"anchorVersion\":{}", escape_json_str(version))).unwrap_or_default();
            let cpp_evidence = cpp_evidence.as_ref().map(|value| format!(",\"cppCallEvidence\":{value}")).unwrap_or_default();
            // Preserve full `sites[]` across batched VERIFY_* groups so provenance checks
            // (`tests/nn-code-batch.test.mjs`) never lose verified site coordinates.
            let payload = format!(
                "{}{anchor_version}{cpp_evidence},\"parseCount\":{},\"sites\":[{}]}}",
                payload.trim_end_matches('}'),
                groups.len(),
                site_payloads.join(","),
            );

            db.with_tx(|| {
                let ins_r = db.prepare(
                    "INSERT INTO receipts (receipt_id, run_id, step_idx, op, target_arg, file_blake3, truncated, exit_code, raw_payload, created_at_ms)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0, 0, ?7, ?8)",
                )?;
                ins_r
                    .bind_text(1, &receipt_id)?
                    .bind_text(2, &ep.run_id)?
                    .bind_i64(3, step_idx as i64)?
                    .bind_text(4, op.as_str())?
                    .bind_text(5, target_arg)?
                    .bind_text(6, &digest)?
                    .bind_text(7, &payload)?
                    .bind_i64(8, now_ms)?
                    .exec_done()?;

                for (path, _, analyses, _, _) in &groups {
                let rel_path = path.as_str();
                for (line, col, analysis) in analyses {
                let site_key = format!("{}:{}:{}:hit", rel_path, line, col);
                let up = db.prepare(
                    "INSERT INTO site_facts (run_id, site_key, rel_path, line, col, end_line, end_col, fact_state, entity_kind, linked_symbol, caller_symbol, gap_code, hop_depth, receipt_id)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)
                     ON CONFLICT(run_id, site_key) DO UPDATE SET
                       end_line = excluded.end_line,
                       end_col = excluded.end_col,
                       fact_state = excluded.fact_state,
                       entity_kind = excluded.entity_kind,
                       caller_symbol = excluded.caller_symbol,
                       gap_code = excluded.gap_code,
                       receipt_id = excluded.receipt_id",
                )?;
                up.bind_text(1, &ep.run_id)?
                    .bind_text(2, &site_key)?
                    .bind_text(3, rel_path)?
                    .bind_i64(4, *line as i64)?
                    .bind_i64(5, *col as i64)?
                    .bind_i64(6, analysis.end_line as i64)?
                    .bind_i64(7, analysis.end_col as i64)?
                    .bind_text(8, analysis.fact_state)?
                    .bind_text(9, &analysis.entity_kind)?
                    .bind_text(10, &active_sym)?
                    .bind_opt_text(11, analysis.caller_symbol.as_deref())?
                    .bind_opt_text(12, analysis.gap_code.as_deref())?
                    .bind_i64(13, hop as i64)?
                    .bind_text(14, &receipt_id)?
                    .exec_done()?;

                for m_line in &analysis.unrelated_macro_lines {
                    let uk = format!("{}:{}:1:unrelated_macro", rel_path, m_line);
                    let u_st = db.prepare(
                        "INSERT INTO site_facts (run_id, site_key, rel_path, line, col, fact_state, entity_kind, gap_code, hop_depth, receipt_id)
                         VALUES (?1, ?2, ?3, ?4, 1, 'unrelated_gap', 'unrelated_macro_item', 'RUST_UNRELATED_MACRO_OBSERVED', ?5, ?6)
                         ON CONFLICT(run_id, site_key) DO NOTHING",
                    )?;
                    u_st.bind_text(1, &ep.run_id)?
                        .bind_text(2, &uk)?
                        .bind_text(3, rel_path)?
                        .bind_i64(4, *m_line as i64)?
                        .bind_i64(5, hop as i64)?
                        .bind_text(6, &receipt_id)?
                        .exec_done()?;
                }

                for dep in &analysis.resolved_dep_files {
                    let already_searched = {
                        let chk = db.prepare(
                            "SELECT COUNT(*) FROM site_facts WHERE run_id = ?1 AND rel_path = ?2 AND fact_state != 'pending_dep_hop'",
                        )?;
                        chk.bind_text(1, &ep.run_id)?.bind_text(2, dep)?;
                        chk.step()? == SQLITE_ROW && chk.col_i64(0) > 0
                    };
                    if !already_searched && (hop + 1) <= ep.max_depth + 2 {
                        let dk = format!("{dep}:1:1:dep_hop:{active_sym}");
                        let d_st = db.prepare(
                            "INSERT INTO site_facts (run_id, site_key, rel_path, line, col, fact_state, entity_kind, linked_symbol, hop_depth, receipt_id)
                             VALUES (?1, ?2, ?3, 1, 1, 'pending_dep_hop', 'module_dep', ?4, ?5, ?6)
                             ON CONFLICT(run_id, site_key) DO NOTHING",
                        )?;
                        d_st.bind_text(1, &ep.run_id)?
                            .bind_text(2, &dk)?
                            .bind_text(3, dep)?
                            .bind_text(4, &active_sym)?
                            .bind_i64(5, (hop + 1) as i64)?
                            .bind_text(6, &receipt_id)?
                            .exec_done()?;
                    }
                }

                if ep.query_kind == QueryKind::Calls
                    && analysis.fact_state == "verified_match"
                    && (hop + 1) < ep.max_depth
                {
                    if cpp_call {
                        let key = format!("{rel_path}:{line}:{col}:cpp_call_next_hop");
                        let stmt = db.prepare(
                            "INSERT INTO site_facts (run_id, site_key, rel_path, line, col, fact_state, entity_kind, gap_code, hop_depth, receipt_id)
                             VALUES (?1, ?2, ?3, ?4, ?5, 'blocking_gap', 'cpp_call_depth', 'CPP_CALL_NEXT_HOP_UNVERIFIED', ?6, ?7)
                             ON CONFLICT(run_id, site_key) DO NOTHING",
                        )?;
                        stmt.bind_text(1, &ep.run_id)?.bind_text(2, &key)?.bind_text(3, rel_path)?
                            .bind_i64(4, *line as i64)?.bind_i64(5, *col as i64)?
                            .bind_i64(6, (hop + 1) as i64)?.bind_text(7, &receipt_id)?.exec_done()?;
                    }
                    if let Some(ref next_caller) = analysis.linked_symbol {
                        let already = {
                            let chk = db.prepare(
                                "SELECT COUNT(*) FROM receipts WHERE run_id = ?1 AND target_arg LIKE ?2",
                            )?;
                            let pat = format!("%\"symbol\":{}%", escape_json_str(next_caller));
                            chk.bind_text(1, &ep.run_id)?.bind_text(2, &pat)?;
                            chk.step()? == SQLITE_ROW && chk.col_i64(0) > 0
                        };
                        if !already {
                            let ck = format!("*:1:1:call_hop:{next_caller}");
                            let c_st = db.prepare(
                                "INSERT INTO site_facts (run_id, site_key, rel_path, line, col, fact_state, entity_kind, linked_symbol, hop_depth, receipt_id)
                                 VALUES (?1, ?2, '*', 1, 1, 'pending_dep_hop', 'call_chain_hop', ?3, ?4, ?5)
                                 ON CONFLICT(run_id, site_key) DO NOTHING",
                            )?;
                            c_st.bind_text(1, &ep.run_id)?
                                .bind_text(2, &ck)?
                                .bind_text(3, next_caller)?
                                .bind_i64(4, (hop + 1) as i64)?
                                .bind_text(5, &receipt_id)?
                                .exec_done()?;
                        }
                    }
                }
                }
                }
                Ok(())
            })?;
            Ok(receipt_id)
        }

        AtomicOp::StopAchieved | AtomicOp::StopNotFound | AtomicOp::StopIncomplete => {
            Err("terminal ops do not emit tool receipts".to_string())
        }
    }
}
