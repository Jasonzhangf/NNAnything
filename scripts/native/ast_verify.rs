// Site-level multi-language structural AST / token-scope verifier (zero file-level collateral macro poisoning).

use crate::encoder64::{AtomicOp, Lang, QueryKind};
use crate::lexer::{tokenize, TokKind, Token};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Clone, Debug)]
struct ItemBlock {
    kind: &'static str, // "fn" | "type"
    name: String,
    name_tok_idx: usize,
    start_line: usize,
    end_line: usize,
    body_range: Option<(usize, usize)>,
    cfg_conditional_non_test: bool,
    params_and_locals: BTreeMap<String, Vec<usize>>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CalleeSite {
    pub callee: String,
    pub caller: String,
    pub line: usize,
    pub col: usize,
    pub end_line: usize,
    pub end_col: usize,
}

// Static lexical keyword exclusion list for callee extraction (not a protocol table).
const CALLEE_EXCLUDED_KEYWORDS: &[&str] = &[
    // Control / statement keywords
    "if", "else", "for", "while", "loop", "match", "switch", "case", "return",
    "yield", "throw", "catch", "try", "with", "elif", "except", "finally",
    "assert", "guard", "defer", "repeat", "do",
    // Declaration / modifier / type / operator keywords
    "let", "const", "var", "fn", "pub", "async", "await", "def", "func",
    "function", "class", "struct", "enum", "trait", "impl", "interface", "type",
    "mod", "use", "import", "from", "export", "where", "mut", "ref", "move",
    "unsafe", "extern", "static", "dyn", "in", "as", "is", "not", "and", "or",
    "lambda", "del", "pass", "break", "continue", "new", "delete", "typeof",
    "sizeof", "alignof", "instanceof", "void", "decltype", "namespace",
    "template", "typename", "operator", "protocol", "extension", "typealias",
    "init", "deinit", "subscript",
    // Wrapper / receiver / literal keywords
    "Some", "None", "Ok", "Err", "self", "Self", "super", "crate", "this",
    "true", "false", "null", "nil", "True", "False",
];

// Static declaration-prefix keyword list used to skip nested item headers.
const CALLEE_DECL_KEYWORDS: &[&str] = &[
    "fn", "def", "func", "function", "class", "struct", "enum", "trait",
    "interface", "type", "protocol", "typealias", "namespace",
];

fn is_callee_call_token(tokens: &[Token], idx: usize) -> bool {
    let next1 = tokens.get(idx + 1).map(|t| &t.kind);
    let next2 = tokens.get(idx + 2).map(|t| &t.kind);
    let prev1 = idx.checked_sub(1).and_then(|p| tokens.get(p)).map(|t| &t.kind);
    let preceded_by_decl = matches!(
        prev1,
        Some(TokKind::Ident(k)) if CALLEE_DECL_KEYWORDS.contains(&k.as_str())
    );
    !preceded_by_decl
        && (matches!(next1, Some(TokKind::Punct('(')))
            || (matches!(next1, Some(TokKind::DoubleColon))
                && matches!(next2, Some(TokKind::Punct('<')))))
}

/// Extracts call sites inside matching `fn` blocks of `text`.
/// Reuses `PreparedSiteAst::new` and filters by `kind == "fn"`, `name == target_symbol`,
/// and `anchor_line` (when `Some`, requiring `start_line <= anchor_line <= end_line`).
/// Excludes control/declaration/wrapper keywords via `CALLEE_EXCLUDED_KEYWORDS` and
/// excludes the declaration header token of the enclosing function.
/// Deduplicates by `(callee, line, col)` preserving source order.
pub fn extract_callees_in_fn(
    text: &str,
    lang: Lang,
    target_symbol: &str,
    anchor_line: Option<usize>,
) -> Vec<CalleeSite> {
    let prepared = PreparedSiteAst::new(text, lang);
    let mut out = Vec::new();
    let mut seen: BTreeSet<(String, usize, usize)> = BTreeSet::new();
    for block in &prepared.blocks {
        if block.kind != "fn" || block.name != target_symbol {
            continue;
        }
        if let Some(al) = anchor_line {
            if al < block.start_line || al > block.end_line {
                continue;
            }
        }
        let Some((body_start, body_end)) = block.body_range else {
            continue;
        };
        for idx in body_start..body_end.min(prepared.tokens.len()) {
            if idx == block.name_tok_idx {
                continue;
            }
            let tok = &prepared.tokens[idx];
            let TokKind::Ident(name) = &tok.kind else {
                continue;
            };
            if CALLEE_EXCLUDED_KEYWORDS.contains(&name.as_str()) {
                continue;
            }
            if !is_callee_call_token(&prepared.tokens, idx) {
                continue;
            }
            if seen.insert((name.clone(), tok.line, tok.col)) {
                out.push(CalleeSite {
                    callee: name.clone(),
                    caller: block.name.clone(),
                    line: tok.line,
                    col: tok.col,
                    end_line: tok.line,
                    end_col: tok.col + name.chars().count(),
                });
            }
        }
    }
    out
}

#[derive(Clone, Debug)]
pub struct SiteAnalysis {
    pub fact_state: &'static str, // verified_match | verified_non_match | blocking_gap
    pub entity_kind: String,
    pub end_line: usize,
    pub end_col: usize,
    pub caller_symbol: Option<String>,
    pub linked_symbol: Option<String>,
    pub resolved_dep_files: Vec<String>,
    pub gap_code: Option<String>,
    pub unrelated_macro_lines: Vec<usize>,
}

fn find_matching_delim(tokens: &[Token], open_idx: usize, open_ch: char, close_ch: char) -> usize {
    matching_close(tokens, open_idx, open_ch, close_ch).unwrap_or_else(|| tokens.len().saturating_sub(1))
}

fn matching_close(tokens: &[Token], open_idx: usize, open_ch: char, close_ch: char) -> Option<usize> {
    let mut depth = 0i32;
    for (idx, tok) in tokens.iter().enumerate().skip(open_idx) {
        if tok.kind == TokKind::Punct(open_ch) {
            depth += 1;
        } else if tok.kind == TokKind::Punct(close_ch) {
            depth -= 1;
            if depth <= 0 {
                return Some(idx);
            }
        }
    }
    None
}

// Bound signature lookahead, not the body: the output layer owns body truncation.
fn signature_window(tokens: &[Token], name: usize) -> &[Token] {
    let tail = &tokens[name + 1..tokens.len().min(name + 1025)];
    &tail[..tail.partition_point(|t| t.line <= tokens[name].line + 64)]
}

fn parameters(sig: &[Token]) -> Option<std::ops::Range<usize>> {
    let open = match sig.first()?.kind {
        TokKind::Punct('<') => matching_close(sig, 0, '<', '>')? + 1,
        _ => 0,
    };
    (sig.get(open)?.kind == TokKind::Punct('(')).then_some(())?;
    Some(open + 1..matching_close(sig, open, '(', ')')?)
}

fn function_span(tokens: &[Token], name: usize, lang: Lang) -> Option<(usize, usize)> {
    let sig = signature_window(tokens, name);
    let mut i = parameters(sig)?.end + 1;
    while let Some(token) = sig.get(i) {
        i = match &token.kind {
            TokKind::Punct('(') => matching_close(sig, i, '(', ')')? + 1,
            TokKind::Punct('[') => matching_close(sig, i, '[', ']')? + 1,
            TokKind::Punct('<') => matching_close(sig, i, '<', '>')? + 1,
            TokKind::Punct('{') if lang == Lang::Ts && matches!(sig[i - 1].kind,
                TokKind::Punct(':' | '|' | '&') | TokKind::Arrow) => matching_close(sig, i, '{', '}')? + 1,
            TokKind::Punct('{') => {
                let open = name + 1 + i;
                return Some((open, matching_close(tokens, open, '{', '}')?));
            }
            TokKind::Punct(';') => return Some((name + 1 + i, name + 1 + i)),
            TokKind::Punct('}') => return None,
            TokKind::Ident(next) if matches!(next.as_str(), "function" | "func")
                || (lang == Lang::Rust && next == "fn" && matches!(sig.get(i+1)?.kind, TokKind::Ident(_)))
                || (lang == Lang::Swift && matches!(next.as_str(), "var" | "let" | "init" | "deinit" | "subscript" | "typealias" | "associatedtype")) => return None,
            _ => i + 1,
        };
    }
    None
}

pub fn resolve_module_candidates(
    repo_root: &Path,
    from_file: &str,
    lang: Lang,
    raw_spec: &str,
) -> Vec<String> {
    let mut out = Vec::new();
    let parent_dir = Path::new(from_file).parent().unwrap_or_else(|| Path::new(""));
    let mut push_if_exists = |cand: PathBuf| {
        if let Ok(canon) = fs::canonicalize(repo_root.join(&cand)) {
            if canon.starts_with(repo_root) && canon.is_file() {
                if let Ok(rel) = canon.strip_prefix(repo_root) {
                    let s = rel.to_string_lossy().replace('\\', "/");
                    if !out.contains(&s) {
                        out.push(s);
                    }
                }
            }
        }
    };

    match lang {
        Lang::Ts | Lang::Js => {
            if raw_spec.starts_with('.') {
                let base = parent_dir.join(raw_spec);
                push_if_exists(base.clone());
                // Explicit JS module URLs do not select TypeScript siblings.
                if lang == Lang::Js && matches!(base.extension().and_then(|s| s.to_str()), Some("js" | "mjs" | "cjs")) {
                    return out;
                }
                let stem = if let Some(s) = raw_spec.strip_suffix(".js") {
                    Some(parent_dir.join(s))
                } else if let Some(s) = raw_spec.strip_suffix(".mjs") {
                    Some(parent_dir.join(s))
                } else {
                    None
                };
                if let Some(st) = stem {
                    for ext in ["ts", "tsx", "mts", "d.ts"] {
                        push_if_exists(st.with_extension(ext));
                    }
                }
                for ext in ["ts", "tsx", "mts", "js", "mjs", "jsx"] {
                    let mut p = base.clone().into_os_string();
                    p.push(".");
                    p.push(ext);
                    push_if_exists(PathBuf::from(p));
                    push_if_exists(base.join(format!("index.{ext}")));
                }
            }
        }
        Lang::Rust => {
            let cleaned = raw_spec
                .trim_start_matches("crate::")
                .trim_start_matches("self::")
                .trim_start_matches("super::");
            let first_seg = cleaned.split("::").next().unwrap_or("").trim();
            if !first_seg.is_empty() {
                for base_dir in [parent_dir, Path::new("src"), Path::new("")] {
                    push_if_exists(base_dir.join(format!("{first_seg}.rs")));
                    push_if_exists(base_dir.join(first_seg).join("mod.rs"));
                }
            }
        }
        Lang::Python => {
            let cleaned = raw_spec.trim_start_matches('.');
            let rel_mod = cleaned.replace('.', "/");
            if !rel_mod.is_empty() {
                for base_dir in [parent_dir, Path::new("")] {
                    push_if_exists(base_dir.join(format!("{rel_mod}.py")));
                    push_if_exists(base_dir.join(&rel_mod).join("__init__.py"));
                }
            }
        }
        Lang::Cpp => {
            push_if_exists(parent_dir.join(raw_spec));
            push_if_exists(Path::new("include").join(raw_spec));
        }
        _ => {}
    }
    out
}

fn extract_quoted_specifier(raw_line: &str) -> Option<String> {
    for q in ['"', '\''] {
        if let Some(start) = raw_line.find(q) {
            if let Some(end) = raw_line[start + 1..].find(q) {
                let spec = &raw_line[start + 1..start + 1 + end];
                if !spec.is_empty() {
                    return Some(spec.to_string());
                }
            }
        }
    }
    None
}

struct BindingRule {
    fact: bool, // proven independent of the anchored binding
    op: &'static str, // site judgment
    state: &'static str, // binding evidence
    escalation: Option<&'static str>,
}

// One row maps a proven-independent property fact to its site judgment.
// @table:decisions object=TsJsMemberBinding module=ast_verify
const MEMBER_BINDING_RULES: &[BindingRule] = &[
    BindingRule {
        fact: true,
        op: "verified_non_match",
        state: "independent_property_binding",
        escalation: None,
    },
    BindingRule {
        fact: false,
        op: "blocking_gap",
        state: "unresolved_member_binding",
        escalation: Some("TSJS_MEMBER_BINDING_UNRESOLVED"),
    },
];

// @table:decisions object=TsJsModuleBinding module=ast_verify
const MODULE_BINDING_RULES: &[BindingRule] = &[
    BindingRule {
        fact: true,
        op: "verified_non_match",
        state: "module_shadow",
        escalation: None,
    },
    BindingRule {
        fact: false,
        op: "blocking_gap",
        state: "unresolved_module_binding",
        escalation: Some("TSJS_MODULE_BINDING_UNRESOLVED"),
    },
];

// @table:decisions object=TsJsLexicalBinding module=ast_verify
const LOCAL_BINDING_RULES: &[BindingRule] = &[
    BindingRule { fact: true, op: "verified_non_match", state: "local_shadow", escalation: None },
    BindingRule { fact: false, op: "blocking_gap", state: "unresolved_lexical_binding",
        escalation: Some("TSJS_LEXICAL_BINDING_UNRESOLVED") },
];

// @table:decisions object=ValueFlowLocalBinding module=ast_verify
const VALUE_FLOW_LOCAL_BINDING_RULES: &[BindingRule] = &[
    BindingRule { fact: false, op: "blocking_gap", state: "local_anchor_unresolved",
        escalation: Some("VALUE_FLOW_LOCAL_ANCHOR_REQUIRED") },
];

enum ModuleBinding { Local, Imported, Unknown }

struct NamedImport {
    start: usize,
    end: usize,
    spec: String,
    direct: BTreeSet<String>,
}

fn named_import(tokens: &[Token], start: usize, lines: &[&str]) -> Option<NamedImport> {
    if tokens.get(start + 1)?.kind != TokKind::Punct('{') { return None; }
    let close = find_matching_delim(tokens, start + 1, '{', '}');
    let from = tokens.get(close + 1)?;
    if !matches!(&from.kind, TokKind::Ident(s) if s == "from") { return None; }
    let direct = tokens[start+2..close].split(|t| t.kind == TokKind::Punct(','))
        .filter_map(|group| match group {
            [Token { kind: TokKind::Ident(s), .. }] => Some(s.clone()),
            _ => None,
        }).collect();
    // The lexer skips comments and records the position just after a string.
    // The module literal and the "from" token need not share a line.
    let literal = tokens.get(close + 2)?;
    if literal.kind != TokKind::Number { return None; }
    let mut prefix: String = lines.get(literal.line - 1)?.chars().take(literal.col - 1).collect();
    let quote = prefix.pop().filter(|c| matches!(c, '\'' | '"'))?;
    let spec = prefix.rsplit_once(quote)?.1.to_string();
    Some(NamedImport { start, end: close, spec, direct })
}

// A module-local declaration owns unqualified uses in this file. Only a
// direct named import from the anchored file proves a cross-file link.
fn module_binding(
    prepared: &PreparedSiteAst, root: &Path, file: &str, lang: Lang, symbol: &str, anchor: &str,
) -> ModuleBinding {
    for import in &prepared.named_imports {
        if import.direct.contains(symbol) {
            let deps = resolve_module_candidates(root, file, lang, &import.spec);
            if deps.len() == 1 && deps[0] == anchor {
                return ModuleBinding::Imported;
            }
        }
    }
    let mut depth = 0usize;
    let mut boundary = true;
    for (i, token) in prepared.tokens.iter().enumerate() {
        if depth == 0 {
            let rest = &prepared.tokens[i..];
            let ident = |at| match rest.get(at).map(|t: &Token| &t.kind) {
                Some(TokKind::Ident(s)) => Some(s.as_str()),
                _ => None,
            };
            let start = usize::from(ident(0) == Some("export"));
            if (boundary || start == 1) && ident(start + 1) == Some(symbol) {
                let literal = matches!(ident(start), Some("const"))
                    && matches!(rest.get(start+2).map(|t| &t.kind), Some(TokKind::Punct('=')))
                    && matches!(rest.get(start+3).map(|t| &t.kind), Some(TokKind::Number))
                    && matches!(rest.get(start+4).map(|t| &t.kind), None | Some(TokKind::Punct(';')));
                if literal || matches!(ident(start), Some("function" | "class")) {
                    return ModuleBinding::Local;
                }
            }
        }
        match token.kind {
            TokKind::Punct('{' | '(' | '[') => depth += 1,
            TokKind::Punct('}' | ')' | ']') => depth = depth.saturating_sub(1),
            _ => {}
        }
        boundary = matches!(token.kind, TokKind::Punct(';' | '}'));
    }
    ModuleBinding::Unknown
}

// Deliberately narrow token proof: a const object with an independently created
// arrow property, no receiver escape/shadow/write, and only direct member calls.
// Anything outside this closed shape stays unresolved; this is not alias analysis.
fn independent_object_property(tokens: &[Token], site: usize, symbol: &str) -> bool {
    // A name after a dot belongs to the preceding receiver, even when it has
    // the same spelling as our lexical const (holder.other / holder?.other).
    let is_direct_member_receiver = |idx: usize| {
        (idx == 0 || tokens[idx - 1].kind != TokKind::Punct('.'))
            && tokens.get(idx + 1).map(|t| &t.kind) == Some(&TokKind::Punct('.'))
            && tokens.get(idx + 2).map(|t| &t.kind) == Some(&TokKind::Ident(symbol.to_string()))
            && tokens.get(idx + 3).map(|t| &t.kind) == Some(&TokKind::Punct('('))
    };
    let mut brace_depth = 0usize;
    for start in 0..tokens.len().saturating_sub(4) {
        match tokens[start].kind {
            TokKind::Punct('{') => brace_depth += 1,
            TokKind::Punct('}') => brace_depth = brace_depth.saturating_sub(1),
            _ => {}
        }
        if brace_depth != 0 {
            continue;
        }
        let TokKind::Ident(keyword) = &tokens[start].kind else { continue };
        let TokKind::Ident(receiver) = &tokens[start + 1].kind else { continue };
        if keyword != "const"
            || tokens[start + 2].kind != TokKind::Punct('=')
            || tokens[start + 3].kind != TokKind::Punct('{')
        {
            continue;
        }
        let close = find_matching_delim(tokens, start + 3, '{', '}');
        let property = start + 4;
        if tokens.get(property).map(|t| &t.kind) != Some(&TokKind::Ident(symbol.to_string()))
            || tokens.get(property + 1).map(|t| &t.kind) != Some(&TokKind::Punct(':'))
            || tokens.get(property + 2).map(|t| &t.kind) != Some(&TokKind::Punct('('))
        {
            continue;
        }
        let params_end = find_matching_delim(tokens, property + 2, '(', ')');
        // Accept only a single literal-returning arrow property. Spreads, getters,
        // duplicate keys and executable initializers require stronger binding proof.
        if params_end != property + 3
            || tokens.get(params_end + 1).map(|t| &t.kind) != Some(&TokKind::Arrow)
            || tokens.get(params_end + 2).map(|t| &t.kind) != Some(&TokKind::Number)
            || close != params_end + 3
        {
            continue;
        }
        let is_member_site = site >= 2
            && tokens[site - 2].kind == TokKind::Ident(receiver.clone())
            && is_direct_member_receiver(site - 2);
        if site != property && !is_member_site {
            continue;
        }
        let receiver_is_closed = tokens.iter().enumerate().all(|(idx, token)| {
            if token.kind != TokKind::Ident(receiver.clone()) || idx == start + 1 {
                return true;
            }
            idx > close
                && is_direct_member_receiver(idx)
        });
        if receiver_is_closed {
            return true;
        }
    }
    false
}

pub fn verify_site_ast(
    repo_root: &Path,
    rel_path: &str,
    src: &str,
    lang: Lang,
    query_kind: QueryKind,
    op: AtomicOp,
    target_symbol: &str,
    line: usize,
    col: usize,
    anchor_file: Option<&str>,
    anchor_line: Option<usize>,
    anchor_col: Option<usize>,
    imported_anchor: Option<&PreparedSiteAst<'_>>,
) -> SiteAnalysis {
    let prepared = PreparedSiteAst::new(src, lang);
    verify_prepared_site_ast(repo_root, rel_path, &prepared, lang, query_kind, op,
        target_symbol, line, col, anchor_file, anchor_line, anchor_col, imported_anchor)
}

// Closed allowlist of Rust expression-evaluating macros whose non-literal tokens evaluate
// directly in the enclosing lexical scope without binding new pattern identifiers or
// stringifying raw identifier tokens (`matches!`, `stringify!`, `cfg!`, and `tracing::*`
// `key = val` field macros are intentionally excluded). Locally defined `macro_rules!` or
// `use ... as <name>` aliases automatically disable transparency (fail-closed, not a protocol table).
const RUST_TRANSPARENT_EXPR_MACROS: &[&str] = &[
    "vec",
    "format",
    "format_args",
    "print",
    "println",
    "eprint",
    "eprintln",
    "write",
    "writeln",
    "panic",
    "unreachable",
    "todo",
    "unimplemented",
    "dbg",
    "assert",
    "assert_eq",
    "assert_ne",
    "debug_assert",
    "debug_assert_eq",
    "debug_assert_ne",
    "json",
    "anyhow",
    "bail",
    "ensure",
];

// Closed static list of Rust format-string macros supporting RFC 2795 `{ident}` / `{ident:...}`
// implicit lexical variable capture (not a protocol table).
const RUST_FORMAT_CAPTURE_MACROS: &[&str] = &[
    "format",
    "format_args",
    "print",
    "println",
    "eprint",
    "eprintln",
    "write",
    "writeln",
    "panic",
    "unreachable",
    "todo",
    "unimplemented",
    "anyhow",
    "bail",
    "ensure",
];

fn is_char_inside_rust_string_literal(raw_line: &str, char_idx0: usize) -> bool {
    let chars: Vec<char> = raw_line.chars().collect();
    if char_idx0 >= chars.len() {
        return false;
    }
    let mut i = 0usize;
    let mut in_str = false;
    while i < char_idx0 {
        if !in_str {
            if chars[i] == '/' && chars.get(i + 1) == Some(&'/') {
                return false;
            }
            if chars[i] == '"' {
                in_str = true;
            }
            i += 1;
        } else {
            if chars[i] == '\\' {
                i += 2;
                continue;
            }
            if chars[i] == '"' {
                in_str = false;
            }
            i += 1;
        }
    }
    in_str
}

fn is_rust_rfc2795_brace_capture(raw_line: &str, col_1based: usize, symbol: &str) -> bool {
    let idx0 = col_1based.saturating_sub(1);
    if idx0 == 0 || !is_char_inside_rust_string_literal(raw_line, idx0) {
        return false;
    }
    let chars: Vec<char> = raw_line.chars().collect();
    let sym_chars: Vec<char> = symbol.chars().collect();
    if idx0 + sym_chars.len() >= chars.len() {
        return false;
    }
    if chars[idx0..idx0 + sym_chars.len()] != sym_chars[..] {
        return false;
    }
    if !matches!(chars[idx0 + sym_chars.len()], '}' | ':') {
        return false;
    }
    let mut open_braces = 0usize;
    let mut k = idx0;
    while k > 0 && chars[k - 1] == '{' {
        open_braces += 1;
        k -= 1;
    }
    // Odd number of preceding `{` means an unescaped `{ident}` capture (`{{ident}}` has 2 -> escaped).
    open_braces % 2 == 1
}

const HOST_CONSOLE_METHODS: &[&str] = &["log", "info", "warn", "error", "debug", "trace"];

fn is_tsjs_catch_decl(tokens: &[Token], ident_idx: usize) -> Option<(usize, usize)> {
    if ident_idx < 2 || !matches!(tokens.get(ident_idx).map(|t| &t.kind), Some(TokKind::Ident(_))) {
        return None;
    }
    if tokens[ident_idx - 1].kind != TokKind::Punct('(') {
        return None;
    }
    if !matches!(&tokens[ident_idx - 2].kind, TokKind::Ident(k) if k == "catch")
        || !tsjs_decl_position(tokens, ident_idx - 2)
    {
        return None;
    }
    let close_paren = matching_close(tokens, ident_idx - 1, '(', ')')?;
    if close_paren != ident_idx + 1
        && tokens.get(ident_idx + 1).map(|t| &t.kind) != Some(&TokKind::Punct(':'))
    {
        return None;
    }
    if tokens.get(close_paren + 1).map(|t| &t.kind) != Some(&TokKind::Punct('{')) {
        return None;
    }
    let close_brace = matching_close(tokens, close_paren + 1, '{', '}')?;
    Some((ident_idx - 1, close_brace))
}

fn is_unmodified_host_console(tokens: &[Token]) -> bool {
    tokens.iter().enumerate().all(|(idx, tok)| {
        let TokKind::Ident(name) = &tok.kind else {
            return true;
        };
        if name != "console" {
            return true;
        }
        if idx >= 1 && tokens[idx - 1].kind == TokKind::Punct('.') {
            return true;
        }
        let prev = idx.checked_sub(1).map(|p| &tokens[p].kind);
        let not_decl = !matches!(
            prev,
            Some(TokKind::Ident(k))
                if matches!(k.as_str(), "let" | "const" | "var" | "function" | "class" | "import" | "as")
        );
        let is_method_read = tokens.get(idx + 1).map(|t| &t.kind) == Some(&TokKind::Punct('.'))
            && matches!(tokens.get(idx + 2).map(|t| &t.kind), Some(TokKind::Ident(_)))
            && tokens.get(idx + 3).map(|t| &t.kind) != Some(&TokKind::Punct('='));
        not_decl && is_method_read
    })
}

fn is_unmodified_host_string_ctor(tokens: &[Token]) -> bool {
    tokens.iter().enumerate().all(|(idx, tok)| {
        let TokKind::Ident(name) = &tok.kind else {
            return true;
        };
        if name != "String" {
            return true;
        }
        if idx >= 1 && tokens[idx - 1].kind == TokKind::Punct('.') {
            return true;
        }
        let prev = idx.checked_sub(1).map(|p| &tokens[p].kind);
        !matches!(
            prev,
            Some(TokKind::Ident(k))
                if matches!(k.as_str(), "let" | "const" | "var" | "function" | "class" | "import" | "as" | "type" | "interface")
        ) && tokens.get(idx + 1).map(|t| &t.kind) != Some(&TokKind::Punct('='))
    })
}

fn is_direct_arg_of_host_sink(
    tokens: &[Token],
    arg_idx: usize,
    console_pure: bool,
    string_pure: bool,
) -> bool {
    let prev = arg_idx.checked_sub(1).map(|p| &tokens[p].kind);
    let next = tokens.get(arg_idx + 1).map(|t| &t.kind);
    if !matches!(prev, Some(TokKind::Punct('(' | ',')))
        || !matches!(next, Some(TokKind::Punct(')' | ',')))
    {
        return false;
    }
    let mut depth = 0i32;
    let mut open_paren = None;
    for k in (0..arg_idx).rev() {
        match tokens[k].kind {
            TokKind::Punct(')' | ']' | '}') => depth += 1,
            TokKind::Punct('[' | '{') => {
                if depth == 0 {
                    return false;
                }
                depth -= 1;
            }
            TokKind::Punct('(') => {
                if depth == 0 {
                    open_paren = Some(k);
                    break;
                }
                depth -= 1;
            }
            _ => {}
        }
    }
    let Some(op_idx) = open_paren else {
        return false;
    };
    if string_pure
        && op_idx >= 1
        && matches!(&tokens[op_idx - 1].kind, TokKind::Ident(s) if s == "String")
        && (op_idx < 2 || tokens[op_idx - 2].kind != TokKind::Punct('.'))
    {
        return true;
    }
    if console_pure
        && op_idx >= 3
        && matches!(&tokens[op_idx - 1].kind, TokKind::Ident(m) if HOST_CONSOLE_METHODS.contains(&m.as_str()))
        && tokens[op_idx - 2].kind == TokKind::Punct('.')
        && matches!(&tokens[op_idx - 3].kind, TokKind::Ident(c) if c == "console")
        && (op_idx < 4 || tokens[op_idx - 4].kind != TokKind::Punct('.'))
    {
        return true;
    }
    false
}

fn non_escaping_block_local_independent_of_member(
    prepared: &PreparedSiteAst<'_>,
    rel_path: &str,
    query_kind: QueryKind,
    site_idx: usize,
    is_member_site: bool,
    is_property_key: bool,
    target_symbol: &str,
    anchor_file: Option<&str>,
    anchor_line: Option<usize>,
    anchor_col: Option<usize>,
) -> bool {
    if anchor_file != Some(rel_path) {
        return false;
    }
    let Some(aline) = anchor_line else {
        return false;
    };
    let Ok(Some(decl_idx)) = prepared.lexical_anchor(target_symbol, aline, anchor_col) else {
        return false;
    };
    let Some(locals) = prepared.lexical.get(target_symbol) else {
        return false;
    };
    let Some(binding) = locals.iter().find(|b| b.declaration == decl_idx) else {
        return false;
    };
    let tokens = &prepared.tokens;

    if is_property_key && matches!(query_kind, QueryKind::ValueFlowOrigin | QueryKind::ValueFlowSink) {
        return true;
    }

    let console_pure = is_unmodified_host_console(tokens);
    if is_member_site
        && console_pure
        && site_idx >= 2
        && tokens[site_idx - 1].kind == TokKind::Punct('.')
        && matches!(&tokens[site_idx - 2].kind, TokKind::Ident(c) if c == "console")
        && (site_idx < 3 || tokens[site_idx - 3].kind != TokKind::Punct('.'))
    {
        return true;
    }

    let string_pure = is_unmodified_host_string_ctor(tokens);
    for idx in binding.scope.start..binding.scope.end.min(tokens.len()) {
        if idx == decl_idx {
            continue;
        }
        if !matches!(&tokens[idx].kind, TokKind::Ident(s) if s == target_symbol) {
            continue;
        }
        if idx >= 1 && tokens[idx - 1].kind == TokKind::Punct('.') {
            continue;
        }
        if tokens.get(idx + 1).map(|t| &t.kind) == Some(&TokKind::Punct(':'))
            && idx >= 1
            && matches!(tokens[idx - 1].kind, TokKind::Punct('{' | ','))
        {
            continue;
        }
        let shadowed_by_inner = locals.iter().any(|inner| {
            inner.declaration != decl_idx
                && inner.scope.start > binding.scope.start
                && inner.scope.contains(&idx)
        });
        if shadowed_by_inner {
            continue;
        }

        let prev = idx.checked_sub(1).map(|p| &tokens[p].kind);
        let next1 = tokens.get(idx + 1).map(|t| &t.kind);
        let next2 = tokens.get(idx + 2).map(|t| &t.kind);
        let next3 = tokens.get(idx + 3).map(|t| &t.kind);
        let next4 = tokens.get(idx + 4).map(|t| &t.kind);

        let is_plain_field_read = (next1 == Some(&TokKind::Punct('.'))
            && matches!(next2, Some(TokKind::Ident(_)))
            && !matches!(next3, Some(TokKind::Punct('(' | '=')) | Some(TokKind::AugAssign)))
            || (next1 == Some(&TokKind::Punct('?'))
                && next2 == Some(&TokKind::Punct('.'))
                && matches!(next3, Some(TokKind::Ident(_)))
                && !matches!(next4, Some(TokKind::Punct('(' | '=')) | Some(TokKind::AugAssign)));

        let is_primitive_test = matches!(prev, Some(TokKind::Punct('!')) | Some(TokKind::EqEq))
            || matches!(prev, Some(TokKind::Ident(k)) if k == "typeof")
            || matches!(next1, Some(TokKind::EqEq))
            || matches!(next1, Some(TokKind::Ident(k)) if k == "instanceof");

        let is_host_sink_arg =
            is_direct_arg_of_host_sink(tokens, idx, console_pure, string_pure);

        if !(is_plain_field_read || is_primitive_test || is_host_sink_arg) {
            return false;
        }
    }
    true
}

// Request-local parse only. Its borrowed source cannot outlive or cross the file snapshot.
pub struct PreparedSiteAst<'a> {
    tokens: Vec<Token>,
    lexical: BTreeMap<String, Vec<LocalBinding>>,
    named_imports: Vec<NamedImport>,
    lines: Vec<&'a str>,
    blocks: Vec<ItemBlock>,
    macro_ranges: Vec<(usize, usize, String)>,
    defined_or_aliased_macros: BTreeSet<String>,
    swift_enum_cases: BTreeSet<usize>,
}

#[derive(Clone, Debug)]
struct LocalBinding {
    declaration: usize,
    scope: std::ops::Range<usize>,
}

fn tsjs_decl_position(tokens: &[Token], keyword: usize) -> bool {
    // A property or TS assertion can end a statement without a semicolon.
    let prev = keyword.checked_sub(1).map(|i| &tokens[i].kind);
    !matches!(prev, Some(TokKind::Punct('.')))
        && !matches!(prev, Some(TokKind::Ident(s)) if s == "as")
}

// Block declarations bind throughout their own braces, including the
// temporal dead zone. Retain token positions for adjacent blocks on one line.
fn lexical_bindings(tokens: &[Token]) -> BTreeMap<String, Vec<LocalBinding>> {
    let mut bindings: BTreeMap<String, Vec<LocalBinding>> = BTreeMap::new();
    let mut blocks: Vec<(usize, Vec<usize>)> = Vec::new();
    for (i, token) in tokens.iter().enumerate() {
        match &token.kind {
            TokKind::Punct('{') => blocks.push((i, Vec::new())),
            TokKind::Punct('}') => {
                if let Some((open, declarations)) = blocks.pop() {
                    for declaration in declarations {
                        if let TokKind::Ident(name) = &tokens[declaration].kind {
                            bindings.entry(name.clone()).or_default().push(LocalBinding {
                                declaration, scope: open..i,
                            });
                        }
                    }
                }
            }
            TokKind::Ident(kw) if kw == "catch" && tsjs_decl_position(tokens, i) => {
                if let Some((scope_open, scope_end)) = is_tsjs_catch_decl(tokens, i + 2) {
                    if let TokKind::Ident(name) = &tokens[i + 2].kind {
                        bindings.entry(name.clone()).or_default().push(LocalBinding {
                            declaration: i + 2,
                            scope: scope_open..scope_end,
                        });
                    }
                }
            }
            TokKind::Ident(kw) if matches!(kw.as_str(), "let" | "const") && tsjs_decl_position(tokens, i) => {
                let Some(TokKind::Ident(name)) = tokens.get(i + 1).map(|t| &t.kind) else { continue };
                if i >= 2 && tokens[i-1].kind == TokKind::Punct('(')
                    && matches!(&tokens[i-2].kind, TokKind::Ident(s) if s == "for") {
                    let body = find_matching_delim(tokens, i-1, '(', ')') + 1;
                    if matches!(tokens.get(body).map(|t| &t.kind), Some(TokKind::Punct('{'))) {
                        let end = find_matching_delim(tokens, body, '{', '}');
                        bindings.entry(name.clone()).or_default().push(LocalBinding {
                            declaration: i + 1, scope: i..end,
                        });
                        continue;
                    }
                }
                if let Some((_, declarations)) = blocks.last_mut() { declarations.push(i+1); }
            }
            _ => {}
        }
    }
    bindings
}

/// Opt-in value-flow projection. Nested function ranges may overlap;
/// merge both verifier indexes by token identity, in source order.
pub fn local_anchors(src: &str, lang: Lang, symbol: &str) -> Vec<(usize, usize, String)> {
    let ast = PreparedSiteAst::new(src, lang);
    let lexical = ast.lexical.get(symbol).into_iter().flatten().map(|b| b.declaration);
    let function = ast.blocks.iter().filter_map(|b| b.params_and_locals.get(symbol)).flatten().copied();
    lexical.chain(function).collect::<BTreeSet<_>>().into_iter().map(|index| {
        let token = &ast.tokens[index];
        (token.line, token.col, ast.lines[token.line - 1].to_owned())
    }).collect()
}

impl<'a> PreparedSiteAst<'a> {
    pub fn new(src: &'a str, lang: Lang) -> Self {
        prepare_site_ast(src, lang)
    }

    pub fn imports_from(&self, root: &Path, file: &str, lang: Lang, symbol: &str, anchor: &str) -> bool {
        matches!(module_binding(self, root, file, lang, symbol, anchor), ModuleBinding::Imported)
    }

    // Only a uniquely identified outer declaration can supply a direct named import.
    fn lexical_anchor(&self, symbol: &str, line: usize, col: Option<usize>) -> Result<Option<usize>, ()> {
        let mut declarations = self.tokens.iter().enumerate().filter_map(|(decl_idx, tok)| {
            if tok.line != line || !col.is_none_or(|c| tok.col == c) {
                return None;
            }
            if !matches!(&tok.kind, TokKind::Ident(s) if s == symbol) {
                return None;
            }
            let kw_decl = decl_idx >= 1
                && matches!(
                    &self.tokens[decl_idx - 1].kind,
                    TokKind::Ident(k) if matches!(k.as_str(), "let" | "const" | "var" | "function" | "class")
                )
                && tsjs_decl_position(&self.tokens, decl_idx - 1);
            let catch_decl = is_tsjs_catch_decl(&self.tokens, decl_idx).is_some();
            (kw_decl || catch_decl).then_some(decl_idx)
        });
        let decl_idx = declarations.next().ok_or(())?;
        if declarations.next().is_some() { return Err(()); }
        Ok(self.lexical.get(symbol).and_then(|locals| locals.iter()
            .find(|b| b.declaration == decl_idx).map(|b| b.declaration)))
    }
}

fn collect_swift_enum_cases(
    tokens: &[Token],
    body_open: usize,
    body_close: usize,
    declarations: &mut BTreeSet<usize>,
) {
    let mut index = body_open + 1;
    while index < body_close {
        match &tokens[index].kind {
            TokKind::Punct('{') => {
                // A case pattern in a method or nested type is outside this enum body.
                index = find_matching_delim(tokens, index, '{', '}') + 1;
            }
            TokKind::Ident(keyword) if keyword == "case" => {
                index += 1;
                while index < body_close && matches!(tokens[index].kind, TokKind::Ident(_)) {
                    declarations.insert(index);
                    index += 1;
                    if index < body_close && tokens[index].kind == TokKind::Punct('(') {
                        index = find_matching_delim(tokens, index, '(', ')') + 1;
                    }
                    if index < body_close && tokens[index].kind == TokKind::Punct('=') {
                        index += 1;
                        if index < body_close && matches!(tokens[index].kind, TokKind::Punct('+' | '-')) {
                            index += 1;
                        }
                        // The lexer represents Swift string and numeric literals as Number.
                        if index < body_close && tokens[index].kind == TokKind::Number {
                            index += 1;
                        }
                    }
                    if index >= body_close || tokens[index].kind != TokKind::Punct(',') {
                        break;
                    }
                    index += 1;
                }
            }
            _ => index += 1,
        }
    }
}

fn prepare_site_ast(src: &str, lang: Lang) -> PreparedSiteAst<'_> {
    let tokens = tokenize(lang.lexer_lang(), src);
    let lines: Vec<_> = src.lines().collect();
    let named_imports = tokens.iter().enumerate()
        .filter(|(_, t)| matches!(lang, Lang::Ts | Lang::Js) && matches!(&t.kind, TokKind::Ident(s) if s == "import"))
        .filter_map(|(i, _)| named_import(&tokens, i, &lines))
        .collect();
    let mut blocks: Vec<ItemBlock> = Vec::new();
    let mut macro_ranges = Vec::new();
    let mut defined_or_aliased_macros = BTreeSet::new();
    let mut swift_enum_cases = BTreeSet::new();

    if lang == Lang::Rust {
        for idx in 0..tokens.len() {
            if matches!(&tokens[idx].kind, TokKind::Ident(s) if s == "macro_rules")
                && tokens.get(idx + 1).map(|t| &t.kind) == Some(&TokKind::Punct('!'))
            {
                if let Some(TokKind::Ident(defined)) = tokens.get(idx + 2).map(|t| &t.kind) {
                    defined_or_aliased_macros.insert(defined.clone());
                }
            } else if matches!(&tokens[idx].kind, TokKind::Ident(s) if s == "as")
                && idx >= 1
                && matches!(tokens[idx - 1].kind, TokKind::Ident(_))
            {
                if let Some(TokKind::Ident(alias)) = tokens.get(idx + 1).map(|t| &t.kind) {
                    defined_or_aliased_macros.insert(alias.clone());
                }
            }
        }
    }

    let mut i = 0usize;
    let mut pending_cfg_non_test = false;
    while i < tokens.len() {
        if lang == Lang::Rust
            && tokens[i].kind == TokKind::Punct('#')
            && tokens.get(i + 1).map(|t| &t.kind) == Some(&TokKind::Punct('['))
        {
            let close = find_matching_delim(&tokens, i + 1, '[', ']');
            let attr_idents: Vec<&str> = tokens[i + 2..close]
                .iter()
                .filter_map(|t| match &t.kind {
                    TokKind::Ident(s) => Some(s.as_str()),
                    _ => None,
                })
                .collect();
            if attr_idents.first().copied() == Some("cfg") && !attr_idents.contains(&"test") {
                pending_cfg_non_test = true;
            }
            i = close + 1;
            continue;
        }

        if lang == Lang::Rust {
            if let TokKind::Ident(mac_name) = &tokens[i].kind {
                if tokens.get(i + 1).map(|t| &t.kind) == Some(&TokKind::Punct('!')) {
                    if let Some(delim_tok) = tokens.get(i + 2) {
                        let pair = match delim_tok.kind {
                            TokKind::Punct('(') => Some(('(', ')')),
                            TokKind::Punct('{') => Some(('{', '}')),
                            TokKind::Punct('[') => Some(('[', ']')),
                            _ => None,
                        };
                        if let Some((op_c, cl_c)) = pair {
                            let close = find_matching_delim(&tokens, i + 2, op_c, cl_c);
                            macro_ranges.push((i + 2, close, mac_name.clone()));
                        }
                    }
                }
            }
        }

        if let TokKind::Ident(kw) = &tokens[i].kind {
            let is_fn_kw = matches!(
                (lang, kw.as_str()),
                (Lang::Rust, "fn")
                    | (Lang::Ts | Lang::Js, "function")
                    | (Lang::Python, "def")
                    | (Lang::Swift, "func")
            );
            if is_fn_kw {
                if let Some(TokKind::Ident(fn_name)) = tokens.get(i + 1).map(|t| &t.kind) {
                    let s_line = tokens[i].line;
                    let mut params_and_locals = BTreeMap::<String, Vec<usize>>::new();
                    let mut p_idx = i + 2;
                    if let Some(params) = parameters(signature_window(&tokens, i + 1)) {
                        p_idx += params.end + 1;
                        for k in i + 2 + params.start..i + 2 + params.end {
                            if let TokKind::Ident(id) = &tokens[k].kind {
                                let prev = tokens.get(k.saturating_sub(1)).map(|t| &t.kind);
                                let is_type_annot = matches!(prev, Some(TokKind::Punct(':')) | Some(TokKind::Arrow));
                                if !is_type_annot && id != "self" && id != "mut" && id != "ref" {
                                    params_and_locals.entry(id.clone()).or_default().push(k);
                                }
                            }
                        }
                    }

                    let mut e_line = 0;
                    let mut body_range = None;
                    if lang == Lang::Python {
                        e_line = s_line;
                        let base_indent = tokens[i].indent;
                        let body_start = tokens
                            .iter()
                            .enumerate()
                            .skip(p_idx)
                            .find(|(_, tok)| tok.kind == TokKind::Punct(':'))
                            .map(|(idx, _)| idx + 1)
                            .unwrap_or(p_idx);
                        let mut body_end = tokens.len();
                        for (t_i, tok) in tokens.iter().enumerate().skip(p_idx) {
                            if tok.line > s_line && !matches!(tok.kind, TokKind::Newline) && tok.indent <= base_indent {
                                body_end = t_i;
                                break;
                            }
                            e_line = e_line.max(tok.line);
                        }
                        if body_start < body_end {
                            body_range = Some((body_start, body_end));
                        }
                    } else if let Some((b_idx, close_b)) = function_span(&tokens, i + 1, lang) {
                        e_line = tokens[close_b].line;
                        if b_idx < close_b && tokens[b_idx].kind == TokKind::Punct('{') {
                            body_range = Some((b_idx + 1, close_b));
                        }
                        for k in b_idx + 1..close_b {
                            if let TokKind::Ident(lk) = &tokens[k].kind {
                                if lk == "var" || (!matches!(lang, Lang::Ts | Lang::Js)
                                    && matches!(lk.as_str(), "let" | "const")) {
                                    let next_idx = if tokens
                                        .get(k + 1)
                                        .and_then(|t| match &t.kind {
                                            TokKind::Ident(s) if s == "mut" => Some(()),
                                            _ => None,
                                        })
                                        .is_some()
                                    {
                                        k + 2
                                    } else {
                                        k + 1
                                    };
                                    if let Some(TokKind::Ident(var_name)) = tokens.get(next_idx).map(|t| &t.kind) {
                                        params_and_locals.entry(var_name.clone()).or_default().push(next_idx);
                                    }
                                }
                            }
                        }
                    }

                    blocks.push(ItemBlock {
                        kind: "fn",
                        name: fn_name.clone(),
                        name_tok_idx: i + 1,
                        start_line: s_line,
                        end_line: e_line,
                        body_range,
                        cfg_conditional_non_test: pending_cfg_non_test,
                        params_and_locals,
                    });
                    pending_cfg_non_test = false;
                }
            } else if matches!(
                kw.as_str(),
                "struct" | "enum" | "trait" | "class" | "interface" | "type" | "const" | "static" | "mod"
            ) {
                if let Some(TokKind::Ident(item_name)) = tokens.get(i + 1).map(|t| &t.kind) {
                    let s_line = tokens[i].line;
                    let mut e_line = s_line;
                    for b_idx in (i + 2)..tokens.len().min(i + 20) {
                        if tokens[b_idx].kind == TokKind::Punct('{') {
                            let close_b = find_matching_delim(&tokens, b_idx, '{', '}');
                            e_line = tokens[close_b].line;
                            if lang == Lang::Swift && kw == "enum" {
                                collect_swift_enum_cases(&tokens, b_idx, close_b, &mut swift_enum_cases);
                            }
                            break;
                        } else if tokens[b_idx].kind == TokKind::Punct(';') {
                            e_line = tokens[b_idx].line;
                            break;
                        }
                    }
                    blocks.push(ItemBlock {
                        kind: "type",
                        name: item_name.clone(),
                        name_tok_idx: i + 1,
                        start_line: s_line,
                        end_line: e_line,
                        body_range: None,
                        cfg_conditional_non_test: pending_cfg_non_test,
                        params_and_locals: BTreeMap::new(),
                    });
                    pending_cfg_non_test = false;
                }
            }
        }
        i += 1;
    }
    let lexical = if matches!(lang, Lang::Ts | Lang::Js) { lexical_bindings(&tokens) } else { BTreeMap::new() };
    PreparedSiteAst {
        tokens,
        lexical,
        named_imports,
        lines,
        blocks,
        macro_ranges,
        defined_or_aliased_macros,
        swift_enum_cases,
    }
}

pub fn verify_prepared_site_ast(
    repo_root: &Path,
    rel_path: &str,
    prepared: &PreparedSiteAst<'_>,
    lang: Lang,
    query_kind: QueryKind,
    op: AtomicOp,
    target_symbol: &str,
    line: usize,
    col: usize,
    anchor_file: Option<&str>,
    anchor_line: Option<usize>,
    anchor_col: Option<usize>,
    imported_anchor: Option<&PreparedSiteAst<'_>>,
) -> SiteAnalysis {
    let tokens = &prepared.tokens;
    let blocks = &prepared.blocks;
    let raw_line = prepared.lines.get(line.saturating_sub(1)).copied().unwrap_or("");
    let mut unrelated_macros = Vec::new();
    let mut enclosing_macros: Vec<&str> = Vec::new();
    let mut enclosing_macro_spans: Vec<(usize, usize, &str)> = Vec::new();
    for (start, end, name) in &prepared.macro_ranges {
        if (tokens[*start].line, tokens[*start].col) < (line, col)
            && (line, col) < (tokens[*end].line, tokens[*end].col) {
            enclosing_macros.push(name.as_str());
            enclosing_macro_spans.push((*start, *end, name.as_str()));
        } else {
            unrelated_macros.push(tokens[*start].line);
        }
    }

    let mut hit_tok_idx: Option<usize> = None;
    let mut best_dist = usize::MAX;
    for (idx, tok) in tokens.iter().enumerate() {
        if tok.line != line {
            continue;
        }
        if let TokKind::Ident(ref name) = tok.kind {
            if name == target_symbol {
                let dist = tok.col.abs_diff(col);
                if dist <= 6 && dist < best_dist {
                    best_dist = dist;
                    hit_tok_idx = Some(idx);
                }
            }
        }
    }

    let Some(t_idx) = hit_tok_idx else {
        if lang == Lang::Rust
            && !enclosing_macro_spans.is_empty()
            && enclosing_macros.iter().all(|m| {
                RUST_TRANSPARENT_EXPR_MACROS.contains(m)
                    && !prepared.defined_or_aliased_macros.contains(*m)
            })
            && enclosing_macro_spans
                .last()
                .is_some_and(|(_, _, inner)| RUST_FORMAT_CAPTURE_MACROS.contains(inner))
            && is_rust_rfc2795_brace_capture(raw_line, col, target_symbol)
        {
            let &(m_start, m_end, inner_mac) = enclosing_macro_spans.last().unwrap();
            let has_named_override = (m_start..=m_end.min(tokens.len().saturating_sub(1))).any(|k| {
                matches!(&tokens[k].kind, TokKind::Ident(s) if s == target_symbol)
                    && tokens.get(k + 1).map(|t| &t.kind) == Some(&TokKind::Punct('='))
            });
            if has_named_override {
                return SiteAnalysis {
                    fact_state: "blocking_gap",
                    entity_kind: "macro_interior_site".to_string(),
                    end_line: line,
                    end_col: col + target_symbol.chars().count(),
                    caller_symbol: None,
                    linked_symbol: Some(inner_mac.to_string()),
                    resolved_dep_files: Vec::new(),
                    gap_code: Some("RUST_SITE_INSIDE_UNEXPANDED_MACRO".to_string()),
                    unrelated_macro_lines: unrelated_macros,
                };
            }
            let enclosing_fn = blocks
                .iter()
                .filter(|b| b.kind == "fn" && line >= b.start_line && line <= b.end_line)
                .min_by_key(|b| b.end_line.saturating_sub(b.start_line));
            let cross_fn_shadow = if anchor_file == Some(rel_path) {
                if let Some(al) = anchor_line {
                    let anchor_fn = blocks
                        .iter()
                        .filter(|b| b.kind == "fn" && al >= b.start_line && al <= b.end_line)
                        .min_by_key(|b| b.end_line.saturating_sub(b.start_line));
                    anchor_fn.is_some()
                        && anchor_fn.map(|f| (f.start_line, f.end_line))
                            != enclosing_fn.map(|f| (f.start_line, f.end_line))
                } else {
                    enclosing_fn.is_some_and(|f| {
                        f.name != target_symbol && f.params_and_locals.contains_key(target_symbol)
                    })
                }
            } else {
                enclosing_fn.is_some_and(|f| {
                    f.name != target_symbol && f.params_and_locals.contains_key(target_symbol)
                })
            };
            if cross_fn_shadow {
                return SiteAnalysis {
                    fact_state: "verified_non_match",
                    entity_kind: "local_shadow".to_string(),
                    end_line: line,
                    end_col: col + target_symbol.chars().count(),
                    caller_symbol: enclosing_fn.map(|f| f.name.clone()),
                    linked_symbol: None,
                    resolved_dep_files: Vec::new(),
                    gap_code: None,
                    unrelated_macro_lines: unrelated_macros,
                };
            }
            let (f_state, e_kind) = match query_kind {
                QueryKind::ValueFlowSink => ("verified_match", "flow_sink_read"),
                QueryKind::Symbols => ("verified_match", "reference"),
                QueryKind::ValueFlowOrigin => ("verified_non_match", "read_only_not_origin"),
                QueryKind::Calls => ("verified_non_match", "non_call_reference"),
            };
            return SiteAnalysis {
                fact_state: f_state,
                entity_kind: e_kind.to_string(),
                end_line: line,
                end_col: col + target_symbol.chars().count(),
                caller_symbol: enclosing_fn.map(|f| f.name.clone()),
                linked_symbol: None,
                resolved_dep_files: Vec::new(),
                gap_code: None,
                unrelated_macro_lines: unrelated_macros,
            };
        }
        return SiteAnalysis {
            fact_state: "verified_non_match",
            entity_kind: "comment_or_string_literal".to_string(),
            end_line: line,
            end_col: col + target_symbol.chars().count(),
            caller_symbol: None,
            linked_symbol: None,
            resolved_dep_files: Vec::new(),
            gap_code: None,
            unrelated_macro_lines: unrelated_macros,
        };
    };

    let followed_by_eq = tokens.get(t_idx + 1).map(|t| &t.kind) == Some(&TokKind::Punct('='));
    let opaque_macro = enclosing_macros.iter().copied().find(|mac| {
        !RUST_TRANSPARENT_EXPR_MACROS.contains(mac)
            || prepared.defined_or_aliased_macros.contains(*mac)
            || (*mac == "json" && target_symbol == "null")
            || followed_by_eq
    });

    if let Some(mac) = opaque_macro {
        return SiteAnalysis {
            fact_state: "blocking_gap",
            entity_kind: match tokens.get(t_idx + 1).map(|t| &t.kind) {
                Some(TokKind::Punct('(')) => "macro_call_context",
                _ => "macro_interior_site",
            }.to_string(),
            end_line: line,
            end_col: tokens[t_idx].col + target_symbol.chars().count(),
            caller_symbol: None,
            linked_symbol: Some(mac.to_string()),
            resolved_dep_files: Vec::new(),
            gap_code: Some("RUST_SITE_INSIDE_UNEXPANDED_MACRO".to_string()),
            unrelated_macro_lines: unrelated_macros,
        };
    }

    let enclosing_fn = blocks
        .iter()
        .filter(|b| b.kind == "fn" && line >= b.start_line && line <= b.end_line)
        .min_by_key(|b| b.end_line.saturating_sub(b.start_line));

    let enclosing_cfg_item = blocks
        .iter()
        .find(|b| b.cfg_conditional_non_test && line >= b.start_line && line <= b.end_line && b.name == target_symbol);

    if enclosing_cfg_item.is_some() {
        return SiteAnalysis {
            fact_state: "blocking_gap",
            entity_kind: "cfg_conditional_item".to_string(),
            end_line: line,
            end_col: tokens[t_idx].col + target_symbol.chars().count(),
            caller_symbol: enclosing_fn.map(|f| f.name.clone()),
            linked_symbol: None,
            resolved_dep_files: Vec::new(),
            gap_code: Some("RUST_SITE_CFG_CONDITIONAL".to_string()),
            unrelated_macro_lines: unrelated_macros,
        };
    }

    let prev1 = if t_idx >= 1 { Some(&tokens[t_idx - 1].kind) } else { None };
    let prev2 = if t_idx >= 2 { Some(&tokens[t_idx - 2].kind) } else { None };
    let next1 = tokens.get(t_idx + 1).map(|t| &t.kind);
    let next2 = tokens.get(t_idx + 2).map(|t| &t.kind);

    let trimmed_line = raw_line.trim_start();
    let named = prepared.named_imports.iter().find(|import| (import.start..=import.end).contains(&t_idx));
    let is_import_or_reexport_stmt = named.is_some()
        || (trimmed_line.starts_with("import ")
            && !prepared.named_imports.iter().any(|import| tokens[import.start].line == line))
        || (trimmed_line.starts_with("export ") && trimmed_line.contains(" from "))
        || trimmed_line.starts_with("use ")
        || trimmed_line.starts_with("pub use ")
        || trimmed_line.starts_with("pub(crate) use ")
        || (trimmed_line.starts_with("from ") && trimmed_line.contains(" import "))
        || trimmed_line.starts_with("#include")
        || (lang == Lang::Rust && (trimmed_line.starts_with("mod ") || trimmed_line.starts_with("pub mod ")) && trimmed_line.ends_with(';'));

    if is_import_or_reexport_stmt {
        let mut dep_files = Vec::new();
        if let Some(import) = named {
            dep_files = resolve_module_candidates(repo_root, rel_path, lang, &import.spec);
        } else if let Some(spec) = extract_quoted_specifier(raw_line) {
            dep_files = resolve_module_candidates(repo_root, rel_path, lang, &spec);
        } else if lang == Lang::Rust {
            if let Some(after_use) = trimmed_line.split("use ").nth(1) {
                dep_files = resolve_module_candidates(repo_root, rel_path, lang, after_use.trim_end_matches(';'));
            } else if let Some(after_mod) = trimmed_line.split("mod ").nth(1) {
                dep_files = resolve_module_candidates(repo_root, rel_path, lang, after_mod.trim_end_matches(';'));
            }
        } else if lang == Lang::Python && trimmed_line.starts_with("from ") {
            let mod_part = trimmed_line.trim_start_matches("from ").split_whitespace().next().unwrap_or("");
            dep_files = resolve_module_candidates(repo_root, rel_path, lang, mod_part);
        }

        let is_reexport = trimmed_line.starts_with("export ") || trimmed_line.starts_with("pub use ") || trimmed_line.starts_with("pub mod ");
        let _ = op;
        return SiteAnalysis {
            fact_state: if matches!(query_kind, QueryKind::Calls)
                || (matches!(lang, Lang::Ts | Lang::Js)
                    && matches!(query_kind, QueryKind::ValueFlowOrigin | QueryKind::ValueFlowSink)) {
                "verified_non_match"
            } else {
                "verified_match"
            },
            entity_kind: if is_reexport {
                "reexport_binding".to_string()
            } else {
                "import_reference".to_string()
            },
            end_line: line,
            end_col: tokens[t_idx].col + target_symbol.chars().count(),
            caller_symbol: None,
            linked_symbol: Some(target_symbol.to_string()),
            resolved_dep_files: dep_files,
            gap_code: None,
            unrelated_macro_lines: unrelated_macros,
        };
    }

    let anchored_lexical_function = matches!(lang, Lang::Ts | Lang::Js)
        && anchor_file == Some(rel_path)
        && tokens.windows(2).any(|pair| {
            anchor_line == Some(pair[1].line)
                && pair[0].kind == TokKind::Ident("function".to_string())
                && pair[1].kind == TokKind::Ident(target_symbol.to_string())
        });
    let is_member_site = matches!(prev1, Some(TokKind::Punct('.')));
    let is_property_key = matches!(next1, Some(TokKind::Punct(':')))
        && matches!(prev1, Some(TokKind::Punct('{')) | Some(TokKind::Punct(',')));
    let binding_result = |rules: &[BindingRule], independent: bool, unrelated_macro_lines| {
        let rule = rules.iter().find(|r| r.fact == independent).unwrap();
        SiteAnalysis {
            fact_state: rule.op,
            entity_kind: rule.state.to_string(),
            end_line: line,
            end_col: tokens[t_idx].col + target_symbol.chars().count(),
            caller_symbol: enclosing_fn.map(|f| f.name.clone()),
            linked_symbol: None,
            resolved_dep_files: Vec::new(),
            gap_code: rule.escalation.map(str::to_string),
            unrelated_macro_lines,
        }
    };
    if matches!(lang, Lang::Ts | Lang::Js) && anchor_file.is_some() && (is_member_site || is_property_key) {
        let independent = (anchored_lexical_function
            && independent_object_property(tokens, t_idx, target_symbol))
            || non_escaping_block_local_independent_of_member(
                prepared,
                rel_path,
                query_kind,
                t_idx,
                is_member_site,
                is_property_key,
                target_symbol,
                anchor_file,
                anchor_line,
                anchor_col,
            );
        return binding_result(MEMBER_BINDING_RULES, independent, unrelated_macros);
    }

    let is_catch_param_decl = matches!(lang, Lang::Ts | Lang::Js)
        && is_tsjs_catch_decl(tokens, t_idx).is_some();
    let prev_is_decl_kw = matches!(
        prev1,
        Some(TokKind::Ident(k))
            if (!matches!(lang, Lang::Ts | Lang::Js) || tsjs_decl_position(tokens, t_idx - 1)) && matches!(
                k.as_str(),
                "fn" | "struct" | "enum" | "trait" | "type" | "const" | "static" | "mod"
                    | "function" | "class" | "interface" | "let" | "var" | "def" | "func"
                    | "namespace" | "protocol" | "typealias"
            )
    ) || (matches!(prev1, Some(TokKind::Ident(k)) if k == "mut")
        && matches!(prev2, Some(TokKind::Ident(k)) if k == "let"));

    // A method can have nested parameter expressions. A newline after ')' can
    // instead terminate an ordinary call before an independent statement block.
    let method_head = matches!(lang, Lang::Js | Lang::Ts)
        && matches!(next1, Some(TokKind::Punct('(')))
        && {
            let close = find_matching_delim(tokens, t_idx + 1, '(', ')');
            // A comma can also be an expression separator. Require an enclosing
            // object literal before treating a newline as part of a method.
            let start = t_idx - usize::from(matches!(prev1, Some(TokKind::Ident(k))
                if matches!(k.as_str(), "async" | "get" | "set")));
            let member_position = (|| {
                if !matches!(tokens[..start].last().map(|t| &t.kind), Some(TokKind::Punct('{' | ','))) {
                    return false;
                }
                let mut depth = 0;
                for i in (0..start).rev() {
                    match tokens[i].kind {
                        TokKind::Punct('}') => depth += 1,
                        TokKind::Punct('{') if depth > 0 => depth -= 1,
                        TokKind::Punct('{') => {
                            let before = tokens[..i].last().map(|t| &t.kind);
                            // A colon may introduce a labelled statement block.
                            return matches!(before, Some(TokKind::Punct('=' | '(' | '[')))
                                || matches!(before, Some(TokKind::Ident(k))
                                    if k == "return" && tokens[i-1].line == tokens[i].line);
                        }
                        _ => {}
                    }
                }
                false
            })();
            let after = tokens.get(close + 1).map(|t| &t.kind);
            let typed = matches!(lang, Lang::Ts) && member_position
                && matches!(after, Some(TokKind::Punct(':')))
                && matches!(tokens.get(close + 2).map(|t| &t.kind), Some(TokKind::Ident(_)));
            let mut body_idx = close + if typed { 3 } else { 1 };
            if typed && tokens.get(body_idx).is_some_and(|t| t.kind == TokKind::Punct('<')) {
                body_idx = find_matching_delim(tokens, body_idx, '<', '>') + 1;
            }
            tokens.get(body_idx).is_some_and(|body|
                body.kind == TokKind::Punct('{') && (member_position || body.line == tokens[close].line))
        };
    let is_swift_enum_case = prepared.swift_enum_cases.contains(&t_idx);
    let is_top_or_type_decl = method_head || is_swift_enum_case || (prev_is_decl_kw
        && (enclosing_fn.is_none()
            || enclosing_fn.map(|f| f.start_line == line && f.name == target_symbol).unwrap_or(false)))
        || (lang == Lang::Python && tokens[t_idx].indent == 0 && matches!(next1, Some(TokKind::Punct('='))))
        || (lang == Lang::Cpp
            && enclosing_fn
                .map(|f| f.start_line == line && f.name == target_symbol)
                .unwrap_or(enclosing_fn.is_none())
            && matches!(prev1, Some(TokKind::Ident(_)))
            && matches!(next1, Some(TokKind::Punct('('))));

    let block_shadow = if let Some(locals) = prepared.lexical.get(target_symbol) {
        let site = locals.iter().filter(|b| b.scope.contains(&t_idx)).max_by_key(|b| b.scope.start);
        let anchor = if let Some(line) = anchor_line.filter(|_| anchor_file == Some(rel_path)) {
            match prepared.lexical_anchor(target_symbol, line, anchor_col) {
                Ok(binding) => binding,
                Err(()) => return binding_result(LOCAL_BINDING_RULES, false, unrelated_macros),
            }
        } else { None };
        (anchor_file.is_some() || enclosing_fn.is_some())
            && site.map(|b| b.declaration) != anchor
    } else { false };
    let function_shadow = enclosing_fn.is_some_and(|fn_blk| {
        let anchor_is_inside_same_fn = anchor_file == Some(rel_path)
            && anchor_line.map(|al| al >= fn_blk.start_line && al <= fn_blk.end_line).unwrap_or(false);
        fn_blk.name != target_symbol
            && fn_blk.params_and_locals.contains_key(target_symbol)
            && !anchor_is_inside_same_fn
    });
    let is_call_expr = !is_top_or_type_decl
        && (matches!(next1, Some(TokKind::Punct('(')))
            || (matches!(next1, Some(TokKind::DoubleColon)) && matches!(next2, Some(TokKind::Punct('<')))));

    let is_plain_assignment = matches!(next1, Some(TokKind::Punct('=')));
    let is_write_site = prev_is_decl_kw
        || is_catch_param_decl
        || is_plain_assignment
        || matches!(next1, Some(TokKind::AugAssign))
        || enclosing_fn
            .map(|f| f.start_line == line && f.params_and_locals.contains_key(target_symbol))
            .unwrap_or(false);
    // Compound assignment consumes the old value. A plain assignment target does not.
    let is_pure_decl = (prev_is_decl_kw || is_catch_param_decl || is_swift_enum_case || method_head) && !is_call_expr;
    let is_read_site = !is_pure_decl && !is_plain_assignment;

    let is_value_flow_site = match query_kind {
        QueryKind::ValueFlowOrigin => is_write_site,
        QueryKind::ValueFlowSink => is_read_site,
        _ => false,
    };
    if (block_shadow || function_shadow) && !is_member_site && !matches!(prev1, Some(TokKind::DoubleColon)) {
        if is_value_flow_site && anchor_file.zip(anchor_line).is_none() {
            return binding_result(VALUE_FLOW_LOCAL_BINDING_RULES, false, unrelated_macros);
        }
        return binding_result(LOCAL_BINDING_RULES, true, unrelated_macros);
    }

    if let Some(anchor) = anchor_file.filter(|a| *a != rel_path && anchor_line.is_some()) {
        let relevant = match query_kind {
            QueryKind::Calls => is_call_expr,
            _ => is_value_flow_site,
        };
        if relevant && matches!(lang, Lang::Ts | Lang::Js) {
            let binding = module_binding(prepared, repo_root, rel_path, lang, target_symbol, anchor);
            if !matches!(binding, ModuleBinding::Imported) {
                return binding_result(MODULE_BINDING_RULES, matches!(binding, ModuleBinding::Local), unrelated_macros);
            }
            match imported_anchor.zip(anchor_line).map(|(src, line)| src.lexical_anchor(target_symbol, line, anchor_col)) {
                Some(Ok(None)) => {}
                Some(Ok(Some(_))) => return binding_result(LOCAL_BINDING_RULES, true, unrelated_macros),
                _ => return binding_result(LOCAL_BINDING_RULES, false, unrelated_macros),
            }
        }
    }

    let decl_end_line = blocks
        .iter()
        .find(|b| b.start_line == line && b.name == target_symbol)
        .map(|b| b.end_line)
        .unwrap_or_else(|| {
            if is_top_or_type_decl && (method_head || lang == Lang::Cpp) {
                return function_span(tokens, t_idx, lang).map_or(0, |(_, close)| tokens[close].line);
            }
            line
        });

    match query_kind {
        QueryKind::Symbols => SiteAnalysis {
            fact_state: "verified_match",
            entity_kind: if is_top_or_type_decl {
                "declaration".to_string()
            } else if is_call_expr {
                "call_reference".to_string()
            } else {
                "reference".to_string()
            },
            end_line: if is_top_or_type_decl { decl_end_line } else { line },
            end_col: tokens[t_idx].col + target_symbol.chars().count(),
            caller_symbol: enclosing_fn.map(|f| f.name.clone()),
            linked_symbol: None,
            resolved_dep_files: Vec::new(),
            gap_code: None,
            unrelated_macro_lines: unrelated_macros,
        },
        QueryKind::Calls => {
            if is_call_expr {
                let caller = enclosing_fn
                    .map(|f| f.name.clone())
                    .unwrap_or_else(|| "<module_top_level>".to_string());
                SiteAnalysis {
                    fact_state: "verified_match",
                    entity_kind: "call_edge".to_string(),
                    end_line: line,
                    end_col: tokens[t_idx].col + target_symbol.chars().count(),
                    caller_symbol: Some(caller.clone()),
                    linked_symbol: if caller != "<module_top_level>" && caller != target_symbol {
                        Some(caller)
                    } else {
                        None
                    },
                    resolved_dep_files: Vec::new(),
                    gap_code: None,
                    unrelated_macro_lines: unrelated_macros,
                }
            } else {
                SiteAnalysis {
                    fact_state: "verified_non_match",
                    entity_kind: if is_top_or_type_decl {
                        "callee_declaration_anchor".to_string()
                    } else {
                        "non_call_reference".to_string()
                    },
                    end_line: decl_end_line,
                    end_col: tokens[t_idx].col + target_symbol.chars().count(),
                    caller_symbol: enclosing_fn.map(|f| f.name.clone()),
                    linked_symbol: None,
                    resolved_dep_files: Vec::new(),
                    gap_code: None,
                    unrelated_macro_lines: unrelated_macros,
                }
            }
        }
        QueryKind::ValueFlowOrigin => SiteAnalysis {
            fact_state: if is_write_site { "verified_match" } else { "verified_non_match" },
            entity_kind: if is_write_site {
                "flow_origin_write".to_string()
            } else {
                "read_only_not_origin".to_string()
            },
            end_line: line,
            end_col: tokens[t_idx].col + target_symbol.chars().count(),
            caller_symbol: enclosing_fn.map(|f| f.name.clone()),
            linked_symbol: None,
            resolved_dep_files: Vec::new(),
            gap_code: None,
            unrelated_macro_lines: unrelated_macros,
        },
        QueryKind::ValueFlowSink => SiteAnalysis {
            fact_state: if is_read_site { "verified_match" } else { "verified_non_match" },
            entity_kind: if is_pure_decl {
                "decl_only_not_sink".to_string()
            } else if is_plain_assignment {
                "write_only_not_sink".to_string()
            } else if is_call_expr {
                "flow_sink_call".to_string()
            } else {
                "flow_sink_read".to_string()
            },
            end_line: line,
            end_col: tokens[t_idx].col + target_symbol.chars().count(),
            caller_symbol: enclosing_fn.map(|f| f.name.clone()),
            linked_symbol: None,
            resolved_dep_files: Vec::new(),
            gap_code: None,
            unrelated_macro_lines: unrelated_macros,
        },
    }
}

#[cfg(test)]
mod ast_verify_tests {
    use super::*;

    #[test]
    fn macro_context_respects_token_boundaries_and_transparent_expr_macros() {
        let src = "\
fn run(outcome: i32) -> i32 {
    seed();
    opaque!(seed());
    assert_eq!(seed(), outcome);
    let _v = serde_json::json!({ \"ok\": outcome, \"bad\": null });
    opaque!(vec![seed()]);
    println!(\"{x}\", x = outcome);
    outcome
}
";
        let call_site = |line, col| {
            verify_site_ast(
                std::path::Path::new("."),
                "a.rs",
                src,
                Lang::Rust,
                QueryKind::Calls,
                AtomicOp::VerifyCallAt,
                "seed",
                line,
                col,
                None,
                None,
                None,
                None,
            )
        };
        assert_eq!(call_site(2, 5).fact_state, "verified_match");
        assert_eq!(call_site(3, 13).fact_state, "blocking_gap");
        assert_eq!(call_site(3, 13).entity_kind, "macro_call_context");
        assert_eq!(call_site(4, 16).fact_state, "verified_match");
        assert_eq!(call_site(4, 16).caller_symbol.as_deref(), Some("run"));
        assert_eq!(call_site(6, 18).fact_state, "blocking_gap");
        assert_eq!(call_site(6, 18).linked_symbol.as_deref(), Some("opaque"));

        let json_outcome = verify_site_ast(
            std::path::Path::new("."),
            "a.rs",
            src,
            Lang::Rust,
            QueryKind::ValueFlowSink,
            AtomicOp::VerifyRefAt,
            "outcome",
            5,
            39,
            Some("a.rs"),
            Some(1),
            None,
            None,
        );
        assert_eq!(json_outcome.fact_state, "verified_match");
        assert_eq!(json_outcome.entity_kind, "flow_sink_read");

        let json_null = verify_site_ast(
            std::path::Path::new("."),
            "a.rs",
            src,
            Lang::Rust,
            QueryKind::Symbols,
            AtomicOp::VerifyRefAt,
            "null",
            5,
            55,
            None,
            None,
            None,
            None,
        );
        assert_eq!(json_null.fact_state, "blocking_gap");

        let named_fmt = verify_site_ast(
            std::path::Path::new("."),
            "a.rs",
            src,
            Lang::Rust,
            QueryKind::ValueFlowOrigin,
            AtomicOp::VerifyRefAt,
            "x",
            7,
            21,
            None,
            None,
            None,
            None,
        );
        assert_eq!(named_fmt.fact_state, "blocking_gap");
    }

    #[test]
    fn locally_redefined_macro_stays_fail_closed() {
        let src = "\
macro_rules! json { ($x:ident) => { stringify!($x) }; }
fn demo(outcome: i32) {
    let _ = json!(outcome);
}
";
        let res = verify_site_ast(
            std::path::Path::new("."),
            "a.rs",
            src,
            Lang::Rust,
            QueryKind::ValueFlowSink,
            AtomicOp::VerifyRefAt,
            "outcome",
            3,
            19,
            Some("a.rs"),
            Some(2),
            None,
            None,
        );
        assert_eq!(res.fact_state, "blocking_gap");
        assert_eq!(res.gap_code.as_deref(), Some("RUST_SITE_INSIDE_UNEXPANDED_MACRO"));
    }

    #[test]
    fn tsjs_catch_local_excludes_non_aliasing_members_and_retains_escaping_gaps() {
        let src = "\
function load(cached) {
    if (cached?.error) return { error: cached.error };
    try {
        work();
    } catch (error) {
        console.error(error.message);
        console.warn(error);
    }
    console.error('outside');
}
";
        let check_sink = |line, col| {
            verify_site_ast(
                std::path::Path::new("."),
                "routes.js",
                src,
                Lang::Js,
                QueryKind::ValueFlowSink,
                AtomicOp::VerifyRefAt,
                "error",
                line,
                col,
                Some("routes.js"),
                Some(5),
                None,
                None,
            )
        };
        assert_eq!(check_sink(2, 17).fact_state, "verified_non_match");
        assert_eq!(check_sink(2, 33).fact_state, "verified_non_match");
        assert_eq!(check_sink(2, 47).fact_state, "verified_non_match");
        assert_eq!(check_sink(5, 14).fact_state, "verified_non_match");
        assert_eq!(check_sink(6, 17).fact_state, "verified_non_match");
        assert_eq!(check_sink(6, 23).fact_state, "verified_match");
        assert_eq!(check_sink(7, 22).fact_state, "verified_match");
        assert_eq!(check_sink(9, 13).fact_state, "verified_non_match");

        let escaping = "\
function run() {
    const seed = () => 1;
    const alias = { seed };
    return alias.seed();
}
";
        let esc_res = verify_site_ast(
            std::path::Path::new("."),
            "esc.js",
            escaping,
            Lang::Js,
            QueryKind::Calls,
            AtomicOp::VerifyCallAt,
            "seed",
            4,
            18,
            Some("esc.js"),
            Some(2),
            None,
            None,
        );
        assert_eq!(esc_res.fact_state, "blocking_gap");
        assert_eq!(esc_res.gap_code.as_deref(), Some("TSJS_MEMBER_BINDING_UNRESOLVED"));
    }

    #[test]
    fn snapshot_signature_span() {
        let src = "pub async fn task<T>(\n a: T,\n b: usize,\n c: usize,\n d: usize,\n) -> usize\nwhere\n T: Fn() -> usize,\n{\n a()+b+c+d\n}";
        let ast = prepare_site_ast(src, Lang::Rust);
        assert_eq!(ast.blocks.iter().find(|b| b.name == "task").unwrap().end_line, 11);
    }

    #[test]
    fn extract_callees_rust_modes_and_exclusions() {
        let src = "\
pub async fn entry(x: Option<usize>) -> Result<usize, ()> {
    if check(x) {
        let v = self.method_call(x);
        let w = Helper::assoc_call(v);
        let z = turbo::<i32>(w);
        let _s = format!(\"{}\", z);
        fn inner_decl(a: usize) -> usize { a }
        match Some(z) {
            Ok(n) => return Ok(inner_decl(n)),
            Err(_) => return Err(()),
        }
    }
    None.unwrap_or(0);
    Ok(0)
}
pub fn after_entry() {
    not_included();
}
";
        let sites = extract_callees_in_fn(src, Lang::Rust, "entry", None);
        let names: Vec<&str> = sites.iter().map(|s| s.callee.as_str()).collect();
        assert_eq!(
            names,
            vec!["check", "method_call", "assoc_call", "turbo", "inner_decl", "unwrap_or"]
        );
        for site in &sites {
            assert_eq!(site.caller, "entry");
            assert_eq!(site.end_line, site.line);
            assert_eq!(site.end_col, site.col + site.callee.chars().count());
        }
        assert_eq!(sites[0].line, 2);
        assert_eq!(sites[0].col, 8);
        assert_eq!(sites[0].end_col, 13);
        assert!(!names.contains(&"entry"));
        assert!(!names.contains(&"format"));
        assert!(!names.contains(&"not_included"));
        assert!(!names.contains(&"Helper"));
        assert!(!names.contains(&"Some"));
        assert!(!names.contains(&"Ok"));
        assert!(!names.contains(&"Err"));
        assert!(!names.contains(&"if"));
        assert!(!names.contains(&"match"));
        assert!(!names.contains(&"self"));
    }

    #[test]
    fn extract_callees_anchor_line_and_trait_sig() {
        let src = "\
trait T {
    fn target(&self);
}
fn target() {
    first_call();
}
fn other() {
    fn target() {
        second_call();
    }
    outside();
}
";
        let all = extract_callees_in_fn(src, Lang::Rust, "target", None);
        assert_eq!(all.iter().map(|s| s.callee.as_str()).collect::<Vec<_>>(), vec!["first_call", "second_call"]);

        let first = extract_callees_in_fn(src, Lang::Rust, "target", Some(4));
        assert_eq!(first.iter().map(|s| s.callee.as_str()).collect::<Vec<_>>(), vec!["first_call"]);

        let second = extract_callees_in_fn(src, Lang::Rust, "target", Some(9));
        assert_eq!(second.iter().map(|s| s.callee.as_str()).collect::<Vec<_>>(), vec!["second_call"]);

        let none = extract_callees_in_fn(src, Lang::Rust, "target", Some(2));
        assert!(none.is_empty());
    }

    #[test]
    fn extract_callees_python_indent_scope() {
        let src = "\
def target(a: int) -> int:
    if check(a):
        return self.helper(a)
    return wrap(a)

def neighbor():
    skip_me()
";
        let sites = extract_callees_in_fn(src, Lang::Python, "target", None);
        assert_eq!(sites.iter().map(|s| s.callee.as_str()).collect::<Vec<_>>(), vec!["check", "helper", "wrap"]);
        assert_eq!(sites[0].end_col, sites[0].col + "check".len());
    }

    #[test]
    fn rust_rfc2795_format_brace_capture_verifies_sink_and_rejects_escaped_or_shadowed() {
        let src = "\
fn handle_a(res: Result<i32, String>) {
    if let Err(err) = res {
        eprintln!(\"failed: {err}\");
        let _msg = format!(\"dbg={err:?}, lit={{err}}\");
        let _plain = \"{err}\";
    }
}
fn handle_b(res: Result<i32, String>) {
    if let Err(err) = res {
        eprintln!(\"other: {err}\");
    }
}
";
        let sink_at = |line, col| {
            verify_site_ast(
                std::path::Path::new("."),
                "a.rs",
                src,
                Lang::Rust,
                QueryKind::ValueFlowSink,
                AtomicOp::VerifyRefAt,
                "err",
                line,
                col,
                Some("a.rs"),
                Some(2),
                None,
                None,
            )
        };
        assert_eq!(sink_at(3, 29).fact_state, "verified_match");
        assert_eq!(sink_at(3, 29).entity_kind, "flow_sink_read");
        assert_eq!(sink_at(4, 34).fact_state, "verified_match");
        assert_eq!(sink_at(4, 48).fact_state, "verified_non_match"); // escaped {{err}}
        assert_eq!(sink_at(5, 24).fact_state, "verified_non_match"); // plain string literal
        assert_eq!(sink_at(10, 28).fact_state, "verified_non_match"); // different fn scope
    }
}
