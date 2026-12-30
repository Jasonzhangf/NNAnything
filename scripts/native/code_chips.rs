// Each pass consumes exactly one observed boundary. Only the caller advances the budget.
use crate::encoder64::{encode_candidate_64, features_to_blob, AtomicOp, TableGlobalStats};
use crate::json::escape_json_str;
use crate::nnbin::Model;
use crate::rg_exec::{execute_atomic_operator, CandidateAction, EpisodeMeta};
use crate::sqlite::Db;
use crate::table_policy::{enumerate_table_candidates, query_table_global_stats};
use crate::{now_ms, save_policy_state};
use pipeline_runtime::ontology::{gate, Chip, Effect, StaticChain};
use std::ops::ControlFlow::{self, Break, Continue};

pub struct Query<'a> {
    pub db: &'a Db,
    pub model: &'a Model,
    pub ep: EpisodeMeta,
    pub replay: Replay,
}

pub enum Outcome {
    Next(TableGlobalStats),
    Stop(&'static str, Option<&'static str>),
    StateFailed { executed: bool, error: String },
}

struct Options {
    facts: TableGlobalStats,
    candidates: Vec<CandidateAction>,
    abstention: Option<&'static str>,
}

enum Stage {
    Begin(Option<TableGlobalStats>),
    Observed(TableGlobalStats),
    Enabled(Options),
    Ranked(Options, Vec<([f64; 64], f64)>, usize),
    Selected(CandidateAction),
    Executed(String),
}

type Step = Result<ControlFlow<Outcome, Stage>, String>;
type Plan<'a> = StaticChain<Query<'a>, Stage, Outcome, 6>;

const _: () = {
    nn_native::chip_registry::assert_port_size::<Outcome>();
};

pub struct Inference<'a>(Plan<'a>);

const fn step_chain<'a>() -> StaticChain<Query<'a>, Stage, Outcome, 6> {
    StaticChain::bind_chips(
        "nn-code.step",
        "boundary",
        "result",
        [
            Chip::new("observe", "boundary", "facts", Effect::Read, observe),
            Chip::new("enumerate", "facts", "eligible", Effect::Read, enumerate),
            Chip::new("l0.nnbin_score", "eligible", "ranked", Effect::Pure, score),
            Chip::new("record", "ranked", "selected", Effect::Write, record),
            Chip::new(
                "dispatch",
                "selected",
                "receipt",
                Effect::External,
                dispatch,
            ),
            Chip::new("post", "receipt", "result", Effect::Write, post),
        ],
    )
}

impl<'a> Inference<'a> {
    pub fn bind() -> Result<Self, String> {
        crate::table_policy::validate_stops()?;
        Ok(Self(step_chain()))
    }

    pub fn run(
        &self,
        query: &Query<'a>,
        previous: Option<TableGlobalStats>,
    ) -> Result<Outcome, String> {
        self.0.run(query, Stage::Begin(previous))
    }
}

fn observe(q: &Query, stage: Stage) -> Step {
    let Stage::Begin(previous) = stage else {
        return Err("EXPECTED_BOUNDARY".into());
    };
    let facts = previous.map_or_else(
        || query_table_global_stats(q.db, &q.ep, q.ep.steps_executed),
        Ok,
    )?;
    Ok(Continue(Stage::Observed(facts)))
}

fn enumerate(q: &Query, stage: Stage) -> Step {
    let Stage::Observed(facts) = stage else {
        return Err("EXPECTED_FACTS".into());
    };
    let (candidates, abstention) = enumerate_table_candidates(q.db, &q.ep, &facts)?;
    Ok(gate::select(
        candidates.is_empty(),
        Options {
            facts,
            candidates,
            abstention,
        },
        |_| Break(Outcome::Stop("incomplete", Some("NO_ENABLED_CANDIDATES"))),
        |options| Continue(Stage::Enabled(options)),
    ))
}

fn score(q: &Query, stage: Stage) -> Step {
    let Stage::Enabled(options) = stage else {
        return Err("EXPECTED_ELIGIBLE".into());
    };
    let ep = &q.ep;
    let mut scores = Vec::with_capacity(options.candidates.len());
    let slots = options.candidates.iter().map(|cand| {
        Some(encode_candidate_64(
            ep.query_kind,
            ep.result_mode_all,
            cand.op,
            ep.lang,
            &options.facts,
            &cand.target_features,
        ))
    });
    let best = nn_native::policy::rank64(q.model, slots, |v, s| scores.push((v, s)))?;
    Ok(Continue(Stage::Ranked(options, scores, best)))
}

/// Candidate snapshot: the identity and scored inputs of every candidate this
/// boundary ranked, in `cand_idx` order. `features` is the same array that is
/// written to `features_blob`, so a row and its snapshot item never disagree,
/// and the JSON decimal round-trips the f64 bit pattern (no 6-digit truncation).
/// `gate` stays null: CLI has no gate observer, and an unobserved fact is not a
/// negative one, so it is never written as `false` and never omitted.
// @chip:circuit-pure
fn candidates_snapshot(
    candidates: &[CandidateAction],
    scores: &[([f64; 64], f64)],
) -> Result<String, String> {
    gate::require(
        candidates.len() == scores.len(),
        "CANDIDATE_SNAPSHOT_RANK_MISMATCH",
    )
    .map_err(|code| {
        format!(
            "{code} candidates={} scores={}",
            candidates.len(),
            scores.len()
        )
    })?;
    let items = candidates
        .iter()
        .zip(scores)
        .map(|(cand, (features, _))| {
            let values = features
                .iter()
                .map(|value| value.to_string())
                .collect::<Vec<_>>()
                .join(",");
            format!(
                "{{\"cand_ref\":{},\"op\":{},\"target_arg\":{},\"features\":[{values}],\"gate\":null}}",
                escape_json_str(&cand.candidate_ref),
                escape_json_str(cand.op.as_str()),
                escape_json_str(&cand.target_arg),
            )
        })
        .collect::<Vec<_>>()
        .join(",");
    Ok(format!("[{items}]"))
}

// @table:decisions object=QueryTerminalOutcome module=nn-code-policy
const TERMINAL_OUTCOMES: &[(AtomicOp, &str, bool)] = &[
    (AtomicOp::StopAchieved, "achieved", false),
    (AtomicOp::StopNotFound, "not_found", false),
    (AtomicOp::StopIncomplete, "incomplete", true),
];

#[derive(Default)]
pub struct Replay(std::cell::RefCell<Vec<Boundary>>);

struct Boundary {
    step: usize,
    candidates: Vec<CandidateAction>,
    scores: Vec<([f64; 64], f64)>,
    best: usize,
    costs: Option<String>,
}

impl Boundary {
    fn insert(&self, db: &Db, run: &str, i: usize) -> Result<(), String> {
        let cand = &self.candidates[i];
        let (features, score) = &self.scores[i];
        db.prepare(
            "INSERT INTO decision_steps (
                run_id, step_idx, cand_idx, candidate_ref, op, target_arg,
                features_blob, model_score, is_selected, gate_refused
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, NULL)",
        )?
        .bind_text(1, run)?
        .bind_i64(2, self.step as i64)?
        .bind_i64(3, i as i64)?
        .bind_text(4, &cand.candidate_ref)?
        .bind_text(5, cand.op.as_str())?
        .bind_text(6, &cand.target_arg)?
        .bind_blob(7, &features_to_blob(features))?
        .bind_f64(8, *score)?
        .bind_i64(9, i64::from(i == self.best))?
        .exec_done()?;
        Ok(())
    }
}

// STOP has no tool effect: only this boundary can be replayed from final facts.
// The label transaction owns the inserts, not the query write path.
pub fn restore_terminal(q: &Query, selected: usize, reference: &str, features: &[u8]) -> Result<(), String> {
    let facts = query_table_global_stats(q.db, &q.ep, q.ep.steps_executed)?;
    let Continue(enabled) = enumerate(q, Stage::Observed(facts))? else {
        return Err("LABEL_TERMINAL_EMPTY".into());
    };
    let Continue(Stage::Ranked(options, scores, best)) = score(q, enabled)? else {
        return Err("LABEL_TERMINAL_UNRANKED".into());
    };
    gate::require(best == selected && options.candidates[best].candidate_ref == reference
        && features_to_blob(&scores[best].0).as_slice() == features, "LABEL_TERMINAL_CHANGED")
        .map_err(|code| code.to_string())?;
    let boundary = Boundary {step:q.ep.steps_executed, candidates:options.candidates, scores, best, costs:None};
    (0..boundary.candidates.len()).filter(|&i| i != best)
        .try_for_each(|i| boundary.insert(q.db, &q.ep.run_id, i))
}

impl Replay {
    // Called inside the episode finalization transaction. Only the selected row
    // owns the ordered arrays; the other rows retain their original indices.
    pub fn flush(&self, db: &Db, run: &str, queued: bool) -> Result<(), String> {
        for boundary in self.0.borrow().iter().filter(|_| queued) {
            let snapshot = candidates_snapshot(&boundary.candidates, &boundary.scores)?;
            for i in (0..boundary.candidates.len()).filter(|&i| i != boundary.best) {
                boundary.insert(db, run, i)?;
            }
            db.prepare(
                "UPDATE decision_steps SET candidates_json=?1, candidate_costs_json=?2
                 WHERE run_id=?3 AND step_idx=?4 AND cand_idx=?5",
            )?
            .bind_text(1, &snapshot)?
            .bind_opt_text(2, boundary.costs.as_deref())?
            .bind_text(3, run)?
            .bind_i64(4, boundary.step as i64)?
            .bind_i64(5, boundary.best as i64)?
            .exec_done()?;
        }
        Ok(())
    }
}

fn record(q: &Query, stage: Stage) -> Step {
    let Stage::Ranked(options, scores, best) = stage else {
        return Err("EXPECTED_RANKED".into());
    };
    let ep = &q.ep;
    let step = ep.steps_executed;
    let boundary = Boundary {
        step,
        candidates: options.candidates,
        scores,
        best,
        costs: None,
    };
    let recorded = q.db.with_tx(|| {
        (step == 0)
            .then(|| save_policy_state(q.db, &ep.run_id, step, &options.facts))
            .transpose()?;
        boundary.insert(q.db, &ep.run_id, best)
    });
    Ok(recorded.map_or_else(
        |error| {
            Break(Outcome::StateFailed {
                executed: false,
                error,
            })
        },
        |()| {
            let selected = boundary.candidates[best].clone();
            q.replay.0.borrow_mut().push(boundary);
            TERMINAL_OUTCOMES
                .iter()
                .find(|(op, _, _)| *op == selected.op)
                .map(|&(_, status, explain)| {
                    Break(Outcome::Stop(
                        status,
                        options.abstention.filter(|_| explain),
                    ))
                })
                .unwrap_or_else(|| Continue(Stage::Selected(selected)))
        },
    ))
}

fn dispatch(q: &Query, stage: Stage) -> Step {
    let Stage::Selected(action) = stage else {
        return Err("EXPECTED_SELECTION".into());
    };
    let id = execute_atomic_operator(
        q.db,
        &q.ep,
        q.ep.steps_executed,
        action.op,
        &action.target_arg,
        now_ms(),
    )?;
    Ok(Continue(Stage::Executed(id)))
}

/// One decision row joined with the execution receipt at the same boundary.
pub struct CostRow {
    pub candidate_ref: String,
    pub op: String,
    pub target_arg: String,
    pub is_selected: bool,
    /// `(op, target_arg, raw_payload_bytes)` of the receipt at this boundary.
    pub receipt: Option<(String, String, usize)>,
}

/// The execution receipt is the only cost writer: it belongs to the candidate it
/// executed, is counted once, and every other candidate stays an explicit
/// `cost_unavailable` with `null` (never `0`). A boundary that does not have
/// exactly one receipt for exactly one selected candidate is refused.
// @chip:circuit-pure
fn attribute_costs(rows: &[CostRow]) -> Result<String, String> {
    let receipts = rows.iter().filter(|row| row.receipt.is_some()).count();
    let selected = rows.iter().filter(|row| row.is_selected).count();
    let executed = |row: &CostRow| {
        row.is_selected
            && row
                .receipt
                .as_ref()
                .map(|(op, target, _)| *op == row.op && *target == row.target_arg)
                .unwrap_or(false)
    };
    gate::require(
        receipts == 1 && selected == 1 && rows.iter().any(executed),
        "COST_RECEIPT_ATTRIBUTION_INCONSISTENT",
    )
    .map_err(|code| format!("{code} receipts={receipts} selected={selected}"))?;
    let items = rows
        .iter()
        .map(|row| {
            let (calls, bytes, steps, status) = row.receipt.as_ref()
                .filter(|_| executed(row))
                .map_or_else(
                    || ("null", "null".to_string(), "null", "cost_unavailable"),
                    |(_, _, bytes)| ("1", bytes.to_string(), "1", "measured"),
                );
            format!(
                "{{\"cand_ref\":{},\"calls\":{calls},\"bytes\":{bytes},\"steps\":{steps},\"status\":{}}}",
                escape_json_str(&row.candidate_ref),
                escape_json_str(status),
            )
        })
        .collect::<Vec<_>>()
        .join(",");
    Ok(format!("[{items}]"))
}

fn post(q: &Query, stage: Stage) -> Step {
    let Stage::Executed(id) = stage else {
        return Err("EXPECTED_RECEIPT".into());
    };
    let ep = &q.ep;
    let boundary = ep.steps_executed + 1;
    let capture = || -> Result<TableGlobalStats, String> {
        {
            let mut replay = q.replay.0.borrow_mut();
            let ranked = &mut replay[ep.steps_executed];
            let st = q.db.prepare(
                "SELECT op, target_arg, raw_payload FROM receipts WHERE run_id=?1 AND step_idx=?2",
            )?;
            st.bind_text(1, &ep.run_id)?
                .bind_i64(2, ep.steps_executed as i64)?;
            let mut rows = ranked
                .candidates
                .iter()
                .enumerate()
                .map(|(i, cand)| CostRow {
                    candidate_ref: cand.candidate_ref.clone(),
                    op: cand.op.as_str().to_owned(),
                    target_arg: cand.target_arg.clone(),
                    is_selected: i == ranked.best,
                    receipt: None,
                })
                .collect::<Vec<_>>();
            let has_receipt = st.step()? == crate::sqlite::SQLITE_ROW;
            rows[ranked.best].receipt = has_receipt
                .then(|| (st.col_text(0), st.col_text(1), st.col_text(2).len()));
            gate::require(
                !has_receipt || st.step()? != crate::sqlite::SQLITE_ROW,
                "COST_RECEIPT_ATTRIBUTION_INCONSISTENT",
            )?;
            ranked.costs = Some(
                attribute_costs(&rows)
                    .map_err(|e| format!("{e} run={} step={}", ep.run_id, ep.steps_executed))?,
            );
        }
        q.db.prepare("UPDATE decision_steps SET receipt_id=?1 WHERE run_id=?2 AND step_idx=?3 AND is_selected=1")?
            .bind_text(1, &id)?
            .bind_text(2, &ep.run_id)?
            .bind_i64(3, ep.steps_executed as i64)?
            .exec_done()?;
        let facts = query_table_global_stats(q.db, ep, boundary)?;
        save_policy_state(q.db, &ep.run_id, boundary, &facts)?;
        Ok(facts)
    };
    Ok(Break(capture().map_or_else(
        |error| Outcome::StateFailed {
            executed: true,
            error,
        },
        Outcome::Next,
    )))
}

#[cfg(test)]
mod cost_tests {
    use super::{attribute_costs, CostRow};

    fn row(
        cref: &str,
        op: &str,
        target: &str,
        selected: bool,
        receipt: Option<(&str, &str, usize)>,
    ) -> CostRow {
        CostRow {
            candidate_ref: cref.to_string(),
            op: op.to_string(),
            target_arg: target.to_string(),
            is_selected: selected,
            receipt: receipt.map(|(o, t, b)| (o.to_string(), t.to_string(), b)),
        }
    }

    #[test]
    fn executed_candidate_owns_the_receipt_and_unexecuted_stay_null() {
        let rows = vec![
            row(
                "RG_EXACT::{\"scope\":\"src\"}",
                "RG_EXACT",
                "{\"scope\":\"src\"}",
                true,
                Some(("RG_EXACT", "{\"scope\":\"src\"}", 318)),
            ),
            row(
                "RG_CONFIG::{\"scope\":\"src\"}",
                "RG_CONFIG",
                "{\"scope\":\"src\"}",
                false,
                None,
            ),
        ];
        let json = attribute_costs(&rows).unwrap();
        assert_eq!(
            json,
            "[{\"cand_ref\":\"RG_EXACT::{\\\"scope\\\":\\\"src\\\"}\",\"calls\":1,\"bytes\":318,\"steps\":1,\"status\":\"measured\"},\
{\"cand_ref\":\"RG_CONFIG::{\\\"scope\\\":\\\"src\\\"}\",\"calls\":null,\"bytes\":null,\"steps\":null,\"status\":\"cost_unavailable\"}]"
        );
        assert!(!json.contains(",\"calls\":0"));
        assert!(!json.contains(",\"bytes\":0"));
    }

    #[test]
    fn one_receipt_is_never_shared_across_candidates() {
        let rows = vec![
            row("a", "RG_EXACT", "{}", true, Some(("RG_EXACT", "{}", 7))),
            row("b", "RG_EXACT", "{\"scope\":\"x\"}", false, None),
            row("c", "READ_SLICE", "{}", false, None),
        ];
        let json = attribute_costs(&rows).unwrap();
        assert_eq!(json.matches("\"calls\":1").count(), 1);
        assert_eq!(json.matches("\"status\":\"cost_unavailable\"").count(), 2);
    }

    #[test]
    fn selected_receipt_must_match_the_chosen_op_and_target() {
        let rows = vec![row(
            "a",
            "RG_EXACT",
            "{\"scope\":\"src\"}",
            true,
            Some(("RG_CONFIG", "{\"scope\":\"src\"}", 5)),
        )];
        let err = attribute_costs(&rows).unwrap_err();
        assert!(
            err.starts_with("COST_RECEIPT_ATTRIBUTION_INCONSISTENT"),
            "{err}"
        );
    }

    #[test]
    fn missing_or_duplicate_receipts_stop_instead_of_padding_zero() {
        let missing = vec![row("a", "RG_EXACT", "{}", true, None)];
        assert!(attribute_costs(&missing)
            .unwrap_err()
            .starts_with("COST_RECEIPT_ATTRIBUTION_INCONSISTENT"));
        let duplicate = vec![
            row("a", "RG_EXACT", "{}", true, Some(("RG_EXACT", "{}", 3))),
            row("b", "RG_CONFIG", "{}", false, Some(("RG_CONFIG", "{}", 4))),
        ];
        assert!(attribute_costs(&duplicate)
            .unwrap_err()
            .starts_with("COST_RECEIPT_ATTRIBUTION_INCONSISTENT"));
        let ambiguous = vec![
            row("a", "RG_EXACT", "{}", true, Some(("RG_EXACT", "{}", 3))),
            row("b", "RG_CONFIG", "{}", true, None),
        ];
        assert!(attribute_costs(&ambiguous)
            .unwrap_err()
            .starts_with("COST_RECEIPT_ATTRIBUTION_INCONSISTENT"));
    }

    #[test]
    fn candidate_snapshot_keeps_gate_null_and_lossless_features() {
        use super::candidates_snapshot;
        use crate::encoder64::AtomicOp;
        use crate::encoder64::CandidateTargetFeatures;
        use crate::rg_exec::CandidateAction;
        let cand = CandidateAction {
            op: AtomicOp::StopIncomplete,
            target_arg: "null".into(),
            candidate_ref: "STOP_INCOMPLETE::null".into(),
            target_features: CandidateTargetFeatures::default(),
        };
        let mut features = [0.0f64; 64];
        features[0] = 1.0 / 3.0;
        let json = candidates_snapshot(&[cand.clone()], &[(features, 0.25)]).unwrap();
        assert!(json.starts_with("[{\"cand_ref\":\"STOP_INCOMPLETE::null\",\"op\":\"STOP_INCOMPLETE\",\"target_arg\":\"null\",\"features\":["));
        assert!(json.ends_with("],\"gate\":null}]"));
        assert!(
            json.contains(&features[0].to_string()),
            "features keep the shortest round-trip decimal"
        );
        assert!(candidates_snapshot(&[cand], &[])
            .unwrap_err()
            .contains("CANDIDATE_SNAPSHOT_RANK_MISMATCH"));
    }
}
