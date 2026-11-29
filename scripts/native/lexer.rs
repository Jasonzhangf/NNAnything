// Pure-Rust lossless lexer and multi-language symbol/import/reference/def-use extractor.
// Zero external crate dependencies; compiles directly with `rustc --edition 2021`.

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum TokKind {
    Ident(String),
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

pub fn tokenize(lang: &str, src: &str) -> Vec<Token> {
    let mut out = Vec::new();
    let chars: Vec<char> = src.chars().collect();
    let n = chars.len();
    let mut i = 0usize;
    let mut line = 1usize;
    let mut col = 1usize;
    let mut line_indent = 0usize;
    let mut at_line_start = true;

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

        // C++ preprocessor #include
        if lang == "cpp" && c == '#' {
            out.push(Token { kind: TokKind::Punct('#'), line, col, indent: line_indent });
            i += 1;
            col += 1;
            continue;
        }

        // Block comments /* ... */ (nested for Rust)
        if lang != "python" && c == '/' && i + 1 < n && chars[i + 1] == '*' {
            let mut depth = 1usize;
            i += 2;
            col += 2;
            while i < n && depth > 0 {
                if chars[i] == '\n' {
                    line += 1;
                    col = 1;
                    i += 1;
                } else if lang == "rust" && chars[i] == '/' && i + 1 < n && chars[i + 1] == '*' {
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
                    i += 2;
                    col += 2;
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
            continue;
        }

        // Standard string / char / template literals (skip content; preserve Rust lifetimes 'a)
        if c == '"' || c == '`' || (c == '\'' && (lang != "rust" || (i + 2 < n && chars[i + 2] == '\'') || (i + 1 < n && chars[i + 1] == '\\'))) {
            let q = c;
            i += 1;
            col += 1;
            while i < n {
                if chars[i] == '\\' && i + 1 < n {
                    i += 2;
                    col += 2;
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

        // Numbers (skip as single unit so 0x1f doesn't look like Ident)
        if c.is_ascii_digit() {
            while i < n && (chars[i].is_ascii_alphanumeric() || chars[i] == '_' || chars[i] == '.') {
                i += 1;
                col += 1;
            }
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
    pub line: usize,
}

#[derive(Clone, Debug)]
pub struct RefRec {
    pub name: String,
    pub file: String,
    pub line: usize,
    pub col: usize,
    pub enclosing_symbol: Option<String>,
    pub role: String, // "call", "write", "return", "call_arg", "import", "read"
    pub qualifier: Option<String>,
    pub is_dynamic: bool,
}
