// Shared flywheel promotion gate (single PDP for all three domains).
// Pure: zero IO, zero global mutable state. Every refusal is a row in a static table below;
// the row order is the public refusal priority and is asserted by the gate tests.

use crate::json::escape_json_str;

#[derive(Clone, Debug)]
pub struct PartitionEvidence {
    pub name: String,
    pub total: usize,
    pub regressions: usize,
    pub top1_before: usize,
    pub top1_after: usize,
    pub recovery_before: Option<usize>,
    pub recovery_after: Option<usize>,
    pub cost_before: Option<f64>,
    pub cost_after: Option<f64>,
}
#[derive(Clone, Debug)]
pub struct CalibrationEvidence { pub temperature: f64, pub ece_before: f64, pub ece_after: f64, pub argmax_preserved: bool, pub independent: bool }
#[derive(Clone, Debug)]
pub struct GateEvidence { pub anchor: PartitionEvidence, pub dev: PartitionEvidence, pub verification: PartitionEvidence, pub calibration: Option<CalibrationEvidence>, pub partitions_independent: bool }
#[derive(Clone, Debug)]
pub struct GateDecision { pub allowed: bool, pub missing_evidence_json: String }

#[derive(Clone, Copy, Debug)]
pub struct SliceRequirements {
    pub cost_required: bool,
    pub recovery_slice: bool,
}

#[derive(Clone, Copy, Debug)]
pub struct GateRequirements {
    pub ece_limit: f64,
    pub anchor: SliceRequirements,
    pub dev: SliceRequirements,
    pub verification: SliceRequirements,
}

/// Gate 5 (compatibility and zero unresolved conflict) evidence, kept as its own value so the
/// four evidence-gate decisions never depend on it. Every field is an explicit measurement:
/// no field is defaulted to a pass, and a conflict/anomaly count is a measured number, never a
/// 0 placeholder. Contract version is the semantic contract string (`s1-train-entry-v1` style),
/// never a format version such as `NNBIN v2`; graph topology is the graph/NodeDefinition
/// version identifier. `reload_ok` is the real public-entry new-process reload receipt.
#[derive(Clone, Debug)]
pub struct CompatibilityEvidence {
    pub contract_version_expected: String,
    pub contract_version_loaded: String,
    pub graph_topology_expected: String,
    pub graph_topology_loaded: String,
    pub reload_ok: bool,
    pub reload_evidence_available: bool,
    pub unresolved_conflicts: usize,
    /// Whether the conflict manifest (the unresolved set) could be read at all. `false` is a
    /// named refusal, never an implicit zero, so an unreadable manifest cannot pass as
    /// "no conflicts".
    pub conflict_manifest_available: bool,
    /// Whether the lineage anomaly receipt could be read at all. `false` is a named refusal,
    /// so an absent receipt cannot pass as "zero anomalies".
    pub lineage_evidence_available: bool,
    pub lineage_anomalies: usize,
}

// Per-partition evidence rows. Each row is a pure finding; a non-empty finding forbids promotion.
// Gate 1 (independent non-anchor coverage) and Gate 2 (zero regression) are both decided here:
// a decreasing Top-1 or failure-recovery count is a regression even when `regressions` claims 0.
type PartitionFinding = for<'a, 'b> fn(&'a str, &'b PartitionEvidence) -> Option<String>;

struct PartitionRule { op: PartitionFinding }

// @table:decisions object=PromotionPartitionGate module=flywheel-core
const PARTITION_RULES: &[PartitionRule] = &[
    PartitionRule { op: finding_empty },
    PartitionRule { op: finding_regressions },
    PartitionRule { op: finding_top1_exceeds_denominator },
    PartitionRule { op: finding_recovery_exceeds_denominator },
    PartitionRule { op: finding_top1_count_regressed },
    PartitionRule { op: finding_recovery_count_regressed },
];

fn finding_empty(name: &str, p: &PartitionEvidence) -> Option<String> {
    (p.total == 0).then(|| format!("{}:empty", name))
}

fn finding_regressions(name: &str, p: &PartitionEvidence) -> Option<String> {
    (p.regressions > 0).then(|| format!("{}:regressions={}", name, p.regressions))
}

fn finding_top1_exceeds_denominator(name: &str, p: &PartitionEvidence) -> Option<String> {
    (p.total > 0 && (p.top1_before > p.total || p.top1_after > p.total))
        .then(|| format!("{}:top1_count_exceeds_denominator", name))
}

fn finding_recovery_exceeds_denominator(name: &str, p: &PartitionEvidence) -> Option<String> {
    (p.total > 0 && p.recovery_before.zip(p.recovery_after).is_some_and(|(b, a)| b > p.total || a > p.total))
        .then(|| format!("{}:recovery_count_exceeds_denominator", name))
}

fn finding_top1_count_regressed(name: &str, p: &PartitionEvidence) -> Option<String> {
    (p.top1_after < p.top1_before)
        .then(|| format!("{}:top1_count_regressed={}->{}", name, p.top1_before, p.top1_after))
}

fn finding_recovery_count_regressed(name: &str, p: &PartitionEvidence) -> Option<String> {
    let (before, after) = p.recovery_before.zip(p.recovery_after)?;
    (after < before).then(|| format!("{name}:recovery_count_regressed={before}->{after}"))
}

fn partition_findings(p: &PartitionEvidence, requirements: SliceRequirements) -> Vec<String> {
    let measurements: [(bool, PartitionFinding); 2] = [
        (requirements.cost_required, finding_cost_unavailable),
        (requirements.recovery_slice, finding_recovery_unavailable),
    ];
    PARTITION_RULES.iter().map(|row| row.op)
        .chain(measurements.into_iter().filter_map(|(required, finding)| required.then_some(finding)))
        .filter_map(|finding| finding(&p.name, p)).collect()
}

fn finding_cost_unavailable(name: &str, p: &PartitionEvidence) -> Option<String> {
    (p.total > 0 && !cost_measured(p)).then(|| format!("{name}:cost_unavailable"))
}

fn finding_recovery_unavailable(name: &str, p: &PartitionEvidence) -> Option<String> {
    (p.total > 0 && p.recovery_before.zip(p.recovery_after).is_none())
        .then(|| format!("{name}:recovery_unavailable"))
}

// Gate 3 (strict real improvement) alternatives on the verification slice. Accuracy must not
// move for the cost path: the contract only allows a cost gain "at equal accuracy".
struct GainPath { holds: fn(&PartitionEvidence, bool) -> bool }

const GAIN_PATHS: &[GainPath] = &[
    GainPath { holds: |p, _| gain_top1_strictly_up(p) },
    GainPath { holds: |p, _| gain_recovery_strictly_up(p) },
    GainPath { holds: gain_cost_strictly_down_at_equal_accuracy },
];

fn gain_top1_strictly_up(p: &PartitionEvidence) -> bool {
    p.top1_after > p.top1_before
}

fn gain_recovery_strictly_up(p: &PartitionEvidence) -> bool {
    p.recovery_before.zip(p.recovery_after).is_some_and(|(b, a)| a > b)
}

pub fn cost_measured(p: &PartitionEvidence) -> bool {
    matches!((p.cost_before, p.cost_after), (Some(b), Some(a))
        if b.is_finite() && a.is_finite() && b > 0.0 && a >= 0.0)
}

/// Holdout strict decrease on a real, measured cost vector. No self-invented ratio threshold:
/// the contract asks for a strict decrease on the full holdout (pairable >= 5 alternating
/// rounds are the caller's obligation, outside this evidence struct).
fn gain_cost_strictly_down_at_equal_accuracy(p: &PartitionEvidence, recovery_slice: bool) -> bool {
    p.top1_after == p.top1_before
        && p.recovery_before.zip(p.recovery_after).map_or(!recovery_slice, |(b, a)| a == b)
        && cost_measured(p)
        && p.cost_before.zip(p.cost_after).is_some_and(|(b, a)| a < b)
}

fn gain_findings(p: &PartitionEvidence, recovery_slice: bool) -> Option<String> {
    (p.total > 0 && !GAIN_PATHS.iter().any(|row| (row.holds)(p, recovery_slice)))
        .then(|| format!("{}:no_strict_real_gain", p.name))
}

// Gate 4 (confidence calibration): single-parameter Temperature Scaling fitted on a partition
// independent from train/dev, with ECE recorded and argmax preservation carried in as explicit
// evidence (never assumed). The calibration unit asserts argmax preservation itself; this gate
// re-reads that fact so a receipt whose argmax moved is refused here too.
type CalibrationFinding = fn(&CalibrationEvidence, Option<f64>) -> Option<String>;

struct CalibrationRule { finding: CalibrationFinding }

const CALIBRATION_RULES: &[CalibrationRule] = &[
    CalibrationRule { finding: |c, _| finding_calibration_not_independent(c) },
    CalibrationRule { finding: |c, _| finding_calibration_temperature_not_positive(c) },
    CalibrationRule { finding: |c, _| finding_calibration_ece_not_finite(c) },
    CalibrationRule { finding: finding_calibration_ece_not_reduced },
    CalibrationRule { finding: |c, _| finding_calibration_argmax_not_preserved(c) },
];

fn finding_calibration_not_independent(c: &CalibrationEvidence) -> Option<String> {
    (!c.independent).then(|| "calibration:not_independent".to_string())
}

fn finding_calibration_temperature_not_positive(c: &CalibrationEvidence) -> Option<String> {
    (!(c.temperature.is_finite() && c.temperature > 0.0))
        .then(|| "calibration:temperature_not_positive".to_string())
}

fn finding_calibration_ece_not_finite(c: &CalibrationEvidence) -> Option<String> {
    (!(c.ece_before.is_finite() && c.ece_after.is_finite()))
        .then(|| "calibration:ece_not_finite".to_string())
}

/// Existing callers without an explicit limit retain the original strict decrease rule.
fn finding_calibration_ece_not_reduced(c: &CalibrationEvidence, limit: Option<f64>) -> Option<String> {
    let acceptable = limit.map_or(c.ece_after < c.ece_before, |cap| {
        cap.is_finite() && c.ece_after < cap && c.ece_after <= c.ece_before + 1e-9
    });
    (c.ece_before.is_finite() && c.ece_after.is_finite() && !acceptable)
        .then(|| "calibration:ece_not_reduced".to_string())
}

/// Temperature Scaling is rank preserving: if the receipt reports that at least one group's
/// argmax moved, the calibration changed decisions and the promotion is refused. The flag is
/// explicit evidence, so an absent measurement reaches here as `false` and is refused by name
/// instead of being defaulted to a pass.
fn finding_calibration_argmax_not_preserved(c: &CalibrationEvidence) -> Option<String> {
    (!c.argmax_preserved).then(|| "calibration:argmax_not_preserved".to_string())
}

fn calibration_findings(c: Option<&CalibrationEvidence>, limit: Option<f64>) -> Vec<String> {
    c.map_or_else(
        || vec!["calibration:temperature_ece_independent_evidence_missing".to_string()],
        |c| CALIBRATION_RULES.iter().filter_map(|row| (row.finding)(c, limit)).collect(),
    )
}

pub fn evaluate(e: &GateEvidence) -> GateDecision {
    decision(evidence_findings(e, None))
}

pub fn evaluate_with_requirements(e: &GateEvidence, requirements: &GateRequirements) -> GateDecision {
    decision(evidence_findings(e, Some(requirements)))
}

fn evidence_findings(e: &GateEvidence, requirements: Option<&GateRequirements>) -> Vec<String> {
    // Legacy entry points keep their existing contract until the domain supplies a policy.
    let legacy = SliceRequirements { cost_required: true, recovery_slice: true };
    let [anchor, dev, mut verification] = requirements.map_or([legacy; 3], |r| [r.anchor, r.dev, r.verification]);
    let v = &e.verification;
    // Cost is the remaining gain path only at equal Top-1 without a recovery gain.
    verification.cost_required |= v.top1_before == v.top1_after && !gain_recovery_strictly_up(v);
    let mut missing: Vec<String> = [(&e.anchor, anchor), (&e.dev, dev), (v, verification)]
        .into_iter().flat_map(|(p, r)| partition_findings(p, r)).collect();
    missing.extend((!e.partitions_independent).then(|| "partitions:not_independent".into()));
    missing.extend(gain_findings(v, verification.recovery_slice));
    missing.extend(calibration_findings(e.calibration.as_ref(), requirements.map(|r| r.ece_limit)));
    missing
}

// Gate 5 (compatibility and zero unresolved conflict). The four evidence gates stay owned by
// `evaluate`; this entry reuses that decision unchanged and appends the compatibility findings.
// Missing evidence (`None`) is an explicit sixth row, never defaulted to a pass.
type CompatibilityFinding = for<'a> fn(&'a Option<&'a CompatibilityEvidence>) -> bool;

struct CompatibilityRule { code: &'static str, finding: CompatibilityFinding }

const COMPATIBILITY_RULES: &[CompatibilityRule] = &[
    CompatibilityRule { code: "contract_version_unavailable", finding: finding_contract_version_unavailable },
    CompatibilityRule { code: "contract_version_mismatch", finding: finding_contract_version_mismatch },
    CompatibilityRule { code: "graph_topology_unavailable", finding: finding_graph_topology_unavailable },
    CompatibilityRule { code: "graph_topology_mismatch", finding: finding_graph_topology_mismatch },
    CompatibilityRule { code: "reload_receipt_unavailable", finding: finding_reload_receipt_unavailable },
    CompatibilityRule { code: "new_process_reload_failed", finding: finding_new_process_reload_failed },
    CompatibilityRule { code: "conflict_manifest_unavailable", finding: finding_conflict_manifest_unavailable },
    CompatibilityRule { code: "unresolved_conflicts", finding: finding_unresolved_conflicts },
    CompatibilityRule { code: "lineage_receipt_unavailable", finding: finding_lineage_receipt_unavailable },
    CompatibilityRule { code: "lineage_anomaly", finding: finding_lineage_anomaly },
    CompatibilityRule { code: "compatibility_not_assessed", finding: finding_compatibility_not_assessed },
];

// An empty version string means the entry could not obtain that version; it is never a claimed
// version and never compares equal to another empty string as a pass.
fn finding_contract_version_unavailable(c: &Option<&CompatibilityEvidence>) -> bool {
    c.is_some_and(|c| c.contract_version_expected.is_empty() || c.contract_version_loaded.is_empty())
}

fn finding_graph_topology_unavailable(c: &Option<&CompatibilityEvidence>) -> bool {
    c.is_some_and(|c| c.graph_topology_expected.is_empty() || c.graph_topology_loaded.is_empty())
}

fn finding_reload_receipt_unavailable(c: &Option<&CompatibilityEvidence>) -> bool {
    c.is_some_and(|c| !c.reload_evidence_available)
}

fn finding_compatibility_not_assessed(c: &Option<&CompatibilityEvidence>) -> bool {
    c.is_none()
}

fn finding_contract_version_mismatch(c: &Option<&CompatibilityEvidence>) -> bool {
    c.is_some_and(|c| {
        !c.contract_version_expected.is_empty()
            && !c.contract_version_loaded.is_empty()
            && c.contract_version_loaded != c.contract_version_expected
    })
}

fn finding_graph_topology_mismatch(c: &Option<&CompatibilityEvidence>) -> bool {
    c.is_some_and(|c| {
        !c.graph_topology_expected.is_empty()
            && !c.graph_topology_loaded.is_empty()
            && c.graph_topology_loaded != c.graph_topology_expected
    })
}

fn finding_new_process_reload_failed(c: &Option<&CompatibilityEvidence>) -> bool {
    c.is_some_and(|c| c.reload_evidence_available && !c.reload_ok)
}

/// The conflict manifest is the unresolved set itself; a missing manifest is a missing key,
/// never a measured zero. It is reported apart from a measured non-zero count so the two
/// factors never double-report.
fn finding_conflict_manifest_unavailable(c: &Option<&CompatibilityEvidence>) -> bool {
    c.is_some_and(|c| !c.conflict_manifest_available)
}

/// A lineage anomaly count is evidence only when its receipt was read. Availability is a
/// separate key from the count, so "could not read" and "measured anomalies" stay apart.
fn finding_lineage_receipt_unavailable(c: &Option<&CompatibilityEvidence>) -> bool {
    c.is_some_and(|c| !c.lineage_evidence_available)
}

fn finding_unresolved_conflicts(c: &Option<&CompatibilityEvidence>) -> bool {
    c.is_some_and(|c| c.unresolved_conflicts > 0)
}

fn finding_lineage_anomaly(c: &Option<&CompatibilityEvidence>) -> bool {
    c.is_some_and(|c| c.lineage_anomalies > 0)
}

pub fn evaluate_with_compatibility(e: &GateEvidence, c: Option<&CompatibilityEvidence>) -> GateDecision {
    compatibility_decision(evidence_findings(e, None), c)
}

pub fn evaluate_with_compatibility_and_requirements(
    e: &GateEvidence, c: Option<&CompatibilityEvidence>, requirements: &GateRequirements,
) -> GateDecision {
    compatibility_decision(evidence_findings(e, Some(requirements)), c)
}

fn compatibility_decision(mut missing: Vec<String>, c: Option<&CompatibilityEvidence>) -> GateDecision {
    let Some(compatibility) = c else {
        missing.push("compatibility_not_assessed".to_string());
        return decision(missing);
    };
    missing.extend(
        COMPATIBILITY_RULES
            .iter()
            .filter(|row| (row.finding)(&Some(compatibility)))
            .map(|row| row.code.to_string()),
    );
    decision(missing)
}

fn decision(missing: Vec<String>) -> GateDecision {
    let json = format!("[{}]", missing.iter().map(|x| escape_json_str(x)).collect::<Vec<_>>().join(","));
    GateDecision { allowed: missing.is_empty(), missing_evidence_json: json }
}

#[cfg(test)]
mod tests {
    use super::*;

    // Every case isolates exactly one factor over a known-positive base, so a rejection can
    // only be attributed to that factor and the refusal codes stay exact.
    fn requirements() -> GateRequirements {
        let plain = SliceRequirements { cost_required: false, recovery_slice: false };
        GateRequirements { ece_limit: 0.2, anchor: plain, dev: plain, verification: plain }
    }

    fn evaluate(e: &GateEvidence) -> GateDecision {
        evaluate_with_requirements(e, &requirements())
    }

    fn plain(name: &str) -> PartitionEvidence {
        PartitionEvidence {
            name: name.into(),
            total: 8,
            regressions: 0,
            top1_before: 8,
            top1_after: 8,
            recovery_before: Some(0),
            recovery_after: Some(0),
            cost_before: Some(100.0),
            cost_after: Some(100.0),
        }
    }

    fn cost_partition() -> PartitionEvidence {
        PartitionEvidence { cost_before: Some(100.0), cost_after: Some(90.0), ..plain("verification") }
    }

    fn calibrated() -> Option<CalibrationEvidence> {
        Some(CalibrationEvidence {
            temperature: 1.25,
            ece_before: 0.31,
            ece_after: 0.12,
            argmax_preserved: true,
            independent: true,
        })
    }

    fn positive() -> GateEvidence {
        GateEvidence {
            anchor: plain("anchor"),
            dev: plain("dev"),
            verification: cost_partition(),
            calibration: calibrated(),
            partitions_independent: true,
        }
    }

    // Verification slice with a real Top-1 strict improvement and zero regression. Every
    // other factor stays at the known-positive base, so the calibration tests isolate one.
    fn real_top1_gain() -> GateEvidence {
        let mut e = positive();
        e.verification.top1_before = 7;
        e.verification.top1_after = 8;
        e.verification.cost_after = Some(100.0);
        e
    }

    fn findings(d: &GateDecision) -> Vec<String> {
        serde_json::from_str::<Vec<String>>(&d.missing_evidence_json)
            .expect("missing_evidence_json must stay a JSON array of refusal codes")
    }

    fn codes(items: &[&str]) -> Vec<String> {
        items.iter().map(|s| (*s).to_string()).collect()
    }

    #[test]
    fn allows_real_cost_gain_with_zero_regression_and_calibration() {
        let d = evaluate(&positive());
        assert!(d.allowed, "real cost gain must pass, got {}", d.missing_evidence_json);
        assert_eq!(findings(&d), Vec::<String>::new());
    }

    #[test]
    fn rejects_empty_verification_alone() {
        let mut e = positive();
        e.verification = PartitionEvidence { total: 0, top1_before: 0, top1_after: 0, ..plain("verification") };
        let d = evaluate(&e);
        assert!(!d.allowed);
        assert_eq!(findings(&d), codes(&["verification:empty"]));
    }

    #[test]
    fn rejects_anchor_single_regression_alone() {
        let mut e = positive();
        e.anchor.regressions = 1;
        let d = evaluate(&e);
        assert!(!d.allowed);
        assert_eq!(findings(&d), codes(&["anchor:regressions=1"]));
    }

    #[test]
    fn rejects_dev_single_regression_alone() {
        let mut e = positive();
        e.dev.regressions = 1;
        let d = evaluate(&e);
        assert!(!d.allowed);
        assert_eq!(findings(&d), codes(&["dev:regressions=1"]));
    }

    #[test]
    fn rejects_verification_single_regression_alone() {
        let mut e = positive();
        e.verification.regressions = 1;
        let d = evaluate(&e);
        assert!(!d.allowed);
        assert_eq!(findings(&d), codes(&["verification:regressions=1"]));
    }

    #[test]
    fn rejects_perfect_accuracy_loss_only_alone() {
        // 8/8 -> 8/8 with unchanged cost: a loss-only delta must never pass.
        let mut e = positive();
        e.verification.cost_after = Some(100.0);
        let d = evaluate(&e);
        assert!(!d.allowed);
        assert_eq!(findings(&d), codes(&["verification:no_strict_real_gain"]));
    }

    #[test]
    fn rejects_unmeasured_cost_padded_with_zero() {
        // Missing cost evidence must not be filled with 0.0 and reinterpreted as a gain.
        let mut e = positive();
        e.verification.cost_before = Some(0.0);
        e.verification.cost_after = Some(0.0);
        let d = evaluate(&e);
        assert!(!d.allowed);
        assert_eq!(findings(&d), codes(&["verification:cost_unavailable", "verification:no_strict_real_gain"]));
    }

    #[test]
    fn unavailable_measurements_are_partition_local_and_never_compared() {
        let mut e = positive();
        let mut r = requirements();
        r.anchor.cost_required = true;
        r.dev.recovery_slice = true;
        r.verification.recovery_slice = true;
        e.anchor.cost_after = None;
        e.dev.recovery_before = None;
        e.verification.recovery_after = None;
        e.verification.cost_before = None;
        assert_eq!(findings(&evaluate_with_requirements(&e, &r)), codes(&[
            "anchor:cost_unavailable", "dev:recovery_unavailable",
            "verification:cost_unavailable", "verification:recovery_unavailable",
            "verification:no_strict_real_gain",
        ]));
    }

    #[test]
    fn missing_recovery_cannot_establish_equal_accuracy_for_cost_gain() {
        let mut e = positive();
        let mut r = requirements();
        r.verification.recovery_slice = true;
        e.verification.recovery_before = None;
        e.verification.recovery_after = None;
        assert_eq!(findings(&evaluate_with_requirements(&e, &r)), codes(&[
            "verification:recovery_unavailable", "verification:no_strict_real_gain",
        ]));
        e.verification.top1_before = 7;
        assert_eq!(findings(&evaluate_with_requirements(&e, &r)), codes(&["verification:recovery_unavailable"]));
    }

    #[test]
    fn measured_zero_after_cost_is_valid_but_recovery_drop_blocks_gain() {
        let mut e = positive();
        e.verification.cost_after = Some(0.0);
        assert!(evaluate(&e).allowed);
        e.verification.recovery_before = Some(1);
        assert_eq!(findings(&evaluate(&e)), codes(&[
            "verification:recovery_count_regressed=1->0", "verification:no_strict_real_gain",
        ]));
    }

    #[test]
    fn rejects_uncalibrated_alone() {
        let mut e = positive();
        e.calibration = None;
        let d = evaluate(&e);
        assert!(!d.allowed);
        assert_eq!(findings(&d), codes(&["calibration:temperature_ece_independent_evidence_missing"]));
    }

    #[test]
    fn rejects_non_independent_calibration_alone() {
        let mut e = positive();
        e.calibration.as_mut().unwrap().independent = false;
        let d = evaluate(&e);
        assert!(!d.allowed);
        assert_eq!(findings(&d), codes(&["calibration:not_independent"]));
    }

    #[test]
    fn rejects_non_positive_or_non_finite_temperature_alone() {
        let mut zero = positive();
        zero.calibration.as_mut().unwrap().temperature = 0.0;
        assert_eq!(findings(&evaluate(&zero)), codes(&["calibration:temperature_not_positive"]));

        let mut nan = positive();
        nan.calibration.as_mut().unwrap().temperature = f64::NAN;
        assert_eq!(findings(&evaluate(&nan)), codes(&["calibration:temperature_not_positive"]));
    }

    #[test]
    fn rejects_non_finite_ece_alone() {
        let mut e = positive();
        e.calibration.as_mut().unwrap().ece_after = f64::NAN;
        let d = evaluate(&e);
        assert!(!d.allowed);
        assert_eq!(findings(&d), codes(&["calibration:ece_not_finite"]));
    }

    #[test]
    fn rejects_calibration_ece_not_reduced_alone() {
        // All other evidence passes: real Top-1 gain, zero regression, independent partitions,
        // finite positive temperature and finite ECE. Only the post-calibration ECE fails to
        // strictly decrease, so the promotion must be refused for that factor alone.
        let mut e = real_top1_gain();
        e.calibration.as_mut().unwrap().ece_after = 0.40;
        let d = evaluate(&e);
        assert!(!d.allowed, "an ECE increase must block promotion, got {}", d.missing_evidence_json);
        assert!(
            d.missing_evidence_json.contains("calibration:ece_not_reduced"),
            "expected calibration:ece_not_reduced, got {}",
            d.missing_evidence_json
        );
    }

    #[test]
    fn ece_refusal_names_exactly_one_factor_for_up_equal_and_non_finite() {
        // Three single-factor controls over the same known-positive base (ECE 0.31 -> 0.12,
        // real Top-1 gain, zero regression, independent partitions, finite temperature). Each
        // one moves only the post-calibration ECE and must produce exactly one refusal code:
        // above the limit, an increase and unchanged ECE are both "not reduced", while a non-finite value is
        // named by the non-finite row alone and never doubles as "not reduced".
        let mut up = real_top1_gain();
        up.calibration.as_mut().unwrap().ece_after = 0.40;
        let d_up = evaluate(&up);
        assert!(!d_up.allowed, "an ECE increase must block promotion");
        assert_eq!(findings(&d_up), codes(&["calibration:ece_not_reduced"]));

        let mut equal = real_top1_gain();
        equal.calibration.as_mut().unwrap().ece_after = 0.31;
        let d_equal = evaluate(&equal);
        assert!(!d_equal.allowed, "unchanged ECE above the limit must block promotion");
        assert_eq!(findings(&d_equal), codes(&["calibration:ece_not_reduced"]));

        let mut non_finite = real_top1_gain();
        non_finite.calibration.as_mut().unwrap().ece_after = f64::NAN;
        let d_non_finite = evaluate(&non_finite);
        assert!(!d_non_finite.allowed, "a non-finite ECE must block promotion");
        assert_eq!(findings(&d_non_finite), codes(&["calibration:ece_not_finite"]));
    }

    #[test]
    fn rejects_calibration_argmax_not_preserved_alone() {
        // Single-factor control: the calibration receipt reports that the temperature-scaled
        // scores changed at least one argmax (harness reduces preserved<total to false), while
        // every other factor stays at the known-positive shape. Strict ECE decrease, finite
        // temperature, independent partitions and the real Top-1 gain all still hold, so the
        // only admissible refusal is the argmax factor, named.
        let mut e = real_top1_gain();
        e.calibration.as_mut().unwrap().argmax_preserved = false;
        let d = evaluate(&e);
        assert!(
            !d.allowed,
            "an argmax change must block promotion, got {}",
            d.missing_evidence_json
        );
        assert!(
            d.missing_evidence_json.contains("calibration:argmax_not_preserved"),
            "expected calibration:argmax_not_preserved, got {}",
            d.missing_evidence_json
        );
    }

    #[test]
    fn rejects_count_regression_with_fabricated_zero_regressions_and_big_cost_drop() {
        // Zero regression counters plus a huge cost drop must not hide a Top-1 count regression.
        let mut e = positive();
        e.verification.top1_after = 6;
        e.verification.regressions = 0;
        e.verification.cost_after = Some(10.0);
        let d = evaluate(&e);
        assert!(!d.allowed);
        assert_eq!(findings(&d), codes(&["verification:top1_count_regressed=8->6", "verification:no_strict_real_gain"]));
    }

    #[test]
    fn rejects_non_finite_cost_alone() {
        let mut e = positive();
        e.verification.cost_before = Some(f64::NAN);
        let d = evaluate(&e);
        assert!(!d.allowed);
        assert_eq!(findings(&d), codes(&["verification:cost_unavailable", "verification:no_strict_real_gain"]));
    }

    #[test]
    fn rejects_negative_cost_alone() {
        let mut e = positive();
        e.verification.cost_after = Some(-5.0);
        let d = evaluate(&e);
        assert!(!d.allowed);
        assert_eq!(findings(&d), codes(&["verification:cost_unavailable", "verification:no_strict_real_gain"]));
    }

    #[test]
    fn rejects_top1_count_exceeding_denominator_alone() {
        let mut e = positive();
        e.verification.top1_after = 9;
        let d = evaluate(&e);
        assert!(!d.allowed);
        assert_eq!(findings(&d), codes(&["verification:top1_count_exceeds_denominator"]));
    }

    #[test]
    fn rejects_recovery_count_exceeding_denominator_alone() {
        let mut e = positive();
        e.verification.recovery_after = Some(9);
        let d = evaluate(&e);
        assert!(!d.allowed);
        assert_eq!(findings(&d), codes(&["verification:recovery_count_exceeds_denominator"]));
    }

    #[test]
    fn rejects_not_independent_partitions_alone() {
        let mut e = positive();
        e.partitions_independent = false;
        let d = evaluate(&e);
        assert!(!d.allowed);
        assert_eq!(findings(&d), codes(&["partitions:not_independent"]));
    }

    #[test]
    fn pure_anchor_and_top1_gain_need_no_optional_measurements() {
        let mut e = real_top1_gain();
        for p in [&mut e.anchor, &mut e.dev, &mut e.verification] {
            p.cost_before = None;
            p.cost_after = None;
            p.recovery_before = None;
            p.recovery_after = None;
        }
        let mut r = requirements();
        assert!(evaluate_with_requirements(&e, &r).allowed);
        r.anchor.cost_required = true;
        assert_eq!(findings(&evaluate_with_requirements(&e, &r)), codes(&["anchor:cost_unavailable"]));
        e.verification.top1_before = 8;
        assert_eq!(findings(&evaluate(&e)), codes(&["verification:cost_unavailable", "verification:no_strict_real_gain"]));
        e.verification.recovery_before = Some(0);
        e.verification.recovery_after = Some(1);
        assert!(evaluate(&e).allowed);
    }

    #[test]
    fn cost_gain_without_a_recovery_slice_needs_only_equal_top1() {
        let mut e = positive();
        e.verification.recovery_before = None;
        e.verification.recovery_after = None;
        assert!(evaluate(&e).allowed);
    }

    #[test]
    fn calibration_tolerance_and_exclusive_caller_limit() {
        let mut e = real_top1_gain();
        let mut r = requirements();
        for (before, after, allowed) in [
            (0.0, 0.0, true), (0.0, 1e-9, true), (0.0, 1.1e-9, false),
            (0.31, 0.2, false), (0.31, 0.21, false), (0.31, 0.19, true),
        ] {
            let c = e.calibration.as_mut().unwrap();
            c.ece_before = before;
            c.ece_after = after;
            assert_eq!(evaluate_with_requirements(&e, &r).allowed, allowed, "{before} -> {after}");
        }
        r.ece_limit = 0.18;
        assert!(!evaluate_with_requirements(&e, &r).allowed);
    }

    #[test]
    fn allows_strict_top1_gain_without_cost_or_recovery_movement() {
        let mut e = positive();
        e.verification.top1_before = 7;
        e.verification.cost_after = Some(100.0);
        assert!(evaluate(&e).allowed);
    }

    #[test]
    fn allows_recovery_gain_without_cost_or_top1_movement() {
        let mut e = positive();
        e.verification.recovery_before = Some(1);
        e.verification.recovery_after = Some(3);
        e.verification.cost_after = Some(100.0);
        assert!(evaluate(&e).allowed);
    }

    #[test]
    fn cost_gain_is_strict_decrease_not_an_invented_ratio() {
        // The contract branch is "full holdout strict decrease"; a 4% decrease is still an
        // evidence-backed gain, and no self-invented 0.95 multiplier may veto it.
        let mut e = positive();
        e.verification.cost_after = Some(96.0);
        assert!(evaluate(&e).allowed, "strict decrease must pass: {}", evaluate(&e).missing_evidence_json);

        let mut worse = positive();
        worse.verification.cost_after = Some(100.5);
        let d = evaluate(&worse);
        assert!(!d.allowed);
        assert_eq!(findings(&d), codes(&["verification:no_strict_real_gain"]));
    }

    #[test]
    fn allows_strict_ece_decrease_with_argmax_preserved() {
        // Positive control on the known-positive base: ECE strictly drops (0.31 -> 0.12) and
        // every argmax survives the temperature scaling, so the calibration gate raises no
        // finding at all and the decision carries an empty refusal list.
        let e = real_top1_gain();
        assert_eq!(findings(&evaluate(&e)), Vec::<String>::new());
        assert!(evaluate(&e).allowed);
    }

    #[test]
    fn strict_ece_decrease_with_changed_argmax_is_refused_for_that_factor_alone() {
        // Same evidence as the positive control above, with only the argmax preservation flag
        // flipped: the ECE drop is unchanged, so the refusal must name that factor alone.
        let mut e = real_top1_gain();
        e.calibration.as_mut().unwrap().argmax_preserved = false;
        let d = evaluate(&e);
        assert!(!d.allowed);
        assert_eq!(findings(&d), codes(&["calibration:argmax_not_preserved"]));
    }

    mod compatibility_gate_tests {
        use super::*;

        fn compatible() -> CompatibilityEvidence {
            CompatibilityEvidence {
                contract_version_expected: "contract-v1".into(),
                contract_version_loaded: "contract-v1".into(),
                graph_topology_expected: "graph-v1/NodeDefinition-v1".into(),
                graph_topology_loaded: "graph-v1/NodeDefinition-v1".into(),
                reload_ok: true,
                reload_evidence_available: true,
                unresolved_conflicts: 0,
                conflict_manifest_available: true,
                lineage_evidence_available: true,
                lineage_anomalies: 0,
            }
        }

        fn refused(c: &CompatibilityEvidence, expected: &[&str]) {
            let d = evaluate_with_compatibility(&positive(), Some(c));
            assert_eq!(findings(&d), codes(expected));
            assert!(!d.allowed);
        }

        #[test]
        fn contract_version() {
            let mut c = compatible();
            c.contract_version_loaded = "contract-v2".into();
            refused(&c, &["contract_version_mismatch"]);
        }

        #[test]
        fn graph_topology() {
            let mut c = compatible();
            c.graph_topology_loaded = "graph-v1/NodeDefinition-v2".into();
            refused(&c, &["graph_topology_mismatch"]);
        }

        #[test]
        fn new_process_reload() {
            let mut c = compatible();
            c.reload_ok = false;
            refused(&c, &["new_process_reload_failed"]);
        }

        #[test]
        fn conflicts() {
            let mut c = compatible();
            c.unresolved_conflicts = 2;
            refused(&c, &["unresolved_conflicts"]);
        }

        #[test]
        fn lineage() {
            let mut c = compatible();
            c.lineage_anomalies = 1;
            refused(&c, &["lineage_anomaly"]);
        }

        #[test]
        fn missing_conflict_manifest_refuses_by_name_alone() {
            // R1: an unreadable conflict manifest is not "zero conflicts". Every other
            // compatibility and evidence factor holds, so the refusal names that one
            // missing key and nothing else.
            let mut c = compatible();
            c.conflict_manifest_available = false;
            refused(&c, &["conflict_manifest_unavailable"]);
        }

        #[test]
        fn readable_manifest_with_zero_unresolved_conflicts_passes() {
            // R1 allow control: a measured manifest with a real zero count is evidence,
            // not a placeholder, so the conflict rows stay silent.
            let d = evaluate_with_compatibility(&positive(), Some(&compatible()));
            assert!(d.allowed, "measured zero conflicts must not refuse: {}", d.missing_evidence_json);
            assert_eq!(d.missing_evidence_json, "[]");
        }

        #[test]
        fn missing_lineage_receipt_refuses_by_name_alone() {
            // R1: lineage evidence that could not be obtained is a named refusal. A zero
            // anomaly count is only evidence when the receipt was actually read, so an
            // unavailable receipt must never pass as "no anomalies".
            let mut c = compatible();
            c.lineage_evidence_available = false;
            refused(&c, &["lineage_receipt_unavailable"]);
        }

        #[test]
        fn missing_evidence_blocks() {
            assert!(!evaluate_with_compatibility(&positive(), None).allowed);
        }

        #[test]
        fn all_compatible() {
            let d = evaluate_with_compatibility(&positive(), Some(&compatible()));
            assert!(d.allowed);
            assert_eq!(d.missing_evidence_json, "[]");
        }

        #[test]
        fn two_findings_in_order() {
            let mut c = compatible();
            c.reload_ok = false;
            c.lineage_anomalies = 2;
            refused(&c, &["new_process_reload_failed", "lineage_anomaly"]);
        }

        #[test]
        fn earlier_refusal_and_compatibility_findings_are_unioned() {
            let mut e = positive();
            e.partitions_independent = false;
            let mut c = compatible();
            c.reload_ok = false;
            let d = evaluate_with_compatibility(&e, Some(&c));
            assert!(!d.allowed);
            assert_eq!(findings(&d), codes(&["partitions:not_independent", "new_process_reload_failed"]));
        }

        #[test]
        fn single_gate5_factor_stays_visible_after_a_gate1_refusal() {
            // One factor only, over an already-refusing evidence set: the gate 5 code is
            // appended after the prior rows, so neither side can hide the other.
            let mut e = positive();
            e.verification = PartitionEvidence { total: 0, top1_before: 0, top1_after: 0, ..plain("verification") };
            let mut c = compatible();
            c.contract_version_loaded = "contract-v2".into();
            let d = evaluate_with_compatibility(&e, Some(&c));
            assert!(!d.allowed);
            assert_eq!(findings(&d), codes(&["verification:empty", "contract_version_mismatch"]));
        }

        #[test]
        fn single_gate5_lineage_factor_stays_visible_after_a_gate2_refusal() {
            let mut e = positive();
            e.anchor.regressions = 1;
            let mut c = compatible();
            c.lineage_anomalies = 3;
            let d = evaluate_with_compatibility(&e, Some(&c));
            assert!(!d.allowed);
            assert_eq!(findings(&d), codes(&["anchor:regressions=1", "lineage_anomaly"]));
        }

        #[test]
        fn empty_verification_and_conflicts_are_unioned() {
            // Lead ruling §3.2/§4: a gate 1 refusal must not hide the gate 5 code, so the
            // union carries both, in refusal-table order (prior rows first).
            let mut e = positive();
            e.verification = plain("verification");
            e.verification.total = 0;
            let mut c = compatible();
            c.unresolved_conflicts = 1;
            let d = evaluate_with_compatibility(&e, Some(&c));
            assert!(!d.allowed);
            assert_eq!(findings(&d), codes(&["verification:empty", "unresolved_conflicts"]));
        }

        #[test]
        fn earlier_refusal_keeps_all_prior_rows_verbatim() {
            // Multiple prior refusals plus one gate 5 code: nothing is truncated and the
            // earlier order is preserved exactly.
            let mut e = positive();
            e.anchor.regressions = 1;
            e.verification.cost_before = Some(f64::NAN);
            let mut c = compatible();
            c.contract_version_loaded = "contract-v2".into();
            let d = evaluate_with_compatibility(&e, Some(&c));
            assert_eq!(
                findings(&d),
                codes(&[
                    "anchor:regressions=1",
                    "verification:cost_unavailable",
                    "verification:no_strict_real_gain",
                    "contract_version_mismatch",
                ])
            );
        }

        #[test]
        fn missing_evidence_blocks_with_named_code_and_prior_rows() {
            // No compatibility value at all: the named code is appended to the union, never
            // used to drop the rows the evidence gates already produced.
            let mut e = positive();
            e.partitions_independent = false;
            let d = evaluate_with_compatibility(&e, None);
            assert!(!d.allowed);
            assert_eq!(findings(&d), codes(&["partitions:not_independent", "compatibility_not_assessed"]));
        }

        #[test]
        fn unavailable_reload_receipt_is_named_apart_from_a_failed_reload() {
            // Unavailable receipt is one code only; a measured failed reload is the other,
            // and they never double-report the same factor.
            let mut c = compatible();
            c.reload_evidence_available = false;
            c.reload_ok = false;
            refused(&c, &["reload_receipt_unavailable"]);

            let mut measured_failure = compatible();
            measured_failure.reload_ok = false;
            refused(&measured_failure, &["new_process_reload_failed"]);
        }

        #[test]
        fn unavailable_contract_version_is_named_apart_from_a_mismatch() {
            let mut c = compatible();
            c.contract_version_expected = String::new();
            c.contract_version_loaded = String::new();
            refused(&c, &["contract_version_unavailable"]);

            let mut c2 = compatible();
            c2.graph_topology_loaded = String::new();
            refused(&c2, &["graph_topology_unavailable"]);
        }

        #[test]
        fn union_keeps_gate_one_through_four_rows_when_compatibility_is_clean() {
            let mut e = positive();
            e.partitions_independent = false;
            let d = evaluate_with_compatibility(&e, Some(&compatible()));
            assert!(!d.allowed);
            assert_eq!(findings(&d), codes(&["partitions:not_independent"]));
        }
    }
}
