use crate::ast_verify::SiteAnalysis;
use crate::json::{escape_json_str, parse_json, JsonVal};
use std::io::Write;
use std::path::Path;
use std::process::{Command, Stdio};

pub struct CppCallBatch {
    pub evidence: String,
    pub sites: Vec<(usize, usize, SiteAnalysis)>,
}

impl CppCallBatch {
    pub fn invalidate(&mut self, symbol: &str, reason: &str) {
        self.evidence = format!("{{\"context\":null,\"reason\":{},\"discarded\":{}}}", escape_json_str(reason), self.evidence);
        for (line, col, site) in &mut self.sites {
            *site = gap(*line, *col, symbol, reason);
        }
    }
}

fn gap(line: usize, col: usize, symbol: &str, code: &str) -> SiteAnalysis {
    SiteAnalysis {
        fact_state: "blocking_gap",
        entity_kind: "cpp_call_unverified".to_owned(),
        end_line: line,
        end_col: col + symbol.chars().count(),
        caller_symbol: None,
        linked_symbol: None,
        resolved_dep_files: Vec::new(),
        gap_code: Some(code.to_owned()),
        unrelated_macro_lines: Vec::new(),
    }
}

fn observed_batch(
    source: &str, symbol: &str, sites: &[(usize, usize)],
    anchor_line: Option<usize>, anchor_col: Option<usize>, foreign_anchor: bool,
) -> Result<CppCallBatch, String> {
    let executable = std::env::current_exe().and_then(std::fs::canonicalize)
        .map_err(|e| format!("resolve native executable: {e}"))?;
    let script = executable.parent().and_then(Path::parent).and_then(Path::parent)
        .ok_or("missing installed runner root")?.join("application/cli-runner/cpp-call-sites.mjs");
    if !script.is_file() {
        return Err("C++ observer script missing from release".to_owned());
    }
    let wire_sites = sites.iter().map(|(line, column)| format!(
        "{{\"line\":{line},\"column\":{column}}}"
    )).collect::<Vec<_>>().join(",");
    let number = |value: Option<usize>| value.map_or_else(|| "null".to_owned(), |n| n.to_string());
    let request = format!(
        "{{\"source\":{},\"symbol\":{},\"sites\":[{wire_sites}],\"anchor\":{{\"line\":{},\"column\":{},\"foreign\":{foreign_anchor}}}}}",
        escape_json_str(source), escape_json_str(symbol), number(anchor_line), number(anchor_col)
    );
    let mut child = Command::new("node").arg(script)
        .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped())
        .spawn().map_err(|e| format!("start C++ observer: {e}"))?;
    let mut stdin = child.stdin.take().ok_or("missing C++ observer stdin")?;
    let (output, written) = std::thread::scope(|scope| {
        let writer = scope.spawn(move || stdin.write_all(request.as_bytes()));
        (child.wait_with_output(), writer.join())
    });
    let output = output.map_err(|e| format!("wait for C++ observer: {e}"))?;
    written.map_err(|_| "C++ observer writer panicked".to_owned())?
        .map_err(|e| format!("write C++ observer request: {e}"))?;
    if !output.status.success() {
        return Err(format!("C++ observer exit {}", output.status));
    }
    let evidence = String::from_utf8(output.stdout).map_err(|_| "C++ observer output is not UTF-8")?;
    let evidence = evidence.trim().to_owned();
    let parsed = parse_json(&evidence).map_err(|_| "C++ observer output is not JSON")?;
    let rows = parsed.field("sites").and_then(JsonVal::as_arr).ok_or("missing C++ observer sites")?;
    if rows.len() != sites.len() {
        return Err("C++ observer changed the candidate batch".to_owned());
    }
    let mut analyses = Vec::with_capacity(rows.len());
    for (&(line, col), row) in sites.iter().zip(rows) {
        if row.field_i64("line") != Some(line as i64) || row.field_i64("column") != Some(col as i64) {
            return Err("C++ observer changed a candidate coordinate".to_owned());
        }
        let mut analysis = gap(line, col, symbol, "CPP_CALL_SITE_UNVERIFIED");
        match (row.field_str("state"), row.field_str("kind")) {
            (Some("verified_match"), Some("call_edge")) => {
                let context = parsed.field("context").and_then(JsonVal::as_obj);
                let span = row.field("span").ok_or("missing C++ call span")?;
                if context.is_none() || span.field_i64("startLine") != Some(line as i64)
                    || span.field_i64("startColumn") != Some(col as i64) {
                    return Err("C++ observation has no compiler context or matching span".into());
                }
                analysis.fact_state = "verified_match";
                analysis.entity_kind = "call_edge".to_owned();
                analysis.caller_symbol = Some(row.field_str("caller").ok_or("missing C++ caller")?.to_owned());
                analysis.end_line = span.field_i64("endLine").filter(|n| *n >= line as i64)
                    .ok_or("invalid C++ call end line")? as usize;
                analysis.end_col = span.field_i64("endColumn").filter(|n| *n > 0)
                    .ok_or("invalid C++ call end column")? as usize;
                analysis.gap_code = None;
            }
            (Some("verified_non_match"), Some(kind @ ("callee_declaration_anchor" | "non_call_reference"))) => {
                if parsed.field("context").and_then(JsonVal::as_obj).is_none() {
                    return Err("C++ exclusion has no compiler context".into());
                }
                analysis.fact_state = "verified_non_match";
                analysis.entity_kind = kind.to_owned();
                analysis.gap_code = None;
            }
            (Some("blocking_gap"), _) => {
                analysis.gap_code = Some(row.field_str("code").ok_or("missing C++ observation gap")?.to_owned());
            }
            _ => return Err("invalid C++ observation state".to_owned()),
        }
        analyses.push((line, col, analysis));
    }
    Ok(CppCallBatch { evidence, sites: analyses })
}

pub fn verify_cpp_call_batch(
    source: &str, symbol: &str, sites: &[(usize, usize)],
    anchor_line: Option<usize>, anchor_col: Option<usize>, foreign_anchor: bool,
) -> CppCallBatch {
    match observed_batch(source, symbol, sites, anchor_line, anchor_col, foreign_anchor) {
        Ok(batch) => batch,
        Err(error) => CppCallBatch {
            evidence: format!("{{\"context\":null,\"error\":{}}}", escape_json_str(&error)),
            sites: sites.iter().map(|&(line, col)| {
                (line, col, gap(line, col, symbol, "CPP_CALL_OBSERVER_UNAVAILABLE"))
            }).collect(),
        },
    }
}
