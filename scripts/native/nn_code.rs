mod json;

use std::collections::{BTreeSet, HashSet, VecDeque};
use std::env;
use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::net::TcpStream;
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::time::{SystemTime, UNIX_EPOCH};

const MAGIC: &[u8; 8] = b"NNBIN001";
const FORMAT_VERSION: u32 = 1;
const HEADER_BYTES: usize = 28;
const INPUT_DIM: usize = 64;
const HIDDEN_DIM: usize = 64;
const TOTAL_FLOATS: usize = 64 * 64 + 64 + 64 * 64 + 64 + 64 + 1;

struct Model {
    w1: Vec<f64>,
    b1: Vec<f64>,
    w2: Vec<f64>,
    b2: Vec<f64>,
    wout: Vec<f64>,
    bout: f64,
}

fn read_u32_le(buf: &[u8], off: usize) -> u32 {
    u32::from_le_bytes([buf[off], buf[off + 1], buf[off + 2], buf[off + 3]])
}

fn read_f64_slice(buf: &[u8], off: &mut usize, count: usize) -> Vec<f64> {
    let mut out = Vec::with_capacity(count);
    for _ in 0..count {
        let v = f64::from_le_bytes([
            buf[*off], buf[*off + 1], buf[*off + 2], buf[*off + 3],
            buf[*off + 4], buf[*off + 5], buf[*off + 6], buf[*off + 7],
        ]);
        out.push(v);
        *off += 8;
    }
    out
}

fn load_nnbin(path: &Path) -> Result<Model, String> {
    let buf = fs::read(path).map_err(|e| format!("failed to read {}: {e}", path.display()))?;
    if buf.len() < HEADER_BYTES || &buf[0..8] != MAGIC {
        return Err(format!("invalid NNBIN header: {}", path.display()));
    }
    if read_u32_le(&buf, 8) != FORMAT_VERSION {
        return Err("unsupported NNBIN version".to_string());
    }
    let in_dim = read_u32_le(&buf, 12) as usize;
    let hid_dim = read_u32_le(&buf, 16) as usize;
    let out_dim = read_u32_le(&buf, 20) as usize;
    if in_dim != INPUT_DIM || hid_dim != HIDDEN_DIM || out_dim != 1 {
        return Err("unsupported model dimensions".to_string());
    }
    let meta_len = read_u32_le(&buf, 24) as usize;
    let expected = HEADER_BYTES + meta_len + TOTAL_FLOATS * 8;
    if buf.len() != expected {
        return Err(format!("nnbin size mismatch: expected {expected}, got {}", buf.len()));
    }
    let mut off = HEADER_BYTES + meta_len;
    let w1 = read_f64_slice(&buf, &mut off, HIDDEN_DIM * INPUT_DIM);
    let b1 = read_f64_slice(&buf, &mut off, HIDDEN_DIM);
    let w2 = read_f64_slice(&buf, &mut off, HIDDEN_DIM * HIDDEN_DIM);
    let b2 = read_f64_slice(&buf, &mut off, HIDDEN_DIM);
    let wout = read_f64_slice(&buf, &mut off, HIDDEN_DIM);
    let bout = read_f64_slice(&buf, &mut off, 1)[0];
    Ok(Model { w1, b1, w2, b2, wout, bout })
}

fn forward_mlp(model: &Model, x: &[f64]) -> f64 {
    let mut h1 = [0.0f64; HIDDEN_DIM];
    for i in 0..HIDDEN_DIM {
        let mut s = model.b1[i];
        let base = i * INPUT_DIM;
        for j in 0..INPUT_DIM {
            s += model.w1[base + j] * x[j];
        }
        h1[i] = if s > 0.0 { s } else { 0.0 };
    }
    let mut h2 = [0.0f64; HIDDEN_DIM];
    for i in 0..HIDDEN_DIM {
        let mut s = model.b2[i];
        let base = i * HIDDEN_DIM;
        for j in 0..HIDDEN_DIM {
            s += model.w2[base + j] * h1[j];
        }
        h2[i] = if s > 0.0 { s } else { 0.0 };
    }
    let mut out = model.bout;
    for i in 0..HIDDEN_DIM {
        out += model.wout[i] * h2[i];
    }
    out
}

fn query_model_server(base_url: &str, model_name: &str, vectors: &[Vec<f64>]) -> Result<Vec<f64>, String> {
    let stripped = base_url
        .strip_prefix("http://")
        .ok_or_else(|| format!("only http:// model-server URLs are supported: {base_url}"))?;
    let (host_port, base_path) = match stripped.find('/') {
        Some(idx) => (&stripped[..idx], &stripped[idx..]),
        None => (stripped, ""),
    };
    let mut body = String::from("{\"inputs\":[");
    for (i, vec) in vectors.iter().enumerate() {
        if i > 0 { body.push(','); }
        body.push('[');
        for (j, v) in vec.iter().enumerate() {
            if j > 0 { body.push(','); }
            body.push_str(&format!("{v}"));
        }
        body.push(']');
    }
    body.push_str("]}");

    let path = format!("{}/v1/models/{}/infer", base_path.trim_end_matches('/'), model_name);
    let req = format!(
        "POST {path} HTTP/1.1\r\nHost: {host_port}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let mut stream = TcpStream::connect(host_port).map_err(|e| format!("connect {host_port} failed: {e}"))?;
    stream.write_all(req.as_bytes()).map_err(|e| format!("write failed: {e}"))?;
    let mut resp = String::new();
    stream.read_to_string(&mut resp).map_err(|e| format!("read failed: {e}"))?;
    let body_part = resp.split("\r\n\r\n").nth(1).unwrap_or("");
    let parsed = json::parse_json(body_part).map_err(|e| format!("invalid json from model server: {e:?}"))?;
    let scores_arr = parsed
        .field("scores")
        .and_then(|v| v.as_arr())
        .ok_or_else(|| "missing scores array in model server response".to_string())?;
    let mut scores = Vec::with_capacity(scores_arr.len());
    for item in scores_arr {
        let s = item.as_f64().ok_or_else(|| "non-numeric score".to_string())?;
        scores.push(s);
    }
    Ok(scores)
}

fn score_candidates(
    models_dir: Option<&Path>,
    model_server: Option<&str>,
    model_name: &str,
    candidates: &[(&str, Vec<f64>)],
) -> Option<(String, f64, Vec<(String, f64)>)> {
    if candidates.is_empty() {
        return None;
    }
    let vecs: Vec<Vec<f64>> = candidates.iter().map(|(_, v)| v.clone()).collect();
    let scores: Vec<f64> = if let Some(url) = model_server {
        query_model_server(url, model_name, &vecs).ok()?
    } else if let Some(dir) = models_dir {
        let nnbin = dir.join(format!("{model_name}.nnbin"));
        let model = load_nnbin(&nnbin).ok()?;
        vecs.iter().map(|v| forward_mlp(&model, v)).collect()
    } else {
        return None;
    };
    if scores.len() != candidates.len() {
        return None;
    }
    let mut best_idx = 0usize;
    for i in 1..scores.len() {
        if scores[i] > scores[best_idx] {
            best_idx = i;
        }
    }
    let ranked: Vec<(String, f64)> = candidates
        .iter()
        .zip(scores.iter())
        .map(|((r, _), &s)| ((*r).to_string(), s))
        .collect();
    Some((candidates[best_idx].0.to_string(), scores[best_idx], ranked))
}

fn json_escape(input: &str) -> String {
    let mut out = String::with_capacity(input.len() + 2);
    out.push('"');
    for ch in input.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

fn resolve_home_dir() -> Option<PathBuf> {
    env::var_os("HOME").or_else(|| env::var_os("USERPROFILE")).map(PathBuf::from)
}

fn resolve_default_models_dir() -> Option<PathBuf> {
    if let Some(p) = env::var_os("NN_CODE_MODELS_DIR") {
        let pb = PathBuf::from(p);
        if pb.is_dir() { return Some(pb); }
    }
    if let Ok(raw_exe) = env::current_exe() {
        let exe = fs::canonicalize(&raw_exe).unwrap_or(raw_exe);
        if let Some(dir) = exe.parent() {
            let cand = dir.join("../../training/weights/nn-code-models");
            if cand.is_dir() {
                return Some(fs::canonicalize(&cand).unwrap_or(cand));
            }
        }
    }
    let local = PathBuf::from("training/weights/nn-code-models");
    if local.is_dir() { Some(local) } else { None }
}

fn now_ms() -> u128 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0)
}

fn normalize_lang(raw: &str) -> Option<&'static str> {
    match raw.to_ascii_lowercase().as_str() {
        "rust" | "rs" => Some("rust"),
        "python" | "py" => Some("python"),
        "cpp" | "c++" | "cc" | "cxx" | "hpp" | "hh" | "h" => Some("cpp"),
        "typescript" | "ts" => Some("typescript"),
        "javascript" | "js" => Some("javascript"),
        "kotlin" | "kt" => Some("kotlin"),
        "java" => Some("java"),
        "swift" => Some("swift"),
        _ => None,
    }
}

fn matches_lang_ext(lang: &str, name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    match lang {
        "rust" => lower.ends_with(".rs"),
        "python" => lower.ends_with(".py"),
        "cpp" => lower.ends_with(".cpp") || lower.ends_with(".cc") || lower.ends_with(".cxx") || lower.ends_with(".hpp") || lower.ends_with(".hh") || lower.ends_with(".h") || lower.ends_with(".c++"),
        "typescript" => lower.ends_with(".ts") || lower.ends_with(".tsx") || lower.ends_with(".mts") || lower.ends_with(".cts"),
        "javascript" => lower.ends_with(".js") || lower.ends_with(".mjs") || lower.ends_with(".cjs") || lower.ends_with(".jsx"),
        "kotlin" => lower.ends_with(".kt") || lower.ends_with(".kts"),
        "java" => lower.ends_with(".java"),
        "swift" => lower.ends_with(".swift"),
        _ => false,
    }
}

fn discover_files(repo: &Path, scopes: &[String], lang: &str) -> Result<Vec<String>, String> {
    let repo_real = fs::canonicalize(repo).map_err(|e| format!("invalid --repo {}: {e}", repo.display()))?;
    let mut found = BTreeSet::new();

    fn walk(dir: &Path, repo_real: &Path, lang: &str, found: &mut BTreeSet<String>) {
        let Ok(entries) = fs::read_dir(dir) else { return; };
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(meta) = fs::symlink_metadata(&path) else { continue; };
            if meta.file_type().is_symlink() { continue; }
            let name = entry.file_name();
            let name_s = name.to_string_lossy();
            if meta.is_dir() {
                if matches!(name_s.as_ref(), "node_modules" | ".git" | "dist" | "target" | "__pycache__") {
                    continue;
                }
                walk(&path, repo_real, lang, found);
            } else if meta.is_file() && matches_lang_ext(lang, &name_s) {
                if let Ok(rel) = path.strip_prefix(repo_real) {
                    found.insert(rel.to_string_lossy().replace('\\', "/"));
                }
            }
        }
    }

    for scope in scopes {
        let target = repo_real.join(scope);
        let meta = fs::symlink_metadata(&target).map_err(|e| format!("scope not found {}: {e}", scope))?;
        if meta.file_type().is_symlink() { continue; }
        if meta.is_dir() {
            walk(&target, &repo_real, lang, &mut found);
        } else if meta.is_file() {
            let name = target.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
            if matches_lang_ext(lang, &name) {
                if let Ok(rel) = target.strip_prefix(&repo_real) {
                    found.insert(rel.to_string_lossy().replace('\\', "/"));
                }
            }
        }
    }
    Ok(found.into_iter().collect())
}

#[derive(Clone)]
struct SymbolRec {
    symbol_id: String,
    name: String,
    kind: String,
    file: String,
    start_line: usize,
    start_col: usize,
    end_line: usize,
    end_col: usize,
    lexical_scope: Vec<String>,
    owner_type: Option<String>,
    visibility: String,
}

#[derive(Clone)]
struct ImportRec {
    file: String,
    raw_specifier: String,
    line: usize,
}

#[derive(Clone)]
struct CallSiteRec {
    call_site_ref: String,
    callee_name: String,
    caller_name: String,
    file: String,
    line: usize,
    col: usize,
}

fn find_brace_end(lines: &[&str], start_idx: usize) -> (usize, usize) {
    let mut depth: i32 = 0;
    let mut seen_open = false;
    for (offset, line) in lines[start_idx..].iter().enumerate() {
        let mut in_str: Option<char> = None;
        let mut prev = '\0';
        let chars: Vec<char> = line.chars().collect();
        let mut i = 0;
        while i < chars.len() {
            let c = chars[i];
            if let Some(q) = in_str {
                if c == q && prev != '\\' {
                    in_str = None;
                }
                prev = c;
                i += 1;
                continue;
            }
            if c == '/' && i + 1 < chars.len() && chars[i + 1] == '/' {
                break;
            }
            if c == '"' || c == '\'' {
                in_str = Some(c);
            } else if c == '{' {
                depth += 1;
                seen_open = true;
            } else if c == '}' {
                depth -= 1;
                if seen_open && depth <= 0 {
                    return (start_idx + offset + 1, i + 2);
                }
            } else if !seen_open && c == ';' {
                return (start_idx + offset + 1, i + 2);
            }
            prev = c;
            i += 1;
        }
    }
    let last_line = lines.len();
    let last_col = lines.last().map(|l| l.len() + 1).unwrap_or(1);
    (last_line, last_col)
}

fn find_python_block_end(lines: &[&str], start_idx: usize, base_indent: usize) -> usize {
    let mut end_line = start_idx + 1;
    for (offset, line) in lines[start_idx + 1..].iter().enumerate() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let indent = line.chars().take_while(|c| *c == ' ' || *c == '\t').count();
        if indent <= base_indent {
            break;
        }
        end_line = start_idx + 1 + offset + 1;
    }
    end_line
}

fn extract_ident_after(text: &str, keyword: &str) -> Option<String> {
    let idx = text.find(keyword)?;
    let rest = text[idx + keyword.len()..].trim_start();
    let ident: String = rest
        .chars()
        .take_while(|c| c.is_ascii_alphanumeric() || *c == '_')
        .collect();
    if ident.is_empty() { None } else { Some(ident) }
}

fn is_keyword_call(name: &str) -> bool {
    matches!(
        name,
        "if" | "for" | "while" | "match" | "switch" | "catch" | "return" | "sizeof"
            | "typeof" | "await" | "yield" | "fn" | "def" | "class" | "struct"
            | "enum" | "function" | "import" | "export" | "else" | "elif"
    )
}

fn extract_calls_in_lines(
    lines: &[&str],
    file: &str,
    start_line: usize,
    end_line: usize,
    caller_name: &str,
    out: &mut Vec<CallSiteRec>,
) {
    let s_idx = start_line.saturating_sub(1);
    let e_idx = end_line.min(lines.len());
    for (offset, line) in lines[s_idx..e_idx].iter().enumerate() {
        let line_no = s_idx + offset + 1;
        let trimmed = line.trim();
        if trimmed.starts_with("//") || trimmed.starts_with('#') {
            continue;
        }
        let bytes = line.as_bytes();
        let mut i = 0;
        while i < bytes.len() {
            if bytes[i].is_ascii_alphabetic() || bytes[i] == b'_' {
                let start = i;
                while i < bytes.len() && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_') {
                    i += 1;
                }
                let ident = &line[start..i];
                let mut j = i;
                while j < bytes.len() && bytes[j] == b' ' {
                    j += 1;
                }
                if j < bytes.len() && bytes[j] == b'(' && !is_keyword_call(ident) {
                    // Skip the declaration signature itself on start_line
                    if !(line_no == start_line && ident == caller_name) {
                        out.push(CallSiteRec {
                            call_site_ref: format!("call:{file}@{line_no}:{}", start + 1),
                            callee_name: ident.to_string(),
                            caller_name: caller_name.to_string(),
                            file: file.to_string(),
                            line: line_no,
                            col: start + 1,
                        });
                    }
                }
            } else {
                i += 1;
            }
        }
    }
}

fn parse_file_symbols(
    lang: &str,
    rel_file: &str,
    src: &str,
    symbols: &mut Vec<SymbolRec>,
    imports: &mut Vec<ImportRec>,
    call_sites: &mut Vec<CallSiteRec>,
) {
    let lines: Vec<&str> = src.lines().collect();
    let mut py_owner: Option<(usize, String)> = None;

    for (idx, line) in lines.iter().enumerate() {
        let line_no = idx + 1;
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }

        if lang == "python" {
            if trimmed.starts_with('#') { continue; }
            let indent = line.chars().take_while(|c| *c == ' ' || *c == '\t').count();
            if let Some((owner_indent, _)) = &py_owner {
                if indent <= *owner_indent {
                    py_owner = None;
                }
            }
            if trimmed.starts_with("import ") || trimmed.starts_with("from ") {
                let raw = trimmed.split_whitespace().nth(1).unwrap_or("").to_string();
                imports.push(ImportRec { file: rel_file.to_string(), raw_specifier: raw, line: line_no });
                continue;
            }
            if trimmed.starts_with("class ") {
                if let Some(name) = extract_ident_after(trimmed, "class ") {
                    let end_line = find_python_block_end(&lines, idx, indent);
                    let vis = if name.starts_with('_') { "private" } else { "public" };
                    symbols.push(SymbolRec {
                        symbol_id: format!("{rel_file}#{name}@{line_no}:{}", indent + 1),
                        name: name.clone(),
                        kind: "class".to_string(),
                        file: rel_file.to_string(),
                        start_line: line_no,
                        start_col: indent + 1,
                        end_line,
                        end_col: 1,
                        lexical_scope: vec![],
                        owner_type: None,
                        visibility: vis.to_string(),
                    });
                    py_owner = Some((indent, name));
                }
            } else if trimmed.starts_with("def ") || trimmed.starts_with("async def ") {
                let kw = if trimmed.starts_with("async def ") { "async def " } else { "def " };
                if let Some(name) = extract_ident_after(trimmed, kw) {
                    let end_line = find_python_block_end(&lines, idx, indent);
                    let owner = py_owner.as_ref().map(|(_, o)| o.clone());
                    let kind = if owner.is_some() { "method" } else { "function" };
                    let vis = if name.starts_with('_') { "private" } else { "public" };
                    let scope = owner.iter().cloned().collect();
                    symbols.push(SymbolRec {
                        symbol_id: format!("{rel_file}#{name}@{line_no}:{}", indent + 1),
                        name: name.clone(),
                        kind: kind.to_string(),
                        file: rel_file.to_string(),
                        start_line: line_no,
                        start_col: indent + 1,
                        end_line,
                        end_col: 1,
                        lexical_scope: scope,
                        owner_type: owner,
                        visibility: vis.to_string(),
                    });
                    extract_calls_in_lines(&lines, rel_file, line_no, end_line, &name, call_sites);
                }
            }
            continue;
        }

        if trimmed.starts_with("//") || trimmed.starts_with("/*") || trimmed.starts_with('*') {
            continue;
        }

        if lang == "cpp" && trimmed.starts_with("#include") {
            let rest = trimmed.trim_start_matches("#include").trim();
            let raw = rest.trim_matches(|c| c == '"' || c == '<' || c == '>').to_string();
            imports.push(ImportRec { file: rel_file.to_string(), raw_specifier: raw, line: line_no });
            continue;
        }

        if lang == "rust" {
            if trimmed.starts_with("use ") {
                let raw = trimmed.trim_start_matches("use ").trim_end_matches(';').to_string();
                imports.push(ImportRec { file: rel_file.to_string(), raw_specifier: raw, line: line_no });
                continue;
            }
            let vis = if trimmed.starts_with("pub ") || trimmed.starts_with("pub(") { "public" } else { "private" };
            let (kind, kw) = if trimmed.contains("fn ") && !trimmed.starts_with("//") {
                ("function", "fn ")
            } else if trimmed.contains("struct ") {
                ("struct", "struct ")
            } else if trimmed.contains("enum ") {
                ("enum", "enum ")
            } else if trimmed.contains("trait ") {
                ("trait", "trait ")
            } else if trimmed.contains("mod ") {
                ("module", "mod ")
            } else {
                ("", "")
            };
            if !kind.is_empty() {
                if let Some(name) = extract_ident_after(trimmed, kw) {
                    let (end_line, end_col) = find_brace_end(&lines, idx);
                    symbols.push(SymbolRec {
                        symbol_id: format!("{rel_file}#{name}@{line_no}:1"),
                        name: name.clone(),
                        kind: kind.to_string(),
                        file: rel_file.to_string(),
                        start_line: line_no,
                        start_col: 1,
                        end_line,
                        end_col,
                        lexical_scope: vec!["crate".to_string()],
                        owner_type: None,
                        visibility: vis.to_string(),
                    });
                    if kind == "function" {
                        extract_calls_in_lines(&lines, rel_file, line_no, end_line, &name, call_sites);
                    }
                }
            }
            continue;
        }

        if lang == "cpp" {
            let (kind, kw) = if trimmed.starts_with("namespace ") {
                ("namespace", "namespace ")
            } else if trimmed.starts_with("class ") {
                ("class", "class ")
            } else if trimmed.starts_with("struct ") {
                ("struct", "struct ")
            } else if trimmed.contains('(') && !trimmed.ends_with(';') && !trimmed.starts_with("if") && !trimmed.starts_with("for") && !trimmed.starts_with("while") && !trimmed.starts_with("switch") {
                let before_paren = trimmed.split('(').next().unwrap_or("");
                let name = before_paren.split_whitespace().last().unwrap_or("").trim_start_matches('*').trim_start_matches('&');
                if !name.is_empty() && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == ':') {
                    let clean_name = name.rsplit("::").next().unwrap_or(name).to_string();
                    let (end_line, end_col) = find_brace_end(&lines, idx);
                    symbols.push(SymbolRec {
                        symbol_id: format!("{rel_file}#{clean_name}@{line_no}:1"),
                        name: clean_name.clone(),
                        kind: if name.contains("::") { "method" } else { "function" }.to_string(),
                        file: rel_file.to_string(),
                        start_line: line_no,
                        start_col: 1,
                        end_line,
                        end_col,
                        lexical_scope: vec![],
                        owner_type: None,
                        visibility: "public".to_string(),
                    });
                    extract_calls_in_lines(&lines, rel_file, line_no, end_line, &clean_name, call_sites);
                }
                ("", "")
            } else {
                ("", "")
            };
            if !kind.is_empty() {
                if let Some(name) = extract_ident_after(trimmed, kw) {
                    let (end_line, end_col) = find_brace_end(&lines, idx);
                    symbols.push(SymbolRec {
                        symbol_id: format!("{rel_file}#{name}@{line_no}:1"),
                        name,
                        kind: kind.to_string(),
                        file: rel_file.to_string(),
                        start_line: line_no,
                        start_col: 1,
                        end_line,
                        end_col,
                        lexical_scope: vec![],
                        owner_type: None,
                        visibility: "public".to_string(),
                    });
                }
            }
            continue;
        }

        // TypeScript / JavaScript / Kotlin / Java / Swift
        let vis = if trimmed.starts_with("export ") || trimmed.starts_with("public ") { "exported" } else { "private" };
        if trimmed.starts_with("import ") {
            if let Some(pos) = trimmed.find("from ") {
                let raw = trimmed[pos + 5..].trim().trim_end_matches(';').trim_matches(|c| c == '"' || c == '\'').to_string();
                imports.push(ImportRec { file: rel_file.to_string(), raw_specifier: raw, line: line_no });
            }
            continue;
        }
        let (kind, kw) = if trimmed.contains("function ") {
            ("function", "function ")
        } else if trimmed.starts_with("export class ") || trimmed.starts_with("class ") {
            ("class", "class ")
        } else if trimmed.contains("interface ") {
            ("interface", "interface ")
        } else if trimmed.starts_with("export type ") || trimmed.starts_with("type ") {
            ("type", "type ")
        } else if trimmed.starts_with("export const ") || trimmed.starts_with("const ") {
            ("variable", "const ")
        } else if trimmed.contains("fun ") {
            ("function", "fun ")
        } else if trimmed.contains("func ") {
            ("function", "func ")
        } else {
            ("", "")
        };
        if !kind.is_empty() {
            if let Some(name) = extract_ident_after(trimmed, kw) {
                let (end_line, end_col) = find_brace_end(&lines, idx);
                symbols.push(SymbolRec {
                    symbol_id: format!("{rel_file}#{name}@{line_no}:1"),
                    name: name.clone(),
                    kind: kind.to_string(),
                    file: rel_file.to_string(),
                    start_line: line_no,
                    start_col: 1,
                    end_line,
                    end_col,
                    lexical_scope: vec![],
                    owner_type: None,
                    visibility: vis.to_string(),
                });
                if kind == "function" {
                    extract_calls_in_lines(&lines, rel_file, line_no, end_line, &name, call_sites);
                }
            }
        }
    }
}

fn encode_symbol_candidates(has_sym: bool, has_import: bool, has_call: bool) -> Vec<(&'static str, Vec<f64>)> {
    let mut base = vec![0.0f64; 64];
    base[2] = 1.0;
    base[4] = 1.0;
    base[5] = 1.0;
    base[11] = if has_sym { 1.0 } else { 0.0 };
    base[13] = if has_sym { 1.0 } else { 0.0 };
    base[17] = if has_sym { 1.0 } else { 0.0 };
    base[18] = if has_sym { 1.0 } else { 0.0 };
    base[21] = if has_import { 1.0 } else { 0.0 };
    base[30] = 1.0;
    base[32] = 0.75;
    base[40] = 1.0;
    base[42] = if has_sym || has_call { 1.0 } else { 0.0 };
    base[43] = if has_sym { 1.0 } else { 0.0 };
    base[51] = 1.0 / 13.0;
    base[53] = 1.0;
    base[54] = 1.0;
    base[56] = 1.0;

    let mut v_true = base.clone();
    v_true[36] = if has_sym { 1.0 } else { 0.0 };
    v_true[44] = 1.0;
    v_true[45] = 1.0;
    v_true[46] = 1.0;
    v_true[60] = 1.0;
    v_true[61] = 1.0;
    v_true[62] = 1.0;

    let mut v_false = base.clone();
    v_false[37] = 1.0;
    v_false[45] = -1.0;
    v_false[46] = -1.0;
    v_false[47] = 0.5;
    v_false[61] = -1.0;
    v_false[62] = -1.0;
    v_false[63] = 0.5;

    let mut v_unk = base;
    v_unk[38] = 1.0;
    v_unk[45] = -1.0;
    v_unk[46] = -1.0;
    v_unk[47] = 0.5;
    v_unk[61] = -1.0;
    v_unk[62] = -1.0;
    v_unk[63] = 0.5;

    vec![
        ("c:judge:true", v_true),
        ("c:judge:false", v_false),
        ("c:judge:unknown", v_unk),
    ]
}

fn encode_calls_candidates(has_direct: bool, has_indirect: bool, depth_trunc: bool, has_unresolved: bool, edge_count: usize) -> Vec<(&'static str, Vec<f64>)> {
    let refs = ["c:call:direct", "c:call:indirect", "c:call:depth_limit", "c:call:unresolved"];
    refs.iter().enumerate().map(|(idx, &r)| {
        let mut v = vec![0.0f64; 64];
        v[0] = if has_direct { 1.0 } else { 0.0 };
        v[1] = if has_indirect { 1.0 } else { 0.0 };
        v[2] = if depth_trunc { 1.0 } else { 0.0 };
        v[3] = if has_unresolved { 1.0 } else { 0.0 };
        v[4] = (edge_count as f64 / 10.0).min(1.0);
        v[40 + idx] = 1.0;
        (r, v)
    }).collect()
}

fn encode_vf_candidates(dir: &str, has_closure_unk: bool, out_of_scope: bool, node_count: usize) -> Vec<(&'static str, Vec<f64>)> {
    let refs = ["c:flow:origin", "c:flow:sink", "c:flow:closure_unknown", "c:flow:out_of_scope"];
    refs.iter().enumerate().map(|(idx, &r)| {
        let mut v = vec![0.0f64; 64];
        v[0] = if dir == "origin" { 1.0 } else { 0.0 };
        v[1] = if dir == "sink" { 1.0 } else { 0.0 };
        v[2] = if has_closure_unk { 1.0 } else { 0.0 };
        v[3] = if out_of_scope { 1.0 } else { 0.0 };
        v[4] = (node_count as f64 / 10.0).min(1.0);
        v[40 + idx] = 1.0;
        (r, v)
    }).collect()
}

fn encode_search_candidates(pg: &str, pred: &str, tool: &str, unresolved: bool, follow_up: bool) -> Vec<(&'static str, Vec<f64>)> {
    let stage0_heads = [
        "pwd", "cd", "ls", "path.resolve", "path.relative", "path.parts",
        "entry.inspect", "unsupported", "DEFER", "NOOP",
    ];
    let all_heads = [
        "pwd", "cd", "ls", "path.resolve", "path.relative", "path.parts",
        "entry.inspect", "unsupported", "DEFER", "NOOP", "find", "rg", "grep",
    ];
    all_heads.iter().map(|&h| {
        let mut v = vec![0.0f64; 64];
        v[0] = 1.0;
        v[1] = 1.0;
        v[2] = 1.0;
        v[3] = 1.0;
        v[8] = 1.0;
        let tool_code: usize = match tool {
            "find" => 1,
            "rg" => 2,
            "grep" => 3,
            _ => 0,
        };
        if tool_code > 0 {
            v[9] = 1.0;
            v[32 + (tool_code - 1)] = 1.0;
        }
        v[10] = 1.0;
        v[11] = 1.0;
        match pg {
            "sessionCwd" => v[12] = 1.0,
            "directoryEntries" => v[13] = 1.0,
            "pathAbsolute" => v[14] = 1.0,
            "pathRelative" => v[15] = 1.0,
            "pathParts" => v[16] = 1.0,
            "entryInspect" => v[17] = 1.0,
            _ => v[18] = 1.0,
        }
        match pred {
            "observe" => v[19] = 1.0,
            "equals" => v[20] = 1.0,
            _ => v[21] = 1.0,
        }
        v[24] = if unresolved { 1.0 } else { 0.0 };
        v[38] = if follow_up { 1.0 } else { 0.0 };

        let is_control = matches!(h, "unsupported" | "DEFER" | "NOOP");
        v[if is_control { 41 } else { 40 }] = 1.0;
        if let Some(idx) = stage0_heads.iter().position(|&sh| sh == h) {
            v[42 + idx] = 1.0;
        } else {
            let h_code = match h {
                "find" => 1.0,
                "rg" => 2.0,
                "grep" => 3.0,
                _ => 0.0,
            };
            v[55] = h_code;
        }
        v[52] = 1.0;
        v[56] = 1.0;
        v[57] = 1.0;
        v[58] = 1.0;
        v[59] = 1.0;
        (h, v)
    }).collect()
}

fn format_vec(v: &[f64]) -> String {
    let mut s = String::from("[");
    for (i, val) in v.iter().enumerate() {
        if i > 0 { s.push(','); }
        s.push_str(&format!("{val}"));
    }
    s.push(']');
    s
}

fn format_decision_json(dec: &Option<(String, f64, Vec<(String, f64)>)>, use_head: bool) -> String {
    match dec {
        None => "null".to_string(),
        Some((chosen_ref, chosen_score, ranked)) => {
            let key = if use_head { "head" } else { "candidateRef" };
            let mut s = format!("{{\"chosen\":{{\"{key}\":{},\"score\":{chosen_score}}},\"candidates\":[", json_escape(chosen_ref));
            for (i, (r, sc)) in ranked.iter().enumerate() {
                if i > 0 { s.push(','); }
                s.push_str(&format!("{{\"{key}\":{},\"score\":{sc}}}", json_escape(r)));
            }
            s.push_str("]}");
            s
        }
    }
}

fn write_log_bundle(
    log_dir: &Path,
    run_id: &str,
    subcommand: &str,
    language: &str,
    repo: &str,
    argv: &[String],
    facts_json: &str,
    response_json: &str,
    candidates: &[(&str, Vec<f64>)],
    decision: &Option<(String, f64, Vec<(String, f64)>)>,
    debug: bool,
    duration_ms: u128,
) -> Option<(String, Option<String>)> {
    let bundle_dir = log_dir.join(run_id);
    if fs::create_dir_all(&bundle_dir).is_err() {
        return None;
    }
    let argv_json: Vec<String> = argv.iter().map(|a| json_escape(a)).collect();
    let req_json = format!(
        "{{\"runId\":{},\"timestampMs\":{},\"argv\":[{}]}}\n",
        json_escape(run_id),
        now_ms(),
        argv_json.join(",")
    );
    let _ = fs::write(bundle_dir.join("request.json"), req_json);
    let _ = fs::write(bundle_dir.join("facts.json"), format!("{facts_json}\n"));
    let _ = fs::write(bundle_dir.join("response.json"), format!("{response_json}\n"));

    let chosen_ref = decision.as_ref().map(|(c, _, _)| c.as_str()).unwrap_or("");
    let mut cand_lines = String::new();
    for (idx, (cref, vec)) in candidates.iter().enumerate() {
        let score_str = decision
            .as_ref()
            .and_then(|(_, _, r)| r.get(idx).map(|(_, s)| format!("{s}")))
            .unwrap_or_else(|| "null".to_string());
        let is_chosen = *cref == chosen_ref;
        cand_lines.push_str(&format!(
            "{{\"schema\":\"nnanything.nn-code.replay-candidate.v1\",\"runId\":{},\"language\":{},\"candidateRef\":{},\"x\":{},\"modelScore\":{},\"chosen\":{},\"trainingEligible\":false,\"goldLabel\":null}}\n",
            json_escape(run_id),
            json_escape(language),
            json_escape(cref),
            format_vec(vec),
            score_str,
            if is_chosen { "true" } else { "false" },
        ));
    }
    let _ = fs::write(bundle_dir.join("candidates.jsonl"), &cand_lines);

    let mut sample_pool_path = None;
    if debug {
        let log_root = log_dir.parent().unwrap_or(log_dir);
        let samples_dir = env::var_os("NN_CODE_SAMPLE_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|| log_root.join("samples"));
        let _ = fs::create_dir_all(&samples_dir);
        let pool = samples_dir.join("candidates.jsonl");
        if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(&pool) {
            let _ = f.write_all(cand_lines.as_bytes());
        }
        let pool_str = pool.to_string_lossy().to_string();
        sample_pool_path = Some(pool_str.clone());
        let dbg_line = format!(
            "{{\"schema\":\"nnanything.nn-code.debug.v1\",\"runId\":{},\"timestampMs\":{},\"subcommand\":{},\"language\":{},\"repo\":{},\"candidateCount\":{},\"hasModelDecision\":{},\"replayLogDir\":{},\"samplePoolPath\":{},\"durationMs\":{}}}\n",
            json_escape(run_id),
            now_ms(),
            json_escape(subcommand),
            json_escape(language),
            json_escape(repo),
            candidates.len(),
            if decision.is_some() { "true" } else { "false" },
            json_escape(&bundle_dir.to_string_lossy()),
            json_escape(&pool_str),
            duration_ms,
        );
        let _ = fs::write(bundle_dir.join("debug.json"), &dbg_line);
        if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(log_root.join("debug.jsonl")) {
            let _ = f.write_all(dbg_line.as_bytes());
        }
    }
    Some((bundle_dir.to_string_lossy().to_string(), sample_pool_path))
}

fn print_help() {
    println!(
        "nn-code (pure Rust) - Unified multi-language symbol-table, calls, value-flow & search CLI\n\n\
         Usage:\n\
           nn-code symbols --repo <path> --language <rust|python|cpp|ts|js|kotlin|java|swift> --scope <prefix> [options]\n\
           nn-code calls --repo <path> --language <lang> --scope <prefix> --entry-symbol <name> [--entry-file <path>] [--max-depth <N>]\n\
           nn-code value-flow --repo <path> --language <lang> --scope <prefix> --anchor-symbol <name> [--anchor-file <path>] [--direction <origin|sink>]\n\
           nn-code search --property-group <group> --predicate <observe|equals> --tool <find|rg|grep|none>\n\n\
         Options:\n\
           --symbol <name[,name2]> Exact symbol filter (supports comma-separated batch or repeated flag)\n\
           --limit <N>             Max symbols on stdout (default: 100 for directory scans, 0=unlimited)\n\
           --full                  Include full callSites/imports on stdout (always saved in ~/.nn-node)\n\
           --models-dir <dir>      Directory of .nnbin models (default: training/weights/nn-code-models)\n\
           --model-server <url>    Shared nn-infer --http server URL\n\
           --model <name>          Model name override\n\
           --no-model              Disable model scoring\n\
           --log-dir <dir>         Override log dir (default: ~/.nn-node/logs)\n\
           --no-log                Disable logging and sample collection\n\
           --no-debug              Disable debug summary & sample pool append\n\
           --compact               Emit single-line JSON"
    );
}

fn main() -> ExitCode {
    let started = now_ms();
    let argv: Vec<String> = env::args().skip(1).collect();
    if argv.is_empty() || argv[0] == "--help" || argv[0] == "-h" {
        print_help();
        return ExitCode::from(0);
    }

    let sub = argv[0].as_str();
    if !matches!(sub, "symbols" | "calls" | "call-depth" | "value-flow" | "search") {
        println!("{{\"status\":\"rejected\",\"reasonCode\":\"UNSUPPORTED_SUBCOMMAND\",\"message\":{}}}", json_escape(&format!("unsupported subcommand: {sub}")));
        return ExitCode::from(4);
    }
    if argv[1..].iter().any(|a| a == "--help" || a == "-h") {
        print_help();
        return ExitCode::from(0);
    }

    let nn_node_home = env::var_os("NN_CODE_HOME")
        .map(PathBuf::from)
        .or_else(|| resolve_home_dir().map(|h| h.join(".nn-node")))
        .unwrap_or_else(|| PathBuf::from(".nn-node"));
    let mut log_dir = env::var_os("NN_CODE_LOG_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| nn_node_home.join("logs"));
    let mut no_log = false;
    let mut debug = env::var("NN_CODE_DEBUG").ok().as_deref() != Some("0");
    let mut no_model = false;
    let mut models_dir = resolve_default_models_dir();
    let mut model_server = env::var("NN_CODE_MODEL_SERVER").ok();
    let mut model_name: Option<String> = None;
    let mut repo: Option<PathBuf> = None;
    let mut language_raw: Option<String> = None;
    let mut scopes: Vec<String> = Vec::new();
    let mut symbol_filters: Vec<String> = Vec::new();
    let mut file_filter: Option<String> = None;
    let mut entry_symbol: Option<String> = None;
    let mut entry_file: Option<String> = None;
    let mut max_depth: usize = 1;
    let mut anchor_symbol: Option<String> = None;
    let mut anchor_file: Option<String> = None;
    let mut direction = String::from("origin");
    let mut limit: Option<usize> = None;
    let mut full = false;
    let mut pg = String::from("directoryEntries");
    let mut pred = String::from("observe");
    let mut tool = String::from("rg");
    let mut unresolved = false;
    let mut follow_up = false;

    let mut i = 1usize;
    while i < argv.len() {
        let a = argv[i].as_str();
        match a {
            "--no-log" => no_log = true,
            "--no-debug" => debug = false,
            "--debug" => debug = true,
            "--no-model" => { no_model = true; models_dir = None; model_server = None; }
            "--full" => full = true,
            "--compact" => {}
            "--unresolved" => unresolved = true,
            "--follow-up-read" => follow_up = true,
            _ if i + 1 < argv.len() => {
                let next = &argv[i + 1];
                match a {
                    "--repo" => repo = Some(PathBuf::from(next)),
                    "--language" => language_raw = Some(next.clone()),
                    "--scope" => scopes.extend(next.split(',').filter(|s| !s.is_empty()).map(|s| s.to_string())),
                    "--symbol" => symbol_filters.extend(next.split(',').filter(|s| !s.is_empty()).map(|s| s.to_string())),
                    "--file" => file_filter = Some(next.clone()),
                    "--entry-symbol" => entry_symbol = Some(next.clone()),
                    "--entry-file" => entry_file = Some(next.clone()),
                    "--max-depth" => max_depth = next.parse().unwrap_or(1),
                    "--anchor-symbol" => anchor_symbol = Some(next.clone()),
                    "--anchor-file" => anchor_file = Some(next.clone()),
                    "--direction" => direction = next.clone(),
                    "--limit" => limit = next.parse().ok(),
                    "--models-dir" => if !no_model { models_dir = Some(PathBuf::from(next)); },
                    "--model-server" => if !no_model { model_server = Some(next.clone()); },
                    "--model" => model_name = Some(next.clone()),
                    "--log-dir" => log_dir = PathBuf::from(next),
                    "--property-group" => pg = next.clone(),
                    "--predicate" => pred = next.clone(),
                    "--tool" => tool = next.clone(),
                    _ => {}
                }
                i += 1;
            }
            _ => {}
        }
        i += 1;
    }

    let run_id = format!("nn-code-{}-{}", now_ms(), std::process::id());

    if sub == "search" {
        let m_name = model_name.unwrap_or_else(|| "cli-raw".to_string());
        let cands = encode_search_candidates(&pg, &pred, &tool, unresolved, follow_up);
        let dec = score_candidates(models_dir.as_deref(), model_server.as_deref(), &m_name, &cands);
        let dur = now_ms().saturating_sub(started);
        let log_info = if no_log { None } else {
            let facts = format!("{{\"propertyGroup\":{},\"predicate\":{},\"tool\":{}}}", json_escape(&pg), json_escape(&pred), json_escape(&tool));
            let resp_tmp = format!("{{\"schema\":\"nnanything.nn-code.search.v1\",\"runId\":{},\"status\":\"ok\",\"debug\":{},\"modelDecision\":{},\"durationMs\":{dur}}}", json_escape(&run_id), debug, format_decision_json(&dec, true));
            write_log_bundle(&log_dir, &run_id, "search", "cli", "", &argv, &facts, &resp_tmp, &cands, &dec, debug, dur)
        };
        let replay_str = log_info.as_ref().map(|(d, _)| json_escape(d)).unwrap_or_else(|| "null".to_string());
        let pool_str = log_info.as_ref().and_then(|(_, p)| p.as_ref()).map(|p| json_escape(p)).unwrap_or_else(|| "null".to_string());
        println!(
            "{{\"schema\":\"nnanything.nn-code.search.v1\",\"runId\":{},\"status\":\"ok\",\"debug\":{},\"modelDecision\":{},\"replayLogDir\":{},\"samplePoolPath\":{},\"durationMs\":{dur}}}",
            json_escape(&run_id), debug, format_decision_json(&dec, true), replay_str, pool_str
        );
        return ExitCode::from(0);
    }

    let Some(repo_path) = repo else {
        println!("{{\"status\":\"rejected\",\"reasonCode\":\"MISSING_REQUIRED_ARGS\",\"message\":\"--repo is required\"}}");
        return ExitCode::from(4);
    };
    let lang = match language_raw.as_deref().and_then(normalize_lang) {
        Some(l) => l,
        None if sub == "calls" || sub == "call-depth" || sub == "value-flow" => "typescript",
        None => {
            println!("{{\"status\":\"rejected\",\"reasonCode\":\"UNSUPPORTED_LANGUAGE\",\"message\":\"--language is required and must be a supported language\"}}");
            return ExitCode::from(4);
        }
    };
    if scopes.is_empty() {
        scopes.push(".".to_string());
    }
    let files = match discover_files(&repo_path, &scopes, lang) {
        Ok(f) => f,
        Err(e) => {
            println!("{{\"status\":\"rejected\",\"reasonCode\":\"INVALID_SCOPE\",\"message\":{}}}", json_escape(&e));
            return ExitCode::from(4);
        }
    };

    let mut symbols = Vec::new();
    let mut imports = Vec::new();
    let mut call_sites = Vec::new();
    for rel in &files {
        let abs = repo_path.join(rel);
        if let Ok(src) = fs::read_to_string(&abs) {
            parse_file_symbols(lang, rel, &src, &mut symbols, &mut imports, &mut call_sites);
        }
    }
    let repo_str = fs::canonicalize(&repo_path).unwrap_or_else(|_| repo_path.clone()).to_string_lossy().to_string();

    if sub == "calls" || sub == "call-depth" {
        let Some(entry_sym_name) = entry_symbol else {
            println!("{{\"status\":\"rejected\",\"reasonCode\":\"MISSING_REQUIRED_ARGS\",\"message\":\"--entry-symbol is required\"}}");
            return ExitCode::from(4);
        };
        let entry = symbols.iter().find(|s| s.name == entry_sym_name && (entry_file.as_deref().is_none() || entry_file.as_deref() == Some(s.file.as_str())));
        let mut nodes = Vec::new();
        let mut edges = Vec::new();
        let mut truncated = false;
        let status = if let Some(es) = entry {
            let mut visited = HashSet::new();
            let mut q = VecDeque::new();
            visited.insert((es.file.clone(), es.name.clone()));
            nodes.push((es.name.clone(), es.file.clone(), 0usize));
            q.push_back((es.name.clone(), es.file.clone(), 0usize));
            while let Some((cur_sym, cur_file, depth)) = q.pop_front() {
                if depth >= max_depth {
                    if call_sites.iter().any(|c| c.caller_name == cur_sym && c.file == cur_file) {
                        truncated = true;
                    }
                    continue;
                }
                for cs in call_sites.iter().filter(|c| c.caller_name == cur_sym && c.file == cur_file) {
                    let target = symbols.iter().find(|s| s.name == cs.callee_name && (s.kind == "function" || s.kind == "method"));
                    let callee_file = target.map(|t| t.file.clone());
                    edges.push((cur_sym.clone(), cur_file.clone(), cs.callee_name.clone(), callee_file.clone(), cs.line, depth + 1));
                    if let Some(t) = target {
                        if visited.insert((t.file.clone(), t.name.clone())) {
                            nodes.push((t.name.clone(), t.file.clone(), depth + 1));
                            q.push_back((t.name.clone(), t.file.clone(), depth + 1));
                        }
                    }
                }
            }
            "achieved"
        } else {
            "rejected"
        };
        let has_direct = !edges.is_empty() || status == "achieved";
        let has_indirect = edges.iter().any(|(_, _, _, _, _, d)| *d > 1);
        let cands = encode_calls_candidates(has_direct, has_indirect, truncated || max_depth == 0, status != "achieved", edges.len());
        let m_name = model_name.unwrap_or_else(|| "cli-calls".to_string());
        let dec = score_candidates(models_dir.as_deref(), model_server.as_deref(), &m_name, &cands);
        let dur = now_ms().saturating_sub(started);

        let edges_json: Vec<String> = edges.iter().map(|(cr, cf, ce, cef, ln, d)| {
            format!("{{\"caller\":{},\"callerFile\":{},\"callee\":{},\"calleeFile\":{},\"line\":{ln},\"depth\":{d}}}",
                json_escape(cr), json_escape(cf), json_escape(ce),
                cef.as_ref().map(|s| json_escape(s)).unwrap_or_else(|| "null".to_string()))
        }).collect();
        let facts = format!("{{\"status\":{},\"language\":{},\"entrySymbol\":{},\"edgeCount\":{},\"edges\":[{}]}}",
            json_escape(status), json_escape(lang), json_escape(&entry_sym_name), edges.len(), edges_json.join(","));
        let log_info = if no_log { None } else {
            write_log_bundle(&log_dir, &run_id, "calls", "calls", &repo_str, &argv, &facts, &facts, &cands, &dec, debug, dur)
        };
        let replay_str = log_info.as_ref().map(|(d, _)| json_escape(d)).unwrap_or_else(|| "null".to_string());
        println!(
            "{{\"schema\":\"nnanything.nn-code.calls.v1\",\"runId\":{},\"status\":{},\"language\":{},\"entrySymbol\":{},\"maxDepth\":{max_depth},\"nodeCount\":{},\"edgeCount\":{},\"truncated\":{truncated},\"edges\":[{}],\"modelDecision\":{},\"replayLogDir\":{},\"durationMs\":{dur}}}",
            json_escape(&run_id), json_escape(status), json_escape(lang), json_escape(&entry_sym_name),
            nodes.len(), edges.len(), edges_json.join(","), format_decision_json(&dec, false), replay_str
        );
        return if status == "achieved" { ExitCode::from(0) } else { ExitCode::from(4) };
    }

    if sub == "value-flow" {
        let Some(asym) = anchor_symbol else {
            println!("{{\"status\":\"rejected\",\"reasonCode\":\"MISSING_REQUIRED_ARGS\",\"message\":\"--anchor-symbol is required\"}}");
            return ExitCode::from(4);
        };
        let mut matched_lines = Vec::new();
        for rel in &files {
            if let Some(af) = &anchor_file { if rel != af { continue; } }
            if let Ok(src) = fs::read_to_string(repo_path.join(rel)) {
                for (idx, line) in src.lines().enumerate() {
                    if line.contains(&asym) {
                        matched_lines.push(format!("{{\"file\":{},\"line\":{},\"text\":{}}}", json_escape(rel), idx + 1, json_escape(line.trim())));
                        if matched_lines.len() >= 50 { break; }
                    }
                }
            }
        }
        let status = if matched_lines.is_empty() { "unknown" } else { "achieved" };
        let cands = encode_vf_candidates(&direction, matched_lines.is_empty(), false, matched_lines.len());
        let m_name = model_name.unwrap_or_else(|| "cli-value-flow".to_string());
        let dec = score_candidates(models_dir.as_deref(), model_server.as_deref(), &m_name, &cands);
        let dur = now_ms().saturating_sub(started);
        let facts = format!("{{\"status\":{},\"language\":{},\"anchorSymbol\":{},\"direction\":{},\"nodeCount\":{},\"nodes\":[{}]}}",
            json_escape(status), json_escape(lang), json_escape(&asym), json_escape(&direction), matched_lines.len(), matched_lines.join(","));
        let log_info = if no_log { None } else {
            write_log_bundle(&log_dir, &run_id, "value-flow", "value-flow", &repo_str, &argv, &facts, &facts, &cands, &dec, debug, dur)
        };
        let replay_str = log_info.as_ref().map(|(d, _)| json_escape(d)).unwrap_or_else(|| "null".to_string());
        println!(
            "{{\"schema\":\"nnanything.nn-code.value-flow.v1\",\"runId\":{},\"status\":{},\"language\":{},\"anchorSymbol\":{},\"direction\":{},\"nodeCount\":{},\"nodes\":[{}],\"modelDecision\":{},\"replayLogDir\":{},\"durationMs\":{dur}}}",
            json_escape(&run_id), json_escape(status), json_escape(lang), json_escape(&asym), json_escape(&direction),
            matched_lines.len(), matched_lines.join(","), format_decision_json(&dec, false), replay_str
        );
        return ExitCode::from(0);
    }

    // sub == "symbols"
    let filtered_symbols: Vec<SymbolRec> = symbols
        .into_iter()
        .filter(|s| file_filter.as_deref().map_or(true, |f| s.file == f))
        .filter(|s| symbol_filters.is_empty() || symbol_filters.iter().any(|f| f == &s.name))
        .collect();
    let total_symbol_count = filtered_symbols.len();
    let effective_limit = limit.unwrap_or_else(|| if symbol_filters.is_empty() && file_filter.is_none() { 100 } else { 0 });
    let truncated_by_limit = effective_limit > 0 && total_symbol_count > effective_limit;
    let out_symbols: &[SymbolRec] = if effective_limit > 0 && total_symbol_count > effective_limit {
        &filtered_symbols[..effective_limit]
    } else {
        &filtered_symbols
    };

    let imports_observed = lang == "python" || lang == "cpp";
    let filtered_calls: Vec<&CallSiteRec> = call_sites
        .iter()
        .filter(|c| file_filter.as_deref().map_or(true, |f| c.file == f))
        .collect();

    let cands = encode_symbol_candidates(!filtered_symbols.is_empty(), !imports.is_empty(), !filtered_calls.is_empty());
    let m_name = model_name.unwrap_or_else(|| "tsjs-symbols".to_string());
    let dec = score_candidates(models_dir.as_deref(), model_server.as_deref(), &m_name, &cands);
    let dur = now_ms().saturating_sub(started);

    let sym_json: Vec<String> = out_symbols.iter().map(|s| {
        let scopes_j: Vec<String> = s.lexical_scope.iter().map(|x| json_escape(x)).collect();
        let owner_j = s.owner_type.as_ref().map(|o| json_escape(o)).unwrap_or_else(|| "null".to_string());
        format!(
            "{{\"symbolId\":{},\"name\":{},\"kind\":{},\"file\":{},\"declSpan\":{{\"startLine\":{},\"startCol\":{},\"endLine\":{},\"endCol\":{}}},\"lexicalScope\":[{}],\"ownerType\":{owner_j},\"visibility\":{}}}",
            json_escape(&s.symbol_id), json_escape(&s.name), json_escape(&s.kind), json_escape(&s.file),
            s.start_line, s.start_col, s.end_line, s.end_col, scopes_j.join(","), json_escape(&s.visibility)
        )
    }).collect();

    let call_json: Vec<String> = filtered_calls.iter().map(|c| {
        format!("{{\"factKind\":\"call_site\",\"callSiteRef\":{},\"calleeName\":{{\"state\":\"known\",\"value\":{}}},\"lexicalScope\":{{\"state\":\"known\",\"value\":{}}}}}",
            json_escape(&c.call_site_ref), json_escape(&c.callee_name), json_escape(&c.file))
    }).collect();

    let imp_json: Vec<String> = imports.iter().map(|im| {
        format!("{{\"file\":{},\"rawSpecifier\":{},\"line\":{}}}", json_escape(&im.file), json_escape(&im.raw_specifier), im.line)
    }).collect();

    let unified_facts_json = format!(
        "{{\"schema\":\"nnanything.unified.relation-facts.v1\",\"episodeRef\":{},\"languageAgnostic\":true,\"callSites\":[{}],\"missing\":[{{\"targetRef\":{},\"fieldRef\":\"callSites\",\"reason\":\"unsupported_pattern\"}}]}}",
        json_escape(&run_id), call_json.join(","), json_escape(&format!("{lang}:callSites:{run_id}"))
    );

    let facts_summary_json = format!(
        "{{\"symbolFactsCount\":{},\"importFactsCount\":{},\"callSiteFactsCount\":{}}}",
        total_symbol_count,
        if imports_observed { imports.len() } else { 0 },
        filtered_calls.len(),
    );

    let full_facts_for_log = format!("{{\"symbolCount\":{total_symbol_count},\"unifiedFacts\":{unified_facts_json}}}");
    let extra_facts_field = if full {
        format!(",\"unifiedFacts\":{unified_facts_json}")
    } else {
        format!(",\"factsSummary\":{facts_summary_json}")
    };

    let imp_count_str = if imports_observed { format!("{}", imports.len()) } else { "null".to_string() };
    let imp_arr_str = if imports_observed { format!("[{}]", imp_json.join(",")) } else { "null".to_string() };

    let log_info = if no_log { None } else {
        let resp_for_log = format!(
            "{{\"schema\":\"nnanything.nn-code.result.v1\",\"runId\":{},\"status\":\"ok\",\"debug\":{},\"language\":{},\"repo\":{},\"symbolCount\":{total_symbol_count},\"returnedSymbolCount\":{},\"truncatedByLimit\":{truncated_by_limit},\"importsObserved\":{imports_observed},\"importCount\":{imp_count_str},\"symbols\":[{}],\"unifiedFacts\":{unified_facts_json},\"modelDecision\":{},\"durationMs\":{dur}}}",
            json_escape(&run_id), debug, json_escape(lang), json_escape(&repo_str),
            out_symbols.len(), sym_json.join(","), format_decision_json(&dec, false)
        );
        write_log_bundle(&log_dir, &run_id, "symbols", lang, &repo_str, &argv, &full_facts_for_log, &resp_for_log, &cands, &dec, debug, dur)
    };
    let replay_str = log_info.as_ref().map(|(d, _)| json_escape(d)).unwrap_or_else(|| "null".to_string());
    let pool_str = log_info.as_ref().and_then(|(_, p)| p.as_ref()).map(|p| json_escape(p)).unwrap_or_else(|| "null".to_string());

    println!(
        "{{\"schema\":\"nnanything.nn-code.result.v1\",\"runId\":{},\"status\":\"ok\",\"debug\":{},\"language\":{},\"repo\":{},\"symbolCount\":{total_symbol_count},\"returnedSymbolCount\":{},\"truncatedByLimit\":{truncated_by_limit},\"importsObserved\":{imports_observed},\"importCount\":{imp_count_str},\"imports\":{imp_arr_str},\"symbols\":[{}]{extra_facts_field},\"modelDecision\":{},\"replayLogDir\":{},\"samplePoolPath\":{},\"durationMs\":{dur}}}",
        json_escape(&run_id), debug, json_escape(lang), json_escape(&repo_str),
        out_symbols.len(), sym_json.join(","), format_decision_json(&dec, false), replay_str, pool_str
    );
    ExitCode::from(0)
}
