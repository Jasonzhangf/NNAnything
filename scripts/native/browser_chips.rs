// One compiled plan per phase. No database or driver effects inside these decisions.
use super::{
    browser_features, browser_tables, candidates_with_timer, nnbin, rank_allowed, ActionCandidate,
    DecisionContext, ParsedDriverFrame,
};
use pipeline_runtime::ontology::{bind_chips, Chip, CompiledChain, Effect};
use std::ops::ControlFlow::{Break, Continue};
use std::sync::LazyLock;

pub enum Observation {
    Frame { conditional: bool, retries: i64 },
    Facts { empty: bool, exhausted: bool },
}

pub static OBSERVE: LazyLock<
    Result<CompiledChain<ParsedDriverFrame, Observation, &'static str, 2>, String>,
> = LazyLock::new(|| {
    bind_chips::<ParsedDriverFrame, Observation, _, 2>(
        "browser.observe",
        "frame",
        "plan",
        [
            Chip::new("foreground", "frame", "facts", Effect::Pure, |p, state| {
                let Observation::Frame {
                    conditional,
                    retries,
                } = state
                else {
                    return Err("EXPECTED_FRAME".into());
                };
                let f = &p.frame;
                let empty = p.elements.is_empty()
                    && !p.has_foreground_text
                    && p.visible_texts.is_empty()
                    && !f.has_blocking_modal
                    && !f.has_auth_barrier
                    && !f.has_payment_barrier
                    && !f.has_captcha_barrier
                    && !f.visual_loading
                    && f.inflight_mutations == 0
                    && f.max_scroll_y == 0.0
                    && !f.unassessed_blocking_gap
                    && !conditional;
                Ok(Continue(Observation::Facts {
                    empty,
                    exhausted: retries >= browser_tables::MAX_CONSECUTIVE_WAITS,
                }))
            }),
            Chip::new(
                "observation_policy",
                "facts",
                "plan",
                Effect::Pure,
                |_, state| {
                    let Observation::Facts { empty, exhausted } = state else {
                        return Err("EXPECTED_OBSERVATION_FACTS".into());
                    };
                    browser_tables::observation_plan(empty, exhausted).map(Break)
                },
            ),
        ],
    )
    .map_err(|e| e.to_string())
});

pub struct Decision<'a> {
    pub context: DecisionContext,
    pub armed: bool,
    pub restriction: Option<(browser_tables::StatusDecision, String)>,
    pub model: &'a nnbin::Model,
}

pub enum Stage {
    Start,
    Candidates(Vec<ActionCandidate>),
    Eligible(Vec<ActionCandidate>),
}

pub fn decisions<'a>(
) -> Result<CompiledChain<Decision<'a>, Stage, (Vec<ActionCandidate>, usize), 3>, String> {
    bind_chips::<Decision, Stage, _, 3>(
        "browser.decide",
        "viewport",
        "choice",
        [
            Chip::new(
                "enumerate",
                "viewport",
                "candidates",
                Effect::Pure,
                |d, state| {
                    let Stage::Start = state else {
                        return Err("EXPECTED_VIEWPORT".into());
                    };
                    Ok(Continue(Stage::Candidates(candidates_with_timer(
                        &d.context, d.armed,
                    ))))
                },
            ),
            Chip::new(
                "restrict",
                "candidates",
                "eligible",
                Effect::Pure,
                |d, state| {
                    let Stage::Candidates(mut candidates) = state else {
                        return Err("EXPECTED_CANDIDATES".into());
                    };
                    if let Some((decision, target)) = &d.restriction {
                        browser_features::restrict_status(&mut candidates, *decision, target);
                    }
                    Ok(Continue(Stage::Eligible(candidates)))
                },
            ),
            Chip::new("rank", "eligible", "choice", Effect::Pure, |d, state| {
                let Stage::Eligible(candidates) = state else {
                    return Err("EXPECTED_ELIGIBLE".into());
                };
                let index = rank_allowed(d.model, &candidates)?;
                Ok(Break((candidates, index)))
            }),
        ],
    )
    .map_err(|e| e.to_string())
}

// Keep evidence checks separate from the write. An incomplete witness never produces gold.
use super::browser_schema::SqlParam;
pub enum Witness {
    Receipt(Option<((String, String), bool)>),
    Facts {
        legal: bool,
        achieved: bool,
        progressed: bool,
        executed: bool,
    },
}
pub type Label = Result<(), &'static str>;
pub fn witness(row: &[SqlParam; 13], actions: &[(String, String)], gates: &[bool]) -> Witness {
    let index = row[3].as_i64() as usize;
    Witness::Receipt(actions.get(index).cloned().zip(gates.get(index).copied()))
}

pub fn supervision() -> Result<CompiledChain<[SqlParam; 13], Witness, Label, 2>, String> {
    bind_chips::<[SqlParam; 13], Witness, Label, 2>(
        "browser.supervise",
        "receipt",
        "label",
        [
            Chip::new(
                "bind_evidence",
                "receipt",
                "facts",
                Effect::Pure,
                |r, state| {
                    let Witness::Receipt(selected) = state else {
                        return Err("EXPECTED_RECEIPT".into());
                    };
                    if !matches!(r[6], SqlParam::Int(1)) || !matches!(r[7], SqlParam::Int(0)) {
                        return Ok(Break(Err("OBSERVATION_INCOMPLETE")));
                    }
                    let Some(((op, target), allowed)) = selected else {
                        return Ok(Break(Err("INVALID_CHOSEN_IDX")));
                    };
                    use nn_native::policy::Action;
                    let chosen = Action { op: r[4].as_str(), target: r[12].as_str() };
                    let candidate = Action { op: &op, target: &target };
                    Ok(Continue(Witness::Facts {
                        legal: allowed && chosen == candidate,
                        achieved: r[8].as_str() == "Achieved",
                        progressed: r[9].as_i64() == 1,
                        executed: r[10].as_str() == "executed" && matches!(r[11], SqlParam::Int(0)),
                    }))
                },
            ),
            Chip::new("admit", "facts", "label", Effect::Pure, |_, state| {
                let Witness::Facts {
                    legal,
                    achieved,
                    progressed,
                    executed,
                } = state
                else {
                    return Err("EXPECTED_WITNESS".into());
                };
                let allowed = browser_tables::supervise(legal, achieved, progressed, executed)?;
                Ok(Break(pipeline_runtime::ontology::gate::require(
                    allowed,
                    "NO_CAUSAL_PROGRESS_WITNESS",
                )))
            }),
        ],
    )
    .map_err(|e| e.to_string())
}
