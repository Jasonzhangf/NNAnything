// S1 stage-two fixed entry: `dist/bin/nn-infer train-entry <request.json> --mode <mode>`.
// Single owner of the trainer/calibrator/evaluator contract `s1-train-entry-v1`.
// Every branch is a row in STATIC_MODE_RULES; the shared promotion decision stays in
// `flywheel_core::evaluate_with_compatibility_and_requirements` and is never re-implemented here. Gate 5 is
// mandatory on this entry: a request without a real compatibility receipt passes `None`, so the
// four evidence gates stay intact and `compatibility_not_assessed` is appended as a refusal. A
// request that carries the receipt is assessed by the shared rules, and a missing fact inside it
// is refused by name instead of defaulting to a pass.

use crate::{
    film::{self, CalibrationItem, FilmGroup},
    flywheel_core as core,
    nnbin::{self, Model, TrainCandidate},
};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    path::Path,
};

pub const CONTRACT: &str = "s1-train-entry-v1";
pub const G_SOURCE: &str = "blueprint-3.2";
pub const RECIPE: [(&str, f64); 6] = [
    ("seed", 20261225.0),
    ("lr", 0.001),
    ("epochs", 200.0),
    ("stop_loss", 0.01),
    ("anchor_lambda", 1.0),
    ("old_ratio", 0.25),
];
const REQUIRED_BUDGET: [&str; 8] = [
    "seed",
    "lr",
    "epochs",
    "stop_loss",
    "anchor_lambda",
    "old_ratio",
    "fit_partition",
    "early_stop_partition",
];
const READONLY_PARTITION_KEYS: [&str; 2] = ["fit_partition", "early_stop_partition"];
const PARTITIONS: [&str; 4] = ["train", "anchor", "dev", "verification"];
/// `film::train_film` takes no seed and shuffles nothing, so the recipe seed cannot drive a
/// permutation here. The trainer records the seed and states this fact instead of claiming a
/// permutation that is not implemented.
pub const FILM_PERMUTATION_DECLARED: &str = "not_applied";
pub const FILM_ORDERING_DECLARED: &str =
    "group_ref,candidate_ref ascending; film::train_film receives fixed order and performs no permutation";

pub(crate) fn identity(before: f64, after: f64) -> Result<f64, String> {
    let error = (before - after).abs();
    if !error.is_finite() || error > 1e-12 {
        Err("EPOCH_ZERO_MISMATCH".into())
    } else {
        Ok(error)
    }
}

fn string<'a>(v: &'a Value, key: &str) -> Result<&'a str, String> {
    v.get(key).and_then(Value::as_str).ok_or_else(|| format!("MISSING_OR_INVALID_{key}"))
}

fn number(v: &Value, key: &str) -> Result<f64, String> {
    v.get(key).and_then(Value::as_f64).ok_or_else(|| format!("MISSING_OR_INVALID_{key}"))
}

fn integer(v: &Value, key: &str) -> Result<u64, String> {
    v.get(key).and_then(Value::as_u64).ok_or_else(|| format!("MISSING_OR_INVALID_{key}"))
}

fn hex64(v: &Value, key: &str) -> Result<String, String> {
    let s = string(v, key)?;
    if s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()) {
        Ok(s.to_string())
    } else {
        Err(format!("MISSING_OR_INVALID_{key}"))
    }
}

/// Model identity shape. `Model.digest` is the full 64-hex sha256 of the NNBIN bytes;
/// the 24-hex short id used before P1-A1 is a legacy identity that must be rejected
/// explicitly instead of being widened or disguised as a malformed value.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ModelIdentity {
    Current,
    LegacyShort,
    Invalid,
}

pub const LEGACY_SHORT_DIGEST_UNSUPPORTED: &str = "LEGACY_SHORT_DIGEST_UNSUPPORTED";

impl ModelIdentity {
    /// Reason code reported by every identity path.
    pub fn reason(self) -> &'static str {
        match self {
            ModelIdentity::Current => "OK",
            ModelIdentity::LegacyShort => LEGACY_SHORT_DIGEST_UNSUPPORTED,
            ModelIdentity::Invalid => "MISSING_OR_INVALID",
        }
    }

    /// Migration hint tag. A `legacy_short_digest` must be re-derived from the model
    /// bytes as the full 64-hex sha256; it is never padded or guessed.
    pub fn tag(self) -> &'static str {
        match self {
            ModelIdentity::Current => "current_digest",
            ModelIdentity::LegacyShort => "legacy_short_digest",
            ModelIdentity::Invalid => "invalid_digest",
        }
    }
}

/// Single judge for `parent_digest`, `candidate_digest` and
/// `calibration_receipt.candidate_digest`. A legacy short id is never upgraded.
pub fn model_identity_status(raw: &str) -> ModelIdentity {
    if raw.len() == 64 && raw.bytes().all(|b| b.is_ascii_hexdigit()) {
        ModelIdentity::Current
    } else if raw.len() == 24 && raw.bytes().all(|b| b.is_ascii_hexdigit()) {
        ModelIdentity::LegacyShort
    } else {
        ModelIdentity::Invalid
    }
}

/// Resolve one identity field through the shared judge.
fn identity_field(v: &Value, key: &str) -> Result<String, String> {
    let s = string(v, key)?;
    match model_identity_status(s) {
        ModelIdentity::Current => Ok(s.to_string()),
        ModelIdentity::LegacyShort => Err(LEGACY_SHORT_DIGEST_UNSUPPORTED.into()),
        ModelIdentity::Invalid => Err(format!("MISSING_OR_INVALID_{key}")),
    }
}

/// Migration hint for a refused identity: the tag plus the field it came from, so a
/// legacy 24-hex id can be re-derived from the model bytes without guessing.
pub fn identity_migration_hint(raw: &str, key: &str) -> Option<Value> {
    let status = model_identity_status(raw);
    if status != ModelIdentity::LegacyShort {
        return None;
    }
    Some(json!({
        "reason": status.reason(),
        "tag": status.tag(),
        "field": key,
        "observed_len": raw.len(),
        "required_len": 64,
    }))
}

fn features(v: &Value) -> Result<[f64; 64], String> {
    let values = v.as_array().ok_or("INVALID_FEATURES")?;
    let out: Vec<f64> = values.iter().map(|x| x.as_f64().ok_or("INVALID_FEATURES")).collect::<Result<_, _>>()?;
    let out: [f64; 64] = out.try_into().map_err(|_| "INVALID_FEATURES".to_string())?;
    if out.iter().any(|x| !x.is_finite()) {
        return Err("INVALID_FEATURES".into());
    }
    Ok(out)
}

fn goal(v: &Value) -> Result<Vec<f64>, String> {
    let values = v.as_array().ok_or("INVALID_GOAL")?;
    let out: Vec<f64> = values.iter().map(|x| x.as_f64().ok_or("INVALID_GOAL")).collect::<Result<_, _>>()?;
    if out.len() != 16 || out.iter().any(|x| !x.is_finite()) {
        return Err("INVALID_GOAL".into());
    }
    Ok(out)
}

pub(crate) struct Group {
    request_index: usize,
    id: String,
    pub(crate) partition: String,
    group_family: String,
    partition_family: String,
    pub(crate) film: FilmGroup,
    gold: usize,
    is_replay: bool,
}

/// Parse, then check the two cross-group invariants: unique ids and source-family
/// disjointness between partitions. Fixed list order by id, no shuffle.
pub(crate) fn groups(request: &Value) -> Result<Vec<Group>, String> {
    let domain = crate::domain_encoders::domain_of(string(request, "domain")?).ok_or("UNSUPPORTED_DOMAIN")?;
    let rows = request["groups"].as_array().ok_or("MISSING_GROUPS")?;
    let mut parsed = Vec::with_capacity(rows.len());
    let mut ids = BTreeSet::new();
    for (request_index, row) in rows.iter().enumerate() {
        let id = string(row, "id")?.to_string();
        if !ids.insert(id.clone()) {
            return Err("DUPLICATE_GROUP_ID".into());
        }
        let partition = string(row, "partition")?.to_string();
        if !PARTITIONS.contains(&partition.as_str()) {
            return Err("INVALID_PARTITION".into());
        }
        // Two required granularities. `partition_family` carries the cross-partition
        // exclusivity identity (the `source_family` meaning, not widened); `group_family`
        // carries the within-partition identity. Neither is derived from the other, so a
        // fixture that keeps several groups and states under one family stays expressible
        // without splitting it.
        let group_family = string(row, "group_family")?.to_string();
        if group_family.is_empty() {
            return Err("MISSING_GROUP_FAMILY".into());
        }
        let partition_family = string(row, "partition_family")?.to_string();
        if partition_family.is_empty() {
            return Err("MISSING_PARTITION_FAMILY".into());
        }
        hex64(row, "binary_sha256")?;
        if !row.get("evidence_anchor_sha").and_then(Value::as_str).is_some_and(|s| crate::domain_encoders::is_evidence_anchor_hex(domain, s)) {
            return Err("MISSING_OR_INVALID_evidence_anchor_sha".into());
        }
        let candidates = row["candidates"].as_array().ok_or("INVALID_CANDIDATES")?;
        let mut refs = BTreeSet::new();
        let mut samples = Vec::with_capacity(candidates.len());
        let mut gold = 0usize;
        for c in candidates {
            let candidate_ref = string(c, "candidate_ref")?.to_string();
            if !refs.insert(candidate_ref.clone()) {
                return Err("DUPLICATE_CANDIDATE_REF".into());
            }
            let allowed = c["allowed"].as_bool().ok_or("INVALID_ALLOWED")?;
            gold += allowed as usize;
            samples.push(TrainCandidate { candidate_ref, features: features(&c["x"])?, allowed });
        }
        // Reproducible training order: the candidate list is sorted by `candidate_ref` before it
        // becomes a `FilmGroup`, so the same request always produces the same sample sequence and
        // any per-candidate receipt can be diffed across runs.
        samples.sort_by(|a, b| a.candidate_ref.cmp(&b.candidate_ref));
        let is_replay = row.get("is_replay").and_then(Value::as_bool).unwrap_or(false);
        let film = FilmGroup { group_ref: id.clone(), goal: goal(&row["g"])?, candidates: samples, weight: 1.0 };
        parsed.push(Group { request_index, id, partition, group_family, partition_family, film, gold, is_replay });
    }
    parsed.sort_by(|a, b| a.id.cmp(&b.id));
    let mut groups_in_partition: BTreeMap<&str, BTreeSet<&str>> = BTreeMap::new();
    let mut families_in_partition: BTreeMap<&str, BTreeSet<&str>> = BTreeMap::new();
    for g in &parsed {
        if !groups_in_partition.entry(g.partition.as_str()).or_default().insert(g.group_family.as_str()) {
            return Err("DUPLICATE_SOURCE_FAMILY_IN_PARTITION".into());
        }
        families_in_partition.entry(g.partition.as_str()).or_default().insert(g.partition_family.as_str());
    }
    for (a, left) in families_in_partition.iter() {
        for (b, right) in families_in_partition.iter().filter(|(b, _)| b > &a) {
            if !left.is_disjoint(right) {
                return Err(format!("SOURCE_FAMILY_LEAK:{a}|{b}"));
            }
        }
    }
    Ok(parsed)
}

fn load_model(path: &str) -> Result<Model, String> {
    let bytes = fs::read(path).map_err(|e| format!("MODEL_READ_FAILED: {e}"))?;
    nnbin::parse_nnbin_bytes(&bytes)
}

fn scores(model: &Model, group: &FilmGroup) -> Result<Vec<f64>, String> {
    group.candidates.iter().map(|c| film::forward_raw(model, &c.features, &group.goal)).collect()
}

fn top_index(scores: &[f64]) -> usize {
    scores.iter().enumerate().max_by(|a, b| a.1.total_cmp(b.1)).map(|(i, _)| i).unwrap_or(0)
}

/// Dev source families carried by the submitted groups: the only families the calibration may
/// have been fitted on.
pub(crate) fn dev_families(groups: &[Group]) -> BTreeSet<&str> {
    groups.iter().filter(|g| g.partition == "dev").map(|g| g.partition_family.as_str()).collect()
}

/// The calibration receipt reports a preserved-argmax count over the full dev batch. It is
/// accepted only when the count is present, positive and equal to the number of dev groups the
/// entry evaluates; a boolean, a count for another batch or an absent field is refused by name.
fn calibration_argmax_preserved(receipt: &Value, groups: &[Group]) -> Result<bool, String> {
    let dev = groups.iter().filter(|g| g.partition == "dev").count();
    let count = receipt["argmax_preserved"].as_u64().ok_or("CALIBRATION_ARGMAX_NOT_PRESERVED")?;
    if dev == 0 || count != dev as u64 {
        return Err("CALIBRATION_ARGMAX_NOT_PRESERVED".into());
    }
    Ok(true)
}

/// Whether calibration can be called independent from the submitted slice: every other
/// partition must actually be present to be checked, and none of its families may be one the
/// calibration was fitted on. A request that submits only `dev` proves nothing and is not
/// independent.
pub(crate) fn calibration_independence(dev: &BTreeSet<&str>, groups: &[Group]) -> bool {
    let present: BTreeSet<&str> = groups.iter().map(|g| g.partition.as_str()).collect();
    PARTITIONS.iter().filter(|p| **p != "dev").all(|p| present.contains(*p))
        && groups.iter().filter(|g| g.partition != "dev").all(|g| !dev.contains(g.partition_family.as_str()))
}

/// The independence fact is only carried through when the receipt claims it and the submitted
/// groups can prove it. A receipt that claims independence on a slice that cannot prove it is
/// refused by name instead of being transcribed as a pass.
pub(crate) fn verified_independent(receipt: &Value, dev: &BTreeSet<&str>, groups: &[Group]) -> Result<bool, String> {
    if receipt["independent"] != json!(true) {
        return Ok(false);
    }
    if calibration_independence(dev, groups) {
        Ok(true)
    } else {
        Err("CALIBRATION_INDEPENDENCE_UNVERIFIED".into())
    }
}

/// Bind the receipt to the dev slice it claims: the family list must equal the dev families of
/// the submitted groups and the calibrated item count must equal the dev group count. A receipt
/// produced on another slice never reaches the gate as a pass.
pub(crate) fn bind_calibration_slice(receipt: &Value, groups: &[Group]) -> Result<Value, String> {
    let families = dev_families(groups);
    let declared_rows = receipt["families"].as_array().ok_or("CALIBRATION_FAMILIES_MISMATCH")?;
    let declared: BTreeSet<&str> = declared_rows
        .iter()
        .map(|value| value.as_str().ok_or("CALIBRATION_FAMILIES_MISMATCH"))
        .collect::<Result<_, _>>()?;
    if declared != families {
        return Err("CALIBRATION_FAMILIES_MISMATCH".into());
    }
    if receipt["total"].as_u64() != Some(groups.iter().filter(|g| g.partition == "dev").count() as u64) {
        return Err("CALIBRATION_TOTAL_MISMATCH".into());
    }
    Ok(json!({
        "families": families.iter().collect::<Vec<_>>(),
        "groups": groups.iter().filter(|g| g.partition == "dev").count(),
    }))
}

fn partition_counts(groups: &[Group]) -> Value {
    let mut counts = BTreeMap::<&str, usize>::new();
    for p in PARTITIONS {
        counts.insert(p, 0);
    }
    for g in groups {
        *counts.entry(g.partition.as_str()).or_default() += 1;
    }
    Value::Object(counts.into_iter().map(|(k, v)| (k.to_string(), json!(v))).collect())
}

fn base_receipt(mode: &str, request: &Value, groups: &[Group]) -> serde_json::Map<String, Value> {
    let mut receipt = serde_json::Map::new();
    receipt.insert("contract".into(), json!(CONTRACT));
    receipt.insert("mode".into(), json!(mode));
    receipt.insert("domain".into(), json!(request["domain"]));
    receipt.insert("wire".into(), json!(G_SOURCE));
    receipt.insert("x_source".into(), json!(request["x_source"]));
    receipt.insert("partition_counts".into(), partition_counts(groups));
    receipt.insert("adoption".into(), json!("not_applied"));
    receipt.insert("calibration".into(), json!("uncalibrated"));
    receipt
}

/// Missing cost/recovery evidence stays named: the shared gate reads 0.0 cost as
/// "not measured", so these keys must appear even when the gate is otherwise silent.
/// The only exclusion is a partition that is not part of the evaluation at all, which is
/// expressed by its name being absent from the slice; `total == 0` still means "evaluated
/// nothing", so it must still be named instead of silently passing as measured.
pub(crate) fn missing_measurements(partitions: &[(&str, &core::PartitionEvidence)]) -> Vec<Value> {
    partitions
        .iter()
        .filter(|(_, p)| p.total > 0)
        .flat_map(|(name, p)| {
            let mut keys = Vec::with_capacity(2);
            // The shared PDP owns the predicate: a partition counts as cost-measured only when
            // both sides are real, finite and in range. Reusing it keeps one definition of
            // "missing" across the receipt and the gate instead of a second numeric copy.
            if !core::cost_measured(p) {
                keys.push(Value::String(format!("{name}:cost_unavailable")));
            }
            // Recovery is a measured pair or missing; a pair reports nothing here.
            if p.recovery_before.zip(p.recovery_after).is_none() {
                keys.push(Value::String(format!("{name}:recovery_unavailable")));
            }
            keys
        })
        .collect()
}

pub(crate) fn missing_measurement_decisions(partitions: &[(&str, &core::PartitionEvidence)], missing: &[Value]) -> usize {
    partitions
        .iter()
        .filter(|(name, _)| {
            missing.iter().any(|key| {
                key.as_str().is_some_and(|s| {
                    s.strip_prefix(name).is_some_and(|rest| {
                        rest == ":cost_unavailable" || rest == ":recovery_unavailable" || rest == ":missing_receipt=export_forward"
                    })
                })
            })
        })
        .map(|(_, p)| p.total)
        .sum()
}

pub fn partition_evidence_json(p: &core::PartitionEvidence) -> Value {
    // Same predicate as the gate and the missing-key list: `cost_measured` is true only for a
    // real finite pair, so an unmeasured side stays null and a real zero is never padded.
    let cost_measured = core::cost_measured(p);
    // Recovery is projected from the measured pair when present; an absent side is named, never
    // written as a zero.
    let recovery = p.recovery_before.zip(p.recovery_after);
    json!({
        "name": p.name,
        "total": p.total,
        "regressions": p.regressions,
        "top1_before": p.top1_before,
        "top1_after": p.top1_after,
        "recovery_before": recovery.map_or(Value::Null, |(b, _)| json!(b)),
        "recovery_after": recovery.map_or(Value::Null, |(_, a)| json!(a)),
        "recovery_status": if recovery.is_some() { "measured" } else { "unavailable" },
        "recovery_reason": if recovery.is_some() { Value::Null } else { json!("recovery_not_measured") },
        "cost_before": if cost_measured { json!(p.cost_before) } else { Value::Null },
        "cost_after": if cost_measured { json!(p.cost_after) } else { Value::Null },
        "cost_status": if cost_measured { "measured" } else { "cost_unavailable" },
        "cost_reason": if cost_measured { Value::Null } else { json!("cost_not_measured") },
    })
}

pub(crate) fn empty_partition(name: &str) -> core::PartitionEvidence {
    core::PartitionEvidence {
        name: name.into(),
        total: 0,
        regressions: 0,
        top1_before: 0,
        top1_after: 0,
        recovery_before: None,
        recovery_after: None,
        cost_before: None,
        cost_after: None,
    }
}

fn check_recipe(recipe: &Value) -> Result<(), String> {
    if REQUIRED_BUDGET.iter().any(|k| recipe.get(k).is_none()) {
        return Err("MISSING_RECIPE_BUDGET".into());
    }
    if READONLY_PARTITION_KEYS.iter().any(|k| recipe[k] == "verification") {
        return Err("VERIFICATION_NOT_READONLY".into());
    }
    for (key, expected) in RECIPE {
        let actual = number(recipe, key)?;
        if actual != expected {
            return Err(format!("RECIPE_MISMATCH:{key}"));
        }
    }
    for key in READONLY_PARTITION_KEYS {
        if recipe[key] != "train" {
            return Err(format!("INVALID_TRAIN_PARTITION:{key}"));
        }
    }
    Ok(())
}

fn trainer(request: &Value, groups: &[Group], _models: Option<(&Model, &Model)>) -> Result<Value, String> {
    let recipe = &request["recipe"];
    check_recipe(recipe)?;
    let train: Vec<&Group> = groups.iter().filter(|g| g.partition == "train").collect();
    let new: Vec<FilmGroup> = train.iter().filter(|g| !g.is_replay).map(|g| g.film.clone()).collect();
    let old: Vec<FilmGroup> = train.iter().filter(|g| g.is_replay).map(|g| g.film.clone()).collect();
    if new.is_empty() || old.is_empty() {
        return Err("MISSING_REPLAY_OR_NEW_TRAIN_GROUPS".into());
    }
    let parent_digest = identity_field(request, "parent_digest")?;
    // Model identity has one source of truth: the NNBIN bytes re-decoded from
    // `base_model_path`. An in-memory copy supplied to `run` is never trusted as an
    // identity, so the digest gate compares only against the disk reload below.
    let parent = load_model(string(request, "base_model_path")?)?;
    if parent.digest != parent_digest {
        return Err("PARENT_DIGEST_MISMATCH".into());
    }
    if string(request, "x_source")? != parent.encoder_version {
        return Err("ENCODER_VERSION_MISMATCH".into());
    }
    let manifest = hex64(request, "source_manifest_sha256")?;
    let output = string(request, "candidate_out")?.to_string();
    // FiLM all-zero migration: same logits per candidate before any update.
    let migrated = nnbin::migrate_v1_to_v2(&parent);
    let mut identity_max = 0.0f64;
    for g in groups {
        for c in &g.film.candidates {
            let before = nnbin::forward_mlp64(&parent, &c.features);
            let after = film::forward_raw(&migrated, &c.features, &g.film.goal)?;
            identity_max = identity_max.max(identity(before, after)?);
        }
    }
    let train: Vec<&Group> = groups.iter().filter(|g| g.partition == "train").collect();
    let new: Vec<FilmGroup> = train.iter().filter(|g| !g.is_replay).map(|g| g.film.clone()).collect();
    let old: Vec<FilmGroup> = train.iter().filter(|g| g.is_replay).map(|g| g.film.clone()).collect();
    let weighted = |set: &[FilmGroup]| -> Vec<FilmGroup> {
        let n = set.len() as f64;
        set.iter().cloned().map(|mut g| { g.weight = 1.0 / n; g }).collect()
    };
    let mixed = film::replay_mix(&weighted(&new), &weighted(&old), number(recipe, "old_ratio")?)?;
    let competing = mixed.iter().filter(|g| film::is_competing(g)).count();
    if competing == 0 {
        return Err("NO_COMPETING_TRAIN_GROUP".into());
    }
    let cfg = film::FilmTrainConfig {
        epochs: integer(recipe, "epochs")? as usize,
        lr: number(recipe, "lr")?,
        anchor: Some(film::map_anchor(&migrated, number(recipe, "anchor_lambda")?)),
        stop_loss: number(recipe, "stop_loss")?,
    };
    let outcome = film::train_film(&migrated, &mixed, &cfg)?;
    if !(outcome.initial_loss.is_finite() && outcome.final_loss.is_finite()) {
        return Err("NON_FINITE_TRAINING_RESULT".into());
    }
    let saved = nnbin::save_nnbin_atomic(Path::new(&output), &outcome.model)?;
    // The frozen export is written with the trainer receipt, at export time, from the artifact
    // that was just saved; the evaluator compares it against the same groups re-decoded later.
    let frozen = export_forward(&saved, groups)?;
    let mut receipt = base_receipt("trainer", request, groups);
    receipt.insert("recipe".into(), recipe.clone());
    receipt.insert("parent_digest".into(), json!(parent_digest));
    receipt.insert("source_manifest_sha256".into(), json!(manifest));
    receipt.insert("candidate_out".into(), json!(output));
    receipt.insert("epochs_run".into(), json!(outcome.epochs_run));
    receipt.insert("initial_loss".into(), json!(outcome.initial_loss));
    receipt.insert("final_loss".into(), json!(outcome.final_loss));
    receipt.insert("identity_max_abs_diff".into(), json!(identity_max));
    receipt.insert("competing_groups".into(), json!(competing));
    receipt.insert("skipped_groups".into(), json!(mixed.len() - competing));
    receipt.insert("seed".into(), recipe["seed"].clone());
    receipt.insert("film_permutation".into(), json!(FILM_PERMUTATION_DECLARED));
    receipt.insert("film_ordering".into(), json!(FILM_ORDERING_DECLARED));
    receipt.insert("candidate_digest".into(), json!(saved.digest));
    receipt.insert("export_forward".into(), frozen);
    Ok(Value::Object(receipt))
}

fn calibrator(request: &Value, groups: &[Group]) -> Result<Value, String> {
    if request["partition"] == "verification" {
        return Err("VERIFICATION_NOT_READONLY".into());
    }
    if request["partition"] != "dev" {
        return Err("INVALID_CALIBRATION_PARTITION".into());
    }
    let dev: Vec<&FilmGroup> = groups.iter().filter(|g| g.partition == "dev").map(|g| &g.film).collect();
    if dev.is_empty() {
        return Err("UNSUPPORTED_CALIBRATION_GROUP".into());
    }
    // Whole batch or nothing: never sample pairs out of a group, never drop groups.
    if dev.iter().any(|g| g.candidates.len() != 2 || g.candidates.iter().filter(|c| c.allowed).count() != 1) {
        return Err("UNSUPPORTED_CALIBRATION_GROUP".into());
    }
    let model = load_model(string(request, "candidate_model_path")?)?;
    let items: Vec<CalibrationItem> = dev
        .iter()
        .map(|g| {
            let s = scores(&model, g)?;
            let label = g.candidates.iter().position(|c| c.allowed).ok_or("UNSUPPORTED_CALIBRATION_GROUP")?;
            Ok(CalibrationItem { logits: [s[0], s[1]], label })
        })
        .collect::<Result<_, String>>()?;
    let result = film::fit_temperature(&items)?;
    let families: BTreeSet<&str> = groups.iter().filter(|g| g.partition == "dev").map(|g| g.partition_family.as_str()).collect();
    // Calibration counts as independent only when every other partition is present and none of
    // its families shares the calibration families. A request that submits only dev cannot
    // prove independence and is refused by name instead of emitting a false claim.
    if !calibration_independence(&families, groups) {
        return Err("CALIBRATION_INDEPENDENCE_UNVERIFIED".into());
    }
    if !result.temperature.is_finite() || result.temperature <= 0.0 {
        return Err("CALIBRATION_TEMPERATURE_NOT_POSITIVE".into());
    }
    if !(result.ece_after.is_finite() && result.ece_after < result.ece_before) {
        return Err("CALIBRATION_ECE_NOT_STRICTLY_DECREASING".into());
    }
    if result.argmax_preserved != result.total {
        return Err("CALIBRATION_ARGMAX_NOT_PRESERVED".into());
    }
    let mut receipt = base_receipt("calibrator", request, groups);
    receipt.insert("partition".into(), json!("dev"));
    receipt.insert("candidate_digest".into(), json!(model.digest));
    receipt.insert("families".into(), json!(families));
    receipt.insert("temperature".into(), json!(result.temperature));
    receipt.insert("nll_before".into(), json!(result.nll_before));
    receipt.insert("nll_after".into(), json!(result.nll_after));
    receipt.insert("ece_before".into(), json!(result.ece_before));
    receipt.insert("ece_after".into(), json!(result.ece_after));
    receipt.insert("argmax_preserved".into(), json!(result.argmax_preserved));
    receipt.insert("total".into(), json!(result.total));
    receipt.insert("independent".into(), json!(true));
    Ok(Value::Object(receipt))
}

/// Frozen pre-export forward. The evaluator compares the candidate re-decoded from disk in a
/// new process against these rows, so the export is written once, in fixed order
/// (group id ascending, candidates in `candidate_ref` order), and never recomputed afterwards.
pub fn export_forward(model: &Model, groups: &[Group]) -> Result<Value, String> {
    let mut rows = Vec::with_capacity(groups.len());
    for g in groups {
        let scores = scores(model, &g.film)?;
        let top = top_index(&scores);
        rows.push(json!({
            "id": g.id,
            "partition": g.partition,
            "scores": scores,
            "top1": g.film.candidates[top].candidate_ref,
            "accepted": g.film.candidates[top].allowed,
            "allowed": g.film.candidates.iter().filter(|c| c.allowed).map(|c| c.candidate_ref.clone()).collect::<Vec<_>>(),
        }));
    }
    Ok(json!(rows))
}

/// One frozen export row checked against the same group re-decoded in this process. The logit
/// tolerance is the shared `identity` tolerance (1e-12); Top-1 and the rejection set must match
/// exactly, because a different accepted candidate is a different decision.
pub fn verify_reload(
    frozen: &Value,
    groups: &[Group],
    live: &[(String, Vec<f64>)],
) -> Result<Value, String> {
    let rows = frozen.as_array().ok_or_else(|| "EXPORT_FORWARD_MISSING:export_forward".to_string())?;
    let mut by_id: BTreeMap<&str, &Value> = BTreeMap::new();
    for row in rows {
        let id = row["id"].as_str().ok_or_else(|| "EXPORT_FORWARD_INVALID:id".to_string())?;
        by_id.insert(id, row);
    }
    let expected: BTreeSet<&str> = groups.iter().map(|g| g.id.as_str()).collect();
    let absent: Vec<String> = expected.iter().filter(|id| !by_id.contains_key(*id)).map(|id| id.to_string()).collect();
    if !absent.is_empty() {
        return Err(format!("EXPORT_FORWARD_MISSING:{}", absent.join(",")));
    }
    let mut max_abs_diff = 0.0f64;
    let mut checked = 0usize;
    for (id, live_scores) in live {
        let group = groups.iter().find(|g| &g.id == id).ok_or_else(|| format!("EXPORT_FORWARD_EXTRA:{id}"))?;
        let row = by_id.get(id.as_str()).ok_or_else(|| format!("EXPORT_FORWARD_MISSING:{id}"))?;
        let frozen_scores = row["scores"].as_array().ok_or_else(|| format!("EXPORT_FORWARD_INVALID:scores:{id}"))?;
        if frozen_scores.len() != live_scores.len() {
            return Err(format!("EXPORT_FORWARD_SHAPE_MISMATCH:{id}"));
        }
        for (frozen, live) in frozen_scores.iter().zip(live_scores.iter()) {
            let frozen = frozen.as_f64().ok_or_else(|| format!("EXPORT_FORWARD_INVALID:scores:{id}"))?;
            let error = (frozen - live).abs();
            if !error.is_finite() || error > 1e-12 {
                return Err(format!("RELOAD_LOGITS_MISMATCH:{id}:{frozen}->{live}"));
            }
            max_abs_diff = max_abs_diff.max(error);
        }
        let top = top_index(live_scores);
        let top_ref = &group.film.candidates[top].candidate_ref;
        let frozen_top = row["top1"].as_str().ok_or_else(|| format!("EXPORT_FORWARD_INVALID:top1:{id}"))?;
        if frozen_top != top_ref.as_str() {
            return Err(format!("RELOAD_TOP1_MISMATCH:{id}:{frozen_top}->{top_ref}"));
        }
        let accepted = group.film.candidates[top].allowed;
        let frozen_accepted = row["accepted"].as_bool().ok_or_else(|| format!("EXPORT_FORWARD_INVALID:accepted:{id}"))?;
        if frozen_accepted != accepted {
            return Err(format!("RELOAD_REJECTION_MISMATCH:{id}:{frozen_accepted}->{accepted}"));
        }
        checked += 1;
    }
    Ok(json!({
        "status": "verified",
        "reason": Value::Null,
        "groups": checked,
        "logits_tolerance": 1e-12,
        "max_abs_logit_diff": max_abs_diff,
        "top1_consistent": true,
        "rejection_consistent": true,
    }))
}

/// Gate 5 evidence source for the fixed entry. The `compatibility_receipt` is the only real
/// source this entry has: without it the shared PDP is fed `None`, which keeps every finding of
/// the four evidence gates and appends `compatibility_not_assessed`. With it, each fact is read
/// from the receipt as it stands — an absent version stays empty, an absent reload receipt stays
/// unavailable, an absent conflict manifest stays unreadable (never a measured zero) and an
/// absent lineage receipt stays unavailable — so the shared rules refuse by name.
fn compatibility_evidence(request: &Value) -> Result<Option<core::CompatibilityEvidence>, String> {
    let receipt = request.get("compatibility_receipt").unwrap_or(&Value::Null);
    if receipt.is_null() {
        return Ok(None);
    }
    // A receipt of any other non-object shape is not "no evidence": it is unreadable
    // evidence, refused by name so it can never be read as an absent receipt or a pass.
    if !receipt.is_object() {
        return Err(COMPATIBILITY_EVIDENCE_INVALID.into());
    }
    strict_compatibility_shape(receipt)?;
    let text = |path: &[&str]| -> String {
        receipt_leaf(receipt, path).ok().flatten().and_then(Value::as_str).unwrap_or_default().to_string()
    };
    let count = |path: &[&str]| -> Option<usize> { receipt_leaf(receipt, path).ok().flatten().and_then(Value::as_array).map(Vec::len) };
    let reload = receipt_leaf(receipt, &["reload", "status"]).ok().flatten().is_some();
    let manifest = count(&["conflict_manifest"]);
    let lineage = count(&["lineage", "anomalies"]);
    Ok(Some(core::CompatibilityEvidence {
        contract_version_expected: text(&["contract_version", "expected"]),
        contract_version_loaded: text(&["contract_version", "loaded"]),
        graph_topology_expected: text(&["graph_topology", "expected"]),
        graph_topology_loaded: text(&["graph_topology", "loaded"]),
        reload_ok: reload && text(&["reload", "status"]) == "verified",
        reload_evidence_available: reload,
        // A missing or null manifest is an unreadable manifest (`available = false`), never a
        // measured zero; the count only exists once the list itself was read.
        unresolved_conflicts: manifest.unwrap_or(0),
        conflict_manifest_available: manifest.is_some(),
        lineage_evidence_available: lineage.is_some(),
        lineage_anomalies: lineage.unwrap_or(0),
    }))
}

/// Refusal code for a `compatibility_receipt` whose JSON shape is not readable as evidence.
pub const COMPATIBILITY_EVIDENCE_INVALID: &str = "compatibility_evidence_invalid";

/// Declared JSON kind of one receipt leaf. A leaf of any other kind is a shape error, not a
/// missing fact: `null` and absence stay missing, everything else must match its row.
#[derive(Clone, Copy)]
enum ReceiptKind {
    Text,
    List,
}

impl ReceiptKind {
    fn accepts(self, v: &Value) -> bool {
        match self {
            ReceiptKind::Text => v.is_string(),
            ReceiptKind::List => v.is_array(),
        }
    }
}

/// The five Gate 5 evidence groups, one row per leaf. `contract_version`/`graph_topology` are
/// expected/loaded text pairs, `reload` carries the new-process receipt status, and the two
/// counts are the unresolved-conflict manifest and the lineage anomaly list.
const RECEIPT_LEAVES: &[(&[&str], ReceiptKind)] = &[
    (&["contract_version", "expected"], ReceiptKind::Text),
    (&["contract_version", "loaded"], ReceiptKind::Text),
    (&["graph_topology", "expected"], ReceiptKind::Text),
    (&["graph_topology", "loaded"], ReceiptKind::Text),
    (&["reload", "status"], ReceiptKind::Text),
    (&["conflict_manifest"], ReceiptKind::List),
    (&["lineage", "anomalies"], ReceiptKind::List),
];

/// One leaf of the receipt. A missing or null container stops the walk with "absent"; a
/// container of another kind, or a leaf of another kind, is a shape error.
fn receipt_leaf<'a>(receipt: &'a Value, path: &[&str]) -> Result<Option<&'a Value>, String> {
    let Some((key, parents)) = path.split_last() else {
        return Ok(None);
    };
    let mut node = receipt;
    for parent in parents {
        node = match node.get(*parent) {
            None | Some(Value::Null) => return Ok(None),
            Some(v @ Value::Object(_)) => v,
            Some(_) => return Err(COMPATIBILITY_EVIDENCE_INVALID.into()),
        };
    }
    Ok(node.get(*key).filter(|v| !v.is_null()))
}

fn strict_compatibility_shape(receipt: &Value) -> Result<(), String> {
    RECEIPT_LEAVES.iter().try_for_each(|(path, kind)| {
        let invalid = receipt_leaf(receipt, path)?.is_some_and(|leaf| !kind.accepts(leaf));
        if invalid {
            Err(COMPATIBILITY_EVIDENCE_INVALID.to_string())
        } else {
            Ok(())
        }
    })
}

/// Evaluator-only groups[].measurements v1: version=1, nonblank evidence_anchor,
/// paired numeric cost_before/after and unsigned recovery_before/after hit counts.
/// Only omission denotes an unmeasured group. The caller supplies the observations.
struct Measurements<'a> {
    anchor: &'a str,
    cost_before: f64,
    cost_after: f64,
    recovery_before: usize,
    recovery_after: usize,
}

const INVALID_MEASUREMENTS: &str = "group_measurements_invalid";

fn measurements(row: &Value) -> Result<Option<Measurements<'_>>, String> {
    row.get("measurements").map(|v| {
        let count = |key: &str| v.get(key).and_then(Value::as_u64)
            .and_then(|n| usize::try_from(n).ok()).ok_or(INVALID_MEASUREMENTS);
        let costs = core::PartitionEvidence {
            cost_before: v["cost_before"].as_f64(),
            cost_after: v["cost_after"].as_f64(),
            ..empty_partition("")
        };
        if v["version"].as_u64() != Some(1) || !core::cost_measured(&costs) {
            return Err(INVALID_MEASUREMENTS.to_string());
        }
        Ok(Measurements {
            anchor: v["evidence_anchor"].as_str().filter(|s| !s.trim().is_empty()).ok_or(INVALID_MEASUREMENTS)?,
            cost_before: costs.cost_before.ok_or(INVALID_MEASUREMENTS)?,
            cost_after: costs.cost_after.ok_or(INVALID_MEASUREMENTS)?,
            recovery_before: count("recovery_before")?,
            recovery_after: count("recovery_after")?,
        })
    }).transpose()
}

// Seed from the first actual observation. An absent group permanently breaks coverage.
fn accumulate(p: &mut core::PartitionEvidence, m: Option<&Measurements<'_>>) -> Result<(), String> {
    let add_cost = |sum: Option<f64>, value: Option<f64>| match (p.total, sum, value) {
        (1, _, first) => Ok(first),
        (_, Some(a), Some(b)) => (a + b).is_finite().then_some(Some(a + b)).ok_or(INVALID_MEASUREMENTS),
        _ => Ok(None),
    };
    let add_count = |sum: Option<usize>, value: Option<usize>| match (p.total, sum, value) {
        (1, _, first) => Ok(first),
        (_, Some(a), Some(b)) => a.checked_add(b).map(Some).ok_or(INVALID_MEASUREMENTS),
        _ => Ok(None),
    };
    p.cost_before = add_cost(p.cost_before, m.map(|x| x.cost_before))?;
    p.cost_after = add_cost(p.cost_after, m.map(|x| x.cost_after))?;
    p.recovery_before = add_count(p.recovery_before, m.map(|x| x.recovery_before))?;
    p.recovery_after = add_count(p.recovery_after, m.map(|x| x.recovery_after))?;
    Ok(())
}

fn gate_requirements(value: &Value) -> Result<core::GateRequirements, String> {
    let slice = |name: &str| -> Result<core::SliceRequirements, String> {
        let flag = |key: &str| value[name][key].as_bool()
            .ok_or_else(|| format!("MISSING_OR_INVALID_gate_requirements.{name}.{key}"));
        Ok(core::SliceRequirements {
            cost_required: flag("cost_required")?,
            recovery_slice: flag("recovery_slice")?,
        })
    };
    Ok(core::GateRequirements {
        ece_limit: number(value, "ece_limit")?,
        anchor: slice("anchor")?,
        dev: slice("dev")?,
        verification: slice("verification")?,
    })
}

fn evaluator(request: &Value, groups: &[Group]) -> Result<Value, String> {
    let requirements = request.get("gate_requirements").map(gate_requirements).transpose()?;
    let parent_digest = identity_field(request, "parent_digest")?;
    let parent_path = string(request, "base_model_path")?.to_string();
    let candidate_path = string(request, "candidate_model_path")?.to_string();
    // Receipt identity is checked before any read so a stale receipt never depends on
    // which file happens to exist.
    let receipt = request["calibration_receipt"].clone();
    if receipt.is_null() {
        return Err("MISSING_CALIBRATION_RECEIPT".into());
    }
    let receipt_digest = identity_field(&receipt, "candidate_digest")?;
    if receipt["partition"] != "dev" {
        return Err("VERIFICATION_NOT_READONLY".into());
    }
    // New process, disk reads only: parent then candidate are re-decoded here.
    let parent = load_model(&parent_path)?;
    if parent.digest != parent_digest {
        return Err("PARENT_DIGEST_MISMATCH".into());
    }
    if parent.encoder_version != string(request, "x_source")? {
        return Err("ENCODER_VERSION_MISMATCH".into());
    }
    let candidate = load_model(&candidate_path)?;
    if candidate.encoder_version != string(request, "x_source")? {
        return Err("ENCODER_VERSION_MISMATCH".into());
    }
    if receipt_digest != candidate.digest {
        return Err("CALIBRATION_MODEL_MISMATCH".into());
    }
    // Export receipt identity: the frozen export must belong to the same candidate and the same
    // parent. Checked before any forward so a foreign export never reaches the comparison.
    let export_receipt = request["export_receipt"].clone();
    let export_frozen = if export_receipt.is_null() {
        None
    } else {
        if export_receipt["candidate_digest"].as_str() != Some(candidate.digest.as_str()) {
            return Err("EXPORT_RECEIPT_MODEL_MISMATCH".into());
        }
        if export_receipt["parent_digest"].as_str() != Some(parent_digest.as_str()) {
            return Err("EXPORT_RECEIPT_PARENT_MISMATCH".into());
        }
        Some(export_receipt["export_forward"].clone())
    };
    let calibration_slice = bind_calibration_slice(&receipt, groups)?;
    let calibration = core::CalibrationEvidence {
        temperature: number(&receipt, "temperature")?,
        ece_before: number(&receipt, "ece_before")?,
        ece_after: number(&receipt, "ece_after")?,
        // The calibrator reports the preserved argmax count against the full dev batch, so the
        // fact is only accepted when that count equals the dev group count. A boolean, a count
        // for another batch, or an absent field is refused by name before the gate is fed.
        argmax_preserved: calibration_argmax_preserved(&receipt, groups)?,
        independent: verified_independent(&receipt, &dev_families(groups), groups)?,
    };
    let family_sets: BTreeMap<&str, BTreeSet<&str>> =
        PARTITIONS.into_iter().map(|p| (p, groups.iter().filter(|g| g.partition == p).map(|g| g.partition_family.as_str()).collect())).collect();
    let mut missing: Vec<Value> = Vec::new();
    for (i, (a, left)) in family_sets.iter().enumerate() {
        for (b, right) in family_sets.iter().skip(i + 1) {
            if !left.is_disjoint(right) {
                missing.push(json!({"evidence": "partition_family_overlap", "partitions": [a, b]}));
            }
        }
    }
    let mut evidence: BTreeMap<&str, core::PartitionEvidence> = PARTITIONS.into_iter().map(|p| (p, empty_partition(p))).collect();
    let mut reports = Vec::with_capacity(groups.len());
    let mut live: Vec<(String, Vec<f64>)> = Vec::with_capacity(groups.len());
    for g in groups {
        let before = scores(&parent, &g.film)?;
        let after = scores(&candidate, &g.film)?;
        if g.gold == 0 {
            return Err("UNSUPPORTED_EVALUATION_GROUP".into());
        }
        let before_choice = top_index(&before);
        let after_choice = top_index(&after);
        let before_ok = g.film.candidates[before_choice].allowed;
        let after_ok = g.film.candidates[after_choice].allowed;
        let partition = evidence.get_mut(g.partition.as_str()).ok_or("INVALID_PARTITION")?;
        partition.total += 1;
        let measured = measurements(&request["groups"][g.request_index])?;
        let m = measured.as_ref();
        accumulate(partition, m)?;
        partition.top1_before += before_ok as usize;
        partition.top1_after += after_ok as usize;
        partition.regressions += (before_ok && !after_ok) as usize;
        live.push((g.id.clone(), after.clone()));
        reports.push(json!({
            "id": g.id,
            "partition": g.partition,
            "group_family": g.group_family,
            "partition_family": g.partition_family,
            "scores_before": before,
            "scores_after": after,
            "selected_before": g.film.candidates[before_choice].candidate_ref,
            "selected_after": g.film.candidates[after_choice].candidate_ref,
            "allowed": g.film.candidates.iter().filter(|c| c.allowed).map(|c| c.candidate_ref.clone()).collect::<Vec<_>>(),
            "top1_before_match": before_ok,
            "top1_after_match": after_ok,
            "regression": before_ok && !after_ok,
            "cost_before": m.map(|x| x.cost_before),
            "cost_after": m.map(|x| x.cost_after),
            "cost_status": m.map_or("cost_unavailable", |_| "measured"),
            "recovery_before": m.map(|x| x.recovery_before),
            "recovery_after": m.map(|x| x.recovery_after),
            "evidence_anchor": m.map(|x| x.anchor),
        }));
    }
    let ordered: Vec<(&str, &core::PartitionEvidence)> = PARTITIONS.iter().map(|p| (*p, &evidence[*p])).collect();
    // Explicit policies delegate all required measurement gaps to the shared PDP.
    if requirements.is_none() {
        missing.extend(missing_measurements(&ordered));
    }
    // Gate 5 reload evidence: a frozen export compared against the same groups re-decoded in
    // this process. No export is a named gap, never a silent pass.
    let (reload_proof, reload_missing) = match export_frozen {
        Some(frozen) => (verify_reload(&frozen, groups, &live)?, false),
        None => (
            json!({
                "status": "unavailable",
                "reason": "export_receipt_missing",
                "top1_consistent": Value::Null,
                "rejection_consistent": Value::Null,
            }),
            true,
        ),
    };
    if reload_missing {
        for (name, p) in &ordered {
            if p.total > 0 {
                missing.push(Value::String(format!("{name}:missing_receipt=export_forward")));
            }
        }
    }
    // Gate 5 is enforced here, not left to the caller: no real compatibility receipt is an
    // explicit `None` (named refusal), a receipt is assessed by the shared rules.
    let compatibility = compatibility_evidence(request)?;
    let gate_evidence = core::GateEvidence {
        anchor: evidence["anchor"].clone(),
        dev: evidence["dev"].clone(),
        verification: evidence["verification"].clone(),
        calibration: Some(calibration),
        partitions_independent: family_sets["train"].is_disjoint(&family_sets["dev"])
            && family_sets["train"].is_disjoint(&family_sets["verification"])
            && family_sets["dev"].is_disjoint(&family_sets["verification"])
            && family_sets["anchor"].is_disjoint(&family_sets["dev"])
            && family_sets["anchor"].is_disjoint(&family_sets["verification"]),
    };
    let gate = requirements.as_ref().map_or_else(
        || core::evaluate_with_compatibility(&gate_evidence, compatibility.as_ref()),
        |policy| core::evaluate_with_compatibility_and_requirements(&gate_evidence, compatibility.as_ref(), policy),
    );
    let findings: Value = serde_json::from_str(&gate.missing_evidence_json).map_err(|e| e.to_string())?;
    // The replay of the shared decision into the receipt keeps the union of measurement gaps and
    // every PDP finding, so a compatibility refusal is never hidden behind the partition rows.
    if let Some(rows) = findings.as_array() {
        for row in rows.iter().filter_map(Value::as_str) {
            if !missing.iter().any(|m| m.as_str() == Some(row)) {
                missing.push(Value::String(row.to_string()));
            }
        }
    }
    let mut receipt = base_receipt("evaluator", request, groups);
    receipt.insert("recipe".into(), request["recipe"].clone());
    receipt.insert("parent_digest".into(), json!(parent_digest));
    receipt.insert("candidate_digest".into(), json!(candidate.digest));
    receipt.insert("partitions".into(), json!(ordered.iter().map(|(_, p)| partition_evidence_json(p)).collect::<Vec<_>>()));
    receipt.insert("groups".into(), json!(reports));
    receipt.insert("total".into(), json!(groups.len()));
    receipt.insert("calibration_slice".into(), calibration_slice);
    receipt.insert("reload_proof".into(), reload_proof);
    receipt.insert("compatibility".into(), json!({"status": if compatibility.is_some() { "assessed" } else { "not_assessed" }}));
    receipt.insert("unassessed".into(), json!(missing_measurement_decisions(&ordered, &missing)));
    receipt.insert("missing_evidence_json".into(), json!(missing));
    receipt.insert("pdp_findings".into(), findings);
    receipt.insert("allowed".into(), json!(gate.allowed && missing.is_empty()));
    Ok(Value::Object(receipt))
}

fn run_mode(mode: &str, request: &Value, models: Option<(&Model, &Model)>) -> Result<Value, String> {
    let groups = groups(request)?;
    match mode {
        "trainer" => trainer(request, &groups, models),
        "calibrator" => calibrator(request, &groups),
        "evaluator" => evaluator(request, &groups),
        _ => Err("UNKNOWN_MODE".into()),
    }
}

/// `models` is the parent/candidate pair; the trainer derives the pair from
/// `base_model_path` so a single CLI process stays self-contained.
pub fn run(mode: &str, request: Value, models: Option<(&Model, &Model)>) -> Result<Value, String> {
    let known = matches!(mode, "trainer" | "calibrator" | "evaluator");
    if !known {
        return Err("UNKNOWN_MODE".into());
    }
    if string(&request, "contract")? != CONTRACT {
        return Err("UNSUPPORTED_CONTRACT".into());
    }
    if crate::domain_encoders::domain_of(string(&request, "domain")?).is_none() {
        return Err("UNSUPPORTED_DOMAIN".into());
    }
    if string(&request, "x_source")?.is_empty() {
        return Err("MISSING_OR_INVALID_x_source".into());
    }
    if string(&request, "g_source")? != G_SOURCE {
        return Err("UNSUPPORTED_G_SOURCE".into());
    }
    let parent;
    let owned = match models {
        Some(pair) => pair,
        None => {
            parent = load_model(string(&request, "base_model_path")?)?;
            (&parent, &parent)
        }
    };
    run_mode(mode, &request, Some(owned))
}
