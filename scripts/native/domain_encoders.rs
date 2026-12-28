// Versioned per-domain encoders for `s1-train-entry-v1` (R/design-r5 protocol §1/§11/§12).
//
// Every `x[64]`/`g[16]` value comes from the structured observation and the raw intent only.
// No signature path reads gold, allowed, execution results, achievement, refusal or oracle
// fields: those live in the manifest lineage and are attached by `generate_request`, which is
// the only place that sees a gold set. Missing observations are carried by the explicit
// `MISSING_*` bits; they are never filled with a fabricated 0.
//
// `x` layout is declared once in `LAYOUT` (no second copy) and is versioned by
// `LAYOUT_VERSION`. Neighborhood slots reuse `reason_ir` constants and aggregation verbatim:
// 16 slots, relative container normalization, no 17th slot and no pixel threshold.

use crate::reason_ir::{
    CandidateIR, GoalCond, NEIGHBORHOOD_DIM, SLOT_LEFT_AREA_RATIO, SLOT_LEFT_COUNT,
    SLOT_RIGHT_AREA_RATIO, SLOT_RIGHT_COUNT, SLOT_UP_AREA_RATIO, SLOT_UP_COUNT,
};
use crate::nnbin;
use serde_json::{json, Value};
use std::collections::BTreeSet;

pub const LAYOUT_VERSION: &str = "encoder-v2-r2-layout64-v2";

/// `(start, len, meaning)` over `x[64]`. Every channel is listed here exactly once.
pub const LAYOUT: [(usize, usize, &str); 9] = [
    (0, NEIGHBORHOOD_DIM, "anchor candidate: reason_ir 16 neighborhood slots"),
    (16, NEIGHBORHOOD_DIM, "pool mean of the same 16 slots (canonical sorted sum)"),
    (32, 1, "candidate count min(count,8)/8"),
    (33, 1, "pool has more than one legal candidate"),
    (34, 1, "MISSING_ANCHOR: pool is empty, no anchor candidate exists"),
    (35, 1, "MISSING_FIELDS: some candidate has an unmeasured box or a missing attribute"),
    (36, 6, "domain tag bytes / 255 (as-is tag, not a score)"),
    (42, 11, "anchor numeric attributes in observation order"),
    (53, 11, "anchor attribute missing masks, one per numeric slot"),
];

pub const X_MISSING_ANCHOR: usize = 34;
pub const X_MISSING_FIELDS: usize = 35;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Domain {
    Cli,
    Browser,
    ComputerUse,
}

/// The one domain table: structured name, encoder input, and the evidence-anchor digest
/// width that domain really produces. CLI anchors are git blob object ids (40 hex);
/// Browser and ComputerUse anchors are 64-hex sha256. A width from one domain is neither
/// converted nor accepted under another domain.
pub const DOMAINS: [(Domain, &str, usize); 3] = [
    (Domain::Cli, "cli", 40),
    (Domain::Browser, "browser", 64),
    (Domain::ComputerUse, "computer-use", 64),
];

impl Domain {
    pub fn as_str(self) -> &'static str {
        DOMAINS.iter().find(|(d, _, _)| *d == self).map(|(_, n, _)| *n).unwrap_or("")
    }
}

pub fn domain_of(name: &str) -> Option<Domain> {
    DOMAINS.iter().find(|(_, n, _)| *n == name).map(|(d, _, _)| *d)
}

pub fn evidence_anchor_hex_len(domain: Domain) -> Option<usize> {
    DOMAINS.iter().find(|(d, _, _)| *d == domain).map(|(_, _, len)| *len)
}

/// The single width rule shared by the manifest builder and the train-entry consumer.
pub fn is_evidence_anchor_hex(domain: Domain, value: &str) -> bool {
    evidence_anchor_hex_len(domain) == Some(value.len()) && value.bytes().all(|b| b.is_ascii_hexdigit())
}

/// `implementation_sha256` is the real sha256 of this file's bytes, never a literal.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct EncoderId {
    pub domain: Domain,
    pub version: &'static str,
    pub implementation_sha256: String,
}

pub fn encoder_id(domain: Domain) -> EncoderId {
    EncoderId {
        domain,
        version: LAYOUT_VERSION,
        implementation_sha256: crate::sha256::sha256_hex(include_bytes!("domain_encoders.rs")),
    }
}

fn number(row: &Value, key: &str) -> Option<f64> {
    row.get(key).and_then(Value::as_f64)
}

fn axis(boxv: &[Value], index: usize) -> Option<f64> {
    boxv.get(index).and_then(Value::as_f64)
}

/// A candidate is measurable when its box is finite, positive and inside the container. An
/// unmeasured candidate stays in the pool (protocol §6.5) with its missingness flagged.
fn measured_box(row: &Value) -> Option<[f64; 4]> {
    let boxv = row.get("box")?.as_array()?;
    if boxv.len() != 4 {
        return None;
    }
    let v = [axis(boxv, 0)?, axis(boxv, 1)?, axis(boxv, 2)?, axis(boxv, 3)?];
    let inside = v[0] >= 0.0 && v[1] >= 0.0 && v[2] > 0.0 && v[3] > 0.0 && v[0] + v[2] <= 1.0 && v[1] + v[3] <= 1.0;
    if inside { Some(v) } else { None }
}

fn pool_of(observation: &Value) -> Result<(Vec<CandidateIR>, bool), String> {
    let rows = observation.get("candidates").and_then(Value::as_array).ok_or("MISSING_CANDIDATES")?;
    let mut pool = Vec::with_capacity(rows.len());
    let mut missing_fields = false;
    for (index, row) in rows.iter().enumerate() {
        let id = row.get("id").and_then(Value::as_str).ok_or("MISSING_CANDIDATE_ID")?;
        let boxv = measured_box(row);
        missing_fields |= boxv.is_none();
        let attrs = row.get("attrs").and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default();
        let missing_mask = match row.get("missing_mask") {
            Some(mask) => serde_json::from_value::<Vec<bool>>(mask.clone()).map_err(|e| e.to_string())?,
            None => attrs.iter().map(Value::is_null).collect(),
        };
        missing_fields |= missing_mask.contains(&true);
        // CandidateIR rejects non-finite measured values; masked slots remain absent.
        let attr_vec = attrs.iter().map(|v| v.as_f64().unwrap_or(f64::NAN)).collect();
        // Pool order is canonicalized by id so a caller permutation cannot reach the encoder.
        let cand = CandidateIR::new(
            id,
            row.get("role_bits").and_then(Value::as_u64).unwrap_or(0),
            attr_vec,
            missing_mask,
            boxv.unwrap_or([0.0, 0.0, 1.0, 1.0]),
            row.get("container_id").and_then(Value::as_str).unwrap_or("unknown"),
            row.get("legal_ops").and_then(Value::as_array).map(|a| a.iter().filter_map(Value::as_str).map(str::to_string).collect()).unwrap_or_default(),
        )
        .map_err(|e| e.to_string())?;
        pool.push((index, cand));
    }
    pool.sort_by(|a, b| a.1.cand_id.cmp(&b.1.cand_id).then(a.0.cmp(&b.0)));
    Ok((pool.into_iter().map(|(_, c)| c).collect(), missing_fields))
}

fn pool_mean(pool: &[CandidateIR]) -> [f64; NEIGHBORHOOD_DIM] {
    let mut out = [0.0; NEIGHBORHOOD_DIM];
    let mut rows: Vec<[f64; NEIGHBORHOOD_DIM]> = Vec::new();
    for (index, cand) in pool.iter().enumerate() {
        let _ = index;
        if let Ok(slots) = cand.neighborhood(pool, &GoalCond { goal_vec: [0.0; NEIGHBORHOOD_DIM], schema_role_bits: 0 }) {
            rows.push(slots);
        }
    }
    rows.sort_by(|a, b| a.iter().map(|v| v.to_bits()).cmp(b.iter().map(|v| v.to_bits())));
    if rows.is_empty() {
        return out;
    }
    for slot in 0..NEIGHBORHOOD_DIM {
        out[slot] = (rows.iter().fold(0.0f64, |acc, r| acc + r[slot]) / rows.len() as f64).clamp(0.0, 1.0);
    }
    out
}

/// Goal condition `g[16]`: the raw intent's requested role bits, one channel per bit. Execution
/// results, achievement and refusal are never representable here.
fn goal_condition(intent: &Value) -> [f64; nnbin::COND_DIM] {
    let bits = intent.get("goal_roles").and_then(Value::as_u64).unwrap_or(0);
    let mut g = [0.0; nnbin::COND_DIM];
    for channel in 0..nnbin::COND_DIM {
        g[channel] = f64::from((bits >> channel) & 1 == 1);
    }
    g
}

// Only these versioned intents have a separate schema. Legacy goal bits remain role bits.
const SPLIT_SCHEMAS: [(Domain, &str, u64); 2] = [
    (Domain::Browser, "browser-search-scope-v1", 4),
    (Domain::Browser, "browser-reveal-slot-v1", 1 << 8),
];

pub fn encode(domain: Domain, observation: &Value, intent: &Value) -> Result<([f64; nnbin::INPUT_DIM], [f64; nnbin::COND_DIM]), String> {
    let schema_role_bits = SPLIT_SCHEMAS.iter()
        .find(|(d, version, _)| *d == domain && intent["version"] == *version)
        .map(|(_, _, expected)| intent["schema_role_bits"].as_u64()
            .filter(|bits| bits == expected).ok_or("INVALID_SCHEMA_ROLE_BITS"))
        .transpose()?
        .unwrap_or_else(|| intent["goal_roles"].as_u64().unwrap_or(0));
    let (pool, missing_fields) = pool_of(observation)?;
    let mut x = [0.0; nnbin::INPUT_DIM];
    if !pool.is_empty() {
        let id = observation.get("anchor_id").and_then(Value::as_str).ok_or("MISSING_ANCHOR_ID")?;
        let anchor = pool.iter().find(|c| c.cand_id == id).ok_or("UNKNOWN_ANCHOR_ID")?;
        for i in 0..11 {
            let value = anchor.attr_value(i);
            x[42 + i] = value.unwrap_or_default();
            x[53 + i] = f64::from(value.is_none());
        }
        let slots = anchor.neighborhood(&pool, &GoalCond { goal_vec: [0.0; NEIGHBORHOOD_DIM], schema_role_bits })
            .map_err(|e| e.to_string())?;
        x[0..NEIGHBORHOOD_DIM].copy_from_slice(&slots);
    }
    x[16..32].copy_from_slice(&pool_mean(&pool));
    x[32] = (pool.len().min(8) as f64) / 8.0;
    x[33] = f64::from(pool.len() > 1);
    x[34] = f64::from(pool.is_empty());
    x[35] = f64::from(missing_fields);
    for (index, byte) in domain.as_str().bytes().take(6).enumerate() {
        x[36 + index] = f64::from(byte) / 255.0;
    }
    let _ = (SLOT_LEFT_COUNT, SLOT_RIGHT_COUNT, SLOT_UP_COUNT, SLOT_LEFT_AREA_RATIO, SLOT_RIGHT_AREA_RATIO, SLOT_UP_AREA_RATIO);
    Ok((x, goal_condition(intent)))
}

/// Fields only the manifest lineage may set. A caller that supplies any of them is forging.
const CALLER_DERIVED: [&str; 7] = ["is_replay", "is_anchor", "source_family", "group_family", "partition_family", "binary_sha256", "evidence_anchor_sha"];

fn hex64(value: Option<&Value>) -> bool {
    value.and_then(Value::as_str).is_some_and(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))
}

/// Build a `s1-train-entry-v1` request from a manifest. Group lineage fields come from the
/// manifest only; `x`/`g` come from the encoder; gold becomes `allowed` per §12 (set membership,
/// `|G|=0` refused by name). The manifest digest is recomputed here, not accepted as input.
pub fn generate_request(manifest: &Value, options: &Value) -> Result<Value, String> {
    if CALLER_DERIVED.iter().any(|key| options.get(*key).is_some()) {
        return Err("CALLER_DERIVED_FIELDS_FORBIDDEN".into());
    }
    let domain = manifest.get("domain").and_then(Value::as_str).and_then(domain_of).ok_or("INVALID_DOMAIN")?;
    let groups = manifest.get("groups").and_then(Value::as_array).ok_or("MISSING_MANIFEST_GROUPS")?;
    let anchors = manifest.get("anchor_groups").and_then(Value::as_array).ok_or("EMPTY_ANCHOR")?;
    if anchors.is_empty() {
        return Err("EMPTY_ANCHOR".into());
    }
    let parent = manifest.get("parent_manifest_groups").and_then(Value::as_array).ok_or("MISSING_PARENT_MANIFEST")?;
    let mut rows = Vec::with_capacity(groups.len() + anchors.len());
    for source in groups.iter().chain(anchors) {
        let id = source.get("id").and_then(Value::as_str).ok_or("MISSING_GROUP_ID")?;
        let replay = source.get("is_replay").and_then(Value::as_bool).unwrap_or(false);
        if replay && !parent.iter().any(|row| row.get("id").and_then(Value::as_str) == Some(id)) {
            return Err("REPLAY_NOT_IN_PARENT_MANIFEST".into());
        }
        let gold: BTreeSet<&str> = source.get("gold").and_then(Value::as_array).ok_or("MISSING_GOLD")?.iter().filter_map(Value::as_str).collect();
        if gold.is_empty() {
            return Err("EMPTY_GOLD".into());
        }
        let observation = source.get("observation").ok_or("MISSING_OBSERVATION")?;
        let intent = source.get("intent").ok_or("MISSING_INTENT")?;
        let (_, g) = encode(domain, observation, intent)?;
        let mut candidates = Vec::new();
        for cand in source.get("candidates").and_then(Value::as_array).ok_or("MISSING_CANDIDATES")? {
            let reference = cand.get("candidate_ref").and_then(Value::as_str).ok_or("MISSING_CANDIDATE_REF")?;
            let (x, _) = encode(domain, &cand_observation(observation, reference)?, intent)?;
            candidates.push(json!({
                "candidate_ref": reference,
                "x": x.to_vec(),
                "allowed": gold.contains(reference),
            }));
        }
        let anchor = source.get("evidence_anchor_sha").and_then(Value::as_str).filter(|s| is_evidence_anchor_hex(domain, s));
        if !hex64(source.get("binary_sha256")) || anchor.is_none() {
            return Err("INVALID_MANIFEST_SHA".into());
        }
        // The cross-partition identity is the manifest family (`source_family`); a manifest row
        // that carries no family yields a missing value that the request refuses by name rather
        // than a guessed default.
        let partition_family = source.get("source_family").and_then(Value::as_str);
        rows.push(json!({
            "id": id,
            "partition": source.get("partition"),
            // Two granularities, both copied from the manifest lineage: the cross-partition
            // identity is the manifest family, the within-partition identity is the group.
            // A Browser family that keeps several groups and states under one family therefore
            // needs no fixture split; CLI rows carry no group id, so the group identity falls
            // back to the partition family unchanged.
            "group_family": source.get("group_id").and_then(Value::as_str).or(partition_family),
            "partition_family": partition_family,
            "binary_sha256": source.get("binary_sha256"),
            "evidence_anchor_sha": source.get("evidence_anchor_sha"),
            "is_replay": replay,
            "g": g.to_vec(),
            "candidates": candidates,
        }));
    }
    let digest = crate::sha256::sha256_hex(&serde_json::to_vec(manifest).map_err(|e| e.to_string())?);
    let mut request = json!({
        "contract": crate::train_entry::CONTRACT,
        "domain": domain.as_str(),
        "x_source": encoder_id(domain).version,
        "g_source": crate::train_entry::G_SOURCE,
        "source_manifest_sha256": digest,
        "groups": rows,
    });
    for key in ["recipe", "base_model_path", "parent_digest", "candidate_out"] {
        if let Some(value) = options.get(key) {
            request[key] = value.clone();
        }
    }
    Ok(request)
}

/// Candidate features are encoded from the group observation with that candidate as the anchor.
fn cand_observation(observation: &Value, reference: &str) -> Result<Value, String> {
    let rows = observation.get("candidates").and_then(Value::as_array).ok_or("MISSING_CANDIDATES")?;
    Ok(json!({ "anchor_id": reference, "candidates": rows }))
}
