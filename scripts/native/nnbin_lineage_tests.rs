// R5 errata: v2 metadata `parentDigest` presence is read as field state, never a bootstrap
// null. An old v2 artifact with no `parentDigest` key decodes as `ParentDigest::Missing`; an
// explicit `"parentDigest":null` decodes as `ParentDigest::Null`. Both are distinguished from a
// present digest and both refuse Gate 5 promotion through the shared PDP's existing
// `lineage_receipt_unavailable` row (no new key, no rule-table change).

use crate::flywheel_core::{
    self, CalibrationEvidence, CompatibilityEvidence, GateEvidence, PartitionEvidence,
};
use crate::nnbin::{self, Model, ParentDigest};

fn v2_model() -> Model {
    let base = nnbin::create_xavier_model(2026, "lineage-fixture", "1");
    nnbin::migrate_v1_to_v2(&base)
}

fn parent_digest_hex() -> String {
    "ab".repeat(32)
}

/// Rebuild a v2 artifact with the `parentDigest` key physically removed from its metadata JSON.
/// This is the byte shape of an old v2 artifact written before the field existed.
fn without_parent_digest_key(bytes: &[u8]) -> Vec<u8> {
    let meta_len = u32::from_le_bytes(bytes[24..28].try_into().unwrap()) as usize;
    let meta = std::str::from_utf8(&bytes[nnbin::HEADER_BYTES_V2..nnbin::HEADER_BYTES_V2 + meta_len])
        .expect("v2 metadata must be UTF-8");
    let mut obj: serde_json::Value = serde_json::from_str(meta).expect("v2 metadata must be JSON");
    obj.as_object_mut().expect("v2 metadata must be an object").remove("parentDigest");
    let new_meta = serde_json::to_string(&obj).unwrap().into_bytes();
    let mut out = Vec::new();
    out.extend_from_slice(&bytes[..24]);
    out.extend_from_slice(&(new_meta.len() as u32).to_le_bytes());
    out.extend_from_slice(&bytes[28..nnbin::HEADER_BYTES_V2]);
    out.extend_from_slice(&new_meta);
    out.extend_from_slice(&bytes[nnbin::HEADER_BYTES_V2 + meta_len..]);
    out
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

/// Known-positive four-gate evidence (strict real cost gain, zero regression, calibration).
fn positive_gate() -> GateEvidence {
    GateEvidence {
        anchor: plain("anchor"),
        dev: plain("dev"),
        verification: PartitionEvidence { cost_before: Some(100.0), cost_after: Some(90.0), ..plain("verification") },
        calibration: Some(CalibrationEvidence {
            temperature: 1.25,
            ece_before: 0.31,
            ece_after: 0.12,
            argmax_preserved: true,
            independent: true,
        }),
        partitions_independent: true,
    }
}

fn compatible(lineage_evidence_available: bool) -> CompatibilityEvidence {
    CompatibilityEvidence {
        contract_version_expected: "contract-v1".into(),
        contract_version_loaded: "contract-v1".into(),
        graph_topology_expected: "graph-v1/NodeDefinition-v1".into(),
        graph_topology_loaded: "graph-v1/NodeDefinition-v1".into(),
        reload_ok: true,
        reload_evidence_available: true,
        unresolved_conflicts: 0,
        conflict_manifest_available: true,
        lineage_evidence_available,
        lineage_anomalies: 0,
    }
}

fn findings(d: &flywheel_core::GateDecision) -> Vec<String> {
    serde_json::from_str::<Vec<String>>(&d.missing_evidence_json)
        .expect("missing_evidence_json must stay a JSON array of refusal codes")
}

#[test]
fn old_v2_without_parent_digest_field_decodes_as_missing_not_null() {
    let bytes = nnbin::serialize_nnbin(&v2_model()).unwrap();
    let old = without_parent_digest_key(&bytes);
    let meta_len = u32::from_le_bytes(old[24..28].try_into().unwrap()) as usize;
    let meta = std::str::from_utf8(&old[nnbin::HEADER_BYTES_V2..nnbin::HEADER_BYTES_V2 + meta_len]).unwrap();
    assert!(!meta.contains("parentDigest"), "fixture must lack the key: {meta}");

    let (decoded, _) = nnbin::decode_nnbin(&old).expect("old v2 artifact must still decode");
    assert_eq!(decoded.parent_digest, ParentDigest::Missing);
    assert_eq!(nnbin::parent_digest_fact(&decoded), ParentDigest::Missing);
    assert_ne!(decoded.parent_digest, ParentDigest::Null);
    assert_eq!(decoded.parent_digest.digest(), None);
    assert!(!nnbin::lineage_receipt_available(&decoded));
    assert_eq!(decoded.digest, crate::sha256::sha256_hex(&old));
}

#[test]
fn explicit_null_and_missing_stay_distinct_and_both_refuse_promotion() {
    let mut missing_model = v2_model();
    missing_model.parent_digest = ParentDigest::Missing;
    let missing_bytes = nnbin::serialize_nnbin(&missing_model).unwrap();
    let missing_meta_len = u32::from_le_bytes(missing_bytes[24..28].try_into().unwrap()) as usize;
    let missing_meta = std::str::from_utf8(&missing_bytes[nnbin::HEADER_BYTES_V2..nnbin::HEADER_BYTES_V2 + missing_meta_len]).unwrap();
    assert!(!missing_meta.contains("parentDigest"), "Missing must omit the key: {missing_meta}");
    let missing = nnbin::parse_nnbin_bytes(&missing_bytes).unwrap();
    assert_eq!(missing.parent_digest, ParentDigest::Missing);

    let mut null_model = v2_model();
    null_model.parent_digest = ParentDigest::Null;
    let null_bytes = nnbin::serialize_nnbin(&null_model).unwrap();
    let null_meta_len = u32::from_le_bytes(null_bytes[24..28].try_into().unwrap()) as usize;
    let null_meta = std::str::from_utf8(&null_bytes[nnbin::HEADER_BYTES_V2..nnbin::HEADER_BYTES_V2 + null_meta_len]).unwrap();
    assert!(null_meta.contains("\"parentDigest\":null"), "Null must write an explicit null: {null_meta}");
    let null = nnbin::parse_nnbin_bytes(&null_bytes).unwrap();
    assert_eq!(null.parent_digest, ParentDigest::Null);

    assert_ne!(missing.parent_digest, null.parent_digest, "field absence and explicit null must stay distinguishable");
    assert_ne!(nnbin::parent_digest_fact(&missing), nnbin::parent_digest_fact(&null));
    for model in [&missing, &null] {
        assert_eq!(model.parent_digest.digest(), None, "no digest may be invented for {:?}", model.parent_digest);
        assert!(!nnbin::lineage_receipt_available(model));
        // The exact mapping the Gate 5 consumer applies: lineage_evidence_available comes only
        // from the nnbin tri-state fact.
        let decision = flywheel_core::evaluate_with_compatibility(
            &positive_gate(),
            Some(&compatible(nnbin::lineage_receipt_available(model))),
        );
        assert!(!decision.allowed, "Gate 5 must refuse promotion for {:?}", model.parent_digest);
        assert_eq!(findings(&decision), vec!["lineage_receipt_unavailable".to_string()]);
    }
}

#[test]
fn valid_parent_digest_decodes_with_correct_digest_and_passes_lineage_row() {
    let expected = parent_digest_hex();
    let mut model = v2_model();
    model.parent_digest = ParentDigest::Digest(expected.clone());
    let bytes = nnbin::serialize_nnbin(&model).unwrap();
    let meta_len = u32::from_le_bytes(bytes[24..28].try_into().unwrap()) as usize;
    let meta = std::str::from_utf8(&bytes[nnbin::HEADER_BYTES_V2..nnbin::HEADER_BYTES_V2 + meta_len]).unwrap();
    assert!(meta.contains(&format!("\"parentDigest\":\"{expected}\"")), "{meta}");

    let (decoded, _) = nnbin::decode_nnbin(&bytes).unwrap();
    assert_eq!(decoded.parent_digest, ParentDigest::Digest(expected.clone()));
    assert_eq!(decoded.parent_digest.digest(), Some(expected.as_str()));
    assert_eq!(nnbin::parent_digest_fact(&decoded), ParentDigest::Digest(expected.clone()));
    assert!(nnbin::lineage_receipt_available(&decoded));
    assert_eq!(decoded.digest.len(), 64);
    assert_eq!(decoded.digest, crate::sha256::sha256_hex(&bytes));

    let decision = flywheel_core::evaluate_with_compatibility(
        &positive_gate(),
        Some(&compatible(nnbin::lineage_receipt_available(&decoded))),
    );
    assert!(decision.allowed, "present digest must not refuse lineage: {}", decision.missing_evidence_json);
    assert_eq!(decision.missing_evidence_json, "[]");
}

#[test]
fn missing_parent_digest_fact_is_missing_never_zero_or_empty_string() {
    let bytes = without_parent_digest_key(&nnbin::serialize_nnbin(&v2_model()).unwrap());
    let model = nnbin::parse_nnbin_bytes(&bytes).unwrap();
    let fact = nnbin::parent_digest_fact(&model);
    assert!(matches!(fact, ParentDigest::Missing), "fact must be Missing, got {fact:?}");
    assert_ne!(fact, ParentDigest::Digest(String::new()), "missing field must never become an empty digest");
    assert_eq!(fact.digest(), None);
}
