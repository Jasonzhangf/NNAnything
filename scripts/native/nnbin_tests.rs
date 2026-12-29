// S1-A1 NNBIN v1->v2 (FiLM) tests and numeric evidence.

use crate::film::{self, CalibrationItem, FilmGroup, FilmTrainConfig};
use crate::nnbin::{self, Model};
use std::fmt::Write as _;

fn write_numeric_report(name: &str, contents: impl AsRef<[u8]>) -> std::io::Result<()> {
    let directory = std::path::Path::new("target");
    std::fs::create_dir_all(directory)?;
    std::fs::write(directory.join(name), contents)
}

fn rng(seed: &mut u64) -> f64 {
    // SplitMix64 deterministic stream.
    *seed = seed.wrapping_add(0x9e3779b97f4a7c15);
    let mut z = *seed;
    z = (z ^ (z >> 30)).wrapping_mul(0xbf58476d1ce4e5b9);
    z = (z ^ (z >> 27)).wrapping_mul(0x94d049bb133111eb);
    z ^= z >> 31;
    ((z >> 11) as f64) / ((1u64 << 53) as f64) * 2.0 - 1.0
}

fn rand_vec64(seed: &mut u64, scale: f64) -> [f64; 64] {
    let mut v = [0.0f64; 64];
    for x in v.iter_mut() {
        *x = rng(seed) * scale;
    }
    v
}

fn rand_goal(seed: &mut u64, cond: usize) -> Vec<f64> {
    (0..cond).map(|_| rng(seed)).collect()
}

fn v1_bytes(m: &Model) -> Vec<u8> {
    assert_eq!(m.format_version, nnbin::FORMAT_VERSION);
    nnbin::serialize_nnbin(m).unwrap()
}

fn v2_model_with_nonzero_film(seed: u32) -> Model {
    let mut r = seed as u64;
    let base = nnbin::create_xavier_model(seed, "a1", "1");
    let mut m = nnbin::migrate_v1_to_v2(&base);
    m.format_version = nnbin::FORMAT_VERSION_V2;
    m.film_flags = nnbin::FILM_FLAG_L1 | nnbin::FILM_FLAG_L2;
    m.cond_dim = nnbin::COND_DIM;
    // "a1" metadata is retained; keep adoption uncalibrated/not_applied.
    let rows = nnbin::COND_DIM * nnbin::HIDDEN_DIM;
    for v in m.wg1.iter_mut() { *v = rng(&mut r) * 0.05; }
    for v in m.bg1.iter_mut() { *v = rng(&mut r) * 0.05; }
    for v in m.wb1.iter_mut() { *v = rng(&mut r) * 0.05; }
    for v in m.bb1.iter_mut() { *v = rng(&mut r) * 0.05; }
    for v in m.wg2.iter_mut() { *v = rng(&mut r) * 0.05; }
    for v in m.bg2.iter_mut() { *v = rng(&mut r) * 0.05; }
    for v in m.wb2.iter_mut() { *v = rng(&mut r) * 0.05; }
    for v in m.bb2.iter_mut() { *v = rng(&mut r) * 0.05; }
    assert_eq!(rows, m.wg1.len());
    m
}

#[test]
fn v1_serialization_bytes_unchanged_size_and_layout() {
    let m = nnbin::create_xavier_model(11, "a1-v1", "1.0.0");
    assert_eq!(m.format_version, nnbin::FORMAT_VERSION);
    let bytes = v1_bytes(&m);
    let meta_len = u32::from_le_bytes([bytes[24], bytes[25], bytes[26], bytes[27]]) as usize;
    assert_eq!(bytes.len(), 28 + meta_len + nnbin::TOTAL_FLOATS * 8);
    // v1 header stays 28B with version=1 and FiLM is not encoded.
    assert_eq!(u32::from_le_bytes([bytes[8], bytes[9], bytes[10], bytes[11]]), 1);
    let (decoded, _) = nnbin::decode_nnbin(&bytes).unwrap();
    assert_eq!(decoded.format_version, 1);
    assert_eq!(decoded.film_flags, 0);
    assert_eq!(decoded.digest, m.digest);
    // Model identity is the full 64-hex sha256 of the serialized bytes, not a short id.
    assert_eq!(decoded.digest.len(), 64);
    assert!(decoded.digest.bytes().all(|b| b.is_ascii_hexdigit()));
    assert_eq!(decoded.digest, crate::sha256::sha256_hex(&bytes));
}

#[test]
fn v2_header_decodes_with_identity_film() {
    let base = nnbin::create_xavier_model(7, "a1-red", "1");
    let mut m = nnbin::migrate_v1_to_v2(&base);
    m.format_version = 2;
    m.film_flags = nnbin::FILM_FLAG_L1 | nnbin::FILM_FLAG_L2;
    let bytes = nnbin::serialize_nnbin(&m).unwrap();
    assert_eq!(u32::from_le_bytes([bytes[8], bytes[9], bytes[10], bytes[11]]), 2);
    assert_eq!(u32::from_le_bytes([bytes[28], bytes[29], bytes[30], bytes[31]]), 16);
    assert_eq!(u32::from_le_bytes([bytes[32], bytes[33], bytes[34], bytes[35]]), 0);
    assert_eq!(u32::from_le_bytes([bytes[36], bytes[37], bytes[38], bytes[39]]), 3);
    let meta_len = u32::from_le_bytes([bytes[24], bytes[25], bytes[26], bytes[27]]) as usize;
    assert_eq!(bytes.len(), 40 + meta_len + nnbin::TOTAL_FLOATS_V2 * 8);
    let decoded = nnbin::decode_nnbin(&bytes).expect("v2 40B header must decode");
    assert_eq!(decoded.0.model_id, "a1-red");
    assert_eq!(decoded.0.format_version, 2);
    assert_eq!(decoded.0.cond_dim, 16);
    assert_eq!(decoded.0.head_kind, 0);
    assert_eq!(decoded.0.film_flags, 3);
    // v2 uses the same full 64-hex identity as v1.
    assert_eq!(decoded.0.digest.len(), 64);
    assert!(decoded.0.digest.bytes().all(|b| b.is_ascii_hexdigit()));
    assert_eq!(decoded.0.digest, crate::sha256::sha256_hex(&bytes));
    let mut r = 77u64;
    for _ in 0..100 {
        let x = rand_vec64(&mut r, 1.0);
        let goal = rand_goal(&mut r, 16);
        let a = nnbin::forward_mlp64(&base, &x);
        let b = film::forward_raw(&decoded.0, &x, &goal).unwrap();
        assert!((a - b).abs() <= 1e-12, "identity FiLM drift {a} vs {b}");
    }
}

#[test]
fn v1_to_v2_migration_100_random_xg_logit_diff_le_1e12() {
    let base = nnbin::create_xavier_model(23, "a1-migrate", "1.0.0");
    let mut r = 0x5eedu64;
    let mut max_abs = 0.0f64;
    for _ in 0..100 {
        let x = rand_vec64(&mut r, 1.5);
        let goal = rand_goal(&mut r, 16);
        let v1_logit = nnbin::forward_mlp64(&base, &x);
        let v2 = nnbin::migrate_v1_to_v2(&base);
        let v2_logit = film::forward_raw(&v2, &x, &goal).unwrap();
        max_abs = max_abs.max((v1_logit - v2_logit).abs());
    }
    assert!(max_abs <= 1e-12, "migration max logit diff {max_abs}");
}

// Independent forward oracle for the single unit-weight group, both FiLM layers on.
// Keep both words through the loss subtraction: f64 loss rounding alone can
// be larger than the change due to a small gradient.
#[derive(Clone, Copy)]
struct Dd(f64, f64);

impl Dd {
    fn sum(a: f64, b: f64) -> Self {
        let s = a + b;
        let v = s - a;
        Self(s, (a - (s - v)) + (b - v))
    }

    fn add(self, rhs: Self) -> Self {
        let Self(s, e) = Self::sum(self.0, rhs.0);
        Self::sum(s, e + (self.1 + rhs.1))
    }

    fn sub(self, rhs: Self) -> Self {
        self.add(Self(-rhs.0, -rhs.1))
    }

    fn mul(self, rhs: Self) -> Self {
        let p = self.0 * rhs.0;
        let e = self.0.mul_add(rhs.0, -p);
        Self::sum(p, e + (self.0 * rhs.1 + self.1 * rhs.0))
    }

    fn div(self, rhs: Self) -> Self {
        let q = self.0 / rhs.0;
        let rem = self.sub(rhs.mul(Self(q, 0.0)));
        Self::sum(q, rem.0 / rhs.0)
    }

    fn exp(self) -> Self {
        // Taylor on |x/64| <= 1/8, then six squarings.
        let x = self.mul(Self(1.0 / 64.0, 0.0));
        assert!(x.0.abs() <= 0.125);
        let one = Self(1.0, 0.0);
        let mut y = one;
        for k in (1..=20).rev() {
            y = one.add(x.mul(y).div(Self(k as f64, 0.0)));
        }
        for _ in 0..6 { y = y.mul(y); }
        y
    }

    fn ln(self) -> Self {
        // Correct the rounded log by log(1+r) = r + O(r^2), r ~ machine epsilon.
        let y = Self(self.0.ln(), 0.0);
        let ey = y.exp();
        y.add(self.sub(ey).div(ey))
    }
}

fn checked_group_forward(m: &Model, group: &FilmGroup, max_drift: &mut f64) -> Dd {
    let dot = |weights: &[f64], input: &[Dd], bias: f64| {
        weights.iter().zip(input).fold(Dd(bias, 0.0), |s, (&w, &x)| s.add(Dd(w, 0.0).mul(x)))
    };
    let goal: Vec<_> = group.goal.iter().map(|&g| Dd(g, 0.0)).collect();
    let layer = |x: &[Dd], w: &[f64], b: &[f64], wg: &[f64], bg: &[f64], wb: &[f64], bb: &[f64]| -> [Dd; 64] {
        std::array::from_fn(|i| {
            let row = i * 16..(i + 1) * 16;
            let gamma = dot(&wg[row.clone()], &goal, bg[i]).add(Dd(1.0, 0.0));
            let beta = dot(&wb[row], &goal, bb[i]);
            let z = dot(&w[i * 64..(i + 1) * 64], x, b[i]);
            let a = gamma.mul(z).add(beta);
            if a.0 > 0.0 { a } else { Dd(0.0, 0.0) }
        })
    };
    let mut pool = Dd(0.0, 0.0);
    let mut gold = Dd(0.0, 0.0);
    for c in &group.candidates {
        let x = c.features.map(|v| Dd(v, 0.0));
        let h1 = layer(&x, &m.w1, &m.b1, &m.wg1, &m.bg1, &m.wb1, &m.bb1);
        let h2 = layer(&h1, &m.w2, &m.b2, &m.wg2, &m.bg2, &m.wb2, &m.bb2);
        let score = dot(&m.wout, &h2, m.bout);
        let actual = film::forward_raw(m, &c.features, &group.goal).unwrap();
        let drift = (score.0 - actual).abs();
        assert!(drift <= 1e-12, "{} forward drift {drift}", c.candidate_ref);
        *max_drift = max_drift.max(drift);
        let mass = score.exp();
        pool = pool.add(mass);
        if c.allowed { gold = gold.add(mass); }
    }
    pool.ln().sub(gold.ln())
}

#[test]
fn analytic_grad_matches_central_finite_difference_all_tensors() {
    let model = v2_model_with_nonzero_film(31);
    let mut r = 4u64;
    // One legal pool, two gold candidates out of three.
    let g0 = FilmGroup {
        group_ref: "g0".to_string(),
        goal: rand_goal(&mut r, 16),
        candidates: vec![
            nnbin::TrainCandidate { candidate_ref: "c0".into(), features: rand_vec64(&mut r, 0.8), allowed: true },
            nnbin::TrainCandidate { candidate_ref: "c1".into(), features: rand_vec64(&mut r, 0.8), allowed: true },
            nnbin::TrainCandidate { candidate_ref: "c2".into(), features: rand_vec64(&mut r, 0.8), allowed: false },
        ],
        weight: 1.0,
    };
    let groups = vec![g0];
    let (base_loss, grad, _) = film::l_group_loss_and_grad(&model, &groups).unwrap();
    let analytic = grad.flatten();
    let mut theta = film::flatten(&model);
    let mut max_drift = 0.0;
    let base = checked_group_forward(&model, &groups[0], &mut max_drift);
    assert!((base.0 - base_loss).abs() <= 1e-12);
    assert_eq!(analytic.len(), 12_737);
    let eps = 1e-6f64;
    let mut max_rel = 0.0f64;
    let mut worst = (String::new(), 0usize, 0.0f64, 0.0f64, 0.0f64);
    let mut diff_sq = 0.0f64;
    let mut ana_sq = 0.0f64;
    let mut num_sq = 0.0f64;
    let mut max_abs = 0.0f64;
    let mut diag_rows: Vec<(f64, String, usize, f64, f64)> = Vec::new();
    let n = analytic.len();
    let names = [
        ("w1", 4096usize), ("b1", 64), ("w2", 4096), ("b2", 64), ("wout", 64), ("bout", 1),
        ("wg1", 1024), ("bg1", 64), ("wb1", 1024), ("bb1", 64),
        ("wg2", 1024), ("bg2", 64), ("wb2", 1024), ("bb2", 64),
    ];
    let mut idx = 0usize;
    for (name, count) in names {
        for j in 0..count {
            let k = idx + j;
            let original = theta[k];
            let mut evaluate = |step: f64| {
                theta[k] = original + step;
                let perturbed = film::unflatten(&model, &theta).unwrap();
                checked_group_forward(&perturbed, &groups[0], &mut max_drift)
            };
            let lp = evaluate(eps);
            let lm = evaluate(-eps);
            theta[k] = original;
            let numeric = lp.sub(lm).div(Dd(2.0 * eps, 0.0)).0;
            let analytic_k = analytic[k];
            let denom = numeric.abs().max(analytic_k.abs()).max(1e-8);
            let rel = (numeric - analytic_k).abs() / denom;
            assert!(rel.is_finite(), "{name}[{j}] nonfinite gradient error");
            if rel > max_rel {
                max_rel = rel;
                worst = (name.to_string(), j, numeric, analytic_k, rel);
            }
            diag_rows.push((rel, name.to_string(), j, numeric, analytic_k));
            diff_sq += (numeric - analytic_k).powi(2);
            ana_sq += analytic_k * analytic_k;
            num_sq += numeric * numeric;
            max_abs = max_abs.max((numeric - analytic_k).abs());
        }
        idx += count;
    }
    assert_eq!(idx, n);
    let rel_l2 = diff_sq.sqrt() / ana_sq.sqrt().max(num_sq.sqrt()).max(1e-30);
    let report = serde_json::json!({
        "check": "analytic_grad_vs_finite_diff", "eps": eps, "total_elements": n,
        "relative_l2_error": rel_l2, "max_absolute_error": max_abs,
        "max_elementwise_relative_error": max_rel, "worst_tensor": worst.0,
        "worst_index": worst.1, "worst_numeric": worst.2, "worst_analytic": worst.3,
        "max_logit_drift": max_drift, "forward_points": 1 + 2 * n
    });
    write_numeric_report("a1-numeric-error-grad.json", report.to_string()).expect("write gradient report");
    diag_rows.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap());
    let mut diag = String::new();
    writeln!(diag, "{{\"max_abs\":{max_abs:.3e},\"worst_25\":[").unwrap();
    for (i, (rel, name, j, num, ana)) in diag_rows.iter().take(25).enumerate() {
        if i > 0 { writeln!(diag, ",").unwrap(); }
        write!(diag, "{{\"rel\":{rel:.3e},\"tensor\":\"{name}\",\"idx\":{j},\"numeric\":{num:.6e},\"analytic\":{ana:.6e},\"absdiff\":{:.3e},\"ana_abs\":{:.3e}}}", (num - ana).abs(), ana.abs()).unwrap();
    }
    writeln!(diag, "]}}").unwrap();
    write_numeric_report("a1-grad-diag.json", diag).expect("write gradient diagnostics");
    assert!(max_rel < 1e-6, "max relative gradient error {max_rel} at {}[{}] (numeric {}, analytic {})",
        worst.0, worst.1, worst.2, worst.3);
    assert!(rel_l2 < 1e-6, "relative L2 gradient error {rel_l2}");
}

#[test]
fn l_group_legal_pool_gold_subset_participation() {
    // A FilmGroup candidate list is the legal pool after Invalid Action Masking, and
    // `allowed` marks the gold subset inside that pool. A two-legal-candidate group with a
    // single gold label is therefore learnable: L_group = logZ_pool - logZ_gold.
    let model = v2_model_with_nonzero_film(41);
    let mut r = 91u64;
    let make = |flags: Vec<bool>, goal: &mut u64| FilmGroup {
        group_ref: "g".into(),
        goal: rand_goal(goal, 16),
        candidates: flags
            .iter()
            .enumerate()
            .map(|(i, &f)| nnbin::TrainCandidate {
                candidate_ref: format!("c{i}"),
                features: rand_vec64(goal, 0.8),
                allowed: f,
            })
            .collect(),
        weight: 1.0,
    };
    let two_legal_one_gold = make(vec![true, false], &mut r);
    let all_gold = make(vec![true, true], &mut r);
    let no_gold = make(vec![false, false], &mut r);

    let (loss_two, stats_two) =
        film::l_group_loss(&model, std::slice::from_ref(&two_legal_one_gold)).unwrap();
    assert_eq!(stats_two.evaluated_groups, 1, "two legal candidates with one gold must train");
    assert_eq!(stats_two.skipped_groups, 0);
    assert!(loss_two > 0.0 && loss_two.is_finite(), "learnable group loss {loss_two}");

    let (loss_all, stats_all) =
        film::l_group_loss(&model, std::slice::from_ref(&all_gold)).unwrap();
    assert_eq!(stats_all.evaluated_groups, 0, "all-gold pool has identically zero loss");
    assert_eq!(loss_all, 0.0);

    let (loss_none, stats_none) =
        film::l_group_loss(&model, std::slice::from_ref(&no_gold)).unwrap();
    assert_eq!(stats_none.evaluated_groups, 0, "pool without gold carries no supervision");
    assert_eq!(loss_none, 0.0);

    let (loss_mix, stats_mix) =
        film::l_group_loss(&model, &[two_legal_one_gold.clone(), all_gold, no_gold]).unwrap();
    assert_eq!(stats_mix.evaluated_groups, 1);
    assert_eq!(stats_mix.skipped_groups, 2);
    assert!((loss_mix - loss_two).abs() < 1e-15);

    // The learnable group must actually move parameters: a non-zero gradient.
    let (_, grad, _) =
        film::l_group_loss_and_grad(&model, std::slice::from_ref(&two_legal_one_gold)).unwrap();
    let flat = grad.flatten();
    assert!(flat.iter().any(|v| v.abs() > 0.0), "learnable group must produce a gradient");
}

#[test]
fn l_group_only_uses_competing_groups_after_mask() {
    let model = v2_model_with_nonzero_film(41);
    let mut r = 91u64;
    let make = |allowed: Vec<bool>, goal: &mut u64| FilmGroup {
        group_ref: "g".into(),
        goal: rand_goal(goal, 16),
        candidates: allowed
            .iter()
            .map(|&a| nnbin::TrainCandidate {
                candidate_ref: "c".into(),
                features: rand_vec64(goal, 0.7),
                allowed: a,
            })
            .collect(),
        weight: 1.0,
    };
    // Only one legal candidate remains after masking.
    let single = make(vec![true], &mut r);
    // all allowed -> zero loss (logZ_all == logZ_allowed), skipped.
    let all_allowed = make(vec![true, true], &mut r);
    let competing = make(vec![true, true, false], &mut r);

    let (loss_single, stats_single) = film::l_group_loss(&model, std::slice::from_ref(&single)).unwrap();
    assert_eq!(stats_single.evaluated_groups, 0);
    assert_eq!(stats_single.skipped_groups, 1);
    assert_eq!(loss_single, 0.0);

    let (loss_all, stats_all) =
        film::l_group_loss(&model, std::slice::from_ref(&all_allowed)).unwrap();
    assert_eq!(stats_all.evaluated_groups, 0);
    assert_eq!(loss_all, 0.0);

    let (loss_mix, stats_mix) =
        film::l_group_loss(&model, &[single.clone(), all_allowed.clone(), competing.clone()]).unwrap();
    assert_eq!(stats_mix.evaluated_groups, 1);
    assert_eq!(stats_mix.skipped_groups, 2);
    let (loss_comp, _) = film::l_group_loss(&model, std::slice::from_ref(&competing)).unwrap();
    assert!((loss_mix - loss_comp).abs() < 1e-15);
    assert!(loss_comp > 0.0);
}

#[test]
fn map_and_ewc_anchor_objective_and_gradient() {
    let model = v2_model_with_nonzero_film(51);
    let mut r = 5u64;
    let anchor_group = FilmGroup {
        group_ref: "anchor".into(),
        goal: rand_goal(&mut r, 16),
        candidates: vec![
            nnbin::TrainCandidate { candidate_ref: "a".into(), features: rand_vec64(&mut r, 0.8), allowed: true },
            nnbin::TrainCandidate { candidate_ref: "b".into(), features: rand_vec64(&mut r, 0.8), allowed: false },
            nnbin::TrainCandidate { candidate_ref: "c".into(), features: rand_vec64(&mut r, 0.8), allowed: true },
        ],
        weight: 1.0,
    };
    let groups = vec![anchor_group.clone()];

    // MAP: F_k = 1.0 for every parameter.
    let map_prev = nnbin::create_xavier_model(52, "map-prev", "0");
    let mut map_template = nnbin::migrate_v1_to_v2(&map_prev);
    map_template.film_flags = 0; // keep trunk-only comparison for a changed parameter
    map_template.film_flags = 3;
    let lambda = 0.25f64;
    let mut anchor = film::map_anchor(&map_template, lambda);
    assert_eq!(anchor.fisher_diag.len(), film::flatten(&map_template).len());
    assert!(anchor.fisher_diag.iter().all(|&f| f == 1.0));
    anchor.theta = film::flatten(&map_prev_v2(&map_prev)).to_vec();
    let (loss, grad) = film::total_loss_and_grad(&model, &groups, Some(&anchor)).unwrap();
    let (task_loss, task_grad, _) = film::l_group_loss_and_grad(&model, &groups).unwrap();
    let penalty = film::anchor_penalty(&model, &anchor).unwrap();
    assert!((loss - (task_loss + penalty)).abs() < 1e-14);
    let tg = task_grad.flatten();
    let ag = film::anchor_grad_flat(&model, &anchor).unwrap();
    for k in 0..grad.len() {
        assert!((grad[k] - (tg[k] + ag[k])).abs() < 1e-13, "MAP total grad index {k}");
    }

    // EWC: diagonal Fisher from anchor groups, weighted anchor penalty and gradient.
    let ewc_anchor = film::ewc_anchor(&map_prev_v2(&map_prev), &groups, lambda).unwrap();
    assert_eq!(ewc_anchor.theta.len(), grad.len());
    assert!(ewc_anchor.fisher_diag.iter().all(|f| f.is_finite() && *f >= 0.0));
    let (ewc_loss, ewc_grad) = film::total_loss_and_grad(&model, &groups, Some(&ewc_anchor)).unwrap();
    let ewc_pen = film::anchor_penalty(&model, &ewc_anchor).unwrap();
    assert!((ewc_loss - (task_loss + ewc_pen)).abs() < 1e-13);
    let ewg = film::anchor_grad_flat(&model, &ewc_anchor).unwrap();
    for k in 0..ewc_grad.len() {
        assert!((ewc_grad[k] - (tg[k] + ewg[k])).abs() < 1e-12, "EWC total grad index {k}");
    }
    // Fisher-weighted anchor differs from the unweighted MAP anchor when Fisher != 1.
    assert!(ewc_anchor.fisher_diag.iter().any(|&f| (f - 1.0).abs() > 1e-12));
    assert!((ewc_pen - penalty).abs() > 1e-15);
}

fn map_prev_v2(base: &Model) -> Model {
    let mut m = nnbin::migrate_v1_to_v2(base);
    m.film_flags = 3;
    m
}

#[test]
fn experience_replay_fixed_ratio_mixes_old_anchor_groups() {
    let model = v2_model_with_nonzero_film(61);
    let mut r = 9u64;
    let mk = |name: &str, _unused: bool, goal: &mut u64| FilmGroup {
        group_ref: name.into(),
        goal: rand_goal(goal, 16),
        candidates: vec![
            nnbin::TrainCandidate { candidate_ref: "x".into(), features: rand_vec64(goal, 0.8), allowed: true },
            nnbin::TrainCandidate { candidate_ref: "y".into(), features: rand_vec64(goal, 0.8), allowed: true },
            nnbin::TrainCandidate { candidate_ref: "z".into(), features: rand_vec64(goal, 0.8), allowed: false },
        ],
        weight: 2.0,
    };
    let new_groups = vec![mk("new", true, &mut r)];
    let old_groups = vec![mk("old", true, &mut r)];
    let ratio = 0.3f64;
    let mixed = film::replay_mix(&new_groups, &old_groups, ratio).unwrap();
    assert_eq!(mixed.len(), 2);
    assert!((mixed[0].weight - 2.0 * (1.0 - ratio)).abs() < 1e-15);
    assert!((mixed[1].weight - 2.0 * ratio).abs() < 1e-15);
    let (_, _, stats) = film::l_group_loss_and_grad(&model, &mixed).unwrap();
    assert!((stats.total_weight - 2.0).abs() < 1e-15);
    let (loss, grad, _) = film::l_group_loss_and_grad(&model, &mixed).unwrap();
    let (nl, ng, _) = film::l_group_loss_and_grad(&model, &new_groups).unwrap();
    let (ol, og, _) = film::l_group_loss_and_grad(&model, &old_groups).unwrap();
    assert!((loss - ((1.0 - ratio) * nl + ratio * ol)).abs() < 1e-13);
    let g = grad.flatten();
    let ngf = ng.flatten();
    let ogf = og.flatten();
    for k in 0..g.len() {
        assert!(
            (g[k] - ((1.0 - ratio) * ngf[k] + ratio * ogf[k])).abs() < 1e-12,
            "replay mixed gradient index {k}"
        );
    }
}

#[test]
fn frozen_network_temperature_grid_newton_calibration_ece_drops_argmax_preserved() {
    // Synthetic overconfident two-class logits on an independent calibration set:
    // symmetric margins in [2, 7] with ~25% flipped labels at T=1.
    let mut r = 0xca11u64;
    let mut items = Vec::new();
    let mut argmax_before = Vec::new();
    for i in 0..512 {
        let label = if i % 2 == 0 { 0 } else { 1 };
        let margin = 2.0 + (rng(&mut r) * 0.5 + 0.5) * 5.0; // |margin| in 2..7
        let wrong = ((i * 37) % 100) < 25;
        let signed = if wrong { -margin } else { margin };
        // signed = logit[label] - logit[other]
        let logits = if label == 0 { [signed, 0.0] } else { [0.0, signed] };
        argmax_before.push(if logits[0] >= logits[1] { 0 } else { 1 });
        items.push(CalibrationItem { logits, label });
    }
    let res = film::fit_temperature(&items).unwrap();
    let mut report = String::new();
    writeln!(
        report,
        "{{\"check\":\"temperature_calibration\",\"n\":{},\"temperature\":{:.12},\"nll_before\":{:.12},\"nll_after\":{:.12},\"ece_before\":{:.12},\"ece_after\":{:.12},\"argmax_before\":{},\"argmax_after\":{}}}",
        res.total, res.temperature, res.nll_before, res.nll_after, res.ece_before, res.ece_after,
        res.argmax_preserved, res.total
    )
    .unwrap();
    write_numeric_report("a1-numeric-error-calib.json", report).expect("write calibration report");
    assert!(res.temperature > 0.0 && res.temperature.is_finite());
    assert!(res.nll_after < res.nll_before, "NLL must decrease");
    assert!(res.ece_after < res.ece_before, "10-bin ECE must strictly decrease: {} -> {}", res.ece_before, res.ece_after);
    let mut same = 0usize;
    for (i, it) in items.iter().enumerate() {
        let p = film::calibrated_probability(it.logits, res.temperature);
        let am_after = if p[0] >= p[1] { 0 } else { 1 };
        if am_after == argmax_before[i] {
            same += 1;
        }
    }
    assert_eq!(same, items.len(), "argmax must be preserved 100%");
    assert_eq!(res.argmax_preserved, res.total);
}

#[test]
fn film_two_candidate_goal_flip_pairing_training_and_shuffle_invariance() {
    let mut r = 0x1234u64;
    let base = v2_model_with_nonzero_film(71);
    // Synthetic layout: identical normalized boxes, independent non-spatial attributes.
    let mut cand_a = rand_vec64(&mut r, 1.0);
    let mut cand_b = rand_vec64(&mut r, 1.0);
    let norm_box = [0.2, 0.3, 0.4, 0.1];
    cand_a[..4].copy_from_slice(&norm_box);
    cand_b[..4].copy_from_slice(&norm_box);
    assert_eq!(cand_a[..4], cand_b[..4]);
    assert_ne!(cand_a[4..], cand_b[4..]);
    let mut goal_pos = [0.0; 16];
    let mut goal_neg = [0.0; 16];
    goal_pos[0] = 1.0;
    goal_neg[1] = 1.0;
    let mut groups = Vec::new();
    for k in 0..20 {
        let s = 1.0 + 0.01 * k as f64;
        let gp: Vec<f64> = goal_pos.iter().map(|v| v * s).collect();
        let gn: Vec<f64> = goal_neg.iter().map(|v| v * s).collect();
        groups.push(FilmGroup {
            group_ref: "pos".into(),
            goal: gp,
            candidates: vec![
                nnbin::TrainCandidate { candidate_ref: "a".into(), features: cand_a, allowed: true },
                nnbin::TrainCandidate { candidate_ref: "b".into(), features: cand_b, allowed: false },
            ],
            weight: 1.0,
        });
        groups.push(FilmGroup {
            group_ref: "neg".into(),
            goal: gn,
            candidates: vec![
                nnbin::TrainCandidate { candidate_ref: "a".into(), features: cand_a, allowed: false },
                nnbin::TrainCandidate { candidate_ref: "b".into(), features: cand_b, allowed: true },
            ],
            weight: 1.0,
        });
    }
    // Use the real FiLM trainer with L_group over these competing swapped-Goal groups.
    let cfg = FilmTrainConfig {
        epochs: 900,
        lr: 0.01,
        anchor: None,
        stop_loss: 1e-6,
    };
    let outcome = film::train_film(&base, &groups, &cfg).unwrap();
    let m = outcome.model;

    assert!(outcome.final_loss < outcome.initial_loss);
    // Inference only sees the same two unlabeled inputs and the goal. Retain the
    // candidate identity through permutations to compare both logits and the winner.
    let pool = [("a", cand_a), ("b", cand_b)];
    let rank = |inputs: &[(&str, [f64; 64]); 2], goal: &[f64]| {
        let scores = inputs.map(|(_, x)| film::forward_raw(&m, &x, goal).unwrap());
        assert!(scores.iter().all(|s| s.is_finite()));
        assert_ne!(scores[0], scores[1], "goal must distinguish the pair");
        let winner = usize::from(scores[1] > scores[0]);
        (inputs[winner].0 == "a", scores)
    };
    let flips_total = groups.len();
    let paired_total = groups.len() / 2;
    let mut flips_ok = 0;
    let mut paired_ok = 0;
    let mut shuffle_consistent = 0;
    let mut shuffle_total = 0usize;
    let mut max_perm_loss_diff = 0.0f64;
    for (i, pair) in groups.chunks_exact(2).enumerate() {
        let mut pair_hits = 0;
        for (side, g) in pair.iter().enumerate() {
            let (picked_a, scores) = rank(&pool, &g.goal);
            pair_hits += usize::from(picked_a == (side == 0));
            let mut rr = g.goal[0].to_bits() ^ ((2 * i + side + 1) as u64);
            // Compare the full vector of possible single-target losses without labels.
            let losses = |s: [f64; 2]| s.map(|v| nnbin::log_sum_exp(&s) - v);
            let base_loss = losses(scores);
            for _ in 0..100 {
                let swap = rng(&mut rr) > 0.0;
                let mut perm = pool;
                if swap { perm.reverse(); }
                let (winner, mut logits) = rank(&perm, &g.goal);
                let mut perm_loss = losses(logits);
                if swap { logits.reverse(); perm_loss.reverse(); }
                for j in 0..2 {
                    max_perm_loss_diff = max_perm_loss_diff.max((base_loss[j] - perm_loss[j]).abs());
                }
                shuffle_consistent += usize::from(winner == picked_a && logits == scores);
                shuffle_total += 1;
            }
        }
        flips_ok += pair_hits;
        paired_ok += usize::from(pair_hits == 2);
    }
    assert_eq!((flips_total, paired_total, shuffle_total), (40, 20, 4000));
    let flip_rate = flips_ok as f64 / flips_total.max(1) as f64;
    let paired_rate = paired_ok as f64 / paired_total.max(1) as f64;
    let perm_rate = shuffle_consistent as f64 / shuffle_total.max(1) as f64;
    let mut report = String::new();
    writeln!(
        report,
        "{{\"check\":\"film_goal_flip_and_permutation\",\"goal_flip_pass_rate\":{flip_rate:.12},\"paired_flip_pass_rate\":{paired_rate:.12},\"shuffle_consistency\":{perm_rate:.12},\"shuffles_per_group\":100,\"groups\":{},\"final_loss\":{:.12},\"initial_loss\":{:.12},\"epochs\":{},\"max_perm_loss_diff\":{:.3e}}}",
        groups.len(), outcome.final_loss, outcome.initial_loss, outcome.epochs_run, max_perm_loss_diff
    )
    .unwrap();
    write_numeric_report("a1-numeric-error-goal.json", report).expect("write goal flip report");
    assert_eq!(flip_rate, 1.0, "Goal flip pass rate must be 100% (final loss {})", outcome.final_loss);
    assert_eq!(paired_rate, 1.0, "paired opposite-Goal flips must be 100%");
    assert_eq!(perm_rate, 1.0, "100 random shuffles per group must agree 100%");
    assert!(max_perm_loss_diff < 1e-12, "permuted group loss drift {max_perm_loss_diff}");
}


#[test]
fn v2_head_kind_round_trips_through_header_and_decode() {
    let base = nnbin::create_xavier_model(31, "head-kind-rt", "1");
    for kind in 0..=nnbin::HEAD_KIND_MAX {
        let mut m = nnbin::migrate_v1_to_v2(&base);
        m.head_kind = kind;
        let bytes = nnbin::serialize_nnbin(&m).expect("valid head_kind must serialize");
        assert_eq!(u32::from_le_bytes([bytes[32], bytes[33], bytes[34], bytes[35]]), kind);
        let (decoded, _) = nnbin::decode_nnbin(&bytes).expect("valid head_kind must decode");
        assert_eq!(decoded.head_kind, kind, "head_kind {kind} lost in round trip");
        assert_eq!(decoded.format_version, nnbin::FORMAT_VERSION_V2);
        assert_eq!(decoded.cond_dim, m.cond_dim);
        assert_eq!(decoded.film_flags, m.film_flags);
    }
}

#[test]
fn v2_invalid_head_kind_header_is_rejected() {
    let base = nnbin::create_xavier_model(37, "head-kind-bad", "1");
    let m = nnbin::migrate_v1_to_v2(&base);
    let bytes = nnbin::serialize_nnbin(&m).unwrap();
    for bad in [nnbin::HEAD_KIND_MAX + 1, 5, 99, u32::MAX] {
        let mut patched = bytes.clone();
        patched[32..36].copy_from_slice(&bad.to_le_bytes());
        let err = nnbin::decode_nnbin(&patched)
            .err()
            .unwrap_or_else(|| panic!("head_kind {bad} must be rejected on decode"));
        assert!(err.contains("head_kind"), "unexpected error for head_kind {bad}: {err}");
    }
    let mut bad_model = m.clone();
    bad_model.head_kind = nnbin::HEAD_KIND_MAX + 1;
    let err = nnbin::serialize_nnbin(&bad_model)
        .err()
        .expect("invalid head_kind must be rejected on serialize");
    assert!(err.contains("head_kind"), "unexpected serialize error: {err}");
}
