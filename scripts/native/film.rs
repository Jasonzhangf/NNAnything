// NNBIN001 v2 FiLM shared-trunk kernel:
// forward (z1=w1x+b1, gamma=1+Wg*g+bg, beta=Wb*g+bb, h=relu(gamma*z+beta)), analytic
// backpropagation for the listwise multi-positive loss L_group = logZ_pool - logZ_gold
// over competing groups (a masked legal pool of size > 1 with a proper gold subset),
// MAP/EWC anchoring with diagonal
// Fisher, fixed-ratio experience replay, and one-parameter temperature calibration.

use crate::nnbin::{self, Model, FILM_FLAG_L1, FILM_FLAG_L2, HIDDEN_DIM, INPUT_DIM};

#[derive(Clone, Debug)]
pub struct FilmGroup {
    pub group_ref: String,
    pub goal: Vec<f64>,
    pub candidates: Vec<nnbin::TrainCandidate>,
    pub weight: f64,
}

#[derive(Clone, Debug)]
pub struct LGroupStats {
    pub evaluated_groups: usize,
    pub skipped_groups: usize,
    pub total_weight: f64,
}

#[derive(Clone, Debug)]
pub struct Trace {
    pub z1: [f64; HIDDEN_DIM],
    pub gamma1: [f64; HIDDEN_DIM],
    pub beta1: [f64; HIDDEN_DIM],
    pub a1: [f64; HIDDEN_DIM],
    pub h1: [f64; HIDDEN_DIM],
    pub z2: [f64; HIDDEN_DIM],
    pub gamma2: [f64; HIDDEN_DIM],
    pub beta2: [f64; HIDDEN_DIM],
    pub a2: [f64; HIDDEN_DIM],
    pub h2: [f64; HIDDEN_DIM],
    pub score: f64,
}

#[derive(Clone, Debug)]
pub struct Grad {
    pub w1: Vec<f64>,
    pub b1: Vec<f64>,
    pub w2: Vec<f64>,
    pub b2: Vec<f64>,
    pub wout: Vec<f64>,
    pub bout: f64,
    pub wg1: Vec<f64>,
    pub bg1: Vec<f64>,
    pub wb1: Vec<f64>,
    pub bb1: Vec<f64>,
    pub wg2: Vec<f64>,
    pub bg2: Vec<f64>,
    pub wb2: Vec<f64>,
    pub bb2: Vec<f64>,
}

fn sigmoid(u: f64) -> f64 {
    if u >= 0.0 {
        1.0 / (1.0 + (-u).exp())
    } else {
        let e = u.exp();
        e / (1.0 + e)
    }
}

fn softplus_neg(u: f64) -> f64 {
    // log(1 + exp(-u))
    if u >= 0.0 {
        (-u).exp().ln_1p()
    } else {
        -u + u.exp().ln_1p()
    }
}

/// Candidates are already legal after masking; `allowed` marks only the gold subset.
/// A proper, nonempty subset gives a ranking signal, including one gold out of two.
pub fn is_competing(group: &FilmGroup) -> bool {
    let pool = group.candidates.len();
    let gold = group.candidates.iter().filter(|c| c.allowed).count();
    pool > 1 && gold > 0 && gold < pool && group.weight > 0.0
}

pub fn forward_trace(model: &Model, x: &[f64; 64], goal: &[f64]) -> Result<Trace, String> {
    if goal.len() != model.cond_dim {
        return Err(format!(
            "goal condition length {} does not match model cond_dim {}",
            goal.len(),
            model.cond_dim
        ));
    }
    let cond = model.cond_dim;
    let rows = cond * HIDDEN_DIM;
    if model.wg1.len() != rows
        || model.wb1.len() != rows
        || model.wg2.len() != rows
        || model.wb2.len() != rows
    {
        return Err("FiLM generator weight shape mismatch".to_string());
    }
    let mut z1 = [0.0f64; HIDDEN_DIM];
    let mut gamma1 = [1.0f64; HIDDEN_DIM];
    let mut beta1 = [0.0f64; HIDDEN_DIM];
    let mut a1 = [0.0f64; HIDDEN_DIM];
    let mut h1 = [0.0f64; HIDDEN_DIM];
    for i in 0..HIDDEN_DIM {
        let base = i * INPUT_DIM;
        let mut s = model.b1[i];
        for j in 0..INPUT_DIM {
            s += model.w1[base + j] * x[j];
        }
        z1[i] = s;
        let mut gm = 1.0f64;
        let mut bt = 0.0f64;
        if model.film_flags & FILM_FLAG_L1 != 0 {
            let fbase = i * cond;
            for c in 0..cond {
                gm += model.wg1[fbase + c] * goal[c];
                bt += model.wb1[fbase + c] * goal[c];
            }
            gm += model.bg1[i];
            bt += model.bb1[i];
        }
        gamma1[i] = gm;
        beta1[i] = bt;
        let av = gm * s + bt;
        a1[i] = av;
        h1[i] = if av > 0.0 { av } else { 0.0 };
    }

    let mut z2 = [0.0f64; HIDDEN_DIM];
    let mut gamma2 = [1.0f64; HIDDEN_DIM];
    let mut beta2 = [0.0f64; HIDDEN_DIM];
    let mut a2 = [0.0f64; HIDDEN_DIM];
    let mut h2 = [0.0f64; HIDDEN_DIM];
    for i in 0..HIDDEN_DIM {
        let base = i * HIDDEN_DIM;
        let mut s = model.b2[i];
        for j in 0..HIDDEN_DIM {
            s += model.w2[base + j] * h1[j];
        }
        z2[i] = s;
        let mut gm = 1.0f64;
        let mut bt = 0.0f64;
        if model.film_flags & FILM_FLAG_L2 != 0 {
            let fbase = i * cond;
            for c in 0..cond {
                gm += model.wg2[fbase + c] * goal[c];
                bt += model.wb2[fbase + c] * goal[c];
            }
            gm += model.bg2[i];
            bt += model.bb2[i];
        }
        gamma2[i] = gm;
        beta2[i] = bt;
        let av = gm * s + bt;
        a2[i] = av;
        h2[i] = if av > 0.0 { av } else { 0.0 };
    }

    let mut score = model.bout;
    for i in 0..HIDDEN_DIM {
        score += model.wout[i] * h2[i];
    }
    Ok(Trace { z1, gamma1, beta1, a1, h1, z2, gamma2, beta2, a2, h2, score })
}

/// Raw logit (never a calibrated probability).
pub fn forward_raw(model: &Model, x: &[f64; 64], goal: &[f64]) -> Result<f64, String> {
    Ok(forward_trace(model, x, goal)?.score)
}

fn scale_grad(g: &mut Grad, s: f64) {
    for v in [
        &mut g.w1,
        &mut g.b1,
        &mut g.w2,
        &mut g.b2,
        &mut g.wout,
        &mut g.wg1,
        &mut g.bg1,
        &mut g.wb1,
        &mut g.bb1,
        &mut g.wg2,
        &mut g.bg2,
        &mut g.wb2,
        &mut g.bb2,
    ] {
        for x in v.iter_mut() {
            *x *= s;
        }
    }
    g.bout *= s;
}

/// Accumulate d(L)/d(params) * ds for one candidate with score derivative `ds`.
pub fn backward_accum(model: &Model, tr: &Trace, x: &[f64; 64], goal: &[f64], ds: f64, grad: &mut Grad) {
    let cond = model.cond_dim;
    grad.bout += ds;

    let mut d_a2 = [0.0f64; HIDDEN_DIM];
    for i in 0..HIDDEN_DIM {
        grad.wout[i] += ds * tr.h2[i];
        if tr.a2[i] > 0.0 {
            d_a2[i] = ds * model.wout[i];
        }
    }
    // a2 = gamma2 * z2 + beta2
    let mut d_z2 = [0.0f64; HIDDEN_DIM];
    for i in 0..HIDDEN_DIM {
        let da = d_a2[i];
        if da == 0.0 {
            continue;
        }
        d_z2[i] = da * tr.gamma2[i];
        if model.film_flags & FILM_FLAG_L2 != 0 {
            let dg = da * tr.z2[i];
            grad.bg2[i] += dg;
            grad.bb2[i] += da;
            let fbase = i * cond;
            for c in 0..cond {
                grad.wg2[fbase + c] += dg * goal[c];
                grad.wb2[fbase + c] += da * goal[c];
            }
        }
    }
    // z2 = w2 * h1 + b2
    let mut d_h1 = [0.0f64; HIDDEN_DIM];
    for i in 0..HIDDEN_DIM {
        let dz = d_z2[i];
        if dz == 0.0 {
            continue;
        }
        grad.b2[i] += dz;
        let base = i * HIDDEN_DIM;
        for j in 0..HIDDEN_DIM {
            grad.w2[base + j] += dz * tr.h1[j];
            d_h1[j] += dz * model.w2[base + j];
        }
    }
    // a1 = gamma1 * z1 + beta1 ; h1 = relu(a1)
    for i in 0..HIDDEN_DIM {
        if tr.a1[i] <= 0.0 {
            continue;
        }
        let da = d_h1[i];
        if da == 0.0 {
            continue;
        }
        let dz = da * tr.gamma1[i];
        if model.film_flags & FILM_FLAG_L1 != 0 {
            let dg = da * tr.z1[i];
            grad.bg1[i] += dg;
            grad.bb1[i] += da;
            let fbase = i * cond;
            for c in 0..cond {
                grad.wg1[fbase + c] += dg * goal[c];
                grad.wb1[fbase + c] += da * goal[c];
            }
        }
        grad.b1[i] += dz;
        let base = i * INPUT_DIM;
        for j in 0..INPUT_DIM {
            grad.w1[base + j] += dz * x[j];
        }
    }
}

impl Grad {
    pub fn zeros(model: &Model) -> Grad {
        let rows = model.cond_dim * HIDDEN_DIM;
        Grad {
            w1: vec![0.0; INPUT_DIM * HIDDEN_DIM],
            b1: vec![0.0; HIDDEN_DIM],
            w2: vec![0.0; HIDDEN_DIM * HIDDEN_DIM],
            b2: vec![0.0; HIDDEN_DIM],
            wout: vec![0.0; HIDDEN_DIM],
            bout: 0.0,
            wg1: vec![0.0; rows],
            bg1: vec![0.0; HIDDEN_DIM],
            wb1: vec![0.0; rows],
            bb1: vec![0.0; HIDDEN_DIM],
            wg2: vec![0.0; rows],
            bg2: vec![0.0; HIDDEN_DIM],
            wb2: vec![0.0; rows],
            bb2: vec![0.0; HIDDEN_DIM],
        }
    }

    pub fn flatten(&self) -> Vec<f64> {
        let mut out = Vec::new();
        out.extend_from_slice(&self.w1);
        out.extend_from_slice(&self.b1);
        out.extend_from_slice(&self.w2);
        out.extend_from_slice(&self.b2);
        out.extend_from_slice(&self.wout);
        out.push(self.bout);
        out.extend_from_slice(&self.wg1);
        out.extend_from_slice(&self.bg1);
        out.extend_from_slice(&self.wb1);
        out.extend_from_slice(&self.bb1);
        out.extend_from_slice(&self.wg2);
        out.extend_from_slice(&self.bg2);
        out.extend_from_slice(&self.wb2);
        out.extend_from_slice(&self.bb2);
        out
    }
}

/// Flatten all v2 parameters in canonical tensor order (trunk then L1 FiLM then L2 FiLM).
pub fn flatten(model: &Model) -> Vec<f64> {
    let mut out = Vec::new();
    out.extend_from_slice(&model.w1);
    out.extend_from_slice(&model.b1);
    out.extend_from_slice(&model.w2);
    out.extend_from_slice(&model.b2);
    out.extend_from_slice(&model.wout);
    out.push(model.bout);
    out.extend_from_slice(&model.wg1);
    out.extend_from_slice(&model.bg1);
    out.extend_from_slice(&model.wb1);
    out.extend_from_slice(&model.bb1);
    out.extend_from_slice(&model.wg2);
    out.extend_from_slice(&model.bg2);
    out.extend_from_slice(&model.wb2);
    out.extend_from_slice(&model.bb2);
    out
}

/// Rebuild a model with flat parameters. Tensor layout must match `flatten`.
pub fn unflatten(template: &Model, theta: &[f64]) -> Result<Model, String> {
    let expected = flatten(template).len();
    if theta.len() != expected {
        return Err(format!("flat parameter length {} != expected {expected}", theta.len()));
    }
    let mut m = template.clone();
    let mut off = 0usize;
    let take = |n: usize, off: &mut usize| -> Vec<f64> {
        let v = theta[*off..*off + n].to_vec();
        *off += n;
        v
    };
    let n_rows = template.cond_dim * HIDDEN_DIM;
    m.w1 = take(INPUT_DIM * HIDDEN_DIM, &mut off);
    m.b1 = take(HIDDEN_DIM, &mut off);
    m.w2 = take(HIDDEN_DIM * HIDDEN_DIM, &mut off);
    m.b2 = take(HIDDEN_DIM, &mut off);
    m.wout = take(HIDDEN_DIM, &mut off);
    m.bout = theta[off];
    off += 1;
    m.wg1 = take(n_rows, &mut off);
    m.bg1 = take(HIDDEN_DIM, &mut off);
    m.wb1 = take(n_rows, &mut off);
    m.bb1 = take(HIDDEN_DIM, &mut off);
    m.wg2 = take(n_rows, &mut off);
    m.bg2 = take(HIDDEN_DIM, &mut off);
    m.wb2 = take(n_rows, &mut off);
    m.bb2 = take(HIDDEN_DIM, &mut off);
    Ok(m)
}

/// Listwise multi-positive competing-group loss `L_group = mean(logZ_pool - logZ_gold)`
/// with its analytic gradient, where `logZ_pool` runs over the masked legal pool and
/// `logZ_gold` over the gold subset of that pool. Groups with a pool of one candidate, a
/// pool without gold, and pools whose gold subset covers the whole pool (identically zero
/// loss) are excluded from both numerator and denominator; they are reported in
/// `LGroupStats::skipped_groups`.
pub fn l_group_loss_and_grad(
    model: &Model,
    groups: &[FilmGroup],
) -> Result<(f64, Grad, LGroupStats), String> {
    let mut grad = Grad::zeros(model);
    let mut total_w = 0.0f64;
    let mut weighted_loss = 0.0f64;
    let mut evaluated = 0usize;
    let mut skipped = 0usize;
    for group in groups {
        if !is_competing(group) {
            skipped += 1;
            continue;
        }
        evaluated += 1;
        total_w += group.weight;
        let mut traces = Vec::with_capacity(group.candidates.len());
        for c in &group.candidates {
            traces.push(forward_trace(model, &c.features, &group.goal)?);
        }
        let scores: Vec<f64> = traces.iter().map(|t| t.score).collect();
        let l_all = nnbin::log_sum_exp(&scores);
        let allowed_scores: Vec<f64> = group
            .candidates
            .iter()
            .enumerate()
            .filter_map(|(i, c)| if c.allowed { Some(scores[i]) } else { None })
            .collect();
        let l_allow = nnbin::log_sum_exp(&allowed_scores);
        // logZ(pool)-logZ(gold) as log1p of the non-gold mass ratio avoids
        // cancellation when the excluded candidates have very small probability.
        let max_allowed = allowed_scores.iter().copied().fold(f64::NEG_INFINITY, f64::max);
        let pool_shifted: f64 = scores.iter().map(|s| (s - max_allowed).exp()).sum();
        let gold_shifted: f64 = allowed_scores.iter().map(|s| (s - max_allowed).exp()).sum();
        let excluded_shifted = pool_shifted - gold_shifted;
        let stable_loss = (excluded_shifted / gold_shifted).ln_1p();
        debug_assert!((stable_loss - (l_all - l_allow)).abs() < 1e-12);
        weighted_loss += stable_loss * group.weight;
        for (i, c) in group.candidates.iter().enumerate() {
            let p_all = (scores[i] - l_all).exp();
            let p_allow = if c.allowed { (scores[i] - l_allow).exp() } else { 0.0 };
            let ds = group.weight * (p_all - p_allow);
            if ds != 0.0 {
                backward_accum(model, &traces[i], &c.features, &group.goal, ds, &mut grad);
            }
        }
    }
    if evaluated == 0 {
        return Ok((
            0.0,
            grad,
            LGroupStats { evaluated_groups: 0, skipped_groups: skipped, total_weight: 0.0 },
        ));
    }
    let inv = 1.0 / total_w;
    scale_grad(&mut grad, inv);
    Ok((
        weighted_loss * inv,
        grad,
        LGroupStats { evaluated_groups: evaluated, skipped_groups: skipped, total_weight: total_w },
    ))
}

pub fn l_group_loss(model: &Model, groups: &[FilmGroup]) -> Result<(f64, LGroupStats), String> {
    let (loss, _, stats) = l_group_loss_and_grad(model, groups)?;
    Ok((loss, stats))
}

/// MAP (F_k = 1.0 for every parameter) or EWC (diagonal Fisher F_k) weight anchor:
/// L_anchor = lambda * SUM_k F_k * (theta_k - theta_prev_k)^2.
#[derive(Clone, Debug)]
pub struct Anchor {
    pub theta: Vec<f64>,
    pub fisher_diag: Vec<f64>,
    pub lambda: f64,
}

pub fn map_anchor(model: &Model, lambda: f64) -> Anchor {
    let theta = flatten(model);
    Anchor { fisher_diag: vec![1.0; theta.len()], theta, lambda }
}

/// Per-competing-group gradient of `L_group(group)`; Fisher diagonal is the mean of squared
/// per-group gradients over anchor groups (diagonal empirical Fisher).
pub fn fisher_diagonal(model: &Model, anchor_groups: &[FilmGroup]) -> Result<Vec<f64>, String> {
    let n = flatten(model).len();
    let mut fisher = vec![0.0f64; n];
    let mut count = 0usize;
    for group in anchor_groups {
        if !is_competing(group) {
            continue;
        }
        let mut grad = Grad::zeros(model);
        let mut traces = Vec::with_capacity(group.candidates.len());
        for c in &group.candidates {
            traces.push(forward_trace(model, &c.features, &group.goal)?);
        }
        let scores: Vec<f64> = traces.iter().map(|t| t.score).collect();
        let l_all = nnbin::log_sum_exp(&scores);
        let allowed_scores: Vec<f64> = group
            .candidates
            .iter()
            .enumerate()
            .filter_map(|(i, c)| if c.allowed { Some(scores[i]) } else { None })
            .collect();
        let l_allow = nnbin::log_sum_exp(&allowed_scores);
        for (i, c) in group.candidates.iter().enumerate() {
            let p_all = (scores[i] - l_all).exp();
            let p_allow = if c.allowed { (scores[i] - l_allow).exp() } else { 0.0 };
            let ds = p_all - p_allow;
            if ds != 0.0 {
                backward_accum(model, &traces[i], &c.features, &group.goal, ds, &mut grad);
            }
        }
        let flat = grad.flatten();
        for k in 0..n {
            let g = flat[k] * group.weight;
            fisher[k] += g * g;
        }
        count += 1;
    }
    if count == 0 {
        return Err("no competing anchor group available for Fisher diagonal".to_string());
    }
    for f in fisher.iter_mut() {
        *f /= count as f64;
    }
    Ok(fisher)
}

pub fn ewc_anchor(model: &Model, anchor_groups: &[FilmGroup], lambda: f64) -> Result<Anchor, String> {
    let theta = flatten(model);
    let fisher_diag = fisher_diagonal(model, anchor_groups)?;
    Ok(Anchor { theta, fisher_diag, lambda })
}

fn anchor_check(model: &Model, anchor: &Anchor) -> Result<Vec<f64>, String> {
    let theta = flatten(model);
    if anchor.theta.len() != theta.len() || anchor.fisher_diag.len() != theta.len() {
        return Err(format!(
            "anchor parameter length mismatch: theta {} fisher {} model {}",
            anchor.theta.len(),
            anchor.fisher_diag.len(),
            theta.len()
        ));
    }
    Ok(theta)
}

pub fn anchor_penalty(model: &Model, anchor: &Anchor) -> Result<f64, String> {
    let theta = anchor_check(model, anchor)?;
    let mut p = 0.0f64;
    for k in 0..theta.len() {
        let d = theta[k] - anchor.theta[k];
        p += anchor.fisher_diag[k] * d * d;
    }
    Ok(anchor.lambda * p)
}

pub fn anchor_grad_flat(model: &Model, anchor: &Anchor) -> Result<Vec<f64>, String> {
    let theta = anchor_check(model, anchor)?;
    let mut g = vec![0.0f64; theta.len()];
    for k in 0..theta.len() {
        g[k] = 2.0 * anchor.lambda * anchor.fisher_diag[k] * (theta[k] - anchor.theta[k]);
    }
    Ok(g)
}

/// Total objective `L_group + lambda * SUM_k F_k (theta_k - theta_prev_k)^2` and gradient.
pub fn total_loss_and_grad(
    model: &Model,
    groups: &[FilmGroup],
    anchor: Option<&Anchor>,
) -> Result<(f64, Vec<f64>), String> {
    let (loss, grad, _) = l_group_loss_and_grad(model, groups)?;
    let mut flat = grad.flatten();
    let mut total = loss;
    if let Some(a) = anchor {
        total += anchor_penalty(model, a)?;
        let ag = anchor_grad_flat(model, a)?;
        for k in 0..flat.len() {
            flat[k] += ag[k];
        }
    }
    Ok((total, flat))
}

/// Evaluate the total objective at an arbitrary flat parameter vector (used for finite
/// difference verification of MAP/EWC anchoring and replay objectives).
pub fn total_loss_flat(
    theta: &[f64],
    template: &Model,
    groups: &[FilmGroup],
    anchor: Option<&Anchor>,
) -> Result<f64, String> {
    let model = unflatten(template, theta)?;
    let (loss, _, _) = l_group_loss_and_grad(&model, groups)?;
    let mut total = loss;
    if let Some(a) = anchor {
        total += anchor_penalty(&model, a)?;
    }
    Ok(total)
}

/// Fixed-ratio experience replay mix: new groups keep `1 - old_ratio` of the total weight
/// and old anchor groups receive `old_ratio`, preserving relative weights inside each set.
pub fn replay_mix(
    new_groups: &[FilmGroup],
    anchor_groups: &[FilmGroup],
    old_ratio: f64,
) -> Result<Vec<FilmGroup>, String> {
    if !(0.0..1.0).contains(&old_ratio) {
        return Err(format!("replay old_ratio must be in [0,1): {old_ratio}"));
    }
    let mut out: Vec<FilmGroup> = new_groups.to_vec();
    for g in out.iter_mut() {
        g.weight *= 1.0 - old_ratio;
    }
    for g in anchor_groups {
        let mut gg = g.clone();
        gg.weight *= old_ratio;
        out.push(gg);
    }
    Ok(out)
}

#[derive(Clone, Debug)]
pub struct FilmTrainConfig {
    pub epochs: usize,
    pub lr: f64,
    pub anchor: Option<Anchor>,
    pub stop_loss: f64,
}

#[derive(Clone, Debug)]
pub struct FilmTrainOutcome {
    pub model: Model,
    pub initial_loss: f64,
    pub final_loss: f64,
    pub epochs_run: usize,
}

/// Adam trainer on the flattened parameter vector, inheriting from `base` (never from zero).
pub fn train_film(
    base: &Model,
    groups: &[FilmGroup],
    cfg: &FilmTrainConfig,
) -> Result<FilmTrainOutcome, String> {
    let mut theta = flatten(base);
    let n = theta.len();
    let mut model = base.clone();
    let (mut loss, mut grad) = total_loss_and_grad(&model, groups, cfg.anchor.as_ref())?;
    let mut m = vec![0.0f64; n];
    let mut v = vec![0.0f64; n];
    let beta1 = 0.9f64;
    let beta2 = 0.999f64;
    let eps = 1e-8f64;
    let initial_loss = loss;
    let mut epochs_run = 0usize;
    for epoch in 1..=cfg.epochs {
        if loss <= cfg.stop_loss {
            break;
        }
        let bc1 = 1.0 - beta1.powi(epoch as i32);
        let bc2 = 1.0 - beta2.powi(epoch as i32);
        for k in 0..n {
            let g = grad[k];
            m[k] = beta1 * m[k] + (1.0 - beta1) * g;
            v[k] = beta2 * v[k] + (1.0 - beta2) * g * g;
            theta[k] -= cfg.lr * (m[k] / bc1) / ((v[k] / bc2).sqrt() + eps);
        }
        model = unflatten(base, &theta)?;
        (loss, grad) = total_loss_and_grad(&model, groups, cfg.anchor.as_ref())?;
        epochs_run = epoch;
    }
    Ok(FilmTrainOutcome { model, initial_loss, final_loss: loss, epochs_run })
}

#[test]
fn film_stops_at_first_threshold_hit_without_an_extra_update() {
    let base = nnbin::migrate_v1_to_v2(&nnbin::create_xavier_model(64, "stop", "1"));
    let groups = [FilmGroup {
        group_ref: "stop".into(),
        goal: vec![0.0; base.cond_dim],
        candidates: vec![
            nnbin::TrainCandidate { candidate_ref: "gold".into(), features: [1.0; INPUT_DIM], allowed: true },
            nnbin::TrainCandidate { candidate_ref: "other".into(), features: [-1.0; INPUT_DIM], allowed: false },
        ],
        weight: 1.0,
    }];
    let cfg = FilmTrainConfig { epochs: 1, lr: 0.001, anchor: None, stop_loss: 0.0 };
    let first = train_film(&base, &groups, &cfg).unwrap();
    assert!(first.final_loss < first.initial_loss);
    let extended = FilmTrainConfig { epochs: 4, stop_loss: first.final_loss, ..cfg };
    let stopped = train_film(&base, &groups, &extended).unwrap();
    let unchanged = flatten(&stopped.model) == flatten(&first.model);
    assert_eq!((stopped.epochs_run, unchanged), (1, true));
    assert_eq!(stopped.final_loss, first.final_loss);
}

// ---------------- One-parameter temperature calibration ----------------

#[derive(Clone, Debug)]
pub struct CalibrationItem {
    pub logits: [f64; 2],
    pub label: usize,
}

#[derive(Clone, Debug)]
pub struct CalibrationResult {
    pub temperature: f64,
    pub nll_before: f64,
    pub nll_after: f64,
    pub ece_before: f64,
    pub ece_after: f64,
    pub argmax_preserved: usize,
    pub total: usize,
}

fn signed_margin(item: &CalibrationItem) -> f64 {
    let other = 1 - item.label;
    item.logits[item.label] - item.logits[other]
}

/// NLL of the two-class softmax with temperature T over all items.
pub fn nll_at(items: &[CalibrationItem], temperature: f64) -> f64 {
    let mut sum = 0.0f64;
    for it in items {
        sum += softplus_neg(signed_margin(it) / temperature);
    }
    sum / items.len() as f64
}

fn d_nll_dt(items: &[CalibrationItem], t: f64) -> f64 {
    let mut sum = 0.0f64;
    for it in items {
        let d = signed_margin(it);
        let u = d / t;
        let p = sigmoid(u);
        sum += (1.0 - p) * d / (t * t);
    }
    sum / items.len() as f64
}

fn d2_nll_dt2(items: &[CalibrationItem], t: f64) -> f64 {
    let mut sum = 0.0f64;
    for it in items {
        let d = signed_margin(it);
        let u = d / t;
        let p = sigmoid(u);
        sum += (1.0 - p) * d / (t * t * t) * (p * u - 2.0);
    }
    sum / items.len() as f64
}

fn ece_10bin_at(items: &[CalibrationItem], temperature: f64) -> f64 {
    let mut n_bin = [0usize; 10];
    let mut conf_sum = [0.0f64; 10];
    let mut acc_sum = [0.0f64; 10];
    for it in items {
        let d = signed_margin(it);
        let u = d / temperature;
        let p_correct = sigmoid(u);
        // The predicted class is `label` iff its probability reaches 0.5; accuracy is
        // therefore 1 exactly on that branch (`d < 0` means the prediction is wrong).
        let (conf, correct) = if p_correct >= 0.5 {
            (p_correct, true)
        } else {
            (1.0 - p_correct, false)
        };
        let mut b = (conf * 10.0).floor() as isize;
        if b < 0 {
            b = 0;
        }
        if b > 9 {
            b = 9;
        }
        let bi = b as usize;
        n_bin[bi] += 1;
        conf_sum[bi] += conf;
        acc_sum[bi] += if correct { 1.0 } else { 0.0 };
    }
    let n = items.len() as f64;
    let mut ece = 0.0f64;
    for b in 0..10 {
        if n_bin[b] > 0 {
            let nb = n_bin[b] as f64;
            ece += (nb / n) * ((acc_sum[b] / nb) - (conf_sum[b] / nb)).abs();
        }
    }
    ece
}

fn argmax_of(item: &CalibrationItem) -> usize {
    if item.logits[0] >= item.logits[1] { 0 } else { 1 }
}

/// Fit T > 0 minimising NLL with a 1D log grid followed by damped Newton iterations.
pub fn fit_temperature(items: &[CalibrationItem]) -> Result<CalibrationResult, String> {
    if items.is_empty() {
        return Err("empty calibration set".to_string());
    }
    for it in items {
        if it.label > 1 || !it.logits[0].is_finite() || !it.logits[1].is_finite() {
            return Err("invalid calibration item".to_string());
        }
    }
    let nll_before = nll_at(items, 1.0);
    let ece_before = ece_10bin_at(items, 1.0);

    // 1D log grid over T in [0.05, 20]
    let steps = 400usize;
    let lo = 0.05f64;
    let hi = 20.0f64;
    let mut best_t = 1.0f64;
    let mut best_n = nll_before;
    for i in 0..=steps {
        let frac = i as f64 / steps as f64;
        let t = lo * (hi / lo).powf(frac);
        let n = nll_at(items, t);
        if n < best_n {
            best_n = n;
            best_t = t;
        }
    }

    // Newton refinement on dNLL/dT with backtracking line search.
    let mut t = best_t;
    let mut n = best_n;
    for _ in 0..100 {
        let g = d_nll_dt(items, t);
        let h = d2_nll_dt2(items, t);
        if !g.is_finite() || !h.is_finite() || h <= 0.0 || g.abs() < 1e-14 {
            break;
        }
        let mut step = g / h;
        let mut accepted = false;
        for _ in 0..60 {
            let cand = t - step;
            if cand > 0.0 && cand.is_finite() {
                let cn = nll_at(items, cand);
                if cn < n {
                    t = cand;
                    n = cn;
                    accepted = true;
                    break;
                }
            }
            step *= 0.5;
        }
        if !accepted || step.abs() < 1e-15 {
            break;
        }
    }
    let mut preserved = 0usize;
    for it in items {
        // Temperature scaling divides both logits by T > 0, preserving their order.
        let before = argmax_of(it);
        let scaled = calibrated_probability(it.logits, t);
        let after = if scaled[0] >= scaled[1] { 0 } else { 1 };
        if before == after {
            preserved += 1;
        }
    }
    let nll_after = nll_at(items, t);
    let ece_after = ece_10bin_at(items, t);
    Ok(CalibrationResult {
        temperature: t,
        nll_before,
        nll_after,
        ece_before,
        ece_after,
        argmax_preserved: preserved,
        total: items.len(),
    })
}

/// Conditioned probability only meaningful once a positive temperature is fitted.
pub fn calibrated_probability(logits: [f64; 2], temperature: f64) -> [f64; 2] {
    let m = logits[0].max(logits[1]);
    let a = ((logits[0] - m) / temperature).exp();
    let b = ((logits[1] - m) / temperature).exp();
    [a / (a + b), b / (a + b)]
}
