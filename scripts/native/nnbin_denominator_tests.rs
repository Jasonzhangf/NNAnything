// Partition-denominator tests for the shared evaluator.
//
// The flywheel gate reads `EvalStats.correct_groups` / `total_groups` straight into
// `PartitionEvidence`.  These cases pin the one rule the audit found broken: an
// abstention-only or empty partition keeps its full denominator and reports accuracy
// 0.0, so it can never read as a perfect pass.

use crate::nnbin::{self, TrainCandidate, TrainGroup};

fn group(id: &str, allowed: &[bool]) -> TrainGroup {
    TrainGroup {
        group_ref: id.to_string(),
        candidates: allowed
            .iter()
            .enumerate()
            .map(|(i, allowed)| {
                let mut features = [0.0f64; 64];
                features[i % 64] = 1.0;
                TrainCandidate {
                    candidate_ref: format!("{id}:c{i}"),
                    features,
                    allowed: *allowed,
                }
            })
            .collect(),
        weight: 1.0,
    }
}

#[test]
fn empty_partition_keeps_zero_total_and_never_reports_perfect_accuracy() {
    let model = nnbin::create_xavier_model(7, "denominator", "1.0.0");
    let stats = nnbin::evaluate_groups(&model, &[]);
    assert_eq!(stats.total_groups, 0);
    assert_eq!(stats.correct_groups, 0);
    assert_eq!(stats.accuracy, 0.0, "an empty partition must not read as 1.0");
}

#[test]
fn abstention_only_partition_stays_in_the_denominator() {
    let model = nnbin::create_xavier_model(7, "denominator", "1.0.0");
    let groups = vec![
        // No allowed candidate: an abstention-only group.
        group("abstain", &[false, false]),
        // Single candidate: no competition, so it cannot be scored.
        group("single", &[true]),
    ];
    let stats = nnbin::evaluate_groups(&model, &groups);
    assert_eq!(stats.total_groups, 2, "dropped groups must stay in the denominator");
    assert_eq!(stats.correct_groups, 0);
    assert_eq!(stats.accuracy, 0.0);
}

#[test]
fn mixed_partition_denominator_counts_unscorable_groups() {
    let model = nnbin::create_xavier_model(7, "denominator", "1.0.0");
    let groups = vec![group("scored", &[true, false]), group("abstain", &[false, false])];
    let stats = nnbin::evaluate_groups(&model, &groups);
    assert_eq!(stats.total_groups, 2);
    assert!(stats.correct_groups <= 1);
    assert!(stats.accuracy < 1.0, "one unscorable group must lower the ratio");
}
