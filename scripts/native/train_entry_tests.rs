// Refusal-path coverage for the fixed `s1-train-entry-v1` entry.
// No training, no calibration and no candidate weights are produced here: every
// case must stop before an update or a write, so these tests stay pure refusals.

use crate::{
    flywheel_core as core,
    nnbin,
    train_entry::{empty_partition, groups, identity, identity_migration_hint, missing_measurement_decisions, missing_measurements, model_identity_status, run, ModelIdentity, FILM_ORDERING_DECLARED, FILM_PERMUTATION_DECLARED},
};
use serde_json::{json, Value};
use std::{
    path::PathBuf,
    sync::atomic::{AtomicUsize, Ordering},
};

const X_SOURCE: &str = "nnanything.nn-code.single-table.encoder.v1";

fn candidate(allowed: bool) -> Value {
    json!({"candidate_ref": if allowed {"gold"} else {"other"}, "x": vec![0.25; 64], "allowed": allowed})
}

fn group(id: &str, partition: &str, family: &str) -> Value {
    // Both granularities are required; the fixture keeps them equal unless a test splits them.
    group_with_families(id, partition, family, family)
}

fn group_with_families(id: &str, partition: &str, group_family: &str, partition_family: &str) -> Value {
    json!({
        "id": id,
        "partition": partition,
        "group_family": group_family,
        "partition_family": partition_family,
        "binary_sha256": "a".repeat(64),
        "evidence_anchor_sha": "b".repeat(40),
        "g": vec![0.5; 16],
        "candidates": [candidate(true), candidate(false)],
    })
}

fn request() -> Value {
    json!({
        "contract": "s1-train-entry-v1",
        "domain": "cli",
        "x_source": X_SOURCE,
        "g_source": "blueprint-3.2",
        "recipe": {
            "seed": 20261225,
            "lr": 0.001,
            "epochs": 200,
            "stop_loss": 0.01,
            "anchor_lambda": 1.0,
            "old_ratio": 0.25,
            "fit_partition": "train",
            "early_stop_partition": "train"
        },
        "groups": [
            group("g-anchor", "anchor", "fam-anchor"),
            group("g-dev", "dev", "fam-dev"),
            group("g-new", "train", "fam-new"),
            group("g-ver", "verification", "fam-ver"),
        ],
    })
}

fn with_replay(mut v: Value) -> Value {
    let mut replay = group("g-old", "train", "fam-old");
    replay["is_replay"] = json!(true);
    v["groups"].as_array_mut().unwrap().push(replay);
    v
}

/// Fixture parent identity. Nothing is written to disk here, so the digest only has to
/// be a well-formed 64-hex identity for the consistency checks under test.
fn parent() -> nnbin::Model {
    let mut model = nnbin::create_xavier_model(1, "fixture", "1");
    model.digest = "a".repeat(64);
    model
}

/// Fixture parent on disk. The digest is the one recomputed from the bytes, because the
/// trainer compares the on-disk parent against `parent_digest`.
fn parent_model() -> nnbin::Model {
    let mut model = parent();
    model.digest = String::new();
    nnbin::parse_nnbin_bytes(&nnbin::serialize_nnbin(&model).unwrap()).unwrap()
}

fn refusal(mode: &str, request: Value) -> String {
    let model = parent();
    run(mode, request, Some((&model, &model))).unwrap_err()
}

/// Temporary NNBIN pair on disk. The refusal paths under test are the ones after the
/// model read, so the files must exist and decode; the directory is removed on drop.
struct ModelPair {
    dir: PathBuf,
    parent: PathBuf,
    candidate: PathBuf,
}

impl ModelPair {
    fn new(parent_encoder: &str, candidate_encoder: &str) -> Self {
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let n = NEXT.fetch_add(1, Ordering::SeqCst);
        let dir = std::env::temp_dir().join(format!("nnanything-entry-{}-{n}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let parent = dir.join("parent.nnbin");
        let candidate = dir.join("candidate.nnbin");
        let mut disk_parent = parent_model();
        disk_parent.encoder_version = parent_encoder.to_string();
        let mut disk_candidate = parent_model();
        disk_candidate.encoder_version = candidate_encoder.to_string();
        nnbin::save_nnbin_atomic(&parent, &disk_parent).unwrap();
        nnbin::save_nnbin_atomic(&candidate, &disk_candidate).unwrap();
        Self { dir, parent, candidate }
    }

    /// Digest as recomputed from the bytes on disk, which is what the entry compares against.
    fn parent_digest(&self) -> String {
        nnbin::parse_nnbin_bytes(&std::fs::read(&self.parent).unwrap()).unwrap().digest
    }

    fn candidate_digest(&self) -> String {
        nnbin::parse_nnbin_bytes(&std::fs::read(&self.candidate).unwrap()).unwrap().digest
    }
}

impl Drop for ModelPair {
    fn drop(&mut self) {
        std::fs::remove_dir_all(&self.dir).unwrap();
    }
}

#[test]
fn groups_sort_candidates_by_reference_for_reproducible_training() {
    let mut v = request();
    let row = v["groups"].as_array_mut().unwrap().iter_mut().find(|g| g["partition"] == "train").unwrap();
    row["candidates"] = json!([
        {"candidate_ref":"z", "x":vec![0.25;64], "allowed":false},
        {"candidate_ref":"a", "x":vec![0.25;64], "allowed":true}
    ]);
    let parsed = groups(&v).unwrap();
    let train = parsed.iter().find(|g| g.partition == "train").unwrap();
    assert_eq!(train.film.candidates.iter().map(|c| c.candidate_ref.as_str()).collect::<Vec<_>>(), vec!["a", "z"]);
}

#[test]
fn evaluator_missing_evidence_counts_decisions_not_keys() {
    let partitions = [core::PartitionEvidence { total: 1, ..empty_partition("dev") }];
    let missing = missing_measurements(&[("dev", &partitions[0])]);
    assert_eq!(missing, vec![json!("dev:cost_unavailable"), json!("dev:recovery_unavailable")]);
    assert_eq!(missing_measurement_decisions(&[("dev", &partitions[0])], &missing), 1);

    let measured = core::PartitionEvidence { total: 3, cost_before: Some(12.0), cost_after: Some(9.0), ..empty_partition("dev") };
    let measured_missing = missing_measurements(&[("dev", &measured)]);
    assert_eq!(measured_missing, vec![json!("dev:recovery_unavailable")]);
    assert_eq!(missing_measurement_decisions(&[("dev", &measured)], &measured_missing), 3);

    let empty = [empty_partition("dev")];
    assert_eq!(missing_measurements(&[("dev", &empty[0])]), Vec::<Value>::new());
    assert_eq!(missing_measurement_decisions(&[("dev", &empty[0])], &[]), 0);
}

#[test]
fn identity_tolerance_is_exact() {
    assert_eq!(identity(0.0, 1.01e-12).unwrap_err(), "EPOCH_ZERO_MISMATCH");
    assert_eq!(identity(0.0, 1e-12).unwrap(), 1e-12);
    assert_eq!(identity(0.0, f64::NAN).unwrap_err(), "EPOCH_ZERO_MISMATCH");
}

#[test]
fn unknown_mode_and_contract_are_refused() {
    assert_eq!(refusal("identity", request()), "UNKNOWN_MODE");
    let mut v = request();
    v["contract"] = json!("s1-train-entry-v0");
    assert_eq!(refusal("evaluator", v), "UNSUPPORTED_CONTRACT");
    let mut v = request();
    v["domain"] = json!("terminal");
    assert_eq!(refusal("evaluator", v), "UNSUPPORTED_DOMAIN");
    let mut v = request();
    v["g_source"] = json!("blueprint-3.1");
    assert_eq!(refusal("evaluator", v), "UNSUPPORTED_G_SOURCE");
}

#[test]
fn missing_recipe_budget_is_named_per_key() {
    for key in ["seed", "lr", "epochs", "stop_loss", "anchor_lambda", "old_ratio", "fit_partition", "early_stop_partition"] {
        let mut v = with_replay(request());
        v["recipe"].as_object_mut().unwrap().remove(key);
        assert_eq!(refusal("trainer", v), "MISSING_RECIPE_BUDGET", "key {key}");
    }
}

#[test]
fn recipe_drift_is_refused_instead_of_defaulted() {
    for (key, value) in [("seed", json!(1)), ("lr", json!(0.01)), ("epochs", json!(20)), ("stop_loss", json!(0.0)), ("anchor_lambda", json!(0.0)), ("old_ratio", json!(0.5))] {
        let mut v = with_replay(request());
        v["recipe"][key] = value;
        assert_eq!(refusal("trainer", v), format!("RECIPE_MISMATCH:{key}"));
    }
}

#[test]
fn verification_is_read_only_for_fit_and_calibration() {
    for key in ["fit_partition", "early_stop_partition"] {
        let mut v = with_replay(request());
        v["recipe"][key] = json!("verification");
        assert_eq!(refusal("trainer", v), "VERIFICATION_NOT_READONLY", "key {key}");
    }
    let mut v = request();
    v["partition"] = json!("verification");
    assert_eq!(refusal("calibrator", v), "VERIFICATION_NOT_READONLY");
    let mut v = request();
    v["partition"] = json!("train");
    assert_eq!(refusal("calibrator", v), "INVALID_CALIBRATION_PARTITION");
}

#[test]
fn calibration_group_shape_is_all_or_nothing() {
    let mut v = request();
    v["partition"] = json!("dev");
    let files = ModelPair::new(X_SOURCE, X_SOURCE);
    v["groups"][1]["candidates"][1]["allowed"] = json!(true);
    v["candidate_model_path"] = json!(files.candidate);
    assert_eq!(refusal("calibrator", v), "UNSUPPORTED_CALIBRATION_GROUP");

    // A third distinct candidate breaks "exactly two, exactly one gold" as a whole batch.
    let mut v = request();
    v["partition"] = json!("dev");
    let mut extra = candidate(false);
    extra["candidate_ref"] = json!("other-2");
    v["groups"][1]["candidates"].as_array_mut().unwrap().push(extra);
    let files = ModelPair::new(X_SOURCE, X_SOURCE);
    v["candidate_model_path"] = json!(files.candidate);
    assert_eq!(refusal("calibrator", v), "UNSUPPORTED_CALIBRATION_GROUP");
}

#[test]
fn trainer_requires_replay_and_new_groups() {
    let mut v = request();
    let files = ModelPair::new(X_SOURCE, X_SOURCE);
    v["parent_digest"] = json!(files.parent_digest());
    v["base_model_path"] = json!(files.parent);
    v["groups"].as_array_mut().unwrap().retain(|g| g["id"] != "g-old");
    assert_eq!(refusal("trainer", v), "MISSING_REPLAY_OR_NEW_TRAIN_GROUPS");

    let mut v = with_replay(request());
    let files = ModelPair::new(X_SOURCE, X_SOURCE);
    v["parent_digest"] = json!(files.parent_digest());
    v["base_model_path"] = json!(files.parent);
    v["groups"].as_array_mut().unwrap().retain(|g| g["id"] != "g-new");
    assert_eq!(refusal("trainer", v), "MISSING_REPLAY_OR_NEW_TRAIN_GROUPS");
}

#[test]
fn trainer_refuses_parent_digest_and_encoder_mismatch() {
    let mut v = with_replay(request());
    let files = ModelPair::new(X_SOURCE, X_SOURCE);
    v["parent_digest"] = json!("0".repeat(64));
    v["base_model_path"] = json!(files.parent);
    assert_eq!(refusal("trainer", v), "PARENT_DIGEST_MISMATCH");

    let mut v = with_replay(request());
    let files = ModelPair::new("nnanything.nn-code.other.encoder", X_SOURCE);
    v["parent_digest"] = json!(files.parent_digest());
    v["base_model_path"] = json!(files.parent);
    assert_eq!(refusal("trainer", v), "ENCODER_VERSION_MISMATCH");
}

#[test]
fn group_and_candidate_contract_is_enforced() {
    let mut v = request();
    v["groups"][0]["evidence_anchor_sha"] = json!("");
    assert_eq!(refusal("evaluator", v), "MISSING_OR_INVALID_evidence_anchor_sha");

    let mut v = request();
    v["groups"][0]["binary_sha256"] = json!("abc");
    assert_eq!(refusal("evaluator", v), "MISSING_OR_INVALID_binary_sha256");

    // Cross-partition exclusivity is decided on `partition_family` only.
    let mut v = request();
    v["groups"][1]["partition_family"] = json!("fam-anchor");
    assert_eq!(refusal("evaluator", v), "SOURCE_FAMILY_LEAK:anchor|dev");

    let mut v = request();
    v["groups"][0]["g"] = json!(vec![0.0; 15]);
    assert_eq!(refusal("evaluator", v), "INVALID_GOAL");

    let mut v = request();
    v["groups"][0]["candidates"][0]["x"] = json!(vec![0.0; 63]);
    assert_eq!(refusal("evaluator", v), "INVALID_FEATURES");

    let mut v = request();
    v["groups"][0]["candidates"][1]["candidate_ref"] = json!("gold");
    assert_eq!(refusal("evaluator", v), "DUPLICATE_CANDIDATE_REF");

    let mut v = request();
    v["groups"].as_array_mut().unwrap().push(group("g-anchor", "anchor", "fam-anchor-2"));
    assert_eq!(refusal("evaluator", v), "DUPLICATE_GROUP_ID");

    let mut v = request();
    v["groups"][0]["partition"] = json!("holdout");
    assert_eq!(refusal("evaluator", v), "INVALID_PARTITION");
}

#[test]
fn both_family_granularities_are_required_by_name() {
    for key in ["group_family", "partition_family"] {
        let mut v = request();
        v["groups"][0].as_object_mut().unwrap().remove(key);
        assert_eq!(refusal("evaluator", v), format!("MISSING_OR_INVALID_{key}"), "absent {key}");

        let mut v = request();
        v["groups"][0][key] = json!("");
        assert_eq!(refusal("evaluator", v), format!("MISSING_{}", key.to_uppercase()), "empty {key}");
    }
    // The legacy single field alone no longer satisfies the schema.
    let mut v = request();
    for row in v["groups"].as_array_mut().unwrap() {
        row.as_object_mut().unwrap().remove("group_family");
        row.as_object_mut().unwrap().remove("partition_family");
        row["source_family"] = json!("fam-legacy");
    }
    assert_eq!(refusal("evaluator", v), "MISSING_OR_INVALID_group_family");
}

#[test]
fn partition_family_carries_cross_partition_exclusivity_only() {
    // Same `partition_family` repeated inside one partition is legal when the group identities
    // differ: the fixture shape keeps several groups and states under one family.
    let mut v = request();
    let extra = group_with_families("g-train-2", "train", "fam-new-2", "fam-new");
    v["groups"].as_array_mut().unwrap().push(extra);
    let parsed = groups(&v).unwrap();
    assert_eq!(
        parsed.iter().filter(|g| g.partition == "train").map(|g| g.film.group_ref.as_str()).collect::<Vec<_>>(),
        vec!["g-new", "g-train-2"]
    );

    // The narrowed key now means exactly "the same group_family appears twice in a partition".
    // A distinct id is required: the shared identity under test is the group family, so the
    // duplicate-id refusal must stay out of the way of the narrowed key.
    let dup = group_with_families("g-train-3", "train", "fam-new-2", "fam-new");
    v["groups"].as_array_mut().unwrap().push(dup);
    assert_eq!(refusal("evaluator", v.clone()), "DUPLICATE_SOURCE_FAMILY_IN_PARTITION");

    // A shared partition_family across partitions is still a leak, on either pair of names.
    let mut leak = request();
    leak["groups"][1]["partition_family"] = json!("fam-new");
    assert_eq!(refusal("evaluator", leak), "SOURCE_FAMILY_LEAK:dev|train");

    // A shared group_family alone does not leak: exclusivity is read from partition_family.
    let mut v = request();
    v["groups"][1]["group_family"] = json!("fam-anchor");
    groups(&v).unwrap();
}

#[test]
fn evaluator_requires_calibration_receipt_for_the_same_candidate() {
    // A same-candidate receipt carries the candidate identity; both paths are named so
    // the only refusal left is the one under test.
    let receipt = json!({"candidate_digest": parent().digest, "partition": "dev", "temperature": 1.0,
                         "ece_before": 0.2, "ece_after": 0.1, "independent": true});
    let mut v = request();
    v["parent_digest"] = json!(parent().digest);
    v["base_model_path"] = json!("/nonexistent/parent.nnbin");
    v["candidate_model_path"] = json!("/nonexistent/candidate.nnbin");
    v["calibration_receipt"] = receipt.clone();
    assert_eq!(refusal("evaluator", v), "MODEL_READ_FAILED: No such file or directory (os error 2)");

    // A receipt for another candidate must be refused before the candidate is trusted.
    let mut v = request();
    v["partition"] = json!("dev");
    assert_eq!(refusal("evaluator", v), "MISSING_OR_INVALID_parent_digest");

    // The receipt is checked for identity shape, not defaulted, when its digest is malformed.
    let mut v = request();
    v["parent_digest"] = json!(parent().digest);
    v["base_model_path"] = json!("/nonexistent/parent.nnbin");
    v["candidate_model_path"] = json!("/nonexistent/candidate.nnbin");
    v["calibration_receipt"] = json!({"candidate_digest": "short", "partition": "dev"});
    assert_eq!(refusal("evaluator", v), "MISSING_OR_INVALID_candidate_digest");

    let mut v = request();
    v["parent_digest"] = json!(parent().digest);
    v["base_model_path"] = json!("/nonexistent/parent.nnbin");
    v["candidate_model_path"] = json!("/nonexistent/candidate.nnbin");
    v["calibration_receipt"] = json!(null);
    assert_eq!(refusal("evaluator", v), "MISSING_CALIBRATION_RECEIPT");

    let mut v = request();
    v["parent_digest"] = json!(parent().digest);
    v["base_model_path"] = json!("/nonexistent/parent.nnbin");
    v["candidate_model_path"] = json!("/nonexistent/candidate.nnbin");
    v["calibration_receipt"] = json!({"candidate_digest": parent().digest, "partition": "verification"});
    assert_eq!(refusal("evaluator", v), "VERIFICATION_NOT_READONLY");

    // The candidate model is never read before the parent: a missing parent wins.
    let mut v = request();
    v["parent_digest"] = json!(parent().digest);
    v["base_model_path"] = json!("/nonexistent/parent.nnbin");
    v["candidate_model_path"] = json!("/nonexistent/candidate.nnbin");
    v["calibration_receipt"] = json!({"candidate_digest": "c".repeat(64), "partition": "dev"});
    assert_eq!(refusal("evaluator", v), "MODEL_READ_FAILED: No such file or directory (os error 2)");
}

#[test]
fn evaluator_binds_calibration_receipt_to_the_dev_slice() {
    let files = ModelPair::new(X_SOURCE, X_SOURCE);
    // A receipt that matches the one dev group of the request: one family, one calibrated item.
    let receipt = |families: Value, total: u64, argmax: Value| {
        json!({"candidate_digest": files.candidate_digest(), "partition": "dev", "temperature": 1.0,
               "ece_before": 0.2, "ece_after": 0.1, "independent": true,
               "families": families, "total": total, "argmax_preserved": argmax})
    };
    let evaluate = |receipt: Value| {
        let mut v = request();
        v["parent_digest"] = json!(files.parent_digest());
        v["base_model_path"] = json!(files.parent);
        v["candidate_model_path"] = json!(files.candidate);
        v["calibration_receipt"] = receipt;
        refusal("evaluator", v)
    };
    // The families the calibration was fitted on must be exactly the dev families.
    assert_eq!(evaluate(receipt(json!(["fam-dev", "fam-extra"]), 1, json!(1))), "CALIBRATION_FAMILIES_MISMATCH");
    assert_eq!(evaluate(receipt(json!(["fam-dev"]), 2, json!(1))), "CALIBRATION_TOTAL_MISMATCH");
    // The preserved count is re-checked against the dev batch, so a boolean is not a count.
    assert_eq!(evaluate(receipt(json!(["fam-dev"]), 1, json!(true))), "CALIBRATION_ARGMAX_NOT_PRESERVED");
    assert_eq!(evaluate(receipt(json!(["fam-dev"]), 1, json!(0))), "CALIBRATION_ARGMAX_NOT_PRESERVED");
}

#[test]
fn calibrator_independence_requires_other_partitions_to_be_present() {
    // The full four-partition slice has disjoint families, so it proves independence.
    let full = groups(&request()).unwrap();
    assert!(crate::train_entry::calibration_independence(&crate::train_entry::dev_families(&full), &full));

    // A slice that submits only dev cannot prove independence: the other partitions that must be
    // checked are absent, so the claim is false rather than trivially true.
    let dev_only = groups(&json!({ "domain": "cli", "groups": [group("g-dev", "dev", "fam-dev")] })).unwrap();
    assert!(!crate::train_entry::calibration_independence(&crate::train_entry::dev_families(&dev_only), &dev_only));
}

#[test]
fn evaluator_refuses_unverifiable_independence_claim() {
    let files = ModelPair::new(X_SOURCE, X_SOURCE);
    let mut v = request();
    v["parent_digest"] = json!(files.parent_digest());
    v["base_model_path"] = json!(files.parent);
    v["candidate_model_path"] = json!(files.candidate);
    v["groups"] = json!([group("g-dev", "dev", "fam-dev")]);
    v["calibration_receipt"] = json!({"candidate_digest": files.candidate_digest(), "partition": "dev",
        "temperature": 1.0, "ece_before": 0.2, "ece_after": 0.1, "independent": true,
        "families": ["fam-dev"], "total": 1, "argmax_preserved": 1});
    assert_eq!(refusal("evaluator", v), "CALIBRATION_INDEPENDENCE_UNVERIFIED");
}

#[test]
fn evaluator_checks_the_parent_encoder_version() {
    // The parent on disk is re-decoded by the evaluator, so its encoder mapping is checked
    // against `x_source` exactly like the candidate's.
    let files = ModelPair::new("nnanything.nn-code.other.encoder", X_SOURCE);
    let mut v = request();
    v["parent_digest"] = json!(files.parent_digest());
    v["base_model_path"] = json!(files.parent);
    v["candidate_model_path"] = json!(files.candidate);
    v["calibration_receipt"] = json!({"candidate_digest": files.candidate_digest(), "partition": "dev"});
    assert_eq!(refusal("evaluator", v), "ENCODER_VERSION_MISMATCH");
}

#[test]
fn trainer_declares_seed_without_claiming_film_permutation() {
    // The seed is recorded, but the seedless Film trainer receives a fixed order and performs no
    // permutation, so the declaration must stay `not_applied`.
    assert_eq!(FILM_PERMUTATION_DECLARED, "not_applied");
    assert!(FILM_ORDERING_DECLARED.contains("no permutation"));
}

#[test]
fn evaluator_without_calibration_is_never_allowed() {
    // The shared PDP is the only decision owner: a missing receipt must surface the
    // calibration refusal key rather than an `allowed: true` receipt.
    let plain = core::PartitionEvidence {
        name: "verification".into(),
        total: 2,
        regressions: 0,
        top1_before: 1,
        top1_after: 2,
        recovery_before: Some(0),
        recovery_after: Some(0),
        cost_before: None,
        cost_after: None,
    };
    let decision = core::evaluate(&core::GateEvidence {
        anchor: core::PartitionEvidence { name: "anchor".into(), ..plain.clone() },
        dev: core::PartitionEvidence { name: "dev".into(), ..plain.clone() },
        verification: plain,
        calibration: None,
        partitions_independent: true,
    });
    assert!(!decision.allowed);
    assert!(decision.missing_evidence_json.contains("calibration:temperature_ece_independent_evidence_missing"));
}

// ---------------------------------------------------------------------------
// P1-A1 model-identity tests. Every case below is new; no existing expectation
// is modified. `model_identity_status` is the single shared judge for
// parent_digest, candidate_digest and calibration_receipt.candidate_digest.
// ---------------------------------------------------------------------------

/// On-disk identity is the full sha256 of the serialized bytes.
#[test]
fn on_disk_model_identity_is_full_sha256() {
    let files = ModelPair::new(X_SOURCE, X_SOURCE);
    let parent = files.parent_digest();
    let candidate = files.candidate_digest();
    for digest in [&parent, &candidate] {
        assert_eq!(digest.len(), 64, "model identity must be 64 hex chars: {digest}");
        assert!(digest.bytes().all(|b| b.is_ascii_hexdigit()));
    }
    assert_eq!(parent, nnbin::parse_nnbin_bytes(&std::fs::read(&files.parent).unwrap()).unwrap().digest);
}

#[test]
fn identity_status_matrix_is_exhaustive() {
    assert_eq!(model_identity_status(&"a".repeat(64)), ModelIdentity::Current);
    assert_eq!(model_identity_status(&"A".repeat(64)), ModelIdentity::Current);
    assert_eq!(model_identity_status(&"a".repeat(24)), ModelIdentity::LegacyShort);
    assert_eq!(model_identity_status(&"g".repeat(64)), ModelIdentity::Invalid);
    assert_eq!(model_identity_status(&"g".repeat(24)), ModelIdentity::Invalid);
    assert_eq!(model_identity_status(""), ModelIdentity::Invalid);
    assert_eq!(model_identity_status("short"), ModelIdentity::Invalid);
    // A legacy short identity is rejected, never widened into a current one.
    assert_eq!(model_identity_status(&"a".repeat(24)).reason(), "LEGACY_SHORT_DIGEST_UNSUPPORTED");
    assert_eq!(model_identity_status(&"a".repeat(24)).tag(), "legacy_short_digest");
    assert_eq!(ModelIdentity::Current.reason(), "OK");
    assert_eq!(ModelIdentity::Invalid.reason(), "MISSING_OR_INVALID");
}

#[test]
fn legacy_migration_hint_is_executable() {
    let hint = identity_migration_hint(&"a".repeat(24), "parent_digest").unwrap();
    assert_eq!(hint["reason"], json!("LEGACY_SHORT_DIGEST_UNSUPPORTED"));
    assert_eq!(hint["tag"], json!("legacy_short_digest"));
    assert_eq!(hint["field"], json!("parent_digest"));
    assert_eq!(hint["observed_len"], json!(24));
    assert_eq!(hint["required_len"], json!(64));
    // Current and malformed identities carry no migration hint.
    assert!(identity_migration_hint(&"a".repeat(64), "parent_digest").is_none());
    assert!(identity_migration_hint("short", "parent_digest").is_none());
}

#[test]
fn legacy_short_parent_digest_is_refused_explicitly() {
    let mut v = with_replay(request());
    let files = ModelPair::new(X_SOURCE, X_SOURCE);
    v["parent_digest"] = json!("a".repeat(24));
    v["base_model_path"] = json!(files.parent);
    assert_eq!(refusal("trainer", v), "LEGACY_SHORT_DIGEST_UNSUPPORTED");

    let mut v = request();
    v["partition"] = json!("dev");
    v["parent_digest"] = json!(files.parent_digest()[..24].to_string());
    v["base_model_path"] = json!(files.parent);
    v["candidate_model_path"] = json!(files.candidate);
    assert_eq!(refusal("evaluator", v), "LEGACY_SHORT_DIGEST_UNSUPPORTED");
}

#[test]
fn legacy_short_receipt_candidate_digest_is_refused_explicitly() {
    let mut v = request();
    v["parent_digest"] = json!(parent().digest);
    v["base_model_path"] = json!("/nonexistent/parent.nnbin");
    v["candidate_model_path"] = json!("/nonexistent/candidate.nnbin");
    v["calibration_receipt"] = json!({"candidate_digest": "b".repeat(24), "partition": "dev"});
    assert_eq!(refusal("evaluator", v), "LEGACY_SHORT_DIGEST_UNSUPPORTED");
}

/// Legacy rejection is decided before any model read, so the reason is stable.
#[test]
fn legacy_short_identity_does_not_depend_on_disk_state() {
    let mut v = with_replay(request());
    v["parent_digest"] = json!("a".repeat(24));
    v["base_model_path"] = json!("/nonexistent/parent.nnbin");
    assert_eq!(refusal("trainer", v), "LEGACY_SHORT_DIGEST_UNSUPPORTED");
}

#[test]
fn malformed_identity_still_reports_missing_or_invalid() {
    let mut v = with_replay(request());
    v["parent_digest"] = json!("x".repeat(63));
    v["base_model_path"] = json!("/nonexistent/parent.nnbin");
    assert_eq!(refusal("trainer", v), "MISSING_OR_INVALID_parent_digest");

    // Non-hex characters of the right length are malformed, not legacy.
    let mut v = with_replay(request());
    v["parent_digest"] = json!("z".repeat(64));
    v["base_model_path"] = json!("/nonexistent/parent.nnbin");
    assert_eq!(refusal("trainer", v), "MISSING_OR_INVALID_parent_digest");

    let mut v = request();
    v["partition"] = json!("dev");
    v["parent_digest"] = json!(parent().digest);
    v["base_model_path"] = json!("/nonexistent/parent.nnbin");
    v["candidate_model_path"] = json!("/nonexistent/candidate.nnbin");
    v["calibration_receipt"] = json!({"candidate_digest": "b".repeat(63), "partition": "dev"});
    assert_eq!(refusal("evaluator", v), "MISSING_OR_INVALID_candidate_digest");
}

/// The three identity paths share one judge, so they never disagree on a reason.
#[test]
fn identity_paths_share_one_reason_code() {
    for key in ["parent_digest", "candidate_digest"] {
        let mut v = request();
        v["partition"] = json!("dev");
        v["parent_digest"] = json!(parent().digest);
        v["base_model_path"] = json!("/nonexistent/parent.nnbin");
        v["candidate_model_path"] = json!("/nonexistent/candidate.nnbin");
        v["calibration_receipt"] = json!({"candidate_digest": parent().digest, "partition": "dev"});
        match key {
            "parent_digest" => v["parent_digest"] = json!("c".repeat(24)),
            _ => v["calibration_receipt"] = json!({"candidate_digest": "c".repeat(24), "partition": "dev"}),
        }
        assert_eq!(refusal("evaluator", v), "LEGACY_SHORT_DIGEST_UNSUPPORTED", "path {key}");
    }
}

// ---------------------------------------------------------------------------
// ENTRY-1247 defect fixes: export-vs-reload binding, honest partition aggregation,
// and strict calibration slice binding. Red first, then implementation.
// ---------------------------------------------------------------------------

use crate::film;
use crate::train_entry::{export_forward, partition_evidence_json, verify_reload};

/// A request whose calibration receipt matches its dev group exactly, so the evaluator
/// reaches the reload-binding stage instead of refusing earlier.
fn evaluator_request_at_reload_stage(files: &ModelPair) -> Value {
    let mut v = request();
    v["parent_digest"] = json!(files.parent_digest());
    v["base_model_path"] = json!(files.parent);
    v["candidate_model_path"] = json!(files.candidate);
    v["calibration_receipt"] = json!({
        "candidate_digest": files.candidate_digest(), "partition": "dev", "temperature": 1.0,
        "ece_before": 0.2, "ece_after": 0.1, "independent": true,
        "families": ["fam-dev"], "total": 1, "argmax_preserved": 1
    });
    v
}

#[test]
fn export_forward_records_frozen_pre_export_scores() {
    let files = ModelPair::new(X_SOURCE, X_SOURCE);
    let candidate = nnbin::parse_nnbin_bytes(&std::fs::read(&files.candidate).unwrap()).unwrap();
    let parsed = groups(&request()).unwrap();
    let rows = export_forward(&candidate, &parsed).unwrap();
    let rows = rows.as_array().unwrap();
    assert_eq!(rows.len(), parsed.len());
    for g in &parsed {
        let row = rows.iter().find(|r| r["id"] == json!(g.film.group_ref)).unwrap();
        let expected: Vec<f64> = g.film.candidates.iter().map(|c| film::forward_raw(&candidate, &c.features, &g.film.goal).unwrap()).collect();
        let got: Vec<f64> = row["scores"].as_array().unwrap().iter().map(|x| x.as_f64().unwrap()).collect();
        assert_eq!(got, expected);
        let top = expected.iter().enumerate().max_by(|a, b| a.1.total_cmp(b.1)).unwrap().0;
        assert_eq!(row["top1"], json!(g.film.candidates[top].candidate_ref));
        assert_eq!(row["accepted"], json!(g.film.candidates[top].allowed));
    }
}

#[test]
fn partition_evidence_json_reports_null_for_unmeasured_cost_and_recovery() {
    let unmeasured = core::PartitionEvidence { total: 3, ..empty_partition("verification") };
    let row = partition_evidence_json(&unmeasured);
    assert_eq!(row["cost_before"], Value::Null);
    assert_eq!(row["cost_after"], Value::Null);
    // The named missing key is the same one the gate and `missing_measurements` emit.
    assert_eq!(row["cost_status"], json!("cost_unavailable"));
    assert_eq!(row["cost_reason"], json!("cost_not_measured"));
    assert_eq!(row["recovery_before"], Value::Null);
    assert_eq!(row["recovery_after"], Value::Null);
    assert_eq!(row["recovery_status"], json!("unavailable"));

    let measured = core::PartitionEvidence { total: 3, cost_before: Some(12.0), cost_after: Some(9.0), ..empty_partition("verification") };
    let row = partition_evidence_json(&measured);
    assert_eq!(row["cost_before"], json!(12.0));
    assert_eq!(row["cost_after"], json!(9.0));
    assert_eq!(row["cost_status"], json!("measured"));
    assert_eq!(row["cost_reason"], Value::Null);
}

#[test]
fn partition_evidence_json_projects_measured_recovery_pairs() {
    // A real measured pair, including a genuine zero, is projected as-is and is not missing.
    let measured = core::PartitionEvidence { total: 3, recovery_before: Some(0), recovery_after: Some(2), ..empty_partition("verification") };
    let row = partition_evidence_json(&measured);
    assert_eq!(row["recovery_before"], json!(0));
    assert_eq!(row["recovery_after"], json!(2));
    assert_eq!(row["recovery_status"], json!("measured"));
    assert_eq!(row["recovery_reason"], Value::Null);
    assert_eq!(missing_measurements(&[("verification", &measured)]), vec![json!("verification:cost_unavailable")]);

    // A single side is not a measurement: it stays null and is named as missing.
    let half = core::PartitionEvidence { total: 3, recovery_before: Some(0), ..empty_partition("verification") };
    let row = partition_evidence_json(&half);
    assert_eq!(row["recovery_before"], Value::Null);
    assert_eq!(row["recovery_after"], Value::Null);
    assert_eq!(row["recovery_status"], json!("unavailable"));
    assert_eq!(missing_measurements(&[("verification", &half)]), vec![json!("verification:cost_unavailable"), json!("verification:recovery_unavailable")]);

    // An out-of-range real pair is refused by the shared predicate rather than passed through.
    let padded = core::PartitionEvidence { total: 3, cost_before: Some(0.0), cost_after: Some(0.0), ..empty_partition("verification") };
    let row = partition_evidence_json(&padded);
    assert_eq!(row["cost_before"], Value::Null);
    assert_eq!(row["cost_status"], json!("cost_unavailable"));
    assert_eq!(missing_measurements(&[("verification", &padded)]), vec![json!("verification:cost_unavailable"), json!("verification:recovery_unavailable")]);
}

#[test]
fn evaluator_reports_missing_export_receipt_as_named_refusal() {
    let files = ModelPair::new(X_SOURCE, X_SOURCE);
    let v = evaluator_request_at_reload_stage(&files);
    let model = parent();
    let receipt = run("evaluator", v, Some((&model, &model))).unwrap();
    assert_eq!(receipt["reload_proof"]["status"], json!("unavailable"));
    assert_eq!(receipt["reload_proof"]["reason"], json!("export_receipt_missing"));
    let missing = receipt["missing_evidence_json"].as_array().unwrap();
    for p in ["anchor", "dev", "verification"] {
        assert!(missing.contains(&json!(format!("{p}:missing_receipt=export_forward"))), "partition {p}: {missing:?}");
    }
    assert_eq!(receipt["allowed"], json!(false));
}

#[test]
fn evaluator_without_compatibility_evidence_is_never_allowed() {
    // Gate 5 is not part of the four evidence gates: when the fixed entry has no real
    // compatibility evidence it must pass `None` to the shared PDP, so the decision carries
    // the named `compatibility_not_assessed` refusal next to every prior finding.
    let files = ModelPair::new(X_SOURCE, X_SOURCE);
    let v = evaluator_request_at_reload_stage(&files);
    let model = parent();
    let receipt = run("evaluator", v, Some((&model, &model))).unwrap();
    let missing = receipt["missing_evidence_json"].as_array().unwrap().iter().map(|k| k.as_str().unwrap().to_string()).collect::<Vec<_>>();
    // The entry's own measurement gaps are untouched: the four evidence gates keep speaking.
    for p in ["anchor", "dev", "verification"] {
        assert!(missing.contains(&format!("{p}:missing_receipt=export_forward")), "partition {p}: {missing:?}");
    }
    let pdp = receipt["pdp_findings"].as_array().unwrap().iter().map(|k| k.as_str().unwrap().to_string()).collect::<Vec<_>>();
    assert!(pdp.contains(&"compatibility_not_assessed".to_string()), "{pdp:?}");
    // Gate 5 is appended, never substituted: the earlier gates' findings stay listed.
    for p in ["anchor", "dev", "verification"] {
        assert!(pdp.contains(&format!("{p}:cost_unavailable")), "partition {p}: {pdp:?}");
    }
    assert_eq!(receipt["allowed"], json!(false));

    // A matching frozen export clears only the reload gap; the missing compatibility evidence
    // is still a refusal, so no request shape can be promoted without Gate 5 receipts.
    let candidate = nnbin::parse_nnbin_bytes(&std::fs::read(&files.candidate).unwrap()).unwrap();
    let export = export_forward(&candidate, &groups(&request()).unwrap()).unwrap();
    let mut matching = evaluator_request_at_reload_stage(&files);
    matching["export_receipt"] = json!({
        "candidate_digest": files.candidate_digest(), "parent_digest": files.parent_digest(),
        "export_forward": export
    });
    let receipt = run("evaluator", matching, Some((&model, &model))).unwrap();
    assert_eq!(receipt["reload_proof"]["status"], json!("verified"));
    let missing = receipt["missing_evidence_json"].as_array().unwrap().iter().map(|k| k.as_str().unwrap().to_string()).collect::<Vec<_>>();
    assert!(!missing.iter().any(|k| k.contains("missing_receipt=export_forward")), "{missing:?}");
    let pdp = receipt["pdp_findings"].as_array().unwrap().iter().map(|k| k.as_str().unwrap().to_string()).collect::<Vec<_>>();
    assert!(pdp.contains(&"compatibility_not_assessed".to_string()), "{pdp:?}");
    assert_eq!(receipt["allowed"], json!(false));
}

#[test]
fn evaluator_verifies_matching_export_forward_and_refuses_drift() {
    let files = ModelPair::new(X_SOURCE, X_SOURCE);
    let candidate = nnbin::parse_nnbin_bytes(&std::fs::read(&files.candidate).unwrap()).unwrap();
    let parsed = groups(&request()).unwrap();
    let export = export_forward(&candidate, &parsed).unwrap();

    let mut matching = evaluator_request_at_reload_stage(&files);
    matching["export_receipt"] = json!({
        "candidate_digest": files.candidate_digest(), "parent_digest": files.parent_digest(),
        "export_forward": export.clone()
    });
    let model = parent();
    let receipt = run("evaluator", matching.clone(), Some((&model, &model))).ok();
    // The valid proof is recorded; the refusal left is the honest cost/recovery gap, not reload.
    let receipt = receipt.expect("matching export forward must not be refused");
    assert_eq!(receipt["reload_proof"]["status"], json!("verified"));
    assert_eq!(receipt["reload_proof"]["top1_consistent"], json!(true));
    assert_eq!(receipt["reload_proof"]["rejection_consistent"], json!(true));
    let missing = receipt["missing_evidence_json"].as_array().unwrap();
    assert!(!missing.iter().any(|k| k.as_str().is_some_and(|s| s.contains("missing_receipt=export_forward"))));

    // A drift beyond 1e-12 in one logit is a named reload refusal.
    let mut drifted = matching.clone();
    let first = drifted["export_receipt"]["export_forward"][0]["scores"][0].as_f64().unwrap();
    drifted["export_receipt"]["export_forward"][0]["scores"][0] = json!(first + 1.0);
    let err = run("evaluator", drifted, Some((&model, &model))).unwrap_err();
    assert!(err.starts_with("RELOAD_LOGITS_MISMATCH:"), "{err}");

    // A changed Top-1 candidate is refused by name even when the scores stay close.
    let mut flipped = matching.clone();
    let other = if flipped["export_receipt"]["export_forward"][0]["top1"] == json!("gold") { "other" } else { "gold" };
    flipped["export_receipt"]["export_forward"][0]["top1"] = json!(other);
    let err = run("evaluator", flipped, Some((&model, &model))).unwrap_err();
    assert!(err.starts_with("RELOAD_TOP1_MISMATCH:"), "{err}");

    // The export receipt must belong to the same candidate and parent.
    let mut foreign = matching.clone();
    foreign["export_receipt"]["candidate_digest"] = json!("c".repeat(64));
    assert_eq!(run("evaluator", foreign, Some((&model, &model))).unwrap_err(), "EXPORT_RECEIPT_MODEL_MISMATCH");

    let mut wrong_parent = matching.clone();
    wrong_parent["export_receipt"]["parent_digest"] = json!("d".repeat(64));
    assert_eq!(run("evaluator", wrong_parent, Some((&model, &model))).unwrap_err(), "EXPORT_RECEIPT_PARENT_MISMATCH");

    // Partial coverage is refused rather than silently comparing fewer groups.
    let mut partial = matching.clone();
    partial["export_receipt"]["export_forward"].as_array_mut().unwrap().pop();
    let err = run("evaluator", partial, Some((&model, &model))).unwrap_err();
    assert!(err.starts_with("EXPORT_FORWARD_MISSING:"), "{err}");
}

#[test]
fn calibration_families_list_rejects_non_string_entries() {
    let files = ModelPair::new(X_SOURCE, X_SOURCE);
    let mut v = evaluator_request_at_reload_stage(&files);
    v["calibration_receipt"]["families"] = json!(["fam-dev", 4]);
    let model = parent();
    // A type error inside the family list must not collapse to the same set as ["fam-dev"].
    let result = run("evaluator", v, Some((&model, &model)));
    assert_eq!(result.unwrap_err(), "CALIBRATION_FAMILIES_MISMATCH");
}

#[test]
fn unassessed_counts_decision_points_for_reload_missing_receipt() {
    let partition = core::PartitionEvidence { total: 2, ..empty_partition("verification") };
    let partitions = [("verification", &partition)];
    let missing = vec![json!("verification:missing_receipt=export_forward")];
    assert_eq!(missing_measurement_decisions(&partitions, &missing), 2);
    // Several missing facts for the same decision points still count each point once.
    let combined = vec![
        json!("verification:cost_unavailable"),
        json!("verification:recovery_unavailable"),
        json!("verification:missing_receipt=export_forward"),
    ];
    assert_eq!(missing_measurement_decisions(&partitions, &combined), 2);
}

/// Named string keys of a receipt array, so a Gate 5 refusal is compared by code and not by
/// position.
fn receipt_keys(receipt: &Value, field: &str) -> Vec<String> {
    receipt[field].as_array().unwrap().iter().map(|k| k.as_str().unwrap().to_string()).collect()
}

/// Real-shaped Gate 5 receipt for the same candidate/parent pair and a matching frozen export.
/// The conflict manifest is the empty set: an empty list is readable evidence of zero unresolved
/// conflicts, not a missing fact.
fn compatible_receipt() -> Value {
    json!({
        "contract_version": {"expected": "s1-train-entry-v1", "loaded": "s1-train-entry-v1"},
        "graph_topology": {"expected": "nn-code.single-table.0.3.0.0000", "loaded": "nn-code.single-table.0.3.0.0000"},
        "reload": {"status": "verified"},
        "conflict_manifest": [],
        "lineage": {"anomalies": []}
    })
}

fn evaluator_request_with_compatibility(files: &ModelPair, receipt: Value) -> Value {
    let candidate = nnbin::parse_nnbin_bytes(&std::fs::read(&files.candidate).unwrap()).unwrap();
    let export = export_forward(&candidate, &groups(&request()).unwrap()).unwrap();
    let mut v = evaluator_request_at_reload_stage(files);
    v["export_receipt"] = json!({
        "candidate_digest": files.candidate_digest(), "parent_digest": files.parent_digest(),
        "export_forward": export
    });
    v["compatibility_receipt"] = receipt;
    v
}

#[test]
fn evaluator_routes_real_compatibility_evidence_into_the_gate5_decision() {
    // A request that carries real compatibility evidence must reach the shared Gate 5 entry with
    // that evidence: `compatibility_not_assessed` then disappears, and the one Gate 5 refusal the
    // evidence really names (an unreadable conflict manifest) is reported instead. The four
    // evidence gates keep their own findings unchanged.
    let files = ModelPair::new(X_SOURCE, X_SOURCE);
    let mut v = evaluator_request_with_compatibility(&files, compatible_receipt());
    v["compatibility_receipt"]["conflict_manifest"] = Value::Null;
    let model = parent();
    let receipt = run("evaluator", v.clone(), Some((&model, &model))).unwrap();
    let pdp = receipt_keys(&receipt, "pdp_findings");
    let missing = receipt_keys(&receipt, "missing_evidence_json");
    assert_eq!(receipt["compatibility"]["status"], json!("assessed"));
    assert!(!pdp.contains(&"compatibility_not_assessed".to_string()), "{pdp:?}");
    assert!(pdp.contains(&"conflict_manifest_unavailable".to_string()), "{pdp:?}");
    for key in ["anchor:cost_unavailable", "dev:cost_unavailable", "verification:cost_unavailable", "verification:no_strict_real_gain"] {
        assert!(pdp.contains(&key.to_string()), "{key}: {pdp:?}");
        assert!(missing.contains(&key.to_string()), "{key}: {missing:?}");
    }
    assert!(!missing.contains(&"compatibility_not_assessed".to_string()), "{missing:?}");
    assert_eq!(receipt["allowed"], json!(false));

    // With the manifest present and empty, Gate 5 has nothing left to refuse. The remaining
    // refusal is the unmeasured cost of the shared four-gate decision, not a widened pass.
    v["compatibility_receipt"]["conflict_manifest"] = json!([]);
    let receipt = run("evaluator", v, Some((&model, &model))).unwrap();
    assert_eq!(receipt["compatibility"]["status"], json!("assessed"));
    let pdp = receipt_keys(&receipt, "pdp_findings");
    for gate5 in ["compatibility_not_assessed", "conflict_manifest_unavailable", "unresolved_conflicts", "contract_version_mismatch", "graph_topology_mismatch", "new_process_reload_failed", "lineage_anomaly"] {
        assert!(!pdp.contains(&gate5.to_string()), "{gate5}: {pdp:?}");
    }
    assert!(pdp.contains(&"verification:no_strict_real_gain".to_string()), "{pdp:?}");
    assert_eq!(receipt["allowed"], json!(false));
}

#[test]
fn evaluator_refuses_compatibility_evidence_without_a_conflict_manifest() {
    // The same evidence with the conflict manifest removed is a named Gate 5 refusal. It is not
    // read as "zero conflicts", and the request is not promoted.
    let files = ModelPair::new(X_SOURCE, X_SOURCE);
    let mut receipt = compatible_receipt();
    receipt.as_object_mut().unwrap().remove("conflict_manifest");
    let v = evaluator_request_with_compatibility(&files, receipt);
    let model = parent();
    let out = run("evaluator", v, Some((&model, &model))).unwrap();
    let pdp = receipt_keys(&out, "pdp_findings");
    assert!(pdp.contains(&"conflict_manifest_unavailable".to_string()), "{pdp:?}");
    assert!(!pdp.contains(&"compatibility_not_assessed".to_string()), "{pdp:?}");
    assert_eq!(out["allowed"], json!(false));
}

#[test]
fn evaluator_rejects_malformed_compatibility_evidence_exactly() {
    let files = ModelPair::new(X_SOURCE, X_SOURCE);
    let base = evaluator_request_with_compatibility(&files, compatible_receipt());
    let mut failures = Vec::new();
    for (path, bad) in [
        ("", json!([])), ("", json!(false)), ("", json!(1)), ("", json!("receipt")),
        ("/contract_version", json!([])), ("/contract_version/expected", json!(true)),
        ("/contract_version/loaded", json!(1)), ("/graph_topology", json!("graph")),
        ("/graph_topology/expected", json!({})), ("/graph_topology/loaded", json!([])),
        ("/reload", json!(false)), ("/reload/status", json!(true)),
        ("/conflict_manifest", json!({})), ("/lineage", json!([])),
        ("/lineage/anomalies", json!(0)),
    ] {
        let mut v = base.clone();
        *v["compatibility_receipt"].pointer_mut(path).unwrap() = bad.clone();
        let result = run("evaluator", v, None).map(|_| ());
        if result != Err("compatibility_evidence_invalid".to_string()) {
            failures.push(format!("compatibility_receipt{path}={bad}: {result:?}"));
        }
    }
    assert!(failures.is_empty(), "expected compatibility_evidence_invalid: {failures:?}");
}

#[test]
fn evaluator_preserves_compatibility_absence_and_measured_findings() {
    let files = ModelPair::new(X_SOURCE, X_SOURCE);
    for (input, keys) in [
        (Value::Null, vec!["compatibility_not_assessed"]),
        (json!({}), vec!["contract_version_unavailable", "graph_topology_unavailable", "reload_receipt_unavailable", "conflict_manifest_unavailable", "lineage_receipt_unavailable"]),
        (json!({"contract_version": null, "graph_topology": null, "reload": null, "conflict_manifest": null, "lineage": null}),
         vec!["contract_version_unavailable", "graph_topology_unavailable", "reload_receipt_unavailable", "conflict_manifest_unavailable", "lineage_receipt_unavailable"]),
        (json!({"contract_version": {"expected": null}, "graph_topology": {"loaded": null}, "reload": {"status": null}, "lineage": {"anomalies": null}}),
         vec!["contract_version_unavailable", "graph_topology_unavailable", "reload_receipt_unavailable", "conflict_manifest_unavailable", "lineage_receipt_unavailable"]),
        (json!({"contract_version": {"expected":"a","loaded":"b"}, "graph_topology": {"expected":"a","loaded":"b"}, "reload":{"status":"failed"}, "conflict_manifest":["c"], "lineage":{"anomalies":["a"]}}),
         vec!["contract_version_mismatch", "graph_topology_mismatch", "new_process_reload_failed", "unresolved_conflicts", "lineage_anomaly"]),
    ] {
        let out = run("evaluator", evaluator_request_with_compatibility(&files, input), None).unwrap();
        for field in ["pdp_findings", "missing_evidence_json"] {
            let rows = receipt_keys(&out, field);
            for key in keys.iter().copied().chain(["verification:no_strict_real_gain"]) {
                assert!(rows.iter().any(|s| s == key), "{key}: {rows:?}");
            }
            assert_eq!(rows.iter().any(|s| s == "unresolved_conflicts"), keys.contains(&"unresolved_conflicts"));
        }
        assert_eq!(out["allowed"], json!(false));
    }
}

fn measured_request(files: &ModelPair) -> Value {
    let mut v = evaluator_request_with_compatibility(files, compatible_receipt());
    v["groups"].as_array_mut().unwrap().push(group_with_families("a-ver", "verification", "fam-ver-2", "fam-ver"));
    for row in v["groups"].as_array_mut().unwrap() {
        row["measurements"] = json!({
            "version": 1, "evidence_anchor": format!("trace/{}", row["id"].as_str().unwrap()),
            "cost_before": 4, "cost_after": 2, "recovery_before": 1, "recovery_after": 1
        });
    }
    v["groups"][4]["measurements"]["cost_after"] = json!(0);
    let model = nnbin::parse_nnbin_bytes(&std::fs::read(&files.candidate).unwrap()).unwrap();
    v["export_receipt"]["export_forward"] = export_forward(&model, &groups(&v).unwrap()).unwrap();
    v
}

#[test]
fn evaluator_sums_complete_measurements_for_cost_gain() {
    let files = ModelPair::new(X_SOURCE, X_SOURCE);
    let out = run("evaluator", measured_request(&files), None).unwrap();
    let p = &out["partitions"][3];
    assert_eq!(p["regressions"], 0);
    assert_eq!(p["cost_before"], 8.0);
    assert_eq!(p["cost_after"], 2.0);
    assert_eq!(p["recovery_before"], 2);
    assert_eq!(p["recovery_after"], 2);
    assert_eq!(out["groups"][0]["evidence_anchor"], "trace/a-ver");
    assert_eq!(out["groups"][0]["cost_after"], 0.0);
    assert_eq!(out["groups"][0]["cost_status"], "measured");
    assert_eq!(out["missing_evidence_json"], json!([]));
    assert_eq!(out["allowed"], true);
}

#[test]
fn evaluator_partial_measurements_never_gain() {
    let files = ModelPair::new(X_SOURCE, X_SOURCE);
    for index in [3, 4] {
        let mut v = measured_request(&files);
        v["groups"][index].as_object_mut().unwrap().remove("measurements");
        let out = run("evaluator", v, None).unwrap();
        let keys = receipt_keys(&out, "missing_evidence_json");
        for suffix in ["cost_unavailable", "recovery_unavailable", "no_strict_real_gain"] {
            assert!(keys.contains(&format!("verification:{suffix}")));
        }
        for key in ["cost_before", "cost_after", "recovery_before", "recovery_after"] {
            assert_eq!(out["partitions"][3][key], Value::Null);
        }
        assert_eq!(out["allowed"], false);
    }
}

#[test]
fn evaluator_equal_cost_is_not_gain() {
    let files = ModelPair::new(X_SOURCE, X_SOURCE);
    let mut v = measured_request(&files);
    for row in v["groups"].as_array_mut().unwrap() {
        row["measurements"]["cost_after"] = json!(4);
    }
    let out = run("evaluator", v, None).unwrap();
    assert!(receipt_keys(&out, "pdp_findings").contains(&"verification:no_strict_real_gain".to_string()));
    assert_eq!(out["allowed"], false);
}

#[test]
fn evaluator_malformed_measurements_are_named_errors() {
    let files = ModelPair::new(X_SOURCE, X_SOURCE);
    let base = measured_request(&files);
    for (key, bad) in [
        ("cost_before", json!(0)), ("cost_before", json!(-1)), ("cost_after", json!(-0.5)),
        ("cost_after", json!(f64::INFINITY)), ("cost_before", json!("NaN")),
        ("recovery_before", json!(-1)), ("recovery_after", json!(0.5)),
        ("version", json!(2)), ("evidence_anchor", json!(" ")),
    ] {
        let mut v = base.clone();
        v["groups"][3]["measurements"][key] = bad;
        assert_eq!(run("evaluator", v, None).unwrap_err(), "group_measurements_invalid", "{key}");
    }
}

#[test]
fn evaluator_omitted_measurements_preserve_unavailable_rows() {
    let files = ModelPair::new(X_SOURCE, X_SOURCE);
    let v = evaluator_request_with_compatibility(&files, compatible_receipt());
    let out = run("evaluator", v, None).unwrap();
    let keys = receipt_keys(&out, "missing_evidence_json");
    for row in out["groups"].as_array().unwrap() {
        assert_eq!(row["cost_status"], "cost_unavailable");
        for key in ["cost_before", "cost_after", "recovery_before", "recovery_after"] {
            assert_eq!(row.get(key), Some(&Value::Null));
        }
        let name = row["partition"].as_str().unwrap();
        assert!(keys.contains(&format!("{name}:cost_unavailable")));
        assert!(keys.contains(&format!("{name}:recovery_unavailable")));
    }
    assert_eq!(out["allowed"], false);
}
