// Each pass consumes exactly one observed boundary. Only the caller advances the budget.
use crate::encoder64::{encode_candidate_64, features_to_blob, AtomicOp, TableGlobalStats};
use crate::nnbin::Model;
use crate::rg_exec::{execute_atomic_operator, CandidateAction, EpisodeMeta};
use crate::sqlite::Db;
use crate::table_policy::{enumerate_table_candidates, query_table_global_stats};
use crate::{now_ms, save_policy_state};
use pipeline_runtime::ontology::{Chip, Effect, StaticChain};
use std::ops::ControlFlow::{self, Break, Continue};

pub struct Query<'a> {
    pub db: &'a Db,
    pub model: &'a Model,
    pub ep: EpisodeMeta,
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
    let facts = match previous {
        Some(post) => post,
        None => query_table_global_stats(q.db, &q.ep, q.ep.steps_executed)?,
    };
    Ok(Continue(Stage::Observed(facts)))
}

fn enumerate(q: &Query, stage: Stage) -> Step {
    let Stage::Observed(facts) = stage else {
        return Err("EXPECTED_FACTS".into());
    };
    let (candidates, abstention) = enumerate_table_candidates(q.db, &q.ep, &facts)?;
    if candidates.is_empty() {
        return Ok(Break(Outcome::Stop(
            "incomplete",
            Some("NO_ENABLED_CANDIDATES"),
        )));
    }
    Ok(Continue(Stage::Enabled(Options {
        facts,
        candidates,
        abstention,
    })))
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

fn record(q: &Query, stage: Stage) -> Step {
    let Stage::Ranked(mut options, scores, best) = stage else {
        return Err("EXPECTED_RANKED".into());
    };
    let ep = &q.ep;
    let step = ep.steps_executed;
    let recorded = q.db.with_tx(|| {
        if step == 0 {
            save_policy_state(q.db, &ep.run_id, step, &options.facts)?;
        }
        for (i, cand) in options.candidates.iter().enumerate() {
            let (features, score) = &scores[i];
            q.db.prepare(
                "INSERT INTO decision_steps (
                   run_id, step_idx, cand_idx, candidate_ref, op, target_arg,
                   features_blob, model_score, is_selected, gate_refused
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, NULL)",
            )?
            .bind_text(1, &ep.run_id)?
            .bind_i64(2, step as i64)?
            .bind_i64(3, i as i64)?
            .bind_text(4, &cand.candidate_ref)?
            .bind_text(5, cand.op.as_str())?
            .bind_text(6, &cand.target_arg)?
            .bind_blob(7, &features_to_blob(features))?
            .bind_f64(8, *score)?
            .bind_i64(9, i64::from(i == best))?
            .exec_done()?;
        }
        Ok(())
    });
    if let Err(error) = recorded {
        return Ok(Break(Outcome::StateFailed {
            executed: false,
            error,
        }));
    }
    let selected = options.candidates.swap_remove(best);
    Ok(match selected.op {
        AtomicOp::StopAchieved => Break(Outcome::Stop("achieved", None)),
        AtomicOp::StopNotFound => Break(Outcome::Stop("not_found", None)),
        AtomicOp::StopIncomplete => Break(Outcome::Stop("incomplete", options.abstention)),
        _ => Continue(Stage::Selected(selected)),
    })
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

fn post(q: &Query, stage: Stage) -> Step {
    let Stage::Executed(id) = stage else {
        return Err("EXPECTED_RECEIPT".into());
    };
    let ep = &q.ep;
    let boundary = ep.steps_executed + 1;
    // Preserve the committed action link even when the next observation fails.
    let capture = || -> Result<TableGlobalStats, String> {
        q.db.prepare("UPDATE decision_steps SET receipt_id = ?1 WHERE run_id = ?2 AND step_idx = ?3 AND is_selected = 1")?
            .bind_text(1, &id)?
            .bind_text(2, &ep.run_id)?
            .bind_i64(3, ep.steps_executed as i64)?
            .exec_done()?;
        let facts = query_table_global_stats(q.db, ep, boundary)?;
        save_policy_state(q.db, &ep.run_id, boundary, &facts)?;
        Ok(facts)
    };
    Ok(Break(match capture() {
        Ok(facts) => Outcome::Next(facts),
        Err(error) => Outcome::StateFailed {
            executed: true,
            error,
        },
    }))
}
