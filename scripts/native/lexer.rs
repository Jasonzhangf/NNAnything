// Pure-Rust lossless lexer and multi-language symbol/import/reference/def-use extractor.
// Zero external crate dependencies; compiles directly with `rustc --edition 2021`.

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum TokKind {
    Ident(String),
    Number,
    Punct(char),
    DoubleColon,
    Arrow,      // => or ->
    EqEq,       // == or === or != or <= or >=
    AugAssign,  // +=, -=, *=, /=
    Newline,
}

#[derive(Clone, Debug)]
pub struct Token {
    pub kind: TokKind,
    pub line: usize,
    pub col: usize,
    pub indent: usize,
}

fn can_precede_regex(prev: Option<&TokKind>, rparen_allows_regex: bool) -> bool {
    match prev {
        None => true,
        Some(TokKind::Arrow) | Some(TokKind::EqEq) | Some(TokKind::AugAssign) | Some(TokKind::Newline) => true,
        Some(TokKind::Punct(')')) => rparen_allows_regex,
        Some(TokKind::Punct(c)) => !matches!(c, ']' | '}'),
        Some(TokKind::Ident(s)) => matches!(
            s.as_str(),
            "return" | "typeof" | "void" | "delete" | "throw" | "case" | "in" | "of" | "await" | "yield" | "else" | "do"
        ),
        Some(TokKind::Number) | Some(TokKind::DoubleColon) => false,
    }
}

pub fn tokenize(lang: &str, src: &str) -> Vec<Token> {
    let mut out: Vec<Token> = Vec::new();
    let chars: Vec<char> = src.chars().collect();
    let n = chars.len();
    let mut i = 0usize;
    let mut line = 1usize;
    let mut col = 1usize;
    let mut line_indent = 0usize;
    let mut at_line_start = true;
    // Stack of brace depths for JS/TS template literal `${...}` interpolations
    let mut tpl_interp_depths: Vec<usize> = Vec::new();
    let mut brace_depth = 0usize;
    let mut paren_allows_regex_stack: Vec<bool> = Vec::new();
    let mut last_rparen_allows_regex = false;

    let is_js_like = lang == "typescript" || lang == "javascript";

    while i < n {
        let c = chars[i];

        if c == '\n' {
            if lang == "python" {
                out.push(Token { kind: TokKind::Newline, line, col, indent: line_indent });
            }
            i += 1;
            line += 1;
            col = 1;
            line_indent = 0;
            at_line_start = true;
            continue;
        }

        if c == ' ' || c == '\t' || c == '\r' {
            if at_line_start && c != '\r' {
                line_indent += if c == '\t' { 4 } else { 1 };
            }
            i += 1;
            col += 1;
            continue;
        }
        at_line_start = false;

        // Line comments
        if (lang == "python" && c == '#') || (lang != "python" && c == '/' && i + 1 < n && chars[i + 1] == '/') {
            while i < n && chars[i] != '\n' {
                i += 1;
                col += 1;
            }
            continue;
        }

        // Block comments /* ... */ (nested for Rust and Dart)
        if lang != "python" && c == '/' && i + 1 < n && chars[i + 1] == '*' {
            let mut depth = 1usize;
            i += 2;
            col += 2;
            while i < n && depth > 0 {
                if chars[i] == '\n' {
                    line += 1;
                    col = 1;
                    i += 1;
                } else if ["rust", "dart"].contains(&lang) && chars[i] == '/' && i + 1 < n && chars[i + 1] == '*' {
                    depth += 1;
                    i += 2;
                    col += 2;
                } else if chars[i] == '*' && i + 1 < n && chars[i + 1] == '/' {
                    depth -= 1;
                    i += 2;
                    col += 2;
                } else {
                    i += 1;
                    col += 1;
                }
            }
            continue;
        }

        // JS/TS Regex literal /pattern/flags
        if is_js_like && c == '/' && can_precede_regex(out.last().map(|t| &t.kind), last_rparen_allows_regex) {
            let mut j = i + 1;
            let mut in_class = false;
            let mut closed = false;
            while j < n && chars[j] != '\n' {
                if chars[j] == '\\' && j + 1 < n && chars[j + 1] != '\n' {
                    j += 2;
                    continue;
                }
                if chars[j] == '[' {
                    in_class = true;
                } else if chars[j] == ']' {
                    in_class = false;
                } else if chars[j] == '/' && !in_class {
                    j += 1;
                    while j < n && chars[j].is_ascii_alphabetic() {
                        j += 1;
                    }
                    closed = true;
                    break;
                }
                j += 1;
            }
            if closed {
                col += j - i;
                i = j;
                out.push(Token { kind: TokKind::Number, line, col, indent: line_indent });
                continue;
            }
        }

        // C++ preprocessor #
        if lang == "cpp" && c == '#' {
            out.push(Token { kind: TokKind::Punct('#'), line, col, indent: line_indent });
            i += 1;
            col += 1;
            continue;
        }

        // Rust raw string r#"..."# or r"..."
        if lang == "rust" && c == 'r' && i + 1 < n && (chars[i + 1] == '"' || chars[i + 1] == '#') {
            let mut j = i + 1;
            let mut hashes = 0usize;
            while j < n && chars[j] == '#' {
                hashes += 1;
                j += 1;
            }
            if j < n && chars[j] == '"' {
                j += 1;
                while j < n {
                    if chars[j] == '"' {
                        let mut k = 0usize;
                        while k < hashes && j + 1 + k < n && chars[j + 1 + k] == '#' {
                            k += 1;
                        }
                        if k == hashes {
                            j += 1 + hashes;
                            break;
                        }
                    }
                    if chars[j] == '\n' {
                        line += 1;
                        col = 1;
                    } else {
                        col += 1;
                    }
                    j += 1;
                }
                i = j;
                out.push(Token { kind: TokKind::Number, line, col, indent: line_indent });
                continue;
            }
        }

        // Python triple-quoted strings """...""" or '''...'''
        if lang == "python" && (c == '"' || c == '\'') && i + 2 < n && chars[i + 1] == c && chars[i + 2] == c {
            let q = c;
            i += 3;
            col += 3;
            while i < n {
                if chars[i] == '\\' && i + 1 < n {
                    if chars[i + 1] == '\n' {
                        i += 2;
                        line += 1;
                        col = 1;
                    } else if chars[i + 1] == '\r' && i + 2 < n && chars[i + 2] == '\n' {
                        i += 3;
                        line += 1;
                        col = 1;
                    } else {
                        i += 2;
                        col += 2;
                    }
                    continue;
                }
                if chars[i] == q && i + 2 < n && chars[i + 1] == q && chars[i + 2] == q {
                    i += 3;
                    col += 3;
                    break;
                }
                if chars[i] == '\n' {
                    line += 1;
                    col = 1;
                } else {
                    col += 1;
                }
                i += 1;
            }
            out.push(Token { kind: TokKind::Number, line, col, indent: line_indent });
            continue;
        }

        // Template literal `...${expr}...` (supports nested ${...} interpolations!)
        if is_js_like && c == '`' {
            i += 1;
            col += 1;
            while i < n {
                if chars[i] == '\\' && i + 1 < n {
                    if chars[i + 1] == '\n' {
                        i += 2;
                        line += 1;
                        col = 1;
                    } else if chars[i + 1] == '\r' && i + 2 < n && chars[i + 2] == '\n' {
                        i += 3;
                        line += 1;
                        col = 1;
                    } else {
                        i += 2;
                        col += 2;
                    }
                    continue;
                }
                if chars[i] == '`' {
                    i += 1;
                    col += 1;
                    break;
                }
                if chars[i] == '$' && i + 1 < n && chars[i + 1] == '{' {
                    tpl_interp_depths.push(brace_depth);
                    brace_depth += 1;
                    out.push(Token { kind: TokKind::Punct('{'), line, col, indent: line_indent });
                    i += 2;
                    col += 2;
                    break;
                }
                if chars[i] == '\n' {
                    line += 1;
                    col = 1;
                } else {
                    col += 1;
                }
                i += 1;
            }
            continue;
        }

        // Closing '}' of a template interpolation resumes scanning the rest of the template literal
        if is_js_like && c == '}' && !tpl_interp_depths.is_empty() && brace_depth == tpl_interp_depths.last().copied().unwrap_or(0) + 1 {
            brace_depth -= 1;
            tpl_interp_depths.pop();
            out.push(Token { kind: TokKind::Punct('}'), line, col, indent: line_indent });
            i += 1;
            col += 1;
            while i < n {
                if chars[i] == '\\' && i + 1 < n {
                    if chars[i + 1] == '\n' {
                        i += 2;
                        line += 1;
                        col = 1;
                    } else if chars[i + 1] == '\r' && i + 2 < n && chars[i + 2] == '\n' {
                        i += 3;
                        line += 1;
                        col = 1;
                    } else {
                        i += 2;
                        col += 2;
                    }
                    continue;
                }
                if chars[i] == '`' {
                    i += 1;
                    col += 1;
                    break;
                }
                if chars[i] == '$' && i + 1 < n && chars[i + 1] == '{' {
                    tpl_interp_depths.push(brace_depth);
                    brace_depth += 1;
                    out.push(Token { kind: TokKind::Punct('{'), line, col, indent: line_indent });
                    i += 2;
                    col += 2;
                    break;
                }
                if chars[i] == '\n' {
                    line += 1;
                    col = 1;
                } else {
                    col += 1;
                }
                i += 1;
            }
            continue;
        }

        // Standard string / char literals (preserve Rust lifetimes 'a)
        if c == '"' || (c == '\'' && (lang != "rust" || (i + 2 < n && chars[i + 2] == '\'') || (i + 1 < n && chars[i + 1] == '\\'))) {
            let q = c;
            i += 1;
            col += 1;
            while i < n {
                if chars[i] == '\\' && i + 1 < n {
                    if chars[i + 1] == '\n' {
                        i += 2;
                        line += 1;
                        col = 1;
                    } else if chars[i + 1] == '\r' && i + 2 < n && chars[i + 2] == '\n' {
                        i += 3;
                        line += 1;
                        col = 1;
                    } else {
                        i += 2;
                        col += 2;
                    }
                    continue;
                }
                if chars[i] == q {
                    i += 1;
                    col += 1;
                    break;
                }
                if chars[i] == '\n' {
                    line += 1;
                    col = 1;
                } else {
                    col += 1;
                }
                i += 1;
            }
            out.push(Token { kind: TokKind::Number, line, col, indent: line_indent });
            continue;
        }

        // Identifiers
        if c.is_ascii_alphabetic() || c == '_' {
            let start = i;
            let start_col = col;
            while i < n && (chars[i].is_ascii_alphanumeric() || chars[i] == '_') {
                i += 1;
                col += 1;
            }
            let ident: String = chars[start..i].iter().collect();
            out.push(Token { kind: TokKind::Ident(ident), line, col: start_col, indent: line_indent });
            continue;
        }

        // Numbers
        if c.is_ascii_digit() {
            while i < n && (chars[i].is_ascii_alphanumeric() || chars[i] == '_' || chars[i] == '.') {
                i += 1;
                col += 1;
            }
            out.push(Token { kind: TokKind::Number, line, col, indent: line_indent });
            continue;
        }

        // Multi-char operators
        if c == ':' && i + 1 < n && chars[i + 1] == ':' {
            out.push(Token { kind: TokKind::DoubleColon, line, col, indent: line_indent });
            i += 2;
            col += 2;
            continue;
        }
        if (c == '=' || c == '-') && i + 1 < n && chars[i + 1] == '>' {
            out.push(Token { kind: TokKind::Arrow, line, col, indent: line_indent });
            i += 2;
            col += 2;
            continue;
        }
        if (c == '=' || c == '!' || c == '<' || c == '>') && i + 1 < n && chars[i + 1] == '=' {
            let step = if i + 2 < n && chars[i + 2] == '=' { 3 } else { 2 };
            out.push(Token { kind: TokKind::EqEq, line, col, indent: line_indent });
            i += step;
            col += step;
            continue;
        }
        if matches!(c, '+' | '-' | '*' | '/') && i + 1 < n && chars[i + 1] == '=' {
            out.push(Token { kind: TokKind::AugAssign, line, col, indent: line_indent });
            i += 2;
            col += 2;
            continue;
        }

        if c == '(' {
            let is_ctrl = matches!(
                out.last().map(|t| &t.kind),
                Some(TokKind::Ident(s)) if matches!(s.as_str(), "if" | "while" | "for" | "with" | "catch")
            );
            paren_allows_regex_stack.push(is_ctrl);
        }
        if c == ')' {
            last_rparen_allows_regex = paren_allows_regex_stack.pop().unwrap_or(false);
        }
        if c == '{' { brace_depth += 1; }
        if c == '}' { brace_depth = brace_depth.saturating_sub(1); }
        out.push(Token { kind: TokKind::Punct(c), line, col, indent: line_indent });
        i += 1;
        col += 1;
    }

    out
}

#[derive(Clone, Debug)]
pub struct ImportBinding {
    pub file: String,
    pub local_name: String,
    pub imported_name: String,
    pub raw_specifier: String,
    pub is_namespace: bool,
}

#[derive(Clone, Debug)]
pub struct RefRec {
    pub name: String,
    pub file: String,
    pub line: usize,
    pub col: usize,
    pub enclosing_symbol: Option<String>,
    pub role: String, // "call", "write", "return", "import", "read"
    pub qualifier: Option<String>,
    pub is_dynamic: bool,
    pub is_local_shadow: bool,
}
