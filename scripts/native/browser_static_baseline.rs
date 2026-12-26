//! S1-A browser deterministic static rule baseline (BR-BASE, evaluation only).
//!
//! Purpose: a comparable, deterministic reference decision computed on exactly the
//! same `reason_ir::CandidateIR` / `reason_ir::GoalCond` inputs the NNBIN v2 (FiLM)
//! model consumes, so a per-example diff table can separate scenarios pure symbol
//! rules already solve from scenarios that genuinely need learned Goal conditioning.
//!
//! This module is NOT a production policy: no runtime dispatch path can select it.
//!
//! Contract:
//! - Input: one JSON record per stdin line (`candidates`, `goal`, `mask`); one output
//!   line per record: the selected `cand_id` JSON string, or `null` for an explicit
//!   abstention (fail-closed when a required fact is unobserved or no row applies).
//! - Decision shape: one static rule table, first goal-matching row, then a
//!   deterministic tie-break on container-relative reading order and `cand_id`.
//! - No absolute pixel quantity, no pixel threshold, no site/CSS selector, and no
//!   candidate-list input index is read. Every geometric term is a container-relative
//!   ratio from `CandidateIR::norm_box`.
//! - Pure table-driven: role/attribute/scope conditions and the output rendering are
//!   static tables walked by combinators; there is no `if/else` chain, `switch`, or
//!   `match` in the decision path.
//! - Deterministic and permutation invariant: the pool is re-keyed from the IR facts,
//!   so the order of the incoming candidate list never changes the selection.

#[allow(dead_code)]
#[path = "json.rs"]
mod json;
#[allow(dead_code)]
#[path = "reason_ir.rs"]
mod reason_ir;

use json::{escape_json_str, parse_json, JsonVal};
use reason_ir::{CandidateIR, GoalCond};
use std::io::{self, Read, Write};

const GOAL_VEC_DIM: usize = reason_ir::NEIGHBORHOOD_DIM;

// ---------------------------------------------------------------------------
// IR roles and attribute names (mirror tests/fixtures/.../ir.mjs; never read
// from the record itself).
// ---------------------------------------------------------------------------

const ROLE_INPUT: u64 = 1;
const ROLE_PASSWORD_INPUT: u64 = 2;
const ROLE_SEARCH_INPUT: u64 = 4;
const ROLE_BUTTON: u64 = 1 << 16;
const ROLE_RESULT_ITEM: u64 = 1 << 32;
const ROLE_STATUS_INDICATOR: u64 = 1 << 33;
const ROLE_CARD_CONTAINER: u64 = 1 << 34;

const ATTR_NAMES: &[&str] = &[
    "focused",
    "value_present",
    "disabled",
    "label_associated",
    "text_visible",
    "anchor_active",
    "has_more",
    "collection_complete",
    "loading",
    "terminal_source",
    "result_new",
    "result_stale",
    "foreground_exposed",
    "keyboard_focusable",
];

/// Observed boolean attribute. Missing observations stay `None`, never `false`.
fn attr(candidate: &CandidateIR, name: &str) -> Option<bool> {
    let index = ATTR_NAMES.iter().position(|label| *label == name)?;
    candidate.attr_value(index).map(|value| value != 0.0)
}

// ---------------------------------------------------------------------------
// Static rule table.
//
// A row applies when every `goal_slots` entry is active in `goal_vec`. The row then
// selects the reading-order-first allowed candidate whose role equals `role`, whose
// every `require` attribute is observed and equal, and whose `scope` qualifier holds.
// Unobserved required attributes, or an unresolvable scope, yield an explicit
// abstention instead of a guess.
//
// Goal slot indices mirror `GOAL_SLOT_NAMES`: 0 fill_account, 1 fill_password,
// 2 submit_form, 3 click_card_button, 4 bind_search_input, 5 write_search_query,
// 6 confirm_new_results, 7 confirm_terminal, 8 observe_loading, 9..12
// target_card_slot_0..3, 13 target_card_active_anchor, 14
// require_explicit_end_evidence, 15 unknown_not_achieved.
// ---------------------------------------------------------------------------

#[derive(Clone, Copy)]
struct RuleRow {
    name: &'static str,
    goal_slots: &'static [usize],
    role: u64,
    require: &'static [(&'static str, bool)],
    scope: &'static str,
    slot: usize,
}

const ROWS: &[RuleRow] = &[
    RuleRow {
        name: "fill_account",
        goal_slots: &[0],
        role: ROLE_INPUT,
        require: &[("disabled", false)],
        scope: "any",
        slot: 0,
    },
    RuleRow {
        name: "fill_password",
        goal_slots: &[1],
        role: ROLE_PASSWORD_INPUT,
        require: &[("disabled", false)],
        scope: "any",
        slot: 0,
    },
    RuleRow {
        name: "submit_form",
        goal_slots: &[2],
        role: ROLE_BUTTON,
        require: &[("foreground_exposed", true)],
        scope: "any",
        slot: 0,
    },
    RuleRow {
        name: "bind_search_input",
        goal_slots: &[4, 5],
        role: ROLE_SEARCH_INPUT,
        require: &[("disabled", false)],
        scope: "any",
        slot: 0,
    },
    RuleRow {
        name: "card_button_active_anchor",
        goal_slots: &[3, 13],
        role: ROLE_BUTTON,
        require: &[("foreground_exposed", true)],
        scope: "anchor_card",
        slot: 0,
    },
    RuleRow {
        name: "card_button_slot_0",
        goal_slots: &[3, 9],
        role: ROLE_BUTTON,
        require: &[("foreground_exposed", true)],
        scope: "card_slot",
        slot: 0,
    },
    RuleRow {
        name: "card_button_slot_1",
        goal_slots: &[3, 10],
        role: ROLE_BUTTON,
        require: &[("foreground_exposed", true)],
        scope: "card_slot",
        slot: 1,
    },
    RuleRow {
        name: "card_button_slot_2",
        goal_slots: &[3, 11],
        role: ROLE_BUTTON,
        require: &[("foreground_exposed", true)],
        scope: "card_slot",
        slot: 2,
    },
    RuleRow {
        name: "card_button_slot_3",
        goal_slots: &[3, 12],
        role: ROLE_BUTTON,
        require: &[("foreground_exposed", true)],
        scope: "card_slot",
        slot: 3,
    },
    RuleRow {
        name: "confirm_new_results",
        goal_slots: &[6],
        role: ROLE_RESULT_ITEM,
        require: &[("result_new", true), ("foreground_exposed", true)],
        scope: "any",
        slot: 0,
    },
    RuleRow {
        name: "confirm_terminal",
        goal_slots: &[7, 14],
        role: ROLE_STATUS_INDICATOR,
        require: &[("terminal_source", true), ("loading", false)],
        scope: "any",
        slot: 0,
    },
    RuleRow {
        name: "observe_loading",
        goal_slots: &[8, 14, 15],
        role: ROLE_STATUS_INDICATOR,
        require: &[("loading", true), ("terminal_source", false)],
        scope: "any",
        slot: 0,
    },
];

// ---------------------------------------------------------------------------
// Pool indexing: reading order inside the container, never the input index.
// ---------------------------------------------------------------------------

/// Observed candidate in reading order. `selectable` is the symbolic
/// `Invalid Action Masking` flag: the whole observation supplies context facts
/// (card order, anchor ownership) while only selectable entries may be chosen.
#[derive(Clone)]
struct Scored {
    candidate: CandidateIR,
    role: u64,
    anchor_active: Option<bool>,
    card: String,
    selectable: bool,
    rank: (i64, i64),
}

fn quantize(value: f64) -> i64 {
    (value * 1e6).round() as i64
}

fn card_of(candidate: &CandidateIR) -> &str {
    candidate.container_id.split(':').next().unwrap_or("")
}

fn ordered_pool(candidates: &[CandidateIR], mask: &[bool]) -> Vec<Scored> {
    let mut pool: Vec<Scored> = candidates
        .iter()
        .zip(mask.iter())
        .map(|(candidate, allowed)| Scored {
            candidate: candidate.clone(),
            role: candidate.role_bits,
            anchor_active: attr(candidate, "anchor_active"),
            card: card_of(candidate).to_string(),
            selectable: *allowed,
            rank: (
                quantize(candidate.norm_box[1]),
                quantize(candidate.norm_box[0]),
            ),
        })
        .collect();
    pool.sort_by(|left, right| {
        left.rank
            .cmp(&right.rank)
            .then_with(|| left.candidate.cand_id.cmp(&right.candidate.cand_id))
    });
    pool
}

/// Card containers in reading order. Ordinals come from the container candidates'
/// own normalized positions, never from input list positions.
struct Context {
    cards: Vec<String>,
    anchor_card: Option<usize>,
}

fn card_index(cards: &[String], card: &str) -> Option<usize> {
    cards.iter().position(|known| known == card)
}

fn build_context(pool: &[Scored]) -> Context {
    let mut cards: Vec<String> = pool
        .iter()
        .filter(|item| item.role == ROLE_CARD_CONTAINER)
        .map(|item| item.card.clone())
        .collect();
    cards.dedup();
    let anchors: Vec<&Scored> = pool
        .iter()
        .filter(|item| item.role == ROLE_STATUS_INDICATOR)
        .collect();
    let active: Vec<usize> = anchors
        .iter()
        .filter(|item| item.anchor_active == Some(true))
        .filter_map(|item| card_index(&cards, &item.card))
        .collect();
    Context {
        cards,
        anchor_card: active.first().copied(),
    }
}

type ScopeResolver = fn(&Scored, &Context, usize) -> Option<bool>;

/// Scope table: named ownership qualifiers, resolved purely from IR facts.
const SCOPES: &[(&str, ScopeResolver)] = &[
    ("any", |_, _, _| Some(true)),
    ("anchor_card", |item, ctx, _| anchor_scope(item, ctx)),
    ("card_slot", |item, ctx, slot| {
        Some(card_index(&ctx.cards, &item.card) == Some(slot))
    }),
];

fn in_scope(scope: &str, item: &Scored, ctx: &Context, slot: usize) -> Option<bool> {
    SCOPES
        .iter()
        .find(|(name, _)| *name == scope)
        .and_then(|(_, resolve)| resolve(item, ctx, slot))
}

/// `anchor_card` needs a resolved anchor owner; an absent owner is unresolved,
/// never "every card matches".
fn anchor_scope(item: &Scored, ctx: &Context) -> Option<bool> {
    ctx.anchor_card
        .map(|owner| card_index(&ctx.cards, &item.card) == Some(owner))
}

fn goal_matches(goal: &GoalCond, slots: &[usize]) -> bool {
    slots
        .iter()
        .all(|slot| goal.goal_vec.get(*slot).copied() == Some(1.0))
}

fn row_matches(row: &RuleRow, item: &Scored, ctx: &Context) -> bool {
    item.selectable
        && item.role == row.role
        && row
            .require
            .iter()
            .all(|(name, expected)| attr(&item.candidate, name) == Some(*expected))
        && in_scope(row.scope, item, ctx, row.slot) == Some(true)
}

/// One table walk: first goal-matching row, then the reading-order-first match.
/// Returns `(row_name, selection)`; selection is `None` on abstention.
fn select(pool: &[Scored], goal: &GoalCond) -> (Option<&'static str>, Option<usize>) {
    let ctx = build_context(pool);
    ROWS.iter()
        .find(|row| goal_matches(goal, row.goal_slots))
        .map(|row| {
            let observed = row.require.iter().all(|(name, _)| {
                pool.iter()
                    .filter(|item| item.role == row.role)
                    .all(|item| attr(&item.candidate, name).is_some())
            });
            let scoped = pool
                .iter()
                .filter(|item| item.role == row.role)
                .all(|item| in_scope(row.scope, item, &ctx, row.slot).is_some());
            let hit = (observed && scoped).then(|| {
                pool.iter()
                    .enumerate()
                    .find(|(_, item)| row_matches(row, item, &ctx))
                    .map(|(index, _)| index)
            });
            (Some(row.name), hit.flatten())
        })
        .unwrap_or((None, None))
}

// ---------------------------------------------------------------------------
// IR record parsing: exactly the shared fields, nothing else.
// ---------------------------------------------------------------------------

fn parse_candidates(value: &JsonVal) -> Result<Vec<CandidateIR>, String> {
    let items = value.as_arr().ok_or("candidates must be an array")?;
    items
        .iter()
        .map(|item| {
            let cand_id = item.field_str("cand_id").ok_or("cand_id")?.to_string();
            let role_bits = item.field_i64("role_bits").ok_or("role_bits")? as u64;
            let attr_vec = item
                .field("attr_vec")
                .and_then(|v| v.as_arr())
                .ok_or("attr_vec")?
                .iter()
                .map(|v| v.as_f64().unwrap_or(f64::NAN))
                .collect::<Vec<f64>>();
            let missing_mask = item
                .field("missing_mask")
                .and_then(|v| v.as_arr())
                .ok_or("missing_mask")?
                .iter()
                .map(|v| v.as_bool().unwrap_or(true))
                .collect::<Vec<bool>>();
            let box_values = item
                .field("norm_box")
                .and_then(|v| v.as_arr())
                .ok_or("norm_box")?;
            let norm_box = [0, 1, 2, 3].map(|axis| {
                box_values
                    .get(axis)
                    .and_then(|v| v.as_f64())
                    .unwrap_or(f64::NAN)
            });
            let container_id = item.field_str("container_id").unwrap_or("").to_string();
            let legal_ops = item
                .field("legal_ops")
                .and_then(|v| v.as_arr())
                .map(|ops| {
                    ops.iter()
                        .filter_map(|op| op.as_str().map(str::to_string))
                        .collect()
                })
                .unwrap_or_default();
            CandidateIR::new(
                &cand_id,
                role_bits,
                attr_vec,
                missing_mask,
                norm_box,
                &container_id,
                legal_ops,
            )
            .map_err(|error| format!("{cand_id}: {error}"))
        })
        .collect()
}

fn parse_goal(value: &JsonVal) -> Result<GoalCond, String> {
    let raw = value
        .field("goal_vec")
        .and_then(|v| v.as_arr())
        .ok_or("goal_vec")?;
    let mut goal_vec = [0.0f64; GOAL_VEC_DIM];
    for (index, slot) in raw.iter().take(GOAL_VEC_DIM).enumerate() {
        goal_vec[index] = slot.as_f64().unwrap_or(f64::NAN);
    }
    let schema_role_bits = value.field_i64("schema_role_bits").ok_or("schema_role_bits")? as u64;
    GoalCond::new(goal_vec, schema_role_bits).map_err(|error| format!("goal: {error}"))
}

fn parse_mask(value: &JsonVal) -> Result<Vec<bool>, String> {
    value
        .as_arr()
        .ok_or("mask must be an array")?
        .iter()
        .map(|item| item.as_bool().ok_or_else(|| "mask entry".to_string()))
        .collect()
}

/// Output rendering: selection hit -> JSON `cand_id`, abstention -> `null`.
fn render(pool: &[Scored], hit: Option<usize>) -> String {
    hit.map(|index| escape_json_str(&pool[index].candidate.cand_id))
        .unwrap_or_else(|| "null".to_string())
}

fn evaluate(line: &str) -> Result<String, String> {
    let record = parse_json(line).map_err(|_| "invalid json".to_string())?;
    let candidates = parse_candidates(record.field("candidates").ok_or("candidates")?)?;
    let goal = parse_goal(record.field("goal").ok_or("goal")?)?;
    let mask = parse_mask(record.field("mask").ok_or("mask")?)?;
    let pool = ordered_pool(&candidates, &mask);
    let (_row, hit) = select(&pool, &goal);
    Ok(render(&pool, hit))
}

fn main() {
    let mut input = String::new();
    if io::stdin().read_to_string(&mut input).is_err() {
        std::process::exit(2);
    }
    let mut output = io::stdout().lock();
    for line in input.lines().filter(|line| !line.trim().is_empty()) {
        let rendered = evaluate(line).unwrap_or_else(|error| escape_json_str(&format!("error:{error}")));
        if writeln!(output, "{rendered}").is_err() {
            std::process::exit(2);
        }
    }
}
