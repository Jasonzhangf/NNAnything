//! S7 composition. The CLI owner supplies S5 and persisted calls/flow adapters.
//! No Git process, inference fallback, synthetic run ID or alternate symbol scanner lives here.
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::path::{Path, PathBuf};

pub const GRAPH: &str = include_str!("../../workflows/code-diff-impact.graph.json");
pub const DECLARATION_CAP: usize = 64;
pub const STEP_CAP: usize = 32;
const RANGE_CAP: usize = 256;
const SCAN_CAP: usize = 4096;

#[derive(Clone, Debug)]
pub struct Request {
    pub repo: PathBuf,
    pub base: String,
    /// Empty means the working tree. A revision head is not the scanned checkout.
    pub head: String,
    pub scopes: Vec<String>,
    pub max_depth: usize,
    pub max_declarations: usize,
    pub max_steps_per_declaration: usize,
    pub include_flow: bool,
}
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub struct Declaration {
    pub file: String,
    pub line: usize,
    pub name: String,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ChangedRange {
    pub file: String,
    pub start_line: usize,
    pub line_count: usize,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct CallEdge {
    pub caller: Declaration,
    pub callee: Declaration,
}
#[derive(Default)]
pub struct DiffReceipt {
    pub stdout: String,
    pub truncated: bool,
    pub run_id: Option<String>,
    pub gaps: Vec<String>,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum QueryKind {
    Callers,
    ValueFlow,
}
pub struct ChildQuery<'a> {
    pub repo: &'a Path,
    pub declaration: &'a Declaration,
    pub kind: QueryKind,
    pub depth: usize,
    /// Shared budget across callers and optional flow, not a fresh budget per operation.
    pub max_steps: usize,
}
pub struct ChildReceipt {
    /// Existing persisted episode ID; empty IDs are rejected, never manufactured.
    pub run_id: String,
    pub edges: Vec<CallEdge>,
    pub gaps: Vec<String>,
    pub coverage_complete: bool,
    pub steps_used: usize,
}
pub trait Backend {
    fn diff_ranges(&mut self, request: &Request) -> Result<DiffReceipt, String>;
    fn query(&mut self, query: &ChildQuery<'_>) -> Result<ChildReceipt, String>;
}
#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    pub schema: &'static str,
    pub changed_ranges: Vec<ChangedRange>,
    pub declarations: Vec<Declaration>,
    pub edges: Vec<CallEdge>,
    pub child_run_ids: Vec<String>,
    pub gaps: Vec<String>,
    pub coverage_complete: bool,
    pub executed_nodes: Vec<String>,
}
struct Context<'a> {
    request: &'a Request,
    backend: &'a mut dyn Backend,
    report: Report,
}
#[derive(Deserialize)]
struct Graph {
    nodes: Vec<Node>,
    edges: Vec<Edge>,
}
#[derive(Deserialize)]
struct Node {
    id: String,
    operator: String,
}
#[derive(Deserialize)]
struct Edge {
    from: String,
    to: String,
}
type Handler = fn(&mut Context<'_>) -> Result<(), String>;
// Diff-impact graph node handlers; local dispatch mapping.
const HANDLERS: &[(&str, Handler)] = &[
    ("code.diff-impact.ranges", ranges),
    ("code.diff-impact.locate", locate),
    ("code.diff-impact.batch", batch),
    ("code.diff-impact.merge", merge),
];

/// Execute only graph-ready nodes. All operation selection comes from GRAPH + HANDLERS.
pub fn execute(request: &Request, backend: &mut dyn Backend) -> Result<Report, String> {
    let valid = (1..=3).contains(&request.max_depth)
        && (1..=DECLARATION_CAP).contains(&request.max_declarations)
        && (1..=STEP_CAP).contains(&request.max_steps_per_declaration);
    valid.then_some(()).ok_or("INVALID_DIFF_IMPACT_BUDGET")?;
    let graph: Graph = serde_json::from_str(GRAPH).map_err(|e| e.to_string())?;
    let mut context = Context {
        request,
        backend,
        report: Report {
            schema: "nnanything.nn-code.diff-impact.v1",
            ..Report::default()
        },
    };
    let mut done = BTreeSet::new();
    // Imperative graph scheduling shell; graph edges, not source order, decide readiness.
    while done.len() < graph.nodes.len() {
        let node = graph
            .nodes
            .iter()
            .find(|n| {
                !done.contains(&n.id)
                    && graph
                        .edges
                        .iter()
                        .filter(|e| e.to == n.id)
                        .all(|e| done.contains(&e.from))
            })
            .ok_or("DIFF_IMPACT_GRAPH_BLOCKED")?;
        let handler = HANDLERS
            .iter()
            .find(|(op, _)| *op == node.operator)
            .map(|(_, f)| f)
            .ok_or("DIFF_IMPACT_OPERATOR_MISSING")?;
        handler(&mut context)?;
        done.insert(node.id.clone());
        context.report.executed_nodes.push(node.id.clone());
    }
    Ok(context.report)
}
fn ranges(c: &mut Context<'_>) -> Result<(), String> {
    let receipt = c.backend.diff_ranges(c.request)?;
    c.report.gaps.extend(receipt.gaps);
    c.report.child_run_ids.extend(receipt.run_id);
    c.report
        .gaps
        .extend(receipt.truncated.then(|| "git_diff_truncated".into()));
    c.report
        .gaps
        .extend((!c.request.head.is_empty()).then(|| "revision_head_not_checkout_snapshot".into()));
    let mut file = None;
    for line in receipt.stdout.lines() {
        if let Some(path) = line.strip_prefix("+++ ") {
            file = path.strip_prefix("b/").map(str::to_owned);
            c.report.gaps.extend(
                (path == "/dev/null").then(|| "deleted_file_has_no_new_declaration".into()),
            );
            c.report.gaps.extend(
                path.starts_with('"')
                    .then(|| "quoted_git_path_not_supported".into()),
            );
        } else if line.starts_with("@@ ") {
            let span = line
                .split_whitespace()
                .nth(2)
                .and_then(|s| s.strip_prefix('+'))
                .ok_or("INVALID_DIFF_HUNK")?;
            let (start, count) = span.split_once(',').unwrap_or((span, "1"));
            let start_line = start.parse().map_err(|_| "INVALID_DIFF_HUNK")?;
            let line_count = count.parse().map_err(|_| "INVALID_DIFF_HUNK")?;
            if let Some(file) = &file {
                if c.report.changed_ranges.len() == RANGE_CAP {
                    c.report.gaps.push("changed_range_cap".into());
                    break;
                }
                c.report.changed_ranges.push(ChangedRange {
                    file: file.clone(),
                    start_line,
                    line_count,
                });
            }
        } else if line.starts_with("Binary files ") || line.starts_with("GIT binary patch") {
            c.report.gaps.push("binary_diff_not_locatable".into());
        }
    }
    Ok(())
}
fn locate(c: &mut Context<'_>) -> Result<(), String> {
    let scopes: Vec<_> = c
        .report
        .changed_ranges
        .iter()
        .map(|r| r.file.clone())
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect();
    if scopes.is_empty() {
        return Ok(());
    }
    let inventory = crate::symbol_list::scan(&c.request.repo, &scopes, None, SCAN_CAP)?;
    c.report
        .gaps
        .extend((inventory["truncated"] == true).then(|| "symbol_scan_cap".into()));
    c.report.gaps.extend(
        inventory["skippedFiles"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|file| format!("symbol_scan_skipped:{file}")),
    );
    let rows = inventory["symbols"]
        .as_array()
        .ok_or("INVALID_SYMBOL_INVENTORY")?;
    let mut declarations = rows
        .iter()
        .map(declaration)
        .collect::<Result<Vec<_>, _>>()?;
    declarations.sort();
    let selected: BTreeSet<_> = c
        .report
        .changed_ranges
        .iter()
        .flat_map(|range| {
            declarations
                .iter()
                .filter(move |d| {
                    let end = declarations_end(rows, d);
                    d.file == range.file
                        && d.line
                            <= range
                                .start_line
                                .saturating_add(range.line_count.saturating_sub(1))
                                .max(1)
                        && end >= range.start_line.max(1)
                })
                .cloned()
        })
        .collect();
    c.report
        .gaps
        .extend((selected.len() > c.request.max_declarations).then(|| "declaration_cap".into()));
    c.report.declarations = selected
        .into_iter()
        .take(c.request.max_declarations)
        .collect();
    // Inventory has starts, not AST end ranges. Keep this conservative over-approximation explicit.
    c.report
        .gaps
        .push("top_level_inventory_only_extent_to_next_declaration_macro_context_unknown".into());
    c.report.gaps.extend(
        c.report
            .changed_ranges
            .iter()
            .filter(|r| !c.report.declarations.iter().any(|d| d.file == r.file))
            .map(|r| format!("unlocated_changed_range:{}:{}", r.file, r.start_line)),
    );
    Ok(())
}
fn declaration(v: &Value) -> Result<Declaration, String> {
    Ok(Declaration {
        file: v["file"].as_str().ok_or("MISSING_DECLARATION_FILE")?.into(),
        line: v["line"].as_u64().ok_or("MISSING_DECLARATION_LINE")? as usize,
        name: v["name"].as_str().ok_or("MISSING_DECLARATION_NAME")?.into(),
    })
}
fn declarations_end(rows: &[Value], d: &Declaration) -> usize {
    rows.iter()
        .filter(|r| r["file"].as_str() == Some(&d.file))
        .filter_map(|r| r["line"].as_u64())
        .map(|n| n as usize)
        .filter(|&line| line > d.line)
        .min()
        .map(|line| line - 1)
        .unwrap_or(usize::MAX)
}
fn batch(c: &mut Context<'_>) -> Result<(), String> {
    let mut queue: VecDeque<_> = c
        .report
        .declarations
        .iter()
        .cloned()
        .map(|d| (d, 1))
        .collect();
    let mut scheduled: BTreeSet<_> = c.report.declarations.iter().cloned().collect();
    let mut steps = BTreeMap::<Declaration, usize>::new();
    while let Some((target, depth)) = queue.pop_front() {
        let kinds = [QueryKind::Callers, QueryKind::ValueFlow];
        for kind in kinds
            .into_iter()
            .take(1 + usize::from(c.request.include_flow))
        {
            let used = *steps.get(&target).unwrap_or(&0);
            let remaining = c.request.max_steps_per_declaration.saturating_sub(used);
            if remaining == 0 {
                c.report.gaps.push(format!(
                    "declaration_step_cap:{}:{}",
                    target.file, target.line
                ));
                break;
            }
            let query = ChildQuery {
                repo: &c.request.repo,
                declaration: &target,
                kind,
                depth,
                max_steps: remaining,
            };
            match c.backend.query(&query) {
                Err(error) => c.report.gaps.push(format!(
                    "child_query_failed:{}:{}:{error}",
                    target.file, target.line
                )),
                Ok(receipt) => {
                    if receipt.run_id.is_empty() {
                        return Err("CHILD_RUN_ID_REQUIRED".into());
                    }
                    c.report.child_run_ids.push(receipt.run_id);
                    if receipt.steps_used == 0 || receipt.steps_used > remaining {
                        return Err("CHILD_STEP_BUDGET_CONTRACT".into());
                    }
                    steps.insert(target.clone(), used + receipt.steps_used);
                    c.report.gaps.extend(receipt.gaps);
                    c.report.gaps.extend((!receipt.coverage_complete).then(|| {
                        format!("child_coverage_incomplete:{}:{}", target.file, target.line)
                    }));
                    // Shell consumes only typed, observed caller declarations, never callee-as-caller.
                    for edge in receipt.edges {
                        let next = edge.caller.clone();
                        c.report.edges.push(edge);
                        if kind != QueryKind::Callers || scheduled.contains(&next) {
                            continue;
                        }
                        if depth == c.request.max_depth {
                            c.report
                                .gaps
                                .push(format!("max_depth:{}:{}", next.file, next.line));
                        } else if scheduled.len() == c.request.max_declarations {
                            c.report.gaps.push("declaration_cap".into());
                        } else {
                            scheduled.insert(next.clone());
                            queue.push_back((next, depth + 1));
                        }
                    }
                }
            }
        }
    }
    Ok(())
}
fn merge(c: &mut Context<'_>) -> Result<(), String> {
    c.report.child_run_ids.sort();
    c.report.child_run_ids.dedup();
    c.report.gaps.sort();
    c.report.gaps.dedup();
    c.report.coverage_complete = c.report.gaps.is_empty();
    Ok(())
}
