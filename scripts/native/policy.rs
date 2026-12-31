// Pure policy primitives shared by both native chip chains.
use crate::nnbin::{forward_mlp64, Model};
use std::borrow::Borrow;

#[derive(PartialEq, Eq)]
pub struct Action<'a> {
    pub op: &'a str,
    pub target: &'a str,
}

/// Preserve snapshot indices and first-wins ties. Disabled slots have no score.
pub fn rank64<F: Borrow<[f64; 64]>>(
    model: &Model,
    slots: impl IntoIterator<Item = Option<F>>,
    mut record: impl FnMut(F, f64),
) -> Result<usize, &'static str> {
    let mut best = None;
    let mut high = f64::NEG_INFINITY;
    for (index, slot) in slots.into_iter().enumerate() {
        let Some(vector) = slot else { continue };
        let score = forward_mlp64(model, vector.borrow());
        if !score.is_finite() {
            return Err("NON_FINITE_MODEL_SCORE");
        }
        if score > high {
            best = Some(index);
            high = score;
        }
        record(vector, score);
    }
    best.ok_or("NO_ELIGIBLE_ACTION")
}

/// FiLM goal-conditioned ranking over 64-dim split-slot candidate vectors.
/// Preserves snapshot indices, first-wins ties, and fail-closed non-finite rejection.
pub fn rank64_film<F: Borrow<[f64; 64]>>(
    model: &Model,
    goal: &[f64],
    slots: impl IntoIterator<Item = Option<F>>,
    mut record: impl FnMut(F, f64),
) -> Result<usize, &'static str> {
    let mut best = None;
    let mut high = f64::NEG_INFINITY;
    for (index, slot) in slots.into_iter().enumerate() {
        let Some(vector) = slot else { continue };
        let score = if model.film_flags == 0 {
            forward_mlp64(model, vector.borrow())
        } else {
            crate::film::forward_raw(model, vector.borrow(), goal)
                .map_err(|_| "FILM_GOAL_DIM_MISMATCH")?
        };
        if !score.is_finite() {
            return Err("NON_FINITE_MODEL_SCORE");
        }
        if score > high {
            best = Some(index);
            high = score;
        }
        record(vector, score);
    }
    best.ok_or("NO_ELIGIBLE_ACTION")
}

#[test]
fn preserves_slots_ties_and_invalid_scores() {
    let mut model = crate::nnbin::create_xavier_model(1, "test", "1");
    let v = [0.; 64];
    let mut count = 0;
    assert_eq!(
        rank64(&model, [None, Some(v), Some(v)], |_, _| count += 1),
        Ok(1)
    );
    assert_eq!(count, 2);
    model.bout = f64::INFINITY;
    assert_eq!(
        rank64(&model, [None::<&[f64; 64]>], |_, _| panic!()),
        Err("NO_ELIGIBLE_ACTION")
    );
    assert_eq!(
        rank64(&model, [Some(&v)], |_, _| panic!()),
        Err("NON_FINITE_MODEL_SCORE")
    );
}

#[test]
fn rank64_film_flips_winner_with_goal_and_rejects_bad_goal_dim() {
    let mut v2 = crate::nnbin::migrate_v1_to_v2(&crate::nnbin::create_xavier_model(7, "chip", "1"));
    v2.w1.fill(0.0);
    v2.b1.fill(0.0);
    v2.w2.fill(0.0);
    v2.b2.fill(0.0);
    v2.wout.fill(0.0);
    v2.bout = 0.0;
    // Hidden unit 0 tracks x[20] (cand A); hidden unit 1 tracks x[21] (cand B).
    v2.w1[20] = 1.0;
    v2.w1[64 + 21] = 1.0;
    v2.w2[0] = 1.0;
    v2.w2[64 + 1] = 1.0;
    v2.wout[0] = 1.0;
    v2.wout[1] = 1.0;
    // FiLM L1 modulates unit 0 up under g[0]=1 and unit 1 up under g[1]=1.
    v2.wg1[0] = 2.0;
    v2.wg1[16 + 1] = 2.0;

    let mut cand_a = [0.0f64; 64];
    cand_a[20] = 1.0;
    let mut cand_b = [0.0f64; 64];
    cand_b[21] = 1.0;

    let mut g_a = [0.0f64; 16];
    g_a[0] = 1.0;
    let mut g_b = [0.0f64; 16];
    g_b[1] = 1.0;

    assert_eq!(rank64_film(&v2, &g_a, [Some(cand_a), Some(cand_b)], |_, _| {}), Ok(0));
    assert_eq!(rank64_film(&v2, &g_b, [Some(cand_a), Some(cand_b)], |_, _| {}), Ok(1));
    assert_eq!(
        rank64_film(&v2, &[0.0f64; 4], [Some(cand_a)], |_, _| {}),
        Err("FILM_GOAL_DIM_MISMATCH")
    );
}
