mod json;
mod lexer;

use lexer::{tokenize, ImportBinding, RefRec, TokKind, Token};

use std::collections::{BTreeSet, HashSet, VecDeque};
use std::env;
use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::net::TcpStream;
use std::path::{Path, PathBuf};
use std::process::{Command, ExitCode};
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

fn detect_lang_from_ext(name: &str) -> Option<&'static str> {
    for l in ["rust", "typescript", "javascript", "python", "cpp", "kotlin", "java", "swift"] {
        if matches_lang_ext(l, name) {
            return Some(l);
        }
    }
    None
}

fn discover_files_multi(repo: &Path, scopes: &[String], lang_filter: Option<&str>) -> Result<Vec<(String, &'static str)>, String> {
    let repo_real = fs::canonicalize(repo).map_err(|e| format!("invalid --repo {}: {e}", repo.display()))?;
    let mut found = BTreeSet::new();

    fn walk(dir: &Path, repo_real: &Path, lang_filter: Option<&str>, found: &mut BTreeSet<(String, &'static str)>) {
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
                walk(&path, repo_real, lang_filter, found);
            } else if meta.is_file() {
                if let Some(dl) = detect_lang_from_ext(&name_s) {
                    if lang_filter.map_or(true, |lf| lf == dl) {
                        if let Ok(rel) = path.strip_prefix(repo_real) {
                            found.insert((rel.to_string_lossy().replace('\\', "/"), dl));
                        }
                    }
                }
            }
        }
    }

    for scope in scopes {
        let target = repo_real.join(scope);
        let meta = fs::symlink_metadata(&target).map_err(|e| format!("scope not found {}: {e}", scope))?;
        if meta.file_type().is_symlink() { continue; }
        if meta.is_dir() {
            walk(&target, &repo_real, lang_filter, &mut found);
        } else if meta.is_file() {
            let name = target.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
            if let Some(dl) = detect_lang_from_ext(&name) {
                if lang_filter.map_or(true, |lf| lf == dl) {
                    if let Ok(rel) = target.strip_prefix(&repo_real) {
                        found.insert((rel.to_string_lossy().replace('\\', "/"), dl));
                    }
                }
            }
        }
    }
    Ok(found.into_iter().collect())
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
    is_default_export: bool,
}

#[derive(Clone)]
struct ImportRec {
    file: String,
    raw_specifier: String,
    line: usize,
}

#[derive(Clone)]
struct ReExportRec {
    file: String,
    exported_name: String,
    local_name: String,
    raw_specifier: String,
    is_star: bool,
}

#[derive(Clone)]
struct CallSiteRec {
    call_site_ref: String,
    callee_name: String,
    caller_declaration_id: String,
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
            | "enum" | "function" | "import" | "export" | "else" | "elif" | "impl" | "pub"
    )
}

fn is_ident(tok: &Token) -> Option<&str> {
    match &tok.kind {
        TokKind::Ident(s) => Some(s.as_str()),
        _ => None,
    }
}

fn find_matching_paren(tokens: &[Token], open_idx: usize) -> Option<usize> {
    let mut depth = 0i32;
    for (idx, t) in tokens[open_idx..].iter().enumerate() {
        match t.kind {
            TokKind::Punct('(') => depth += 1,
            TokKind::Punct(')') => {
                depth -= 1;
                if depth == 0 {
                    return Some(open_idx + idx);
                }
            }
            _ => {}
        }
    }
    None
}

fn find_brace_end_line(tokens: &[Token], start_tok: usize, fallback_line: usize) -> (usize, usize) {
    let mut depth = 0i32;
    let mut seen_open = false;
    for t in &tokens[start_tok..] {
        match t.kind {
            TokKind::Punct('{') => {
                depth += 1;
                seen_open = true;
            }
            TokKind::Punct('}') => {
                depth -= 1;
                if seen_open && depth <= 0 {
                    return (t.line, t.col + 1);
                }
            }
            TokKind::Punct(';') if !seen_open => {
                return (t.line, t.col + 1);
            }
            _ => {}
        }
    }
    (fallback_line, 1)
}

fn find_fn_body_brace_end(tokens: &[Token], start_tok: usize, fallback_line: usize) -> (usize, usize) {
    let n = tokens.len();
    let mut k = start_tok;
    // Skip until opening '(' of parameter list (handling optional generic <...>)
    let mut angle = 0i32;
    while k < n {
        match tokens[k].kind {
            TokKind::Punct('<') => angle += 1,
            TokKind::Punct('>') if angle > 0 => angle -= 1,
            TokKind::Punct('(') if angle == 0 => {
                if let Some(close_p) = find_matching_paren(tokens, k) {
                    k = close_p + 1;
                    break;
                }
                return find_brace_end_line(tokens, start_tok, fallback_line);
            }
            TokKind::Punct('{') if angle == 0 => return find_brace_end_line(tokens, k, fallback_line),
            TokKind::Punct(';') if angle == 0 => return (tokens[k].line, tokens[k].col + 1),
            _ => {}
        }
        k += 1;
    }
    // Skip return type annotation (balanced <...>, (...), and inline type-literal {...}) until body '{'
    let mut ret_angle = 0i32;
    let mut ret_paren = 0i32;
    while k < n {
        match tokens[k].kind {
            TokKind::Punct('<') => ret_angle += 1,
            TokKind::Punct('>') if ret_angle > 0 => ret_angle -= 1,
            TokKind::Punct('(') => ret_paren += 1,
            TokKind::Punct(')') if ret_paren > 0 => ret_paren -= 1,
            TokKind::Punct('{') if ret_angle == 0 && ret_paren == 0 => {
                // If preceded by ':', '|', or '&', it's an inline return type literal `{ ... }`, skip it!
                let is_type_lit = k > 0 && matches!(tokens[k - 1].kind, TokKind::Punct(':') | TokKind::Punct('|') | TokKind::Punct('&'));
                if is_type_lit {
                    let mut td = 1i32;
                    k += 1;
                    while k < n && td > 0 {
                        match tokens[k].kind {
                            TokKind::Punct('{') => td += 1,
                            TokKind::Punct('}') => td -= 1,
                            _ => {}
                        }
                        k += 1;
                    }
                    continue;
                }
                return find_brace_end_line(tokens, k, fallback_line);
            }
            TokKind::Punct('{') => {
                // Inside <...> or (...), e.g. Promise<{ a: T }>: skip balanced brace
                let mut td = 1i32;
                k += 1;
                while k < n && td > 0 {
                    match tokens[k].kind {
                        TokKind::Punct('{') => td += 1,
                        TokKind::Punct('}') => td -= 1,
                        _ => {}
                    }
                    k += 1;
                }
                continue;
            }
            TokKind::Arrow if ret_angle == 0 && ret_paren == 0 => {
                if k + 1 < n && matches!(tokens[k + 1].kind, TokKind::Punct('{')) {
                    return find_brace_end_line(tokens, k + 1, fallback_line);
                }
                k += 1;
                while k < n && !matches!(tokens[k].kind, TokKind::Punct(';')) {
                    k += 1;
                }
                if k < n { return (tokens[k].line, tokens[k].col + 1); }
                return (fallback_line, 1);
            }
            TokKind::Punct(';') if ret_angle == 0 && ret_paren == 0 => return (tokens[k].line, tokens[k].col + 1),
            _ => {}
        }
        k += 1;
    }
    (fallback_line, 1)
}

fn parse_file_symbols(
    lang: &str,
    rel_file: &str,
    src: &str,
    symbols: &mut Vec<SymbolRec>,
    imports: &mut Vec<ImportRec>,
    import_bindings: &mut Vec<ImportBinding>,
    reexports: &mut Vec<ReExportRec>,
    call_sites: &mut Vec<CallSiteRec>,
    refs: &mut Vec<RefRec>,
) {
    let lines: Vec<&str> = src.lines().collect();
    let total_lines = lines.len().max(1);
    let tokens = tokenize(lang, src);
    let n = tokens.len();

    // Scope stack: (kind, name, brace_depth_or_indent, start_line, end_line)
    let mut scope_stack: Vec<(String, String, usize, usize, usize)> = Vec::new();
    let mut brace_depth = 0usize;
    let mut i = 0usize;
    let mut decl_token_indices: HashSet<usize> = HashSet::new();
    let mut skip_ref_indices: HashSet<usize> = HashSet::new();

    while i < n {
        let tok = &tokens[i];

        if lang == "python" {
            if matches!(tok.kind, TokKind::Newline) {
                i += 1;
                continue;
            }
            while let Some((_, _, owner_indent, _, _)) = scope_stack.last() {
                if tok.indent <= *owner_indent {
                    scope_stack.pop();
                } else {
                    break;
                }
            }
            if let Some(kw) = is_ident(tok) {
                if kw == "import" || kw == "from" {
                    let line_no = tok.line;
                    let mut j = i + 1;
                    let mut spec = String::new();
                    while j < n && !matches!(tokens[j].kind, TokKind::Newline) {
                        if let Some(s) = is_ident(&tokens[j]) {
                            if s == "import" { break; }
                            if !spec.is_empty() { spec.push('.'); }
                            spec.push_str(s);
                        }
                        j += 1;
                    }
                    if !spec.is_empty() {
                        imports.push(ImportRec { file: rel_file.to_string(), raw_specifier: spec.clone(), line: line_no });
                    }
                    if kw == "from" && j < n && is_ident(&tokens[j]) == Some("import") {
                        j += 1;
                        while j < n && !matches!(tokens[j].kind, TokKind::Newline) {
                            if let Some(orig) = is_ident(&tokens[j]) {
                                let mut local = orig.to_string();
                                if j + 2 < n && is_ident(&tokens[j + 1]) == Some("as") {
                                    if let Some(al) = is_ident(&tokens[j + 2]) {
                                        local = al.to_string();
                                        j += 2;
                                    }
                                }
                                import_bindings.push(ImportBinding {
                                    file: rel_file.to_string(),
                                    local_name: local,
                                    imported_name: orig.to_string(),
                                    raw_specifier: spec.clone(),
                                    is_namespace: false,
                                });
                            }
                            j += 1;
                        }
                    }
                    i = j;
                    continue;
                } else if kw == "class" || kw == "def" || (kw == "async" && i + 1 < n && is_ident(&tokens[i + 1]) == Some("def")) {
                    let is_class = kw == "class";
                    let name_idx = if kw == "async" { i + 2 } else { i + 1 };
                    if name_idx < n {
                        if let Some(name) = is_ident(&tokens[name_idx]) {
                            decl_token_indices.insert(name_idx);
                            let line_no = tok.line;
                            let end_line = find_python_block_end(&lines, line_no.saturating_sub(1), tok.indent);
                            let owner = scope_stack.iter().rev().find(|(k, _, _, _, _)| k == "class").map(|(_, nm, _, _, _)| nm.clone());
                            let kind = if is_class { "class" } else if owner.is_some() { "method" } else { "function" };
                            let vis = if name.starts_with('_') { "private" } else { "public" };
                            let lex: Vec<String> = scope_stack.iter().map(|(_, nm, _, _, _)| nm.clone()).collect();
                            symbols.push(SymbolRec {
                                symbol_id: format!("{rel_file}#{name}@{line_no}:{}", tok.col),
                                name: name.to_string(),
                                kind: kind.to_string(),
                                file: rel_file.to_string(),
                                start_line: line_no,
                                start_col: tok.col,
                                end_line,
                                end_col: 1,
                                lexical_scope: lex,
                                owner_type: owner,
                                visibility: vis.to_string(),
                                is_default_export: false,
                            });
                            scope_stack.push((kind.to_string(), name.to_string(), tok.indent, line_no, end_line));
                            i = name_idx + 1;
                            continue;
                        }
                    }
                }
            }
            i += 1;
            continue;
        }

        // Brace-based languages
        match tok.kind {
            TokKind::Punct('{') => {
                brace_depth += 1;
                i += 1;
                continue;
            }
            TokKind::Punct('}') => {
                brace_depth = brace_depth.saturating_sub(1);
                while let Some((_, _, d, _, _)) = scope_stack.last() {
                    if brace_depth < *d {
                        scope_stack.pop();
                    } else {
                        break;
                    }
                }
                i += 1;
                continue;
            }
            _ => {}
        }

        // C++ #include
        if lang == "cpp" && matches!(tok.kind, TokKind::Punct('#')) && i + 1 < n && is_ident(&tokens[i + 1]) == Some("include") {
            let line_txt = lines.get(tok.line.saturating_sub(1)).copied().unwrap_or("");
            let raw = line_txt.trim().trim_start_matches("#include").trim().trim_matches(|c| c == '"' || c == '<' || c == '>').to_string();
            imports.push(ImportRec { file: rel_file.to_string(), raw_specifier: raw, line: tok.line });
            i += 2;
            continue;
        }

        if let Some(kw) = is_ident(tok) {
            // Multi-line TS/JS import / re-export (including default imports `import Foo from "./x.js"`)
            if (lang == "typescript" || lang == "javascript") && (kw == "import" || (kw == "export" && i + 1 < n && matches!(tokens[i + 1].kind, TokKind::Punct('{') | TokKind::Punct('*')))) {
                let start_line = tok.line;
                let mut j = i + 1;
                let mut pairs: Vec<(String, String, bool)> = Vec::new();
                let mut in_braces = false;
                while j < n && !matches!(tokens[j].kind, TokKind::Punct(';')) {
                    if is_ident(&tokens[j]) == Some("from") {
                        break;
                    }
                    if matches!(tokens[j].kind, TokKind::Punct('{')) {
                        in_braces = true;
                        j += 1;
                        continue;
                    }
                    if matches!(tokens[j].kind, TokKind::Punct('}')) {
                        in_braces = false;
                        j += 1;
                        continue;
                    }
                    if matches!(tokens[j].kind, TokKind::Punct('*')) && j + 2 < n && is_ident(&tokens[j + 1]) == Some("as") {
                        if let Some(ns_name) = is_ident(&tokens[j + 2]) {
                            pairs.push((ns_name.to_string(), "*".to_string(), true));
                            j += 3;
                            continue;
                        }
                    }
                    if let Some(orig) = is_ident(&tokens[j]) {
                        if orig != "type" && orig != "as" {
                            if kw == "import" && !in_braces {
                                // Default import: `import Foo from ...` or `import Foo, { a } from ...`
                                pairs.push((orig.to_string(), "default".to_string(), false));
                            } else {
                                let mut local = orig.to_string();
                                if j + 2 < n && is_ident(&tokens[j + 1]) == Some("as") {
                                    if let Some(al) = is_ident(&tokens[j + 2]) {
                                        local = al.to_string();
                                        if kw == "export" {
                                            skip_ref_indices.insert(j + 2);
                                        }
                                        j += 2;
                                    }
                                }
                                pairs.push((local, orig.to_string(), false));
                            }
                        }
                    }
                    j += 1;
                }
                if j < n && is_ident(&tokens[j]) == Some("from") {
                    let from_line = tokens[j].line;
                    let line_txt = lines.get(from_line.saturating_sub(1)).copied().unwrap_or("");
                    let spec = line_txt.split("from").nth(1).unwrap_or("").trim().trim_end_matches(';').trim().trim_matches(|c| c == '"' || c == '\'').to_string();
                    if !spec.is_empty() {
                        imports.push(ImportRec { file: rel_file.to_string(), raw_specifier: spec.clone(), line: start_line });
                        if kw == "export" {
                            if pairs.is_empty() {
                                reexports.push(ReExportRec {
                                    file: rel_file.to_string(),
                                    exported_name: "*".to_string(),
                                    local_name: "*".to_string(),
                                    raw_specifier: spec.clone(),
                                    is_star: true,
                                });
                            } else {
                                for (local, orig, is_ns) in &pairs {
                                    reexports.push(ReExportRec {
                                        file: rel_file.to_string(),
                                        exported_name: local.clone(),
                                        local_name: orig.clone(),
                                        raw_specifier: spec.clone(),
                                        is_star: *is_ns,
                                    });
                                }
                            }
                        } else {
                            for (local, orig, is_ns) in pairs {
                                import_bindings.push(ImportBinding {
                                    file: rel_file.to_string(),
                                    local_name: local,
                                    imported_name: orig,
                                    raw_specifier: spec.clone(),
                                    is_namespace: is_ns,
                                });
                            }
                        }
                    }
                    while j < n && tokens[j].line == from_line && !matches!(tokens[j].kind, TokKind::Punct(';')) {
                        j += 1;
                    }
                }
                i = j + 1;
                continue;
            }

            // Rust use statement (supports grouped `use path::{a as b, c};`)
            if lang == "rust" && kw == "use" {
                let start_line = tok.line;
                let mut j = i + 1;
                let mut prefix_parts: Vec<String> = Vec::new();
                let mut in_group = false;
                let mut group_items: Vec<(String, String)> = Vec::new();
                while j < n && !matches!(tokens[j].kind, TokKind::Punct(';')) {
                    if matches!(tokens[j].kind, TokKind::Punct('{')) {
                        in_group = true;
                        j += 1;
                        continue;
                    }
                    if matches!(tokens[j].kind, TokKind::Punct('}')) {
                        in_group = false;
                        j += 1;
                        continue;
                    }
                    if let Some(id) = is_ident(&tokens[j]) {
                        if in_group {
                            let mut local = id.to_string();
                            if j + 2 < n && is_ident(&tokens[j + 1]) == Some("as") {
                                if let Some(al) = is_ident(&tokens[j + 2]) {
                                    local = al.to_string();
                                    j += 2;
                                }
                            }
                            group_items.push((local, id.to_string()));
                        } else if id != "as" {
                            prefix_parts.push(id.to_string());
                        }
                    }
                    j += 1;
                }
                let raw = prefix_parts.join("::");
                if !raw.is_empty() {
                    imports.push(ImportRec { file: rel_file.to_string(), raw_specifier: raw.clone(), line: start_line });
                    if group_items.is_empty() {
                        if let Some(last_id) = prefix_parts.last() {
                            import_bindings.push(ImportBinding {
                                file: rel_file.to_string(),
                                local_name: last_id.clone(),
                                imported_name: last_id.clone(),
                                raw_specifier: raw,
                                is_namespace: false,
                            });
                        }
                    } else {
                        for (local, orig) in group_items {
                            import_bindings.push(ImportBinding {
                                file: rel_file.to_string(),
                                local_name: local,
                                imported_name: orig.clone(),
                                raw_specifier: format!("{raw}::{orig}"),
                                is_namespace: false,
                            });
                        }
                    }
                }
                i = j + 1;
                continue;
            }

            // Declaration detection
            let line_txt = lines.get(tok.line.saturating_sub(1)).copied().unwrap_or("").trim();
            let vis = if line_txt.starts_with("export ") || line_txt.starts_with("pub ") || line_txt.starts_with("pub(") || line_txt.starts_with("public ") {
                if lang == "typescript" || lang == "javascript" { "exported" } else { "public" }
            } else {
                "private"
            };

            if lang == "rust" {
                if kw == "impl" {
                    let mut j = i + 1;
                    if j < n && matches!(tokens[j].kind, TokKind::Punct('<')) {
                        while j < n && !matches!(tokens[j].kind, TokKind::Punct('>')) { j += 1; }
                        j += 1;
                    }
                    // Find type name before '{' or "for"
                    let mut impl_name = None;
                    while j < n && !matches!(tokens[j].kind, TokKind::Punct('{')) {
                        if is_ident(&tokens[j]) == Some("for") {
                            if j + 1 < n { impl_name = is_ident(&tokens[j + 1]).map(|s| s.to_string()); }
                            break;
                        }
                        if let Some(id) = is_ident(&tokens[j]) {
                            impl_name = Some(id.to_string());
                        }
                        j += 1;
                    }
                    if let Some(nm) = impl_name {
                        let (end_line, _) = find_brace_end_line(&tokens, i, total_lines);
                        scope_stack.push(("impl".to_string(), nm, brace_depth + 1, tok.line, end_line));
                    }
                    i += 1;
                    continue;
                }
                let kind = match kw {
                    "fn" => "function",
                    "struct" => "struct",
                    "enum" => "enum",
                    "trait" => "trait",
                    "mod" => "module",
                    _ => "",
                };
                if !kind.is_empty() && i + 1 < n {
                    if let Some(name) = is_ident(&tokens[i + 1]) {
                        decl_token_indices.insert(i + 1);
                        if kind == "module" {
                            imports.push(ImportRec {
                                file: rel_file.to_string(),
                                raw_specifier: format!("mod::{name}"),
                                line: tok.line,
                            });
                        }
                        let (end_line, end_col) = if kind == "function" {
                            find_fn_body_brace_end(&tokens, i, total_lines)
                        } else {
                            find_brace_end_line(&tokens, i, total_lines)
                        };
                        let owner = scope_stack.iter().rev().find(|(k, _, _, _, _)| k == "impl" || k == "trait").map(|(_, nm, _, _, _)| nm.clone());
                        let eff_kind = if kind == "function" && owner.is_some() { "method" } else { kind };
                        let mut lex = vec!["crate".to_string()];
                        for (_, nm, _, _, _) in &scope_stack { lex.push(nm.clone()); }
                        symbols.push(SymbolRec {
                            symbol_id: format!("{rel_file}#{name}@{}:{}", tok.line, tok.col),
                            name: name.to_string(),
                            kind: eff_kind.to_string(),
                            file: rel_file.to_string(),
                            start_line: tok.line,
                            start_col: tok.col,
                            end_line,
                            end_col,
                            lexical_scope: lex,
                            owner_type: owner,
                            visibility: vis.to_string(),
                            is_default_export: line_txt.starts_with("export default "),
                        });
                        if matches!(eff_kind, "function" | "method" | "module") {
                            scope_stack.push((eff_kind.to_string(), name.to_string(), brace_depth + 1, tok.line, end_line));
                        }
                        i += 2;
                        continue;
                    }
                }
            } else if lang == "cpp" {
                let kind = match kw {
                    "namespace" => "namespace",
                    "class" => "class",
                    "struct" => "struct",
                    _ => "",
                };
                if !kind.is_empty() && i + 1 < n {
                    if let Some(name) = is_ident(&tokens[i + 1]) {
                        decl_token_indices.insert(i + 1);
                        if kind == "module" {
                            imports.push(ImportRec {
                                file: rel_file.to_string(),
                                raw_specifier: format!("mod::{name}"),
                                line: tok.line,
                            });
                        }
                        let (end_line, end_col) = if kind == "function" {
                            find_fn_body_brace_end(&tokens, i, total_lines)
                        } else {
                            find_brace_end_line(&tokens, i, total_lines)
                        };
                        let lex: Vec<String> = scope_stack.iter().map(|(_, nm, _, _, _)| nm.clone()).collect();
                        symbols.push(SymbolRec {
                            symbol_id: format!("{rel_file}#{name}@{}:{}", tok.line, tok.col),
                            name: name.to_string(),
                            kind: kind.to_string(),
                            file: rel_file.to_string(),
                            start_line: tok.line,
                            start_col: tok.col,
                            end_line,
                            end_col,
                            lexical_scope: lex,
                            owner_type: None,
                            visibility: "public".to_string(),
                            is_default_export: false,
                        });
                        scope_stack.push((kind.to_string(), name.to_string(), brace_depth + 1, tok.line, end_line));
                        i += 2;
                        continue;
                    }
                }
                // C++ function/method definition: Ident (...) {
                if !is_keyword_call(kw) && i + 1 < n && matches!(tokens[i + 1].kind, TokKind::Punct('(')) {
                    if let Some(close_p) = find_matching_paren(&tokens, i + 1) {
                        let mut k = close_p + 1;
                        while k < n && matches!(is_ident(&tokens[k]), Some("const") | Some("override") | Some("noexcept")) {
                            k += 1;
                        }
                        if k < n && matches!(tokens[k].kind, TokKind::Punct('{')) {
                            let is_method_sig = i >= 2 && matches!(tokens[i - 1].kind, TokKind::DoubleColon);
                            let in_class = scope_stack.iter().any(|(sk, _, _, _, _)| sk == "class" || sk == "struct");
                            if brace_depth == 0 || in_class || scope_stack.last().map_or(false, |(sk, _, _, _, _)| sk == "namespace") {
                                decl_token_indices.insert(i);
                                let owner = if is_method_sig {
                                    is_ident(&tokens[i - 2]).map(|s| s.to_string())
                                } else {
                                    scope_stack.iter().rev().find(|(sk, _, _, _, _)| sk == "class" || sk == "struct").map(|(_, nm, _, _, _)| nm.clone())
                                };
                                let eff_kind = if owner.is_some() { "method" } else { "function" };
                                let (end_line, end_col) = find_brace_end_line(&tokens, i, total_lines);
                                let lex: Vec<String> = scope_stack.iter().map(|(_, nm, _, _, _)| nm.clone()).collect();
                                symbols.push(SymbolRec {
                                    symbol_id: format!("{rel_file}#{kw}@{}:{}", tok.line, tok.col),
                                    name: kw.to_string(),
                                    kind: eff_kind.to_string(),
                                    file: rel_file.to_string(),
                                    start_line: tok.line,
                                    start_col: tok.col,
                                    end_line,
                                    end_col,
                                    lexical_scope: lex,
                                    owner_type: owner,
                                    visibility: "public".to_string(),
                                is_default_export: false,
                                });
                                scope_stack.push((eff_kind.to_string(), kw.to_string(), brace_depth + 1, tok.line, end_line));
                                i += 1;
                                continue;
                            }
                        }
                    }
                }
            } else {
                // TS / JS / Kotlin / Java / Swift
                let kind = match kw {
                    "function" | "fun" | "func" => "function",
                    "class" => "class",
                    "interface" => "interface",
                    "type" if brace_depth == 0 => "type",
                    "enum" => "enum",
                    _ => "",
                };
                if !kind.is_empty() && i + 1 < n {
                    if let Some(name) = is_ident(&tokens[i + 1]) {
                        decl_token_indices.insert(i + 1);
                        if kind == "module" {
                            imports.push(ImportRec {
                                file: rel_file.to_string(),
                                raw_specifier: format!("mod::{name}"),
                                line: tok.line,
                            });
                        }
                        let (end_line, end_col) = if kind == "function" {
                            find_fn_body_brace_end(&tokens, i, total_lines)
                        } else {
                            find_brace_end_line(&tokens, i, total_lines)
                        };
                        let lex: Vec<String> = scope_stack.iter().map(|(_, nm, _, _, _)| nm.clone()).collect();
                        symbols.push(SymbolRec {
                            symbol_id: format!("{rel_file}#{name}@{}:{}", tok.line, tok.col),
                            name: name.to_string(),
                            kind: kind.to_string(),
                            file: rel_file.to_string(),
                            start_line: tok.line,
                            start_col: tok.col,
                            end_line,
                            end_col,
                            lexical_scope: lex,
                            owner_type: None,
                            visibility: vis.to_string(),
                            is_default_export: line_txt.starts_with("export default "),
                        });
                        if matches!(kind, "function" | "class" | "interface") {
                            scope_stack.push((kind.to_string(), name.to_string(), brace_depth + 1, tok.line, end_line));
                        }
                        i += 2;
                        continue;
                    }
                }
                // Top-level const / let (only at brace_depth == 0 so local vars don't pollute!)
                if brace_depth == 0 && (kw == "const" || kw == "let") && i + 1 < n {
                    if matches!(tokens[i + 1].kind, TokKind::Punct('{') | TokKind::Punct('[')) {
                        let close_ch = if matches!(tokens[i + 1].kind, TokKind::Punct('{')) { '}' } else { ']' };
                        let mut j = i + 2;
                        while j < n && !matches!(tokens[j].kind, TokKind::Punct(c) if c == close_ch) {
                            if let Some(dname) = is_ident(&tokens[j]) {
                                decl_token_indices.insert(j);
                                symbols.push(SymbolRec {
                                    symbol_id: format!("{rel_file}#{dname}@{}:{}", tokens[j].line, tokens[j].col),
                                    name: dname.to_string(),
                                    kind: "variable".to_string(),
                                    file: rel_file.to_string(),
                                    start_line: tokens[j].line,
                                    start_col: tokens[j].col,
                                    end_line: tokens[j].line,
                                    end_col: tokens[j].col + dname.len(),
                                    lexical_scope: vec![],
                                    owner_type: None,
                                    visibility: vis.to_string(),
                                is_default_export: false,
                                });
                            }
                            j += 1;
                        }
                        i = j + 1;
                        continue;
                    }
                    if let Some(name) = is_ident(&tokens[i + 1]) {
                        decl_token_indices.insert(i + 1);
                        // Detect arrow function: const foo = (...) => {
                        let mut is_arrow = false;
                        for k in (i + 2)..n.min(i + 60) {
                            if matches!(tokens[k].kind, TokKind::Arrow) {
                                is_arrow = true;
                                break;
                            }
                            if matches!(tokens[k].kind, TokKind::Punct(';')) {
                                break;
                            }
                        }
                        let (end_line, end_col) = if is_arrow {
                            find_fn_body_brace_end(&tokens, i + 2, total_lines)
                        } else {
                            find_brace_end_line(&tokens, i, total_lines)
                        };
                        let eff_kind = if is_arrow { "function" } else { "variable" };
                        symbols.push(SymbolRec {
                            symbol_id: format!("{rel_file}#{name}@{}:{}", tok.line, tok.col),
                            name: name.to_string(),
                            kind: eff_kind.to_string(),
                            file: rel_file.to_string(),
                            start_line: tok.line,
                            start_col: tok.col,
                            end_line,
                            end_col,
                            lexical_scope: vec![],
                            owner_type: None,
                            visibility: vis.to_string(),
                            is_default_export: line_txt.starts_with("export default "),
                        });
                        if is_arrow {
                            scope_stack.push(("function".to_string(), name.to_string(), brace_depth + 1, tok.line, end_line));
                        }
                        i += 2;
                        continue;
                    }
                }
                // Class / interface method in TS/JS/Java
                let in_class = scope_stack.last().map_or(false, |(sk, _, _, _, _)| sk == "class" || sk == "interface");
                if in_class && !is_keyword_call(kw) && !matches!(kw, "private" | "public" | "protected" | "static" | "async" | "readonly" | "override" | "constructor" | "get" | "set") && i + 1 < n && matches!(tokens[i + 1].kind, TokKind::Punct('(')) {
                    if let Some(close_p) = find_matching_paren(&tokens, i + 1) {
                        let mut k = close_p + 1;
                        let mut has_body = false;
                        while k < n.min(close_p + 12) {
                            if matches!(tokens[k].kind, TokKind::Punct('{')) {
                                has_body = true;
                                break;
                            }
                            if matches!(tokens[k].kind, TokKind::Punct(';')) {
                                break;
                            }
                            k += 1;
                        }
                        if has_body {
                            decl_token_indices.insert(i);
                            let owner = scope_stack.iter().rev().find(|(sk, _, _, _, _)| sk == "class" || sk == "interface").map(|(_, nm, _, _, _)| nm.clone());
                            let (end_line, end_col) = find_fn_body_brace_end(&tokens, i, total_lines);
                            let lex: Vec<String> = scope_stack.iter().map(|(_, nm, _, _, _)| nm.clone()).collect();
                            symbols.push(SymbolRec {
                                symbol_id: format!("{rel_file}#{kw}@{}:{}", tok.line, tok.col),
                                name: kw.to_string(),
                                kind: "method".to_string(),
                                file: rel_file.to_string(),
                                start_line: tok.line,
                                start_col: tok.col,
                                end_line,
                                end_col,
                                lexical_scope: lex,
                                owner_type: owner,
                                visibility: if line_txt.starts_with("private ") { "private" } else { "public" }.to_string(),
                                is_default_export: false,
                            });
                            scope_stack.push(("method".to_string(), kw.to_string(), brace_depth + 1, tok.line, end_line));
                            i += 1;
                            continue;
                        }
                    }
                }
            }
        }
        i += 1;
    }

    // Second pass over lossless tokens: extract call_sites and identifier-level RefRecs
    // (guaranteed zero matches inside comments or string literals!)
    let mut fn_spans: Vec<&SymbolRec> = symbols
        .iter()
        .filter(|s| s.file == rel_file && (s.kind == "function" || s.kind == "method"))
        .collect();
    let use_columns = matches!(lang, "typescript" | "javascript");
    fn_spans.sort_by_key(|s| (
        s.start_line,
        if use_columns { s.start_col } else { 0 },
        std::cmp::Reverse(s.end_line),
        std::cmp::Reverse(if use_columns { s.end_col } else { 0 }),
    ));

    let find_enclosing = |tok: &Token| -> Option<&SymbolRec> {
        fn_spans.iter().rev().copied().find(|s| {
            if use_columns {
                (s.start_line, s.start_col) <= (tok.line, tok.col)
                    && (tok.line, tok.col) < (s.end_line, s.end_col)
            } else {
                s.start_line <= tok.line && tok.line <= s.end_line
            }
        })
    };

    let mut local_shadows: HashSet<(String, String)> = HashSet::new();
    let mut type_annotation_indices: HashSet<usize> = HashSet::new();

    // 1. Collect function/method parameters and mark inline type-annotation tokens
    for &decl_idx in &decl_token_indices {
        if decl_idx >= n { continue; }
        let tok = &tokens[decl_idx];
        let Some(fn_name) = is_ident(tok) else { continue; };
        if !fn_spans.iter().any(|s| s.name == fn_name && s.start_line == tok.line) { continue; }
        let mut p = decl_idx + 1;
        let mut ang = 0i32;
        while p < n.min(decl_idx + 20) {
            match tokens[p].kind {
                TokKind::Punct('<') => ang += 1,
                TokKind::Punct('>') if ang > 0 => ang -= 1,
                TokKind::Punct('(') if ang == 0 => break,
                TokKind::Punct('{') | TokKind::Punct(';') if ang == 0 => { p = n; break; }
                _ => {}
            }
            p += 1;
        }
        if p < n && matches!(tokens[p].kind, TokKind::Punct('(')) {
            if let Some(close_p) = find_matching_paren(&tokens, p) {
                let mut q = p + 1;
                let mut in_type = false;
                let mut type_depth = 0i32;
                let mut expect_param = true;
                while q < close_p {
                    match &tokens[q].kind {
                        TokKind::Punct(':') if !in_type => {
                            in_type = true;
                            expect_param = false;
                        }
                        TokKind::Punct(',') if !in_type || type_depth == 0 => {
                            in_type = false;
                            expect_param = true;
                        }
                        TokKind::Punct('=') if !in_type => {
                            expect_param = false;
                        }
                        TokKind::Punct('{') | TokKind::Punct('[') | TokKind::Punct('<') | TokKind::Punct('(') => {
                            if in_type { type_depth += 1; }
                        }
                        TokKind::Punct('}') | TokKind::Punct(']') | TokKind::Punct('>') | TokKind::Punct(')') => {
                            if in_type && type_depth > 0 { type_depth -= 1; }
                        }
                        TokKind::Ident(pname) => {
                            if in_type {
                                type_annotation_indices.insert(q);
                            } else if expect_param && !matches!(pname.as_str(), "self" | "mut" | "ref" | "private" | "public" | "readonly") {
                                local_shadows.insert((fn_name.to_string(), pname.clone()));
                            }
                        }
                        _ => {}
                    }
                    q += 1;
                }
            }
        }
    }

    // 2. Collect local `let/const/var` (including `{ raw: config }` renamed destructuring), `catch (e)`, and inline arrow closures `(config) => ...`
    let mut closure_shadows: Vec<(String, usize, usize)> = Vec::new();
    for (idx, tok) in tokens.iter().enumerate() {
        if matches!(tok.kind, TokKind::Arrow) && idx >= 1 {
            let body_end_line = if idx + 1 < n && matches!(tokens[idx + 1].kind, TokKind::Punct('{')) {
                find_brace_end_line(&tokens, idx + 1, total_lines).0
            } else {
                let mut e = idx + 1;
                let mut pd = 0i32;
                while e < n {
                    match tokens[e].kind {
                        TokKind::Punct('(') => pd += 1,
                        TokKind::Punct(')') => {
                            if pd == 0 { break; }
                            pd -= 1;
                        }
                        TokKind::Punct(';') | TokKind::Punct(',') if pd == 0 => break,
                        _ => {}
                    }
                    e += 1;
                }
                tokens.get(e.min(n - 1)).map(|t| t.line).unwrap_or(tok.line)
            };
            if let Some(pname) = is_ident(&tokens[idx - 1]) {
                closure_shadows.push((pname.to_string(), tok.line, body_end_line));
            } else if matches!(tokens[idx - 1].kind, TokKind::Punct(')')) {
                // Find matching '(' backwards
                let mut depth = 1i32;
                let mut p_start = idx - 1;
                while p_start > 0 && depth > 0 {
                    p_start -= 1;
                    match tokens[p_start].kind {
                        TokKind::Punct(')') => depth += 1,
                        TokKind::Punct('(') => depth -= 1,
                        _ => {}
                    }
                }
                if depth == 0 {
                    let param_line = tokens[p_start].line;
                    let mut q = p_start + 1;
                    let mut in_type = false;
                    let mut expect_p = true;
                    while q < idx - 1 {
                        match &tokens[q].kind {
                            TokKind::Punct(':') => { in_type = true; expect_p = false; }
                            TokKind::Punct(',') => { in_type = false; expect_p = true; }
                            TokKind::Punct('=') => { expect_p = false; }
                            TokKind::Ident(pn) if !in_type && expect_p => {
                                closure_shadows.push((pn.clone(), param_line, body_end_line));
                            }
                            _ => {}
                        }
                        q += 1;
                    }
                }
            }
        }
        let Some(name) = is_ident(tok) else { continue; };
        let Some(enc) = find_enclosing(tok).map(|s| s.name.clone()) else { continue; };
        if matches!(name, "let" | "const" | "var") && idx + 1 < n {
            if matches!(tokens[idx + 1].kind, TokKind::Punct('{') | TokKind::Punct('[')) {
                let close_ch = if matches!(tokens[idx + 1].kind, TokKind::Punct('{')) { '}' } else { ']' };
                let mut j = idx + 2;
                while j < n && !matches!(tokens[j].kind, TokKind::Punct(c) if c == close_ch) {
                    if let Some(dname) = is_ident(&tokens[j]) {
                        // In `{ raw: config }`, `config` is the bound local variable, `raw` is the property key
                        if !(j + 1 < n && matches!(tokens[j + 1].kind, TokKind::Punct(':'))) {
                            local_shadows.insert((enc.clone(), dname.to_string()));
                        }
                    }
                    j += 1;
                }
            } else if let Some(vname) = is_ident(&tokens[idx + 1]) {
                if !decl_token_indices.contains(&(idx + 1)) {
                    local_shadows.insert((enc, vname.to_string()));
                }
            }
        } else if name == "catch" && idx + 2 < n && matches!(tokens[idx + 1].kind, TokKind::Punct('(')) {
            if let Some(ename) = is_ident(&tokens[idx + 2]) {
                local_shadows.insert((enc, ename.to_string()));
            }
        }
    }

    for (idx, tok) in tokens.iter().enumerate() {
        if type_annotation_indices.contains(&idx) || skip_ref_indices.contains(&idx) { continue; }
        let Some(name) = is_ident(tok) else { continue; };
        if is_keyword_call(name) || matches!(name, "let" | "const" | "var" | "pub" | "use" | "from" | "as" | "true" | "false" | "null" | "None" | "Some" | "Ok" | "Err") {
            continue;
        }
        let enclosing = find_enclosing(tok);
        let enc = enclosing.map(|s| s.name.clone());
        let qualifier = if idx >= 2 && matches!(tokens[idx - 1].kind, TokKind::Punct('.') | TokKind::DoubleColon) {
            is_ident(&tokens[idx - 2]).map(|s| s.to_string())
        } else {
            None
        };
        let is_dynamic = idx + 1 < n && matches!(tokens[idx + 1].kind, TokKind::Punct('['));
        // Support direct `foo(`, Rust turbofish `foo::<T>(`, and TS/Java/C++ generic `foo<T>(`
        let mut call_paren_check = false;
        if !decl_token_indices.contains(&idx) && idx + 1 < n {
            if matches!(tokens[idx + 1].kind, TokKind::Punct('(')) {
                call_paren_check = true;
            } else if matches!(tokens[idx + 1].kind, TokKind::DoubleColon) && idx + 2 < n && matches!(tokens[idx + 2].kind, TokKind::Punct('<')) {
                let mut g = idx + 3;
                let mut gd = 1i32;
                while g < n.min(idx + 32) && gd > 0 {
                    if matches!(tokens[g].kind, TokKind::Punct('<')) { gd += 1; }
                    else if matches!(tokens[g].kind, TokKind::Punct('>')) { gd -= 1; }
                    else if matches!(tokens[g].kind, TokKind::Punct(';') | TokKind::Punct('{')) { break; }
                    g += 1;
                }
                if gd == 0 && g < n && matches!(tokens[g].kind, TokKind::Punct('(')) {
                    call_paren_check = true;
                }
            } else if matches!(tokens[idx + 1].kind, TokKind::Punct('<')) {
                let mut g = idx + 2;
                let mut gd = 1i32;
                while g < n.min(idx + 24) && gd > 0 {
                    if matches!(tokens[g].kind, TokKind::Punct('<')) { gd += 1; }
                    else if matches!(tokens[g].kind, TokKind::Punct('>')) { gd -= 1; }
                    else if matches!(tokens[g].kind, TokKind::Punct(';') | TokKind::Punct('{')) { break; }
                    g += 1;
                }
                if gd == 0 && g < n && matches!(tokens[g].kind, TokKind::Punct('(')) {
                    call_paren_check = true;
                }
            }
        }
        let is_call = call_paren_check;

        if is_call {
            if let Some(caller) = enclosing {
                call_sites.push(CallSiteRec {
                    call_site_ref: format!("call:{rel_file}@{}:{}", tok.line, tok.col),
                    callee_name: name.to_string(),
                    caller_declaration_id: caller.symbol_id.clone(),
                    file: rel_file.to_string(),
                    line: tok.line,
                    col: tok.col,
                });
            }
        }

        let role = if decl_token_indices.contains(&idx) {
            "decl"
        } else if is_call {
            "call"
        } else if idx + 1 < n && (matches!(tokens[idx + 1].kind, TokKind::Punct('=') | TokKind::AugAssign)) {
            "write"
        } else if idx >= 1 && matches!(is_ident(&tokens[idx - 1]), Some("let") | Some("const") | Some("var") | Some("mut")) {
            "write"
        } else if idx >= 1 && is_ident(&tokens[idx - 1]) == Some("return") {
            "return"
        } else {
            "read"
        };

        let is_local_shadow = qualifier.is_none()
            && (enc.as_ref().map_or(false, |e| local_shadows.contains(&(e.clone(), name.to_string())))
                || closure_shadows.iter().any(|(nm, sl, el)| nm == name && tok.line >= *sl && tok.line <= *el));

        refs.push(RefRec {
            name: name.to_string(),
            file: rel_file.to_string(),
            line: tok.line,
            col: tok.col,
            enclosing_symbol: enc,
            role: role.to_string(),
            qualifier,
            is_dynamic,
            is_local_shadow,
        });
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
    if has_sym {
        v_true[44] = 1.0;
        v_true[45] = 1.0;
        v_true[46] = 1.0;
        v_true[60] = 1.0;
        v_true[61] = 1.0;
        v_true[62] = 1.0;
    }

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
    if has_sym {
        v_unk[45] = -1.0;
        v_unk[46] = -1.0;
        v_unk[47] = 0.5;
        v_unk[61] = -1.0;
        v_unk[62] = -1.0;
        v_unk[63] = 0.5;
    } else {
        v_unk[44] = 1.0;
        v_unk[45] = 1.0;
        v_unk[46] = 1.0;
        v_unk[60] = 1.0;
        v_unk[61] = 1.0;
        v_unk[62] = 1.0;
    }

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
        "unsupported", "DEFER", "NOOP", "pwd", "cd", "ls", "path.resolve", "path.relative", "path.parts", "entry.inspect",
    ];
    let all_heads = [
        "unsupported", "DEFER", "NOOP", "pwd", "cd", "ls", "path.resolve", "path.relative", "path.parts", "entry.inspect", "find", "rg", "grep",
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

fn encode_edge_relation_candidates(
    exact_name: bool,
    same_file: bool,
    import_path_match: bool,
    import_alias_match: bool,
    owner_type_match: bool,
    target_public: bool,
    candidate_count: usize,
    is_ambiguous: bool,
    is_dynamic: bool,
    has_unknown_qualifier: bool,
    is_write_or_decl: bool,
    is_read_or_call: bool,
    same_scope: bool,
    is_local_shadow: bool,
    is_namespace_import: bool,
) -> Vec<(&'static str, Vec<f64>)> {
    let refs = ["c:judge:true", "c:judge:false", "c:judge:unknown"];
    refs.iter().enumerate().map(|(idx, &r)| {
        let mut v = vec![0.0f64; 64];
        v[0] = if exact_name { 1.0 } else { 0.0 };
        v[1] = if same_file { 1.0 } else { 0.0 };
        v[2] = if import_path_match { 1.0 } else { 0.0 };
        v[3] = if import_alias_match { 1.0 } else { 0.0 };
        v[4] = if owner_type_match { 1.0 } else { 0.0 };
        v[5] = if target_public { 1.0 } else { 0.0 };
        v[6] = 1.0 / (candidate_count.max(1) as f64);
        v[7] = if is_ambiguous { 1.0 } else { 0.0 };
        v[8] = if is_dynamic { 1.0 } else { 0.0 };
        v[9] = if has_unknown_qualifier { 1.0 } else { 0.0 };
        v[10] = if is_write_or_decl { 1.0 } else { 0.0 };
        v[11] = if is_read_or_call { 1.0 } else { 0.0 };
        v[12] = if same_scope { 1.0 } else { 0.0 };
        v[13] = if is_local_shadow { 1.0 } else { 0.0 };
        v[14] = if is_namespace_import { 1.0 } else { 0.0 };
        v[40 + idx] = 1.0;
        (r, v)
    }).collect()
}

fn resolve_module_file(repo_real: &Path, caller_file: &str, lang: &str, spec: &str) -> Option<(String, &'static str)> {
    let caller_dir = Path::new(caller_file).parent().unwrap_or_else(|| Path::new(""));
    let mut candidates: Vec<PathBuf> = Vec::new();

    if lang == "typescript" || lang == "javascript" {
        if spec.starts_with("./") || spec.starts_with("../") {
            let base = caller_dir.join(spec).to_string_lossy().replace('\\', "/");
            let stem = base.trim_end_matches(".js").trim_end_matches(".ts").trim_end_matches(".mjs").trim_end_matches(".mts");
            for ext in [".ts", ".tsx", ".js", ".mjs", "/index.ts", "/index.tsx", "/index.js"] {
                candidates.push(repo_real.join(format!("{stem}{ext}")));
            }
        }
    } else if lang == "rust" {
        if let Some(mod_name) = spec.strip_prefix("mod::") {
            candidates.push(repo_real.join(caller_dir).join(format!("{mod_name}.rs")));
            candidates.push(repo_real.join(caller_dir).join(mod_name).join("mod.rs"));
        } else if let Some(rest) = spec.strip_prefix("crate::") {
            let parts: Vec<&str> = rest.split("::").filter(|s| !s.is_empty()).collect();
            let src_root = if caller_file.starts_with("src/") { repo_real.join("src") } else { repo_real.to_path_buf() };
            if !parts.is_empty() {
                let full_p = parts.join("/");
                candidates.push(src_root.join(format!("{full_p}.rs")));
                candidates.push(src_root.join(&full_p).join("mod.rs"));
                if parts.len() > 1 {
                    let mod_p = parts[..parts.len() - 1].join("/");
                    candidates.push(src_root.join(format!("{mod_p}.rs")));
                    candidates.push(src_root.join(&mod_p).join("mod.rs"));
                }
            }
        } else if let Some(rest) = spec.strip_prefix("super::") {
            let parent = caller_dir.parent().unwrap_or_else(|| Path::new(""));
            let parts: Vec<&str> = rest.split("::").filter(|s| !s.is_empty()).collect();
            if !parts.is_empty() {
                let p = parts.join("/");
                candidates.push(repo_real.join(parent).join(format!("{p}.rs")));
                candidates.push(repo_real.join(parent).join(&p).join("mod.rs"));
            }
        }
    } else if lang == "python" {
        if let Some(rel_mod) = spec.strip_prefix('.') {
            let sub = rel_mod.replace('.', "/");
            if !sub.is_empty() {
                candidates.push(repo_real.join(caller_dir).join(format!("{sub}.py")));
                candidates.push(repo_real.join(caller_dir).join(&sub).join("__init__.py"));
            }
        } else {
            let sub = spec.replace('.', "/");
            candidates.push(repo_real.join(format!("{sub}.py")));
            candidates.push(repo_real.join(&sub).join("__init__.py"));
            candidates.push(repo_real.join("src").join(format!("{sub}.py")));
            candidates.push(repo_real.join("src").join(&sub).join("__init__.py"));
        }
    } else if lang == "cpp" {
        let hdr = repo_real.join(caller_dir).join(spec);
        candidates.push(hdr.clone());
        if let Some(stem) = spec.strip_suffix(".h").or_else(|| spec.strip_suffix(".hpp")) {
            candidates.push(repo_real.join(caller_dir).join(format!("{stem}.cpp")));
            candidates.push(repo_real.join(caller_dir).join(format!("{stem}.cc")));
        }
    }

    for cand in candidates {
        if cand.is_file() {
            if let Ok(canon) = fs::canonicalize(&cand) {
                if let Ok(rel) = canon.strip_prefix(repo_real) {
                    let rel_s = rel.to_string_lossy().replace('\\', "/");
                    // Map compiled `dist/<subpath>.js` back to `lib/<subpath>.ts` when source exists
                    if let Some(sub) = rel_s.strip_prefix("dist/") {
                        let sub_stem = sub.trim_end_matches(".js").trim_end_matches(".mjs").trim_end_matches(".cjs");
                        for ext in [".ts", ".tsx", "/index.ts"] {
                            let src_cand = repo_real.join(format!("lib/{sub_stem}{ext}"));
                            if src_cand.is_file() {
                                if let Ok(sc) = fs::canonicalize(&src_cand) {
                                    if let Ok(srel) = sc.strip_prefix(repo_real) {
                                        let srel_s = srel.to_string_lossy().replace('\\', "/");
                                        if let Some(dl) = detect_lang_from_ext(&srel_s) {
                                            return Some((srel_s, dl));
                                        }
                                    }
                                }
                            }
                        }
                        continue; // Never enter build/ignored `dist/`
                    }
                    if rel_s.split('/').any(|seg| matches!(seg, "dist" | "node_modules" | "target" | ".git" | "__pycache__")) {
                        continue;
                    }
                    if let Some(dl) = detect_lang_from_ext(&rel_s) {
                        return Some((rel_s, dl));
                    }
                }
            }
        }
    }
    None
}

fn resolve_export_target<'a>(
    repo_real: &Path,
    caller_file: &str,
    caller_lang: &str,
    ib: &ImportBinding,
    reexports: &[ReExportRec],
    decls: &[&'a SymbolRec],
) -> Option<&'a SymbolRec> {
    let (start_file, start_lang) = resolve_module_file(repo_real, caller_file, caller_lang, &ib.raw_specifier)?;
    let mut q = VecDeque::new();
    let mut seen = HashSet::new();
    q.push_back((start_file, start_lang, ib.imported_name.clone(), 0usize));

    while let Some((cur_file, cur_lang, wanted, depth)) = q.pop_front() {
        if !seen.insert((cur_file.clone(), wanted.clone())) { continue; }
        if let Some(d) = decls.iter().find(|d| {
            d.file == cur_file && (ib.is_namespace || (wanted == "default" && d.is_default_export) || d.name == wanted)
        }) {
            return Some(d);
        }
        if depth >= 5 { continue; }
        for rx in reexports.iter().filter(|rx| rx.file == cur_file && (rx.is_star || rx.exported_name == wanted)) {
            if let Some((next_file, next_lang)) = resolve_module_file(repo_real, &cur_file, cur_lang, &rx.raw_specifier) {
                let next_wanted = if rx.is_star { wanted.clone() } else { rx.local_name.clone() };
                q.push_back((next_file, next_lang, next_wanted, depth + 1));
            }
        }
    }
    None
}

struct ScoredCand {
    group_id: String,
    model_route: String,
    candidate_ref: String,
    vec: Vec<f64>,
    score: Option<f64>,
    chosen: bool,
}

fn judge_edge_with_model(
    edge_model: Option<&Model>,
    model_server: Option<&str>,
    cands: &[(&'static str, Vec<f64>)],
) -> (&'static str, f64, Vec<f64>) {
    if let Some(url) = model_server {
        let vecs: Vec<Vec<f64>> = cands.iter().map(|(_, v)| v.clone()).collect();
        if let Ok(scores) = query_model_server(url, "code-r-binding", &vecs) {
            if scores.len() == cands.len() {
                let mut best_idx = 0usize;
                for i in 1..scores.len() {
                    if scores[i] > scores[best_idx] {
                        best_idx = i;
                    }
                }
                return (cands[best_idx].0, scores[best_idx], scores);
            }
        }
    }
    if let Some(m) = edge_model {
        let scores: Vec<f64> = cands.iter().map(|(_, v)| forward_mlp(m, v)).collect();
        let mut best_idx = 0usize;
        for i in 1..scores.len() {
            if scores[i] > scores[best_idx] {
                best_idx = i;
            }
        }
        (cands[best_idx].0, scores[best_idx], scores)
    } else {
        ("c:judge:unknown", 0.0, vec![])
    }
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
    let group_size = match subcommand {
        "search" => 13usize,
        "calls" | "value-flow" => 4usize,
        _ => 3usize,
    };
    let model_route = match subcommand {
        "search" => "cliA",
        "query" => "edgeR",
        "calls" => "callsR",
        "value-flow" => "valueFlowR",
        _ => "tsjsR",
    };
    let mut cand_lines = String::new();
    for (idx, (cref, vec)) in candidates.iter().enumerate() {
        let score_str = decision
            .as_ref()
            .and_then(|(_, _, r)| r.get(idx).map(|(_, s)| format!("{s}")))
            .unwrap_or_else(|| "null".to_string());
        let is_chosen = *cref == chosen_ref;
        let group_idx = idx / group_size;
        let group_id = format!("{run_id}:g{group_idx}");
        cand_lines.push_str(&format!(
            "{{\"schema\":\"nnanything.nn-code.replay-candidate.v1\",\"runId\":{},\"groupId\":{},\"modelRoute\":{},\"language\":{},\"candidateRef\":{},\"x\":{},\"modelScore\":{},\"chosen\":{},\"trainingEligible\":false,\"goldLabel\":null}}\n",
            json_escape(run_id),
            json_escape(&group_id),
            json_escape(model_route),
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

fn write_scored_log_bundle(
    log_dir: &Path,
    run_id: &str,
    subcommand: &str,
    language: &str,
    repo: &str,
    argv: &[String],
    facts_json: &str,
    response_json: &str,
    scored_cands: &[ScoredCand],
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

    let mut cand_lines = String::new();
    for sc in scored_cands {
        let score_str = sc.score.map(|v| format!("{v}")).unwrap_or_else(|| "null".to_string());
        cand_lines.push_str(&format!(
            "{{\"schema\":\"nnanything.nn-code.replay-candidate.v1\",\"runId\":{},\"groupId\":{},\"modelRoute\":{},\"language\":{},\"candidateRef\":{},\"x\":{},\"modelScore\":{},\"chosen\":{},\"trainingEligible\":false,\"goldLabel\":null}}\n",
            json_escape(run_id),
            json_escape(&sc.group_id),
            json_escape(&sc.model_route),
            json_escape(language),
            json_escape(&sc.candidate_ref),
            format_vec(&sc.vec),
            score_str,
            if sc.chosen { "true" } else { "false" },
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
            scored_cands.len(),
            if scored_cands.iter().any(|c| c.score.is_some()) { "true" } else { "false" },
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
        "nn-code - Unified multi-language symbol-table, calls, value-flow & search CLI\n\n\
         Usage:\n\
           nn-code query --repo <path> --symbol <s1[,s2]> [--scope <prefix>] [--max-depth <N>] [options]\n\
           nn-code symbols --repo <path> --language <rust|python|cpp|ts|js|kotlin|java|swift> --scope <prefix> [options]\n\
           nn-code calls --repo <path> --language <lang> --scope <prefix> --entry-symbol <name> [--entry-file <path>] [--max-depth <N>]\n\
           nn-code value-flow --repo <path> --language <lang> --scope <prefix> --anchor-symbol <name> [--anchor-file <path>] [--direction <origin|sink>]\n\
           nn-code search --repo <path> --pattern <text> [--fixed-strings] [--scope <path>]\n\
           nn-code audit --repo <path> --staged --rules <repo-relative-json-path>\n\n\
         TS/JS is the default for query, calls and value-flow.\n\
         TS/JS model query requires --model-package, --target-file, --symbol, and a call site or exact source position.\n\
         TS/JS model symbols requires a dedicated --model-package, --scope, and an exact source position.\n\
         The compiler and direct rg path require --evidence-only.\n\n\
         Options:\n\
           --symbol <name[,name2]> Exact symbol filter (supports comma-separated batch or repeated flag)\n\
           --limit <N>             Max symbols on stdout (default: 100 for directory scans, 0=unlimited)\n\
           --full                  Include full callSites/imports on stdout (always saved in ~/.nn-node)\n\
           --models-dir <dir>      Directory of .nnbin models (default: training/weights/nn-code-models)\n\
           --model-server <url>    Shared nn-infer --http server URL\n\
           --model <name>          Model name override\n\
           --no-model              Disable model scoring\n\
           --model-package <file>  Saved unified package for the requested operation\n\
           --sink-selector-package <file>  Saved Rust sink read-selection package\n\
           --stdout-byte-grant <first,second>  Capture limits for search and one model-selected recheck\n\
           --call-site <ref>       Source call reference, e.g. call:entry.ts@2:32-2:45\n\
           --anchor-file <file>   Source file for a model request by position\n\
           --anchor-line <n>      One-based source line\n\
           --anchor-column <n>    One-based Unicode code-point column\n\
           --target-file <path>   File containing the requested exported function\n\
           --read-file <path>     Add an observed source file to the call-site request\n\
           --evidence-only        Run compiler or rg comparison without a model\n\
           --candidate-view        Run the legacy candidate-scoring path for diagnosis\n\
           --log-dir <dir>         Override log dir (default: ~/.nn-node/logs)\n\
           --no-log                Disable logging and sample collection\n\
           --no-debug              Disable debug summary & sample pool append\n\
           --compact               Emit single-line JSON"
    );
}

fn is_compiler_response(stdout: &[u8]) -> bool {
    std::str::from_utf8(stdout).ok().is_some_and(|text| {
        let text = text.trim_end();
        !text.contains('\n') && text.ends_with('}') && json::parse_json(text).ok().is_some_and(|reply| {
            reply.field_str("status").is_some() && reply.field("trace").and_then(|trace| trace.as_obj()).is_some()
        })
    })
}

fn run_compiler_backend(argv: &[String]) -> ExitCode {
    let entry = env::current_exe()
        .and_then(fs::canonicalize)
        .and_then(|path| fs::canonicalize(path.with_file_name("../../application/cli-runner/verified-tsjs.mjs")));
    let response = entry.and_then(|entry| Command::new("node").arg(entry).args(argv).output());
    let message = match response {
        Ok(output) if output.status.code().is_some() && is_compiler_response(&output.stdout) => {
            let _ = std::io::stderr().write_all(&output.stderr);
            if std::io::stdout().write_all(&output.stdout).is_err() {
                return ExitCode::from(2);
            }
            return ExitCode::from(output.status.code().and_then(|code| u8::try_from(code).ok()).unwrap_or(2));
        }
        Ok(output) if !output.stderr.is_empty() => String::from_utf8_lossy(&output.stderr).trim().to_owned(),
        Ok(output) if !output.stdout.is_empty() => String::from_utf8_lossy(&output.stdout).trim().to_owned(),
        Ok(output) => output.status.to_string(),
        Err(error) => error.to_string(),
    };
    println!(
        "{{\"status\":\"rejected\",\"reasonCode\":\"COMPILER_BACKEND_UNAVAILABLE\",\"message\":{},\"trace\":{{\"command\":{},\"stoppedAt\":\"backend_launch\"}}}}",
        json_escape(&message), json_escape(&argv[0])
    );
    ExitCode::from(2)
}

fn main() -> ExitCode {
    let started = now_ms();
    let argv: Vec<String> = env::args().skip(1).collect();
    if argv.is_empty() || argv[0] == "--help" || argv[0] == "-h" {
        print_help();
        return ExitCode::from(0);
    }

    let sub = argv[0].as_str();
    if !matches!(sub, "query" | "symbols" | "calls" | "call-depth" | "value-flow" | "search" | "audit") {
        println!("{{\"status\":\"rejected\",\"reasonCode\":\"UNSUPPORTED_SUBCOMMAND\",\"message\":{}}}", json_escape(&format!("unsupported subcommand: {sub}")));
        return ExitCode::from(4);
    }
    let explicit_rust = argv[1..].windows(2)
        .any(|pair| pair[0] == "--language" && normalize_lang(&pair[1]) == Some("rust"));
    let rust_symbol_profile = sub == "symbols" && argv[1..].iter().any(|arg| matches!(arg.as_str(), "--include-references" | "--module-layout"));
    if explicit_rust && (matches!(sub, "calls" | "call-depth" | "value-flow") || rust_symbol_profile) {
        return run_compiler_backend(&argv);
    }
    let explicit_swift = argv[1..].windows(2)
        .any(|pair| pair[0] == "--language" && normalize_lang(&pair[1]) == Some("swift"));
    if explicit_swift && matches!(sub, "symbols" | "calls" | "call-depth" | "value-flow") {
        return run_compiler_backend(&argv);
    }
    if argv.get(1).is_some_and(|arg| arg == "--help" || arg == "-h") {
        print_help();
        return ExitCode::from(0);
    }
    let mut typed_language = None;
    let mut candidate_view = false;
    let mut evidence_only = false;
    let mut property_observation = false;
    let mut property_origin = false;
    let mut has_pattern = false;
    let mut has_anchor = false;
    let mut has_model_package = false;
    let mut has_legacy_model_selector = false;
    let mut model_disabled = false;
    let mut flags = argv[1..].iter();
    let mut arguments = Vec::new();
    while let Some(flag) = flags.next() {
        let flag = flag.as_str();
        let switch = matches!(flag, "--no-model" | "--candidate-view" | "--evidence-only"
            | "--property-observation" | "--property-origin" | "--compact" | "--no-log" | "--no-debug" | "--debug" | "--full"
            | "--staged" | "--fixed-strings" | "--regex" | "--ignore-case" | "--case-sensitive" | "--hidden"
            | "--no-ignore" | "--unresolved" | "--follow-up-read" | "--include-references" | "--follow-static-import");
        let has_operand = matches!(flag, "--repo" | "--language" | "--scope" | "--symbol" | "--file" | "--entry-symbol"
            | "--entry-file" | "--max-depth" | "--anchor-file" | "--anchor-symbol" | "--anchor-lexical-path" | "--anchor-line"
            | "--anchor-column" | "--direction" | "--tsconfig" | "--rules" | "--pattern" | "--glob" | "--limit" | "--tool"
            | "--result-mode" | "--log-dir" | "--model" | "--model-server" | "--models-dir" | "--model-package"
            | "--calls-model-package" | "--handwired-root" | "--call-site" | "--target-file" | "--read-file"
            | "--stdout-byte-grant" | "--verify-declarations" | "--module-root" | "--alias-model-package"
            | "--symbols-model-package" | "--property-group" | "--predicate");
        let operand = if has_operand { flags.next().map(String::as_str) } else { None };
        if (!switch && operand.is_none())
            || (flag == "--language" && (typed_language.is_some()
                || !operand.is_some_and(|value| normalize_lang(value).is_some() || value.eq_ignore_ascii_case("tsjs")))) {
            println!("{{\"status\":\"rejected\",\"reasonCode\":\"ARGUMENTS_INVALID\",\"trace\":{{\"stoppedAt\":\"arguments\"}}}}");
            return ExitCode::from(4);
        }
        arguments.push((flag, operand));
        match flag {
            "--language" => typed_language = operand,
            "--pattern" => has_pattern = true,
            "--anchor-file" => has_anchor = true,
            "--model-package" => has_model_package = true,
            "--model" | "--models-dir" | "--model-server" => has_legacy_model_selector = true,
            "--no-model" => model_disabled = true,
            "--candidate-view" => candidate_view = true,
            "--evidence-only" => evidence_only = true,
            "--property-observation" => property_observation = true,
            "--property-origin" => property_origin = true,
            _ => {}
        }
    }
    if property_observation && (candidate_view || !evidence_only) {
        println!("{{\"status\":\"rejected\",\"reasonCode\":\"PROPERTY_OBSERVATION_REQUEST_INVALID\",\"message\":\"property observation requires --evidence-only\"}}");
        return ExitCode::from(4);
    }
    if property_origin && (candidate_view || evidence_only || model_disabled) {
        println!("{{\"status\":\"rejected\",\"reasonCode\":\"PROPERTY_ORIGIN_REQUEST_INVALID\",\"message\":\"property origin requires a model request\"}}");
        return ExitCode::from(4);
    }
    if candidate_view && (evidence_only || (model_disabled && (has_model_package || has_legacy_model_selector))) {
        println!("{{\"status\":\"rejected\",\"reasonCode\":\"CONFLICTING_QUERY_MODE\",\"trace\":{{\"backend\":\"candidate_diagnostic\",\"stoppedAt\":\"arguments\"}}}}");
        return ExitCode::from(4);
    }
    let requires_python_model = matches!(sub, "value-flow" | "calls" | "call-depth")
        && typed_language.and_then(normalize_lang) == Some("python");
    let requires_rust_declaration = sub == "symbols" && typed_language.and_then(normalize_lang) == Some("rust");
    let requires_cpp_declaration = sub == "symbols" && typed_language.and_then(normalize_lang) == Some("cpp");
    let requires_cpp_call = matches!(sub, "calls" | "call-depth") && typed_language.and_then(normalize_lang) == Some("cpp");
    let requires_cpp_value = sub == "value-flow" && typed_language.and_then(normalize_lang) == Some("cpp");
    if (requires_python_model || requires_rust_declaration || requires_cpp_declaration || requires_cpp_call) && candidate_view {
        let reason = if requires_rust_declaration { "RUST_DECLARATION_REQUEST_INVALID" }
            else if requires_cpp_declaration { "CPP_DECLARATION_REQUEST_INVALID" }
            else if requires_cpp_call { "CPP_CALL_REQUEST_INVALID" }
            else if sub == "value-flow" { "PYTHON_VALUE_REQUEST_INVALID" } else { "PYTHON_CALL_REQUEST_INVALID" };
        println!("{{\"status\":\"rejected\",\"reasonCode\":{},\"trace\":{{\"stoppedAt\":\"request\"}}}}", json_escape(reason));
        return ExitCode::from(4);
    }
    let uses_compiler = matches!(sub, "query" | "symbols" | "calls" | "call-depth" | "value-flow")
        && match typed_language {
            Some(language) => match normalize_lang(language) {
                Some("python") => sub == "symbols",
                normalized => matches!(normalized, None | Some("typescript" | "javascript")),
            },
            None => sub != "symbols" || has_anchor,
        };
    if property_observation || property_origin || evidence_only || has_model_package || requires_python_model || requires_rust_declaration
        || requires_cpp_declaration || requires_cpp_call || requires_cpp_value || sub == "audit"
        || (sub == "search" && (has_pattern || !candidate_view))
        || (uses_compiler && !candidate_view)
    {
        return run_compiler_backend(&argv);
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
    let mut scopes: Vec<String> = Vec::new();
    let mut symbol_filters: Vec<String> = Vec::new();
    let mut file_filter: Option<String> = None;
    let mut entry_symbol: Option<String> = None;
    let mut entry_file: Option<String> = None;
    let mut max_depth_opt: Option<usize> = None;
    let mut anchor_symbol: Option<String> = None;
    let mut anchor_file: Option<String> = None;
    let mut anchor_lexical_path: Option<String> = None;
    let mut direction = String::from("origin");
    let mut limit: Option<usize> = None;
    let mut full = false;
    let mut pg = String::from("directoryEntries");
    let mut pred = String::from("observe");
    let mut tool = String::from("rg");
    let mut unresolved = false;
    let mut follow_up = false;

    for (a, operand) in arguments {
        match a {
            "--no-log" => no_log = true,
            "--no-debug" => debug = false,
            "--debug" => debug = true,
            "--no-model" => { no_model = true; models_dir = None; model_server = None; }
            "--full" => full = true,
            "--candidate-view" => {}
            "--compact" => {}
            "--unresolved" => unresolved = true,
            "--follow-up-read" => follow_up = true,
            _ => {
                let Some(next) = operand else { continue };
                match a {
                    "--repo" => repo = Some(PathBuf::from(next)),
                    "--scope" => scopes.extend(next.split(',').filter(|s| !s.is_empty()).map(|s| s.to_string())),
                    "--symbol" => symbol_filters.extend(next.split(',').filter(|s| !s.is_empty()).map(|s| s.to_string())),
                    "--file" => file_filter = Some(next.to_owned()),
                    "--entry-symbol" => entry_symbol = Some(next.to_owned()),
                    "--entry-file" => entry_file = Some(next.to_owned()),
                    "--max-depth" => max_depth_opt = next.parse().ok(),
                    "--anchor-symbol" => anchor_symbol = Some(next.to_owned()),
                    "--anchor-file" => anchor_file = Some(next.to_owned()),
                    "--anchor-lexical-path" => anchor_lexical_path = Some(next.to_owned()),
                    "--direction" => direction = next.to_owned(),
                    "--limit" => limit = next.parse().ok(),
                    "--models-dir" => if !no_model { models_dir = Some(PathBuf::from(next)); },
                    "--model-server" => if !no_model { model_server = Some(next.to_owned()); },
                    "--model" => model_name = Some(next.to_owned()),
                    "--log-dir" => log_dir = PathBuf::from(next),
                    "--property-group" => pg = next.to_owned(),
                    "--predicate" => pred = next.to_owned(),
                    "--tool" => tool = next.to_owned(),
                    _ => {}
                }
            }
        }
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
            "{{\"schema\":\"nnanything.nn-code.search.v1\",\"runId\":{},\"status\":\"ok\",\"diagnostic\":{candidate_view},\"debug\":{},\"modelDecision\":{},\"replayLogDir\":{},\"samplePoolPath\":{},\"durationMs\":{dur}}}",
            json_escape(&run_id), debug, format_decision_json(&dec, true), replay_str, pool_str
        );
        return ExitCode::from(0);
    }

    let Some(repo_path) = repo else {
        println!("{{\"status\":\"rejected\",\"reasonCode\":\"MISSING_REQUIRED_ARGS\",\"message\":\"--repo is required\"}}");
        return ExitCode::from(4);
    };
    if scopes.is_empty() {
        scopes.push(".".to_string());
    }
    let max_depth = max_depth_opt.unwrap_or_else(|| if sub == "query" { 4 } else { 1 });
    let repo_str = fs::canonicalize(&repo_path).unwrap_or_else(|_| repo_path.clone()).to_string_lossy().to_string();
    let edge_model = if no_model {
        None
    } else {
        models_dir.as_ref().and_then(|d| load_nnbin(&d.join("code-r-binding.nnbin")).ok())
    };

    if sub == "query" {
        if symbol_filters.is_empty() {
            println!("{{\"status\":\"rejected\",\"reasonCode\":\"MISSING_REQUIRED_ARGS\",\"message\":\"--symbol is required for query\"}}");
            return ExitCode::from(4);
        }
        let lang_opt = typed_language.and_then(normalize_lang);
        if typed_language.is_some() && lang_opt.is_none() {
            println!("{{\"status\":\"rejected\",\"reasonCode\":\"UNSUPPORTED_LANGUAGE\",\"message\":\"--language must be a supported language\"}}");
            return ExitCode::from(4);
        }
        let multi_files = match discover_files_multi(&repo_path, &scopes, lang_opt) {
            Ok(f) => f,
            Err(e) => {
                println!("{{\"status\":\"rejected\",\"reasonCode\":\"INVALID_SCOPE\",\"message\":{}}}", json_escape(&e));
                return ExitCode::from(4);
            }
        };

        let mut symbols = Vec::new();
        let mut imports = Vec::new();
        let mut import_bindings = Vec::new();
        let mut reexports = Vec::new();
        let mut call_sites = Vec::new();
        let mut refs = Vec::new();
        let mut file_lines: std::collections::HashMap<String, Vec<String>> = std::collections::HashMap::new();
        let mut file_langs: std::collections::HashMap<String, &'static str> = std::collections::HashMap::new();
        let mut parsed_files: HashSet<String> = HashSet::new();
        let mut files_past_depth = std::collections::BTreeSet::new();
        let mut read_trace = Vec::new();
        let mut read_failed = false;
        let mut frontier: VecDeque<(String, &'static str, usize)> = multi_files.into_iter().map(|(r, l)| (r, l, 0usize)).collect();
        let repo_real = fs::canonicalize(&repo_path).unwrap_or_else(|_| repo_path.clone());

        // Bounded multi-hop file expansion: follow import/re-export/mod/include edges across ALL languages
        while let Some((rel, flang, hop)) = frontier.pop_front() {
            if !parsed_files.insert(rel.clone()) { continue; }
            file_langs.insert(rel.clone(), flang);
            let abs = repo_real.join(&rel);
            let src = match fs::read_to_string(&abs) {
                Ok(src) => src,
                Err(error) => {
                    read_failed = true;
                    read_trace.push(format!(
                        "{{\"file\":{},\"language\":{},\"outcome\":\"failed\",\"error\":{}}}",
                        json_escape(&rel), json_escape(flang), json_escape(&error.to_string())
                    ));
                    continue;
                }
            };
            read_trace.push(format!(
                "{{\"file\":{},\"language\":{},\"outcome\":\"read\"}}",
                json_escape(&rel), json_escape(flang)
            ));
            file_lines.insert(rel.clone(), src.lines().map(|l| l.to_string()).collect());
            let prev_imp_len = imports.len();
            let prev_rx_len = reexports.len();
            parse_file_symbols(flang, &rel, &src, &mut symbols, &mut imports, &mut import_bindings, &mut reexports, &mut call_sites, &mut refs);
            let specifiers = imports[prev_imp_len..].iter().map(|im| im.raw_specifier.as_str())
                .chain(reexports[prev_rx_len..].iter().map(|rx| rx.raw_specifier.as_str()));
            for specifier in specifiers {
                let Some((next_rel, next_lang)) = resolve_module_file(&repo_real, &rel, flang, specifier) else { continue; };
                if parsed_files.contains(&next_rel) { continue; }
                if hop < max_depth {
                    frontier.push_back((next_rel, next_lang, hop + 1));
                } else {
                    files_past_depth.insert(next_rel);
                }
            }
        }
        files_past_depth.retain(|file| !parsed_files.contains(file));

        let mut any_unknown = false;
        let mut any_found = false;
        let mut depth_limited = !files_past_depth.is_empty();
        let mut results_json = Vec::new();
        let mut scored_cands: Vec<ScoredCand> = Vec::new();
        let mut group_counter = 0usize;

        for target_sym in &symbol_filters {
            let decls: Vec<&SymbolRec> = symbols.iter().filter(|s| &s.name == target_sym).collect();
            if !decls.is_empty() { any_found = true; }
            let decl_json: Vec<String> = decls.iter().map(|s| {
                let owner_j = s.owner_type.as_ref().map(|o| json_escape(o)).unwrap_or_else(|| "null".to_string());
                let sig = file_lines.get(&s.file).and_then(|ls| ls.get(s.start_line.saturating_sub(1))).map(|x| x.trim().to_string()).unwrap_or_default();
                format!(
                    "{{\"symbolId\":{},\"file\":{},\"line\":{},\"col\":{},\"endLine\":{},\"endCol\":{},\"kind\":{},\"ownerType\":{owner_j},\"visibility\":{},\"signature\":{}}}",
                    json_escape(&s.symbol_id), json_escape(&s.file), s.start_line, s.start_col, s.end_line, s.end_col,
                    json_escape(&s.kind), json_escape(&s.visibility), json_escape(&sig)
                )
            }).collect();

            // Reverse references + Def-Use valueFlow across all files, judged in-loop by code-r-binding
            let mut ref_json = Vec::new();
            let mut origin_json = Vec::new();
            let mut sink_json = Vec::new();
            for r in &refs {
                if r.role == "decl" { continue; }
                let r_lang = file_langs.get(&r.file).copied().unwrap_or("typescript");
                // Match direct name, import alias, or renamed barrel re-export pointing to target_sym!
                let resolved_ib = import_bindings.iter().find(|ib| {
                    ib.file == r.file
                        && !ib.is_namespace
                        && ib.local_name == r.name
                        && resolve_export_target(&repo_real, &r.file, r_lang, ib, &reexports, &decls).is_some()
                });
                let ns_ib = r.qualifier.as_deref().and_then(|q| {
                    import_bindings.iter().find(|ib| ib.file == r.file && ib.is_namespace && ib.local_name == q)
                });
                if &r.name != target_sym && resolved_ib.is_none() { continue; }

                let same_file_decl = decls.iter().find(|d| d.file == r.file);
                let cross_imp = resolved_ib.or(ns_ib);
                let imp_matched_decl = cross_imp.and_then(|ib| resolve_export_target(&repo_real, &r.file, r_lang, ib, &reexports, &decls));
                let chosen_decl = if r.is_local_shadow {
                    None
                } else {
                    same_file_decl.copied().or(imp_matched_decl)
                };

                let same_file = same_file_decl.is_some() && !r.is_local_shadow;
                let import_path_match = imp_matched_decl.is_some() && !r.is_local_shadow;
                let import_alias_match = (&r.name != target_sym || resolved_ib.map_or(false, |ib| ib.local_name != ib.imported_name)) && !r.is_local_shadow;
                let is_ns_import = ns_ib.is_some() && import_path_match;
                let owner_match = r.qualifier.as_deref().map_or(false, |q| matches!(q, "this" | "self" | "Self") || chosen_decl.and_then(|d| d.owner_type.as_deref()) == Some(q));
                let has_unknown_qual = !is_ns_import && r.qualifier.as_deref().map_or(false, |q| !matches!(q, "this" | "self" | "Self") && chosen_decl.and_then(|d| d.owner_type.as_deref()) != Some(q));
                let target_public = chosen_decl.map_or(true, |d| d.visibility != "private");
                let is_ambig = decls.len() > 1 && !same_file && !import_path_match && !owner_match && !r.is_local_shadow;
                let is_w = matches!(r.role.as_str(), "write" | "decl");
                let cands = encode_edge_relation_candidates(
                    true, same_file, import_path_match, import_alias_match, owner_match, target_public,
                    decls.len().max(1), is_ambig, r.is_dynamic, has_unknown_qual, is_w, !is_w, same_file,
                    r.is_local_shadow, is_ns_import,
                );
                let (judge, score, all_scores) = judge_edge_with_model(edge_model.as_ref(), model_server.as_deref(), &cands);
                let gid = format!("{run_id}:g{group_counter}");
                group_counter += 1;
                for (ci, (cref, vec)) in cands.into_iter().enumerate() {
                    scored_cands.push(ScoredCand {
                        group_id: gid.clone(),
                        model_route: "edgeR".to_string(),
                        candidate_ref: cref.to_string(),
                        vec,
                        score: all_scores.get(ci).copied(),
                        chosen: cref == judge,
                    });
                }

                if judge == "c:judge:false" {
                    continue;
                }
                if judge == "c:judge:unknown" {
                    any_unknown = true;
                }
                any_found = true;
                let j_label = if judge == "c:judge:true" { "known" } else { "unknown" };
                let text = file_lines.get(&r.file).and_then(|ls| ls.get(r.line.saturating_sub(1))).map(|x| x.trim().to_string()).unwrap_or_default();
                let enc_j = r.enclosing_symbol.as_ref().map(|e| json_escape(e)).unwrap_or_else(|| "null".to_string());
                let entry_str = format!(
                    "{{\"file\":{},\"line\":{},\"col\":{},\"role\":{},\"enclosingSymbol\":{enc_j},\"judgment\":{},\"score\":{score},\"text\":{}}}",
                    json_escape(&r.file), r.line, r.col, json_escape(&r.role), json_escape(j_label), json_escape(&text)
                );
                ref_json.push(entry_str.clone());
                if is_w { origin_json.push(entry_str); } else { sink_json.push(entry_str); }
            }

            // Forward callees from target_sym up to max_depth
            let mut callee_json = Vec::new();
            if let Some(es) = decls.first() {
                let mut visited = HashSet::new();
                let mut q = VecDeque::new();
                visited.insert(es.symbol_id.as_str());
                q.push_back((*es, 0usize));
                while let Some((caller, depth)) = q.pop_front() {
                    let cur_file = &caller.file;
                    let caller_sites = call_sites.iter().filter(|c| c.caller_declaration_id == caller.symbol_id);
                    if depth >= max_depth {
                        depth_limited |= caller_sites.count() > 0;
                        continue;
                    }
                    for cs in caller_sites {
                        let bound_imp = import_bindings.iter().find(|ib| ib.file == *cur_file && !ib.is_namespace && ib.local_name == cs.callee_name);
                        let cur_lang = file_langs.get(cur_file).copied().unwrap_or("typescript");
                        let fn_decls: Vec<&SymbolRec> = symbols.iter().filter(|s| s.kind == "function" || s.kind == "method").collect();
                        let (target, imp_match, alias_match, ambig) = if let Some(ib) = bound_imp {
                            let t = resolve_export_target(&repo_real, cur_file, cur_lang, ib, &reexports, &fn_decls);
                            (t, t.is_some(), ib.local_name != ib.imported_name, t.is_none())
                        } else {
                            let same_f: Vec<&SymbolRec> = symbols.iter().filter(|s| s.file == *cur_file && s.name == cs.callee_name && (s.kind == "function" || s.kind == "method")).collect();
                            if same_f.len() == 1 {
                                (Some(same_f[0]), false, false, false)
                            } else if same_f.is_empty() {
                                let glob: Vec<&SymbolRec> = symbols.iter().filter(|s| s.name == cs.callee_name && (s.kind == "function" || s.kind == "method")).collect();
                                if glob.len() == 1 { (Some(glob[0]), false, false, false) } else { (None, false, false, glob.len() > 1) }
                            } else {
                                (None, false, false, true)
                            }
                        };
                        let same_file = target.map_or(false, |t| t.file == *cur_file);
                        let target_pub = target.map_or(true, |t| t.visibility != "private");
                        let cands = encode_edge_relation_candidates(
                            true, same_file, imp_match, alias_match, false, target_pub,
                            if ambig { 2 } else { 1 }, ambig, false, target.is_none() && !ambig, false, true, same_file,
                            false, false,
                        );
                        let (judge, score, all_scores) = judge_edge_with_model(edge_model.as_ref(), model_server.as_deref(), &cands);
                        let gid = format!("{run_id}:g{group_counter}");
                        group_counter += 1;
                        for (ci, (cref, vec)) in cands.into_iter().enumerate() {
                            scored_cands.push(ScoredCand {
                                group_id: gid.clone(),
                                model_route: "edgeR".to_string(),
                                candidate_ref: cref.to_string(),
                                vec,
                                score: all_scores.get(ci).copied(),
                                chosen: cref == judge,
                            });
                        }
                        if judge == "c:judge:false" { continue; }
                        if judge == "c:judge:unknown" { any_unknown = true; }
                        let j_label = if judge == "c:judge:true" { "known" } else { "unknown" };
                        let cf_j = target.map(|t| json_escape(&t.file)).unwrap_or_else(|| "null".to_string());
                        let rname = target.map(|t| t.name.as_str()).unwrap_or(&cs.callee_name);
                        callee_json.push(format!(
                            "{{\"caller\":{},\"callerFile\":{},\"callerDeclarationId\":{},\"callee\":{},\"calleeFile\":{cf_j},\"callSiteRef\":{},\"line\":{},\"col\":{},\"depth\":{},\"judgment\":{},\"score\":{score}}}",
                            json_escape(&caller.name), json_escape(cur_file), json_escape(&caller.symbol_id), json_escape(rname),
                            json_escape(&cs.call_site_ref), cs.line, cs.col, depth + 1, json_escape(j_label)
                        ));
                        if let Some(t) = target {
                            if visited.insert(t.symbol_id.as_str()) {
                                q.push_back((t, depth + 1));
                            }
                        }
                    }
                }
            }

            results_json.push(format!(
                "{{\"symbol\":{},\"declarations\":[{}],\"references\":[{}],\"callees\":[{}],\"valueFlow\":{{\"origins\":[{}],\"sinks\":[{}]}}}}",
                json_escape(target_sym), decl_json.join(","), ref_json.join(","), callee_json.join(","), origin_json.join(","), sink_json.join(",")
            ));
        }

        let status = if read_failed || depth_limited || any_unknown { "bounded_unknown" } else if !any_found { "not_found" } else { "achieved" };
        let dur = now_ms().saturating_sub(started);
        let file_count = parsed_files.len();
        let scope_json = scopes.iter().map(|s| json_escape(s)).collect::<Vec<_>>().join(",");
        let deferred_json = files_past_depth.iter().map(|file| json_escape(file)).collect::<Vec<_>>().join(",");
        let trace = format!(
            "{{\"backend\":\"token_scan\",\"relationAuthority\":\"model_candidate\",\"scopes\":[{scope_json}],\"maxDepth\":{max_depth},\"depthLimited\":{depth_limited},\"filesPastDepth\":[{deferred_json}],\"reads\":[{}]}}",
            read_trace.join(",")
        );
        let facts = format!("{{\"status\":{},\"fileCount\":{},\"results\":[{}],\"trace\":{trace}}}", json_escape(status), file_count, results_json.join(","));
        let log_info = if no_log || scored_cands.is_empty() { None } else {
            write_scored_log_bundle(&log_dir, &run_id, "query", "multi", &repo_str, &argv, &facts, &facts, &scored_cands, debug, dur)
        };
        let replay_str = log_info.as_ref().map(|(d, _)| json_escape(d)).unwrap_or_else(|| "null".to_string());
        println!(
            "{{\"schema\":\"nnanything.nn-code.query.v1\",\"runId\":{},\"status\":{},\"diagnostic\":{candidate_view},\"fileCount\":{},\"results\":[{}],\"trace\":{trace},\"replayLogDir\":{},\"durationMs\":{dur}}}",
            json_escape(&run_id), json_escape(status), file_count, results_json.join(","), replay_str
        );
        return ExitCode::from(0);
    }

    let lang = match typed_language.and_then(normalize_lang) {
        Some(l) => l,
        None if sub == "calls" || sub == "call-depth" || sub == "value-flow" => "typescript",
        None => {
            println!("{{\"status\":\"rejected\",\"reasonCode\":\"UNSUPPORTED_LANGUAGE\",\"message\":\"--language is required and must be a supported language\"}}");
            return ExitCode::from(4);
        }
    };
    let files = match discover_files(&repo_path, &scopes, lang) {
        Ok(f) => f,
        Err(e) => {
            println!("{{\"status\":\"rejected\",\"reasonCode\":\"INVALID_SCOPE\",\"message\":{}}}", json_escape(&e));
            return ExitCode::from(4);
        }
    };

    let mut symbols = Vec::new();
    let mut imports = Vec::new();
    let mut import_bindings = Vec::new();
    let mut reexports = Vec::new();
    let mut call_sites = Vec::new();
    let mut refs = Vec::new();
    let mut file_lines: std::collections::HashMap<String, Vec<String>> = std::collections::HashMap::new();
    let repo_real = fs::canonicalize(&repo_path).unwrap_or_else(|_| repo_path.clone());
    for rel in &files {
        let abs = repo_path.join(rel);
        if let Ok(src) = fs::read_to_string(&abs) {
            file_lines.insert(rel.clone(), src.lines().map(|l| l.to_string()).collect());
            parse_file_symbols(lang, rel, &src, &mut symbols, &mut imports, &mut import_bindings, &mut reexports, &mut call_sites, &mut refs);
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
        let mut has_unresolved = false;
        let mut has_unknown_edge = no_model;
        let status = if let Some(es) = entry {
            let mut visited = HashSet::new();
            let mut q = VecDeque::new();
            visited.insert(es.symbol_id.as_str());
            nodes.push((es.name.clone(), es.file.clone(), 0usize));
            q.push_back((es, 0usize));
            while let Some((caller, depth)) = q.pop_front() {
                let cur_file = &caller.file;
                let caller_sites = call_sites.iter().filter(|c| c.caller_declaration_id == caller.symbol_id);
                if depth >= max_depth {
                    truncated |= caller_sites.count() > 0;
                    continue;
                }
                for cs in caller_sites {
                    let bound_imp = import_bindings.iter().find(|ib| ib.file == *cur_file && !ib.is_namespace && ib.local_name == cs.callee_name);
                    let fn_decls: Vec<&SymbolRec> = symbols.iter().filter(|s| s.kind == "function" || s.kind == "method").collect();
                    let (target, imp_match, alias_match, ambig) = if let Some(ib) = bound_imp {
                        let t = resolve_export_target(&repo_real, cur_file, lang, ib, &reexports, &fn_decls);
                        (t, t.is_some(), ib.local_name != ib.imported_name, t.is_none())
                    } else {
                        let same_file: Vec<&SymbolRec> = symbols.iter().filter(|s| s.file == *cur_file && s.name == cs.callee_name && (s.kind == "function" || s.kind == "method")).collect();
                        if same_file.len() == 1 {
                            (Some(same_file[0]), false, false, false)
                        } else if same_file.is_empty() {
                            let global: Vec<&SymbolRec> = symbols.iter().filter(|s| s.name == cs.callee_name && (s.kind == "function" || s.kind == "method")).collect();
                            if global.len() == 1 { (Some(global[0]), false, false, false) } else { (None, false, false, global.len() > 1) }
                        } else {
                            (None, false, false, true)
                        }
                    };
                    let same_file = target.map_or(false, |t| t.file == *cur_file);
                    let target_pub = target.map_or(true, |t| t.visibility != "private");
                    let edge_cands = encode_edge_relation_candidates(
                        true, same_file, imp_match, alias_match, false, target_pub,
                        if ambig { 2 } else { 1 }, ambig, false, target.is_none() && !ambig, false, true, same_file,
                        false, false,
                    );
                    let (judge, _, _) = judge_edge_with_model(edge_model.as_ref(), model_server.as_deref(), &edge_cands);
                    if judge == "c:judge:false" { continue; }
                    if target.is_none() || judge == "c:judge:unknown" {
                        has_unresolved = true;
                        has_unknown_edge = true;
                    }
                    let j_label = if judge == "c:judge:true" { "known" } else { "unknown" };
                    let callee_file = target.map(|t| t.file.clone());
                    let resolved_name = target.map(|t| t.name.clone()).unwrap_or_else(|| cs.callee_name.clone());
                    edges.push((caller, cs, resolved_name, callee_file, depth + 1, j_label));
                    if let Some(t) = target {
                        if visited.insert(t.symbol_id.as_str()) {
                            nodes.push((t.name.clone(), t.file.clone(), depth + 1));
                            q.push_back((t, depth + 1));
                        }
                    }
                }
            }
            if has_unknown_edge { "bounded_unknown" } else { "achieved" }
        } else {
            has_unresolved = true;
            "rejected"
        };
        let has_direct = !edges.is_empty();
        let has_indirect = edges.iter().any(|(_, _, _, _, d, _)| *d > 1);
        let cands = encode_calls_candidates(has_direct, has_indirect, truncated || max_depth == 0, has_unresolved || status == "rejected", edges.len());
        let m_name = model_name.unwrap_or_else(|| "cli-calls".to_string());
        let dec = score_candidates(models_dir.as_deref(), model_server.as_deref(), &m_name, &cands);
        let dur = now_ms().saturating_sub(started);

        let edges_json: Vec<String> = edges.iter().map(|(caller, call, callee, callee_file, d, jl)| {
            format!("{{\"caller\":{},\"callerFile\":{},\"callerDeclarationId\":{},\"callee\":{},\"calleeFile\":{},\"callSiteRef\":{},\"line\":{},\"col\":{},\"depth\":{d},\"judgment\":{}}}",
                json_escape(&caller.name), json_escape(&caller.file), json_escape(&caller.symbol_id), json_escape(callee),
                callee_file.as_ref().map(|s| json_escape(s)).unwrap_or_else(|| "null".to_string()),
                json_escape(&call.call_site_ref), call.line, call.col,
                json_escape(jl))
        }).collect();
        let facts = format!("{{\"status\":{},\"language\":{},\"entrySymbol\":{},\"edgeCount\":{},\"edges\":[{}]}}",
            json_escape(status), json_escape(lang), json_escape(&entry_sym_name), edges.len(), edges_json.join(","));
        let log_info = if no_log { None } else {
            write_log_bundle(&log_dir, &run_id, "calls", "calls", &repo_str, &argv, &facts, &facts, &cands, &dec, debug, dur)
        };
        let replay_str = log_info.as_ref().map(|(d, _)| json_escape(d)).unwrap_or_else(|| "null".to_string());
        println!(
            "{{\"schema\":\"nnanything.nn-code.calls.v1\",\"runId\":{},\"status\":{},\"diagnostic\":{candidate_view},\"language\":{},\"entrySymbol\":{},\"maxDepth\":{max_depth},\"nodeCount\":{},\"edgeCount\":{},\"truncated\":{truncated},\"edges\":[{}],\"modelDecision\":{},\"replayLogDir\":{},\"durationMs\":{dur}}}",
            json_escape(&run_id), json_escape(status), json_escape(lang), json_escape(&entry_sym_name),
            nodes.len(), edges.len(), edges_json.join(","), format_decision_json(&dec, false), replay_str
        );
        return if status != "rejected" { ExitCode::from(0) } else { ExitCode::from(4) };
    }

    if sub == "value-flow" {
        let Some(asym) = anchor_symbol else {
            println!("{{\"status\":\"rejected\",\"reasonCode\":\"MISSING_REQUIRED_ARGS\",\"message\":\"--anchor-symbol is required\"}}");
            return ExitCode::from(4);
        };
        let decls: Vec<&SymbolRec> = symbols.iter().filter(|s| s.name == asym).collect();
        let mut matched_nodes = Vec::new();
        let mut any_vf_unknown = no_model;
        for r in &refs {
            if r.name != asym { continue; }
            if let Some(af) = &anchor_file { if &r.file != af { continue; } }
            if let Some(lp) = &anchor_lexical_path {
                if r.enclosing_symbol.as_deref() != Some(lp.as_str()) { continue; }
            }
            let dir_match = match direction.as_str() {
                "origin" => matches!(r.role.as_str(), "decl" | "write"),
                "sink" => matches!(r.role.as_str(), "read" | "call" | "return" | "write"),
                _ => true,
            };
            if !dir_match { continue; }
            let is_w = matches!(r.role.as_str(), "write" | "decl");
            // Compute real structural features instead of hardcoding constants
            let same_file_decl = decls.iter().find(|d| d.file == r.file);
            let imp_match_decl = import_bindings.iter()
                .find(|ib| ib.file == r.file && !ib.is_namespace && ib.local_name == r.name)
                .and_then(|ib| resolve_export_target(&repo_real, &r.file, lang, ib, &reexports, &decls));
            let same_file = if decls.is_empty() {
                // Local variable with no top-level symbol decl: intra-file if anchor_file/lexical_path scoped or unique file
                !r.is_local_shadow || anchor_file.is_some() || anchor_lexical_path.is_some()
            } else {
                same_file_decl.is_some() && !r.is_local_shadow
            };
            let import_path_match = imp_match_decl.is_some() && !r.is_local_shadow;
            let eff_shadow = !decls.is_empty() && r.is_local_shadow;
            let edge_cands = encode_edge_relation_candidates(
                true, same_file, import_path_match, false, false, true, decls.len().max(1),
                false, r.is_dynamic, false, is_w, !is_w, same_file, eff_shadow, false,
            );
            let (judge, _, _) = judge_edge_with_model(edge_model.as_ref(), model_server.as_deref(), &edge_cands);
            if judge == "c:judge:false" { continue; }
            if judge == "c:judge:unknown" { any_vf_unknown = true; }
            let j_label = if judge == "c:judge:true" { "known" } else { "unknown" };
            let text = file_lines
                .get(&r.file)
                .and_then(|ls| ls.get(r.line.saturating_sub(1)))
                .map(|s| s.trim().to_string())
                .unwrap_or_default();
            let enc_json = r.enclosing_symbol.as_ref().map(|e| json_escape(e)).unwrap_or_else(|| "null".to_string());
            matched_nodes.push(format!(
                "{{\"file\":{},\"line\":{},\"col\":{},\"role\":{},\"enclosingSymbol\":{enc_json},\"judgment\":{},\"text\":{}}}",
                json_escape(&r.file), r.line, r.col, json_escape(&r.role), json_escape(j_label), json_escape(&text)
            ));
        }
        let status = if matched_nodes.is_empty() { "unknown" } else if any_vf_unknown { "bounded_unknown" } else { "achieved" };
        let cands = encode_vf_candidates(&direction, matched_nodes.is_empty(), false, matched_nodes.len());
        let m_name = model_name.unwrap_or_else(|| "cli-value-flow".to_string());
        let dec = score_candidates(models_dir.as_deref(), model_server.as_deref(), &m_name, &cands);
        let dur = now_ms().saturating_sub(started);
        let facts = format!("{{\"status\":{},\"language\":{},\"anchorSymbol\":{},\"direction\":{},\"nodeCount\":{},\"nodes\":[{}]}}",
            json_escape(status), json_escape(lang), json_escape(&asym), json_escape(&direction), matched_nodes.len(), matched_nodes.join(","));
        let log_info = if no_log { None } else {
            write_log_bundle(&log_dir, &run_id, "value-flow", "value-flow", &repo_str, &argv, &facts, &facts, &cands, &dec, debug, dur)
        };
        let replay_str = log_info.as_ref().map(|(d, _)| json_escape(d)).unwrap_or_else(|| "null".to_string());
        println!(
            "{{\"schema\":\"nnanything.nn-code.value-flow.v1\",\"runId\":{},\"status\":{},\"diagnostic\":{candidate_view},\"language\":{},\"anchorSymbol\":{},\"direction\":{},\"nodeCount\":{},\"nodes\":[{}],\"modelDecision\":{},\"replayLogDir\":{},\"durationMs\":{dur}}}",
            json_escape(&run_id), json_escape(status), json_escape(lang), json_escape(&asym), json_escape(&direction),
            matched_nodes.len(), matched_nodes.join(","), format_decision_json(&dec, false), replay_str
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

    let imports_observed = !imports.is_empty() || matches!(lang, "python" | "cpp" | "rust" | "typescript" | "javascript");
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
        "{{\"schema\":\"nnanything.nn-code.result.v1\",\"runId\":{},\"status\":\"ok\",\"diagnostic\":{candidate_view},\"debug\":{},\"language\":{},\"repo\":{},\"symbolCount\":{total_symbol_count},\"returnedSymbolCount\":{},\"truncatedByLimit\":{truncated_by_limit},\"importsObserved\":{imports_observed},\"importCount\":{imp_count_str},\"imports\":{imp_arr_str},\"symbols\":[{}]{extra_facts_field},\"modelDecision\":{},\"replayLogDir\":{},\"samplePoolPath\":{},\"durationMs\":{dur}}}",
        json_escape(&run_id), debug, json_escape(lang), json_escape(&repo_str),
        out_symbols.len(), sym_json.join(","), format_decision_json(&dec, false), replay_str, pool_str
    );
    ExitCode::from(0)
}
