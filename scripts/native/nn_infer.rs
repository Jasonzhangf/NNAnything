use nn_native::json;
#[allow(dead_code)]
mod browser_schema;
mod preprocess;

use std::collections::{HashMap, HashSet};
use std::env;
use std::fs;
use std::io::{self, BufRead, BufReader, BufWriter, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process;
use std::sync::{Arc, Mutex, RwLock};
use std::thread;
use std::time::{SystemTime, UNIX_EPOCH};

use browser_schema::{BrowserDb, SqlParam};
use nn_native::json::escape_json_str;
use nn_native::nnbin::{
    create_xavier_model_v2, decode_nnbin, evaluate_blessing_gates, evaluate_groups_v2,
    fit_temperature_scaling, forward_mlp64, forward_mlp64_v2, goal_vec_signature,
    is_competitive_v2, is_goal_supported, migrate_v1_to_v2, normalize_supported_goals,
    save_nnbin_atomic, serialize_nnbin, softmax_temp, train_group_loss_v2_inherited,
    GateEvidence, TrainCandidate, TrainConfigV2, TrainGroupV2, COND_DIM_DEFAULT,
    DEFAULT_MIN_DEV_GROUPS, FORMAT_VERSION, FORMAT_VERSION_V2, HIDDEN_DIM, INPUT_DIM, OUTPUT_DIM,
};
use nn_native::sha256::short_id_hex;

struct ModelEntry {
    name: String,
    path: PathBuf,
    weights: nn_native::nnbin::Model,
    metadata_json: String,
}

struct SendDb(BrowserDb);
// Safety: BrowserDb is opened with SQLITE_OPEN_FULLMUTEX and guarded exclusively by Mutex<SendDb>.
unsafe impl Send for SendDb {}

struct ServerState {
    registry: RwLock<HashMap<String, Arc<ModelEntry>>>,
    db: Option<Mutex<SendDb>>,
    train_lock: Mutex<()>,
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn load_model(path: &Path) -> Result<ModelEntry, String> {
    let bytes = fs::read(path).map_err(|e| format!("failed to read {}: {e}", path.display()))?;
    let (weights, metadata) = decode_nnbin(&bytes)?;
    Ok(ModelEntry {
        name: path
            .file_stem()
            .and_then(|s| s.to_str())
            .ok_or("invalid model filename")?
            .into(),
        path: path.to_path_buf(),
        weights,
        metadata_json: metadata.into(),
    })
}

fn parse_number_array(bytes: &[u8], pos: &mut usize) -> Result<Vec<f64>, ()> {
    while *pos < bytes.len() && bytes[*pos] != b'[' {
        *pos += 1;
    }
    if *pos >= bytes.len() {
        return Err(());
    }
    *pos += 1;
    let mut vec = Vec::with_capacity(INPUT_DIM);
    while *pos < bytes.len() {
        while *pos < bytes.len() && matches!(bytes[*pos], b' ' | b'\t' | b',' | b'\r' | b'\n') {
            *pos += 1;
        }
        if *pos < bytes.len() && bytes[*pos] == b']' {
            *pos += 1;
            return Ok(vec);
        }
        let start = *pos;
        while *pos < bytes.len() && !matches!(bytes[*pos], b',' | b']' | b' ' | b'\t' | b'\r' | b'\n') {
            *pos += 1;
        }
        if *pos == start {
            return Err(());
        }
        let token = std::str::from_utf8(&bytes[start..*pos]).map_err(|_| ())?;
        let val = token.parse::<f64>().map_err(|_| ())?;
        vec.push(val);
    }
    Err(())
}

fn infer_json(m: &ModelEntry, body: &str) -> Result<String, ()> {
    let bytes = body.as_bytes();
    if let Some(idx) = body.find("\"inputs\"") {
        let mut pos = match body[idx..].find('[') {
            Some(p) => idx + p + 1,
            None => return Err(()),
        };
        let mut scores = Vec::new();
        while pos < bytes.len() {
            while pos < bytes.len() && matches!(bytes[pos], b' ' | b'\t' | b',' | b'\r' | b'\n') {
                pos += 1;
            }
            if pos < bytes.len() && bytes[pos] == b']' {
                break;
            }
            let vec = parse_number_array(bytes, &mut pos)?;
            scores.push(forward_mlp64(&m.weights, vec.as_slice().try_into().map_err(|_| ())?));
        }
        let mut out = String::from("{\"scores\":[");
        for (i, s) in scores.iter().enumerate() {
            if i > 0 {
                out.push(',');
            }
            out.push_str(&format!("{:.17}", s));
        }
        out.push_str("]}");
        return Ok(out);
    }

    if let Some(idx) = body.find("\"input\"") {
        let mut pos = idx;
        let vec = parse_number_array(bytes, &mut pos)?;
        let score = forward_mlp64(&m.weights, vec.as_slice().try_into().map_err(|_| ())?);
        return Ok(format!("{{\"score\":{:.17}}}", score));
    }

    Err(())
}

fn parse_f64_vec(val: &json::JsonVal, expected_len: usize, field: &str) -> Result<Vec<f64>, String> {
    let arr = val
        .as_arr()
        .ok_or_else(|| format!("{field} must be an array"))?;
    if arr.len() != expected_len {
        return Err(format!(
            "{field} length mismatch: expected {expected_len}, got {}",
            arr.len()
        ));
    }
    let mut out = Vec::with_capacity(expected_len);
    for (i, item) in arr.iter().enumerate() {
        let x = item
            .as_f64()
            .ok_or_else(|| format!("{field}[{i}] must be a number"))?;
        if !x.is_finite() {
            return Err(format!("{field}[{i}] must be finite"));
        }
        out.push(x);
    }
    Ok(out)
}

#[derive(Clone)]
struct WireCandidate {
    cand_id: String,
    features: [f64; INPUT_DIM],
    legal: bool,
}

fn parse_wire_candidates(val: &json::JsonVal) -> Result<Vec<WireCandidate>, String> {
    let arr = val
        .as_arr()
        .ok_or_else(|| "candidates must be an array".to_string())?;
    if arr.is_empty() {
        return Err("candidates must not be empty".to_string());
    }
    let mut out = Vec::with_capacity(arr.len());
    for (i, item) in arr.iter().enumerate() {
        let cand_id = item
            .field_str("cand_id")
            .filter(|s| !s.is_empty())
            .ok_or_else(|| format!("candidates[{i}].cand_id missing or empty"))?;
        let feat_v = item
            .field("features")
            .ok_or_else(|| format!("candidates[{i}].features missing"))?;
        let feat_vec = parse_f64_vec(feat_v, INPUT_DIM, "features")?;
        let features: [f64; INPUT_DIM] = feat_vec
            .as_slice()
            .try_into()
            .map_err(|_| format!("candidates[{i}].features must have {INPUT_DIM} elements"))?;
        let legal = item
            .field_bool("legal")
            .ok_or_else(|| format!("candidates[{i}].legal must be a boolean"))?;
        out.push(WireCandidate {
            cand_id: cand_id.to_string(),
            features,
            legal,
        });
    }
    Ok(out)
}

fn fmt_f64_array(vals: &[f64]) -> String {
    let mut s = String::from("[");
    for (i, &v) in vals.iter().enumerate() {
        if i > 0 {
            s.push(',');
        }
        s.push_str(&format!("{v:.12}"));
    }
    s.push(']');
    s
}

fn fmt_candidates_json(cands: &[WireCandidate]) -> String {
    let items: Vec<String> = cands
        .iter()
        .map(|c| {
            format!(
                "{{\"cand_id\":{},\"features\":{},\"legal\":{}}}",
                escape_json_str(&c.cand_id),
                fmt_f64_array(&c.features),
                if c.legal { "true" } else { "false" }
            )
        })
        .collect();
    format!("[{}]", items.join(","))
}

fn resolve_model(state: &ServerState, requested: Option<&str>) -> Result<Arc<ModelEntry>, (&'static str, String)> {
    let reg = state
        .registry
        .read()
        .map_err(|_| ("500 Internal Server Error", "registry_lock_poisoned".to_string()))?;
    if let Some(name) = requested {
        return reg
            .get(name)
            .cloned()
            .ok_or(("404 Not Found", "model_not_found".to_string()));
    }
    if reg.len() == 1 {
        return Ok(Arc::clone(reg.values().next().unwrap()));
    }
    Err(("400 Bad Request", "missing_model".to_string()))
}

fn handle_v2_decide(state: &ServerState, body: &str) -> (&'static str, String) {
    let parsed = match json::parse_json_record(body) {
        Ok(v) => v,
        Err(()) => return ("400 Bad Request", "{\"error\":\"invalid_json\"}".to_string()),
    };
    let model = match resolve_model(state, parsed.field_str("model")) {
        Ok(m) => m,
        Err((status, code)) => return (status, format!("{{\"error\":{}}}", escape_json_str(&code))),
    };

    let expected_goal_dim = if model.weights.format_version == FORMAT_VERSION_V2 && model.weights.cond_dim > 0 {
        model.weights.cond_dim
    } else {
        COND_DIM_DEFAULT
    };
    let goal_vec = match parsed
        .field("goal_vec")
        .ok_or_else(|| "missing goal_vec".to_string())
        .and_then(|v| parse_f64_vec(v, expected_goal_dim, "goal_vec"))
    {
        Ok(g) => g,
        Err(e) => return ("400 Bad Request", format!("{{\"error\":{}}}", escape_json_str(&e))),
    };

    let threshold = parsed.field_f64("threshold").unwrap_or(0.70);
    if !threshold.is_finite() || !(0.0..=1.0).contains(&threshold) {
        return ("400 Bad Request", "{\"error\":\"invalid_threshold\"}".to_string());
    }
    let allow_uncalibrated_eval = parsed
        .field_bool("allow_uncalibrated_eval")
        .unwrap_or(false);

    let candidates = match parsed
        .field("candidates")
        .ok_or_else(|| "missing candidates".to_string())
        .and_then(parse_wire_candidates)
    {
        Ok(c) => c,
        Err(e) => return ("400 Bad Request", format!("{{\"error\":{}}}", escape_json_str(&e))),
    };

    let mut logits = Vec::with_capacity(candidates.len());
    let mut legal_indices = Vec::new();
    let mut legal_logits = Vec::new();
    for (i, c) in candidates.iter().enumerate() {
        let s = if model.weights.format_version == FORMAT_VERSION_V2 {
            forward_mlp64_v2(&model.weights, &c.features, &goal_vec)
        } else {
            forward_mlp64(&model.weights, &c.features)
        };
        if !s.is_finite() {
            return (
                "500 Internal Server Error",
                "{\"error\":\"non_finite_logit\"}".to_string(),
            );
        }
        logits.push(s);
        if c.legal {
            legal_indices.push(i);
            legal_logits.push(s);
        }
    }

    let mut probs = vec![0.0f64; candidates.len()];
    let temp = model.weights.temperature;
    let legal_count = legal_indices.len();
    let mut best_idx: Option<usize> = None;
    let mut confidence = 0.0f64;
    if legal_count > 0 {
        let lp = softmax_temp(&legal_logits, temp);
        let mut local_best = 0usize;
        for (k, &orig_i) in legal_indices.iter().enumerate() {
            probs[orig_i] = lp[k];
            if lp[k] > lp[local_best] {
                local_best = k;
            }
        }
        best_idx = Some(legal_indices[local_best]);
        confidence = lp[local_best];
    }

    let calibrated = model.weights.calibrated;
    let goal_supported = is_goal_supported(&model.weights, &goal_vec);
    let (decision, chosen_idx, chosen_cand_id, reason) = if !calibrated && !allow_uncalibrated_eval {
        ("unknown", None, None, "uncalibrated")
    } else if legal_count == 0 {
        ("unknown", None, None, "no_legal_candidates")
    } else if !allow_uncalibrated_eval && !goal_supported {
        ("unknown", None, None, "ood_goal_unsupported")
    } else if confidence < threshold {
        ("unknown", None, None, "low_confidence")
    } else {
        let bi = best_idx.unwrap();
        ("select", Some(bi), Some(candidates[bi].cand_id.as_str()), "ok")
    };

    let cand_items: Vec<String> = candidates
        .iter()
        .enumerate()
        .map(|(i, c)| {
            format!(
                "{{\"cand_id\":{},\"legal\":{},\"logit\":{:.12},\"prob\":{:.12}}}",
                escape_json_str(&c.cand_id),
                if c.legal { "true" } else { "false" },
                logits[i],
                probs[i]
            )
        })
        .collect();

    let chosen_id_json = match chosen_cand_id {
        Some(id) => escape_json_str(id),
        None => "null".to_string(),
    };
    let chosen_idx_json = match chosen_idx {
        Some(i) => i.to_string(),
        None => "null".to_string(),
    };

    let resp = format!(
        "{{\"decision\":{},\"reason\":{},\"chosen_cand_id\":{},\"chosen_idx\":{},\"calibrated\":{},\"temperature\":{:.12},\"confidence\":{:.12},\"candidates\":[{}],\"model_digest\":{}}}",
        escape_json_str(decision),
        escape_json_str(reason),
        chosen_id_json,
        chosen_idx_json,
        if calibrated { "true" } else { "false" },
        temp,
        confidence,
        cand_items.join(","),
        escape_json_str(&model.weights.digest),
    );
    ("200 OK", resp)
}

fn handle_v2_sample(state: &ServerState, body: &str) -> (&'static str, String) {
    let db_mutex = match &state.db {
        Some(d) => d,
        None => {
            return (
                "503 Service Unavailable",
                "{\"error\":\"db_not_configured\"}".to_string(),
            )
        }
    };
    let parsed = match json::parse_json_record(body) {
        Ok(v) => v,
        Err(()) => return ("400 Bad Request", "{\"error\":\"invalid_json\"}".to_string()),
    };

    let source_family = match parsed.field_str("source_family").filter(|s| !s.trim().is_empty()) {
        Some(s) => s,
        None => return ("400 Bad Request", "{\"error\":\"missing_source_family\"}".to_string()),
    };
    let split_bucket = match parsed.field_str("split_bucket") {
        Some(b @ ("train" | "dev" | "verification")) => b,
        _ => return ("400 Bad Request", "{\"error\":\"invalid_split_bucket\"}".to_string()),
    };
    let is_anchor = parsed.field_bool("is_anchor").unwrap_or(false);
    let evidence_anchor = parsed.field_str("evidence_anchor").unwrap_or("");
    let model_name = parsed.field_str("model").unwrap_or("automa-rpa-v2");
    let goal_vec = match parsed
        .field("goal_vec")
        .ok_or_else(|| "missing goal_vec".to_string())
        .and_then(|v| parse_f64_vec(v, COND_DIM_DEFAULT, "goal_vec"))
    {
        Ok(g) => g,
        Err(e) => return ("400 Bad Request", format!("{{\"error\":{}}}", escape_json_str(&e))),
    };
    let candidates = match parsed
        .field("candidates")
        .ok_or_else(|| "missing candidates".to_string())
        .and_then(parse_wire_candidates)
    {
        Ok(c) => c,
        Err(e) => return ("400 Bad Request", format!("{{\"error\":{}}}", escape_json_str(&e))),
    };
    let gold_idx_raw = match parsed.field_f64("gold_idx") {
        Some(v) if v.is_finite() && v >= 0.0 && v.fract() == 0.0 => v as usize,
        _ => return ("400 Bad Request", "{\"error\":\"invalid_gold_idx\"}".to_string()),
    };
    if gold_idx_raw >= candidates.len() {
        return ("400 Bad Request", "{\"error\":\"gold_idx_out_of_range\"}".to_string());
    }
    if !candidates[gold_idx_raw].legal {
        return ("400 Bad Request", "{\"error\":\"gold_idx_not_legal\"}".to_string());
    }

    let legal_count = candidates.iter().filter(|c| c.legal).count();
    let competitive = legal_count >= 2;
    let model_digest = resolve_model(state, parsed.field_str("model"))
        .map(|m| m.weights.digest.clone())
        .unwrap_or_else(|_| "unknown".to_string());

    let ts = now_ms();
    let run_id_seed = format!(
        "{source_family}|{split_bucket}|{evidence_anchor}|{ts}|{}",
        candidates[gold_idx_raw].cand_id
    );
    let run_id = format!("ep_{}_{}", ts, &short_id_hex(run_id_seed.as_bytes())[..12]);
    let goal_json = format!(
        "{{\"model\":{},\"goal_vec\":{},\"evidence_anchor\":{},\"competitive\":{}}}",
        escape_json_str(model_name),
        fmt_f64_array(&goal_vec),
        escape_json_str(evidence_anchor),
        if competitive { "true" } else { "false" }
    );
    let candidates_json = format!(
        "{{\"goal_vec\":{},\"evidence_anchor\":{},\"legal_count\":{},\"candidates\":{}}}",
        fmt_f64_array(&goal_vec),
        escape_json_str(evidence_anchor),
        legal_count,
        fmt_candidates_json(&candidates)
    );

    let db = match db_mutex.lock() {
        Ok(g) => g,
        Err(_) => {
            return (
                "500 Internal Server Error",
                "{\"error\":\"db_lock_poisoned\"}".to_string(),
            )
        }
    };

    let ep_res = db.0.execute_one(
        "INSERT INTO episodes (
            run_id, profile_id, source_family, split_bucket, goal_kind, goal_json,
            status, stop_reason, bound_model_digest, max_steps, step_count,
            refusal_count, consecutive_waits, observation_complete, created_at_ms, updated_at_ms
        ) VALUES (?, 'v2-sidecar', ?, ?, 'automa_rpa_v2', ?, 'sampled', ?, ?, 1, 1, 0, 0, 1, ?, ?)",
        &[
            SqlParam::Text(run_id.clone()),
            SqlParam::Text(source_family.to_string()),
            SqlParam::Text(split_bucket.to_string()),
            SqlParam::Text(goal_json),
            SqlParam::Text(evidence_anchor.to_string()),
            SqlParam::Text(model_digest.clone()),
            SqlParam::Int(ts),
            SqlParam::Int(ts),
        ],
    );
    if let Err(e) = ep_res {
        return (
            "500 Internal Server Error",
            format!("{{\"error\":{}}}", escape_json_str(&e)),
        );
    }

    let step_res = db.0.execute_one(
        "INSERT INTO decision_steps (
            run_id, step_idx, frame_id, source_family, split_bucket, is_anchor,
            bound_model_digest, chosen_idx, chosen_op, chosen_elem_key,
            candidates_json, gold_idx, label_status, label_reason
        ) VALUES (?, 0, 0, ?, ?, ?, ?, ?, 'select', ?, ?, ?, 'labeled', ?)",
        &[
            SqlParam::Text(run_id),
            SqlParam::Text(source_family.to_string()),
            SqlParam::Text(split_bucket.to_string()),
            SqlParam::Int(if is_anchor { 1 } else { 0 }),
            SqlParam::Text(model_digest),
            SqlParam::Int(gold_idx_raw as i64),
            SqlParam::Text(candidates[gold_idx_raw].cand_id.clone()),
            SqlParam::Text(candidates_json),
            SqlParam::Int(gold_idx_raw as i64),
            SqlParam::Text(evidence_anchor.to_string()),
        ],
    );
    match step_res {
        Ok(decision_id) => (
            "200 OK",
            format!(
                "{{\"ok\":true,\"decision_id\":{},\"competitive\":{}}}",
                decision_id,
                if competitive { "true" } else { "false" }
            ),
        ),
        Err(e) => (
            "500 Internal Server Error",
            format!("{{\"error\":{}}}", escape_json_str(&e)),
        ),
    }
}

struct StoredStep {
    split_bucket: String,
    is_anchor: bool,
    group: TrainGroupV2,
    sig_hash: String,
}

fn load_labeled_steps_from_db(db: &BrowserDb) -> Result<Vec<StoredStep>, String> {
    let rows = db.query(
        "SELECT decision_id, split_bucket, is_anchor, candidates_json, gold_idx
         FROM decision_steps
         WHERE label_status = 'labeled' AND gold_idx >= 0
         ORDER BY decision_id ASC",
        &[],
    )?;
    let mut out = Vec::new();
    for r in rows {
        if r.len() < 5 {
            continue;
        }
        let decision_id = r[0].as_i64();
        let split_bucket = r[1].as_str().to_string();
        let is_anchor = r[2].as_i64() != 0;
        let cjson_str = r[3].as_str();
        let gold_idx = r[4].as_i64();
        if gold_idx < 0 {
            continue;
        }
        let gold_usize = gold_idx as usize;

        let parsed = match json::parse_json_record(cjson_str) {
            Ok(v) => v,
            Err(()) => continue,
        };
        let goal_vec = match parsed
            .field("goal_vec")
            .and_then(|v| parse_f64_vec(v, COND_DIM_DEFAULT, "goal_vec").ok())
        {
            Some(g) => g,
            None => continue,
        };
        let wire_cands = match parsed
            .field("candidates")
            .and_then(|v| parse_wire_candidates(v).ok())
        {
            Some(c) => c,
            None => continue,
        };
        if gold_usize >= wire_cands.len() || !wire_cands[gold_usize].legal {
            continue;
        }

        let mut train_cands = Vec::new();
        for (i, wc) in wire_cands.iter().enumerate() {
            if !wc.legal {
                continue;
            }
            train_cands.push(TrainCandidate {
                candidate_ref: wc.cand_id.clone(),
                features: wc.features,
                allowed: i == gold_usize,
            });
        }
        let sig_hash = short_id_hex(cjson_str.as_bytes());
        let group = TrainGroupV2 {
            group_ref: format!("step_{decision_id}"),
            goal_vec,
            candidates: train_cands,
            weight: 1.0,
            is_anchor,
        };
        if !is_competitive_v2(&group) {
            continue;
        }
        out.push(StoredStep {
            split_bucket,
            is_anchor,
            group,
            sig_hash,
        });
    }
    Ok(out)
}

fn count_anchor_regressions(
    prior: &nn_native::nnbin::Model,
    cand: &nn_native::nnbin::Model,
    anchor_groups: &[TrainGroupV2],
) -> usize {
    let mut regs = 0usize;
    for g in anchor_groups {
        if !is_competitive_v2(g) {
            continue;
        }
        let best_allowed = |m: &nn_native::nnbin::Model| -> bool {
            let mut best_i = 0usize;
            let mut best_s = f64::NEG_INFINITY;
            for (i, c) in g.candidates.iter().enumerate() {
                let s = if m.format_version == FORMAT_VERSION_V2 {
                    forward_mlp64_v2(m, &c.features, &g.goal_vec)
                } else {
                    forward_mlp64(m, &c.features)
                };
                if s > best_s {
                    best_s = s;
                    best_i = i;
                }
            }
            g.candidates[best_i].allowed
        };
        if best_allowed(prior) && !best_allowed(cand) {
            regs += 1;
        }
    }
    regs
}

fn check_reload_parity(
    mem_model: &nn_native::nnbin::Model,
    bytes: &[u8],
    groups: &[TrainGroupV2],
) -> bool {
    let reloaded = match decode_nnbin(bytes) {
        Ok((m, _)) => m,
        Err(_) => return false,
    };
    if reloaded.digest != mem_model.digest
        || reloaded.calibrated != mem_model.calibrated
        || (reloaded.temperature - mem_model.temperature).abs() > 1e-11
        || reloaded.supported_goals != mem_model.supported_goals
    {
        return false;
    }
    for g in groups.iter().take(32) {
        for c in &g.candidates {
            let s0 = forward_mlp64_v2(mem_model, &c.features, &g.goal_vec);
            let s1 = forward_mlp64_v2(&reloaded, &c.features, &g.goal_vec);
            if !s0.is_finite() || !s1.is_finite() || (s0 - s1).abs() > 1e-12 {
                return false;
            }
        }
    }
    true
}

fn handle_v2_train(state: &ServerState, body: &str) -> (&'static str, String) {
    let db_mutex = match &state.db {
        Some(d) => d,
        None => {
            return (
                "503 Service Unavailable",
                "{\"error\":\"db_not_configured\"}".to_string(),
            )
        }
    };
    let _train_guard = match state.train_lock.lock() {
        Ok(g) => g,
        Err(_) => {
            return (
                "500 Internal Server Error",
                "{\"error\":\"train_lock_poisoned\"}".to_string(),
            )
        }
    };

    let parsed = match json::parse_json_record(body) {
        Ok(v) => v,
        Err(()) => return ("400 Bad Request", "{\"error\":\"invalid_json\"}".to_string()),
    };
    let promote = parsed.field_bool("promote").unwrap_or(false);
    let prior_entry = match resolve_model(state, parsed.field_str("model")) {
        Ok(m) => m,
        Err((status, code)) => return (status, format!("{{\"error\":{}}}", escape_json_str(&code))),
    };

    let cfg = TrainConfigV2 {
        max_epochs: parsed.field_i64("epochs").map(|v| v.max(1) as usize).unwrap_or(400),
        target_loss: parsed.field_f64("target_loss").unwrap_or(0.01),
        lr: parsed.field_f64("lr").unwrap_or(0.015),
        anchor_l2: parsed.field_f64("lambda_anchor").unwrap_or(1e-4),
        replay_ratio: parsed.field_f64("replay_ratio").unwrap_or(1.0),
    };

    let started_ms = now_ms();
    let steps = match db_mutex.lock().map_err(|_| "db_lock_poisoned".to_string()).and_then(|db| load_labeled_steps_from_db(&db.0)) {
        Ok(s) => s,
        Err(e) => return ("500 Internal Server Error", format!("{{\"error\":{}}}", escape_json_str(&e))),
    };

    let mut train_new = Vec::new();
    let mut replay_train_anchors = Vec::new();
    let mut dev_groups = Vec::new();
    let mut verif_groups = Vec::new();
    let mut anchor_groups = Vec::new();
    let mut train_sigs = HashSet::new();
    let mut verif_sigs = Vec::new();

    for st in steps {
        if st.is_anchor {
            anchor_groups.push(st.group.clone());
        }
        match st.split_bucket.as_str() {
            "train" => {
                train_sigs.insert(st.sig_hash);
                if st.is_anchor {
                    replay_train_anchors.push(st.group);
                } else {
                    train_new.push(st.group);
                }
            }
            "dev" => dev_groups.push(st.group),
            "verification" => {
                verif_sigs.push(st.sig_hash);
                verif_groups.push(st.group);
            }
            _ => {}
        }
    }
    let collision_count = verif_sigs.iter().filter(|h| train_sigs.contains(*h)).count();

    let base_v2 = if prior_entry.weights.format_version == FORMAT_VERSION_V2 {
        prior_entry.weights.clone()
    } else {
        match migrate_v1_to_v2(&prior_entry.weights, COND_DIM_DEFAULT, 0, &prior_entry.weights.version) {
            Ok(m) => m,
            Err(e) => return ("500 Internal Server Error", format!("{{\"error\":{}}}", escape_json_str(&e))),
        }
    };

    let next_version = format!("v2.{}", started_ms);
    let outcome = match train_group_loss_v2_inherited(
        &base_v2,
        &train_new,
        &replay_train_anchors,
        &cfg,
        &next_version,
    ) {
        Ok(o) => o,
        Err(e) => return ("500 Internal Server Error", format!("{{\"error\":{}}}", escape_json_str(&e))),
    };

    let min_dev_groups = parsed
        .field_i64("min_dev_groups")
        .map(|v| v.max(1) as usize)
        .unwrap_or(DEFAULT_MIN_DEV_GROUPS);
    let mut candidate = outcome.model;
    let mut supported = base_v2.supported_goals.clone();
    for g in train_new
        .iter()
        .chain(replay_train_anchors.iter())
        .chain(dev_groups.iter())
        .chain(anchor_groups.iter())
    {
        supported.push(goal_vec_signature(&g.goal_vec));
    }
    normalize_supported_goals(&mut supported);
    candidate.supported_goals = supported;
    let mut ece_before: Option<f64> = None;
    let mut ece_after: Option<f64> = None;
    let mut argmax_preserved = false;
    if !dev_groups.is_empty() {
        match fit_temperature_scaling(&candidate, &dev_groups) {
            Ok(cal) => {
                candidate.calibrated = true;
                candidate.temperature = cal.temperature;
                candidate.ece = Some(cal.ece_after);
                ece_before = Some(cal.ece_before);
                ece_after = Some(cal.ece_after);
                argmax_preserved = cal.argmax_preserved;
            }
            Err(_) => {
                candidate.calibrated = false;
                candidate.temperature = 1.0;
                candidate.ece = None;
                argmax_preserved = false;
            }
        }
    }

    let prior_anchor_eval = evaluate_groups_v2(&base_v2, &anchor_groups);
    let cand_anchor_eval = evaluate_groups_v2(&candidate, &anchor_groups);
    let anchor_regressions = count_anchor_regressions(&base_v2, &candidate, &anchor_groups);

    let prior_verif_eval = evaluate_groups_v2(&base_v2, &verif_groups);
    let cand_verif_eval = evaluate_groups_v2(&candidate, &verif_groups);

    let cand_bytes = match serialize_nnbin(&candidate) {
        Ok(b) => b,
        Err(e) => return ("500 Internal Server Error", format!("{{\"error\":{}}}", escape_json_str(&e))),
    };
    let cand_digest = short_id_hex(&cand_bytes);
    candidate.digest = cand_digest.clone();

    let mut parity_probe = verif_groups.clone();
    parity_probe.extend(anchor_groups.iter().cloned());
    parity_probe.extend(train_new.iter().cloned());
    let reload_parity_ok = check_reload_parity(&candidate, &cand_bytes, &parity_probe);

    let prior_digest = prior_entry.weights.digest.clone();
    let cas_ok = state
        .registry
        .read()
        .ok()
        .and_then(|r| r.get(&prior_entry.name).map(|e| e.weights.digest == prior_digest))
        .unwrap_or(false);

    let gate_ev = GateEvidence {
        verif_total: verif_groups.len(),
        prior_verif_acc: prior_verif_eval.accuracy,
        cand_verif_acc: cand_verif_eval.accuracy,
        prior_verif_loss: prior_verif_eval.loss,
        cand_verif_loss: cand_verif_eval.loss,
        prior_verif_correct: prior_verif_eval.correct_groups,
        cand_verif_correct: cand_verif_eval.correct_groups,
        verif_recovery_improved: false,
        cost_reduced_at_equal_acc: false,
        anchor_total: anchor_groups.len(),
        prior_anchor_acc: prior_anchor_eval.accuracy,
        cand_anchor_acc: cand_anchor_eval.accuracy,
        anchor_regressions,
        calibrated: candidate.calibrated,
        temperature: candidate.temperature,
        ece_before,
        ece_after,
        prior_calibrated: prior_entry.weights.calibrated,
        dev_competitive_groups: dev_groups.len(),
        min_dev_groups,
        argmax_preserved,
        reload_parity_ok,
        cas_ok,
    };
    let mut verdict = evaluate_blessing_gates(&gate_ev);

    let mut promoted = false;
    let mut active_digest = prior_digest.clone();
    let mut final_outcome = if verdict.passed {
        if promote {
            "pending_cas"
        } else {
            "dry_run_passed"
        }
    } else {
        "rejected"
    };

    if promote && verdict.passed {
        let mut reg = match state.registry.write() {
            Ok(g) => g,
            Err(_) => {
                return (
                    "500 Internal Server Error",
                    "{\"error\":\"registry_lock_poisoned\"}".to_string(),
                )
            }
        };
        let cur_digest = reg.get(&prior_entry.name).map(|e| e.weights.digest.clone());
        if cur_digest.as_deref() != Some(prior_digest.as_str()) {
            verdict.passed = false;
            verdict.missing_evidence.push("reload_parity_and_cas: cas_mismatch_under_write_lock".to_string());
            if let Some(g5) = verdict.gates.get_mut(4) {
                g5.passed = false;
                g5.detail = "cas_mismatch_under_write_lock".to_string();
            }
            final_outcome = "rejected";
        } else {
            candidate.adoption = "applied".to_string();
            let applied_bytes = match serialize_nnbin(&candidate) {
                Ok(b) => b,
                Err(e) => return ("500 Internal Server Error", format!("{{\"error\":{}}}", escape_json_str(&e))),
            };
            let decoded_applied = match save_nnbin_atomic(&prior_entry.path, &candidate) {
                Ok(m) => m,
                Err(e) => return ("500 Internal Server Error", format!("{{\"error\":{}}}", escape_json_str(&e))),
            };
            let (_, meta_str) = match decode_nnbin(&applied_bytes) {
                Ok(pair) => pair,
                Err(e) => return ("500 Internal Server Error", format!("{{\"error\":{}}}", escape_json_str(&e))),
            };
            active_digest = decoded_applied.digest.clone();
            reg.insert(
                prior_entry.name.clone(),
                Arc::new(ModelEntry {
                    name: prior_entry.name.clone(),
                    path: prior_entry.path.clone(),
                    weights: decoded_applied,
                    metadata_json: meta_str.to_string(),
                }),
            );
            promoted = true;
            final_outcome = "promoted";
        }
    }

    let finished_ms = now_ms();
    let cycle_id = format!("cyc_{}_{}", started_ms, &short_id_hex(format!("{prior_digest}|{active_digest}|{started_ms}").as_bytes())[..10]);
    let reason_str = if verdict.missing_evidence.is_empty() {
        final_outcome.to_string()
    } else {
        verdict.missing_evidence.join("; ")
    };
    if let Ok(db) = db_mutex.lock() {
        let _ = db.0.execute(
            "INSERT INTO flywheel_cycles (
                cycle_id, started_at_ms, finished_at_ms, prior_model_digest, candidate_model_digest,
                train_groups, dev_groups, verification_groups, collision_count,
                prior_anchor_acc, cand_anchor_acc, prior_verif_acc, cand_verif_acc,
                reload_parity_ok, cas_ok, outcome, reason
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            &[
                SqlParam::Text(cycle_id.clone()),
                SqlParam::Int(started_ms),
                SqlParam::Int(finished_ms),
                SqlParam::Text(prior_digest.clone()),
                SqlParam::Text(active_digest.clone()),
                SqlParam::Int(train_new.len() as i64),
                SqlParam::Int(dev_groups.len() as i64),
                SqlParam::Int(verif_groups.len() as i64),
                SqlParam::Int(collision_count as i64),
                SqlParam::Float(prior_anchor_eval.accuracy),
                SqlParam::Float(cand_anchor_eval.accuracy),
                SqlParam::Float(prior_verif_eval.accuracy),
                SqlParam::Float(cand_verif_eval.accuracy),
                SqlParam::Int(if reload_parity_ok { 1 } else { 0 }),
                SqlParam::Int(if cas_ok { 1 } else { 0 }),
                SqlParam::Text(final_outcome.to_string()),
                SqlParam::Text(reason_str),
            ],
        );
    }

    let gates_json = verdict
        .gates
        .iter()
        .map(|g| format!("{}:{}", escape_json_str(g.id), if g.passed { "true" } else { "false" }))
        .collect::<Vec<_>>()
        .join(",");
    let missing_json = verdict
        .missing_evidence
        .iter()
        .map(|m| escape_json_str(m))
        .collect::<Vec<_>>()
        .join(",");
    let ece_b_json = match ece_before {
        Some(v) => format!("{v:.12}"),
        None => "null".to_string(),
    };
    let ece_a_json = match ece_after {
        Some(v) => format!("{v:.12}"),
        None => "null".to_string(),
    };

    let resp = format!(
        "{{\"ok\":true,\"cycle_id\":{},\"promoted\":{},\"outcome\":{},\"gates\":{{{}}},\"missing_evidence\":[{}],\"verif_top1_before\":{:.12},\"verif_top1_after\":{:.12},\"verif_loss_before\":{:.12},\"verif_loss_after\":{:.12},\"verif_total\":{},\"anchor_before\":{:.12},\"anchor_after\":{:.12},\"anchor_total\":{},\"anchor_regressions\":{},\"train_groups\":{},\"dev_groups\":{},\"replay_groups\":{},\"collision_count\":{},\"epochs_run\":{},\"calibrated\":{},\"temperature\":{:.12},\"ece_before\":{},\"ece_after\":{},\"argmax_preserved\":{},\"reload_parity_ok\":{},\"cas_ok\":{},\"prior_digest\":{},\"candidate_digest\":{},\"model_digest\":{},\"supported_goals_count\":{}}}",
        escape_json_str(&cycle_id),
        if promoted { "true" } else { "false" },
        escape_json_str(final_outcome),
        gates_json,
        missing_json,
        prior_verif_eval.accuracy,
        cand_verif_eval.accuracy,
        prior_verif_eval.loss,
        cand_verif_eval.loss,
        verif_groups.len(),
        prior_anchor_eval.accuracy,
        cand_anchor_eval.accuracy,
        anchor_groups.len(),
        anchor_regressions,
        train_new.len(),
        dev_groups.len(),
        replay_train_anchors.len(),
        collision_count,
        outcome.epochs_run,
        if candidate.calibrated { "true" } else { "false" },
        candidate.temperature,
        ece_b_json,
        ece_a_json,
        if argmax_preserved { "true" } else { "false" },
        if reload_parity_ok { "true" } else { "false" },
        if cas_ok { "true" } else { "false" },
        escape_json_str(&prior_digest),
        escape_json_str(&cand_digest),
        escape_json_str(&active_digest),
        candidate.supported_goals.len(),
    );
    ("200 OK", resp)
}

fn write_http_response(stream: &mut TcpStream, status: &str, body: &str) {
    let resp = format!(
        "HTTP/1.1 {}\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: {}\r\nAccess-Control-Allow-Origin: *\r\nAccess-Control-Allow-Headers: Content-Type\r\nAccess-Control-Allow-Methods: GET, POST, OPTIONS\r\nConnection: close\r\n\r\n{}",
        status,
        body.len(),
        body
    );
    let _ = stream.write_all(resp.as_bytes());
    let _ = stream.flush();
}

fn handle_http_connection(mut stream: TcpStream, state: Arc<ServerState>) {
    let mut reader = BufReader::new(match stream.try_clone() {
        Ok(s) => s,
        Err(_) => return,
    });

    let mut request_line = String::new();
    if reader.read_line(&mut request_line).unwrap_or(0) == 0 {
        return;
    }
    let parts: Vec<&str> = request_line.trim_end().split_whitespace().collect();
    if parts.len() < 2 {
        write_http_response(&mut stream, "400 Bad Request", "{\"error\":\"bad_request\"}");
        return;
    }
    let method = parts[0];
    let path = parts[1].split('?').next().unwrap_or(parts[1]);

    let mut content_length: usize = 0;
    loop {
        let mut hdr = String::new();
        if reader.read_line(&mut hdr).unwrap_or(0) == 0 {
            break;
        }
        let trimmed = hdr.trim();
        if trimmed.is_empty() {
            break;
        }
        if let Some((k, v)) = trimmed.split_once(':') {
            if k.trim().eq_ignore_ascii_case("content-length") {
                content_length = v.trim().parse::<usize>().unwrap_or(0);
            }
        }
    }

    if content_length > 16 * 1024 * 1024 {
        write_http_response(&mut stream, "413 Payload Too Large", "{\"error\":\"body_too_large\"}");
        return;
    }
    let mut body_buf = vec![0u8; content_length];
    if content_length > 0 && reader.read_exact(&mut body_buf).is_err() {
        write_http_response(&mut stream, "400 Bad Request", "{\"error\":\"incomplete_body\"}");
        return;
    }
    let body_str = String::from_utf8_lossy(&body_buf);

    if method == "OPTIONS" {
        write_http_response(&mut stream, "204 No Content", "");
        return;
    }

    if method == "GET" && path == "/health" {
        let reg = match state.registry.read() {
            Ok(g) => g,
            Err(_) => {
                write_http_response(&mut stream, "500 Internal Server Error", "{\"error\":\"registry_lock_poisoned\"}");
                return;
            }
        };
        let mut names: Vec<&str> = reg.keys().map(|s| s.as_str()).collect();
        names.sort_unstable();
        let list = names
            .iter()
            .map(|n| escape_json_str(n))
            .collect::<Vec<_>>()
            .join(",");
        write_http_response(
            &mut stream,
            "200 OK",
            &format!("{{\"status\":\"ok\",\"formatVersion\":{},\"models\":[{}]}}", FORMAT_VERSION_V2, list),
        );
        return;
    }

    if method == "POST" && path == "/v2/decide" {
        let (status, resp) = handle_v2_decide(&state, &body_str);
        write_http_response(&mut stream, status, &resp);
        return;
    }
    if method == "POST" && path == "/v2/sample" {
        let (status, resp) = handle_v2_sample(&state, &body_str);
        write_http_response(&mut stream, status, &resp);
        return;
    }
    if method == "POST" && path == "/v2/train" {
        let (status, resp) = handle_v2_train(&state, &body_str);
        write_http_response(&mut stream, status, &resp);
        return;
    }

    if method == "GET" && path == "/v1/models" {
        let reg = match state.registry.read() {
            Ok(g) => g,
            Err(_) => {
                write_http_response(&mut stream, "500 Internal Server Error", "{\"error\":\"registry_lock_poisoned\"}");
                return;
            }
        };
        let mut entries: Vec<(&String, &Arc<ModelEntry>)> = reg.iter().collect();
        entries.sort_by(|a, b| a.0.cmp(b.0));
        let items = entries
            .iter()
            .map(|(k, m)| {
                format!(
                    "{{\"name\":{},\"inputDim\":{},\"hiddenDim\":{},\"outputDim\":{},\"metadata\":{}}}",
                    escape_json_str(k),
                    INPUT_DIM,
                    HIDDEN_DIM,
                    OUTPUT_DIM,
                    m.metadata_json
                )
            })
            .collect::<Vec<_>>()
            .join(",");
        write_http_response(&mut stream, "200 OK", &format!("{{\"models\":[{}]}}", items));
        return;
    }

    if method == "POST" && path.starts_with("/v1/models/") && path.ends_with("/decide") {
        let model_name = &path["/v1/models/".len()..path.len() - "/decide".len()];
        let model = match resolve_model(&state, Some(model_name)) {
            Ok(m) => m,
            Err((status, code)) => {
                write_http_response(&mut stream, status, &format!("{{\"error\":{}}}", escape_json_str(&code)));
                return;
            }
        };
        let parsed = match json::parse_json(&body_str) {
            Ok(v) => v,
            Err(()) => {
                write_http_response(&mut stream, "400 Bad Request", "{\"error\":\"invalid_json\"}");
                return;
            }
        };
        match preprocess::adaptive_decide(&model.weights.encoder_version, &parsed, &|vec| {
            forward_mlp64(&model.weights, vec)
        }) {
            Ok(res) => write_http_response(&mut stream, "200 OK", &res),
            Err(code) => write_http_response(&mut stream, "400 Bad Request", &format!("{{\"error\":\"{}\"}}", code)),
        }
        return;
    }

    if method == "POST" && path.starts_with("/v1/models/") && path.ends_with("/infer") {
        let model_name = &path["/v1/models/".len()..path.len() - "/infer".len()];
        let model = match resolve_model(&state, Some(model_name)) {
            Ok(m) => m,
            Err((status, code)) => {
                write_http_response(&mut stream, status, &format!("{{\"error\":{}}}", escape_json_str(&code)));
                return;
            }
        };
        match infer_json(&model, &body_str) {
            Ok(res) => write_http_response(&mut stream, "200 OK", &res),
            Err(()) => write_http_response(&mut stream, "400 Bad Request", "{\"error\":\"invalid_input_json\"}"),
        }
        return;
    }

    write_http_response(&mut stream, "404 Not Found", "{\"error\":\"not_found\"}");
}

fn load_models_into_registry(target: &str, init_if_missing: bool) -> Result<HashMap<String, Arc<ModelEntry>>, String> {
    let p = Path::new(target);
    let mut map = HashMap::new();
    if p.is_dir() {
        let entries = fs::read_dir(p).map_err(|e| format!("failed to read dir {}: {}", target, e))?;
        for entry in entries {
            let entry = entry.map_err(|e| format!("dir entry error: {}", e))?;
            let path = entry.path();
            if path.extension().and_then(|s| s.to_str()) == Some("nnbin") {
                let model = Arc::new(load_model(&path)?);
                map.insert(model.name.clone(), model);
            }
        }
        if map.is_empty() && init_if_missing {
            let init_path = p.join("automa-rpa-v2.nnbin");
            let m = create_xavier_model_v2(20261226, "automa-rpa-v2", "v2.0", COND_DIM_DEFAULT, 0)?;
            save_nnbin_atomic(&init_path, &m)?;
            let loaded = Arc::new(load_model(&init_path)?);
            map.insert(loaded.name.clone(), loaded);
        }
    } else if p.exists() {
        let model = Arc::new(load_model(p)?);
        map.insert(model.name.clone(), model);
    } else if init_if_missing {
        let model_id = p
            .file_stem()
            .and_then(|s| s.to_str())
            .filter(|s| !s.is_empty())
            .unwrap_or("automa-rpa-v2");
        let m = create_xavier_model_v2(20261226, model_id, "v2.0", COND_DIM_DEFAULT, 0)?;
        save_nnbin_atomic(p, &m)?;
        let loaded = Arc::new(load_model(p)?);
        map.insert(loaded.name.clone(), loaded);
    } else {
        return Err(format!("model path not found: {}", target));
    }
    if map.is_empty() {
        return Err(format!("no .nnbin models found at {}", target));
    }
    Ok(map)
}

fn main() {
    let args: Vec<String> = env::args().collect();
    if args.len() < 3 {
        eprintln!(
            "Usage:\n  nn-infer --info <model.nnbin>\n  nn-infer --model <model.nnbin>\n  nn-infer --init-v2 <out.nnbin> [--model-id <id>] [--seed <u32>]\n  nn-infer --http <host:port> [<models-dir|model.nnbin>] [--model-path <model.nnbin>] [--db <sqlite_path>] [--init-if-missing]"
        );
        process::exit(1);
    }
    let mode = &args[1];

    if mode == "--init-v2" {
        let out_path = Path::new(&args[2]);
        let mut model_id = out_path
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("automa-rpa-v2")
            .to_string();
        let mut seed = 20261226u32;
        let mut i = 3usize;
        while i < args.len() {
            match args[i].as_str() {
                "--model-id" if i + 1 < args.len() => {
                    model_id = args[i + 1].clone();
                    i += 2;
                }
                "--seed" if i + 1 < args.len() => {
                    seed = args[i + 1].parse::<u32>().unwrap_or(seed);
                    i += 2;
                }
                other => {
                    eprintln!("unknown option: {other}");
                    process::exit(1);
                }
            }
        }
        let m = match create_xavier_model_v2(seed, &model_id, "v2.0", COND_DIM_DEFAULT, 0)
            .and_then(|x| save_nnbin_atomic(out_path, &x))
        {
            Ok(m) => m,
            Err(e) => {
                eprintln!("{e}");
                process::exit(2);
            }
        };
        println!(
            "{{\"ok\":true,\"path\":{},\"modelId\":{},\"formatVersion\":{},\"digest\":{}}}",
            escape_json_str(&out_path.display().to_string()),
            escape_json_str(&m.model_id),
            m.format_version,
            escape_json_str(&m.digest),
        );
        return;
    }

    if mode == "--http" {
        if args.len() < 4 {
            eprintln!("Usage: nn-infer --http <host:port> [<models-dir|model.nnbin>] [--model-path <model.nnbin>] [--db <sqlite_path>] [--init-if-missing]");
            process::exit(1);
        }
        let bind_addr = &args[2];
        let mut target: Option<String> = None;
        let mut db_path: Option<PathBuf> = None;
        let mut init_if_missing = false;
        let mut i = 3usize;
        while i < args.len() {
            match args[i].as_str() {
                "--model-path" if i + 1 < args.len() => {
                    target = Some(args[i + 1].clone());
                    i += 2;
                }
                "--db" if i + 1 < args.len() => {
                    db_path = Some(PathBuf::from(&args[i + 1]));
                    i += 2;
                }
                "--init-if-missing" => {
                    init_if_missing = true;
                    i += 1;
                }
                other if !other.starts_with("--") && target.is_none() => {
                    target = Some(other.to_string());
                    i += 1;
                }
                other => {
                    eprintln!("unknown or incomplete option: {other}");
                    process::exit(1);
                }
            }
        }
        let target = match target {
            Some(t) => t,
            None => {
                eprintln!("missing <models-dir|model.nnbin> or --model-path");
                process::exit(1);
            }
        };
        let registry = match load_models_into_registry(&target, init_if_missing) {
            Ok(r) => r,
            Err(err) => {
                eprintln!("{err}");
                process::exit(2);
            }
        };
        let db = match db_path {
            Some(ref p) => match BrowserDb::open(p) {
                Ok(d) => Some(Mutex::new(SendDb(d))),
                Err(err) => {
                    eprintln!("{err}");
                    process::exit(2);
                }
            },
            None => None,
        };
        let state = Arc::new(ServerState {
            registry: RwLock::new(registry),
            db,
            train_lock: Mutex::new(()),
        });
        let listener = match TcpListener::bind(bind_addr) {
            Ok(l) => l,
            Err(err) => {
                eprintln!("failed to bind {bind_addr}: {err}");
                process::exit(2);
            }
        };
        let local_addr = listener.local_addr().expect("local_addr");
        println!("LISTENING http://{}", local_addr);
        let _ = io::stdout().flush();

        for stream in listener.incoming() {
            match stream {
                Ok(s) => {
                    let st = Arc::clone(&state);
                    thread::spawn(move || handle_http_connection(s, st));
                }
                Err(_) => break,
            }
        }
        return;
    }

    let model_path = Path::new(&args[2]);
    let model = match load_model(model_path) {
        Ok(m) => m,
        Err(err) => {
            eprintln!("{err}");
            process::exit(2);
        }
    };

    if mode == "--info" {
        println!(
            "{{\"formatVersion\":{},\"latestFormatVersion\":{},\"inputDim\":{},\"hiddenDim\":{},\"outputDim\":{},\"condDim\":{},\"metadata\":{}}}",
            model.weights.format_version,
            FORMAT_VERSION,
            INPUT_DIM,
            HIDDEN_DIM,
            OUTPUT_DIM,
            model.weights.cond_dim,
            model.metadata_json
        );
        return;
    }

    if mode == "--model" || mode == "--serve" {
        let stdin = io::stdin();
        let stdout = io::stdout();
        let mut out = BufWriter::new(stdout.lock());
        for line_res in stdin.lock().lines() {
            let line = match line_res {
                Ok(l) => l,
                Err(_) => break,
            };
            if line.trim().is_empty() {
                continue;
            }
            match infer_json(&model, &line) {
                Ok(res) => {
                    let _ = writeln!(out, "{res}");
                    let _ = out.flush();
                }
                Err(()) => {
                    let _ = writeln!(out, "{{\"error\":\"invalid_input_json\"}}");
                    let _ = out.flush();
                    if mode == "--model" {
                        process::exit(3);
                    }
                }
            }
            if mode == "--model" {
                break;
            }
        }
        return;
    }

    eprintln!("Unknown mode: {mode}");
    process::exit(1);
}
