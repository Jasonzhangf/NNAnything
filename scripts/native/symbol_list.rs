//! Deterministic declaration inventory. No inference, scoring or flywheel writes.
use crate::encoder64::Lang;
use crate::lexer::{tokenize, TokKind, Token};
use serde_json::{json, Value};
use std::path::Path;

type Syntax = (
    &'static [Lang],
    &'static [&'static str],
    &'static [&'static str],
);
// @table:protocols object=DeclarationSyntax module=nn-code protocol=top-level-symbols
const SYNTAX: &[Syntax] = &[
    (
        &[Lang::Ts, Lang::Js, Lang::Ets],
        &[
            "function",
            "class",
            "const",
            "let",
            "var",
            "type",
            "interface",
            "enum",
            "namespace",
        ],
        &["export"],
    ),
    (
        &[Lang::Rust],
        &[
            "fn", "struct", "enum", "trait", "type", "const", "static", "mod", "union",
        ],
        &["pub"],
    ),
    (
        &[Lang::Dart],
        &["class", "enum", "mixin", "extension", "typedef", "var"],
        &[],
    ),
    (&[Lang::Python], &["def", "class"], &[]),
    (
        &[Lang::Swift],
        &[
            "func",
            "struct",
            "class",
            "enum",
            "protocol",
            "typealias",
            "let",
            "var",
            "actor",
        ],
        &["public", "open"],
    ),
];

fn ident(token: &Token) -> Option<&str> {
    match &token.kind {
        TokKind::Ident(word) => Some(word),
        _ => None,
    }
}

// The lexer omits strings. Recover literal names only inside a top-level
// __all__ assignment, not from comments or string occurrences elsewhere.
fn python_exports<'a>(tokens: &[Token], src: &'a str) -> std::collections::BTreeSet<&'a str> {
    let assignment = tokens.windows(3).find(|w| {
        w[0].indent == 0
            && ident(&w[0]) == Some("__all__")
            && w[1].kind == TokKind::Punct('=')
            && matches!(w[2].kind, TokKind::Punct('[' | '('))
    });
    assignment
        .into_iter()
        .flat_map(|w| {
            let open = &w[2];
            src.lines()
                .skip(open.line - 1)
                .enumerate()
                .map(move |(i, line)| {
                    let offset = usize::from(i == 0) * open.col;
                    let start = line
                        .char_indices()
                        .nth(offset)
                        .map_or(line.len(), |(at, _)| at);
                    line[start..].split('#').next().unwrap()
                })
                .scan(false, |done, line| {
                    if *done {
                        return None;
                    }
                    *done = line.contains([']', ')']);
                    line.split([']', ')']).next()
                })
        })
        .flat_map(|line| line.split(','))
        .filter_map(|part| {
            let item = part.trim();
            let quote = item.chars().next().filter(|q| matches!(q, '\'' | '"'))?;
            item.strip_prefix(quote)?.strip_suffix(quote)
        })
        .collect()
}

// @table:protocols object=CallableSyntax module=nn-code protocol=callable-bodies
// A nested signature is a method only inside a type, never inside a function.
const CALLABLES: &[(Lang, &[&str], Option<&str>)] = &[
    (Lang::Ets, &["class", "interface"], None),
    (
        Lang::Dart,
        &["class", "enum", "mixin", "extension"],
        Some("function"),
    ),
];

fn callable(
    tokens: &[Token],
    lang: Lang,
    depth: usize,
    container: Option<&str>,
) -> Option<&'static str> {
    let (_, types, top) = CALLABLES.iter().find(|row| row.0 == lang)?;
    let kind = match depth {
        0 => (*top)?,
        1 if types.contains(&container?) => "method",
        _ => return None,
    };
    let name = ident(&tokens[0])?;
    (tokens[1].kind == TokKind::Punct('(')
        && !["if", "for", "while", "switch", "catch"].contains(&name))
    .then_some(())?;
    let mut nesting = 1;
    let end = tokens[2..].iter().position(|t| {
        nesting +=
            i32::from(t.kind == TokKind::Punct('(')) - i32::from(t.kind == TokKind::Punct(')'));
        nesting == 0
    })?;
    let mut tail = tokens[end + 3..]
        .iter()
        .skip_while(|t| matches!(ident(t), Some("async" | "sync")));
    let next = &tail.next()?.kind;
    let body = matches!(next, TokKind::Punct('{') | TokKind::Arrow);
    let typed =
        lang == Lang::Ets && *next == TokKind::Punct(':') && tail.next().and_then(ident).is_some();
    (body || typed).then_some(kind)
}

fn declarations(
    file: &str,
    lang: Lang,
    src: &str,
    remaining: usize,
    (_, keywords, exports): &Syntax,
) -> Vec<Value> {
    let tokens = tokenize(lang.lexer_lang(), src);
    let names = (lang == Lang::Python).then(|| python_exports(&tokens, src));
    let mut depth = 0usize;
    let mut container = None;
    let rows = tokens.windows(2).enumerate().filter_map(|(i, pair)| {
        let head = &pair[0];
        match head.kind {
            TokKind::Punct('{' | '(' | '[') => depth += 1,
            TokKind::Punct('}') if depth == 1 => {
                container = None;
                depth = 0;
            }
            TokKind::Punct('}' | ')' | ']') => depth = depth.saturating_sub(1),
            _ => (),
        }
        let keyword = ident(head).filter(|k| depth == 0 && keywords.contains(k)
            && (lang != Lang::Python || head.indent == 0));
        let (kind, token) = match keyword {
            Some(kind) => {
                container = Some(kind);
                (kind, &pair[1])
            }
            None => (callable(&tokens[i..], lang, depth, container)?, head),
        };
        let name = ident(token).filter(|n| !(kind == "const" && ["fn", "enum"].contains(n))
            && !(kind == "extension" && *n == "on"))?;
        let exported = tokens[..i].iter().rev().map_while(ident)
            .take_while(|word| ["default", "declare", "async", "abstract", "unsafe", "extern", "const", "final"].contains(word) || exports.contains(word))
            .any(|word| exports.contains(&word)) || names.as_ref().is_some_and(|set| set.contains(name));
        Some(json!({"file": file, "line": token.line, "col": token.col, "kind": kind, "name": name, "exported": exported}))
    }).take(remaining).collect();
    rows
}

pub fn scan(
    repo: &Path,
    scopes: &[String],
    language: Option<Lang>,
    limit: usize,
) -> Result<Value, String> {
    use crate::rg_exec::{enumerate_files, verify_confined_rel_path};
    let mut symbols = Vec::new();
    let mut skipped = Vec::new();
    for file in enumerate_files(repo, scopes, language)? {
        let lang = Lang::detect_from_path(&file);
        let path = verify_confined_rel_path(repo, &file)?;
        let Some(syntax) = SYNTAX.iter().find(|(langs, _, _)| langs.contains(&lang)) else {
            skipped.push(file);
            continue;
        };
        match std::fs::read_to_string(path) {
            Ok(src) => symbols.extend(declarations(
                &file,
                lang,
                &src,
                limit + 1 - symbols.len(),
                syntax,
            )),
            Err(e) if e.kind() == std::io::ErrorKind::InvalidData => skipped.push(file),
            Err(e) => return Err(format!("{file}: {e}")),
        }
        if symbols.len() > limit {
            break;
        }
    }
    let truncated = symbols.len() > limit;
    symbols.truncate(limit);
    Ok(json!({
        "schema": "nnanything.nn-code.symbol-list.v1", "mode": "deterministic_scan",
        "symbolCount": symbols.len(), "symbols": symbols, "skippedFiles": skipped, "truncated": truncated
    }))
}
