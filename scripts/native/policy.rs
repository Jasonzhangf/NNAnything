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
