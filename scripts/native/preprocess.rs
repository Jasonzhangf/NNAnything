use std::collections::HashSet;
use crate::json::{escape_json_str, JsonVal};

// ---------------------------------------------------------------------------
// CLI Encoder: nnanything.cli.command-policy.encoder.v1
// ---------------------------------------------------------------------------

const CLI_STAGE0_HEADS: [&str; 10] = [
    "unsupported",
    "DEFER",
    "NOOP",
    "pwd",
    "cd",
    "ls",
    "path.resolve",
    "path.relative",
    "path.parts",
    "entry.inspect",
];

fn stage0_head_index(head: &str) -> Option<usize> {
    CLI_STAGE0_HEADS.iter().position(|&h| h == head)
}

fn native_search_tool_code(tool: &str) -> Option<usize> {
    match tool {
        "none" => Some(0),
        "find" => Some(1),
        "rg" => Some(2),
        "grep" => Some(3),
        _ => None,
    }
}

fn nullable_str_field<'a>(obj: &'a JsonVal, key: &str) -> Result<Option<&'a str>, &'static str> {
    match obj.field(key) {
        Some(JsonVal::Null) => Ok(None),
        Some(JsonVal::Str(s)) => Ok(Some(s.as_str())),
        _ => Err("invalid_nullable_string_field"),
    }
}

fn nullable_bool_field(obj: &JsonVal, key: &str) -> Result<Option<bool>, &'static str> {
    match obj.field(key) {
        Some(JsonVal::Null) => Ok(None),
        Some(JsonVal::Bool(b)) => Ok(Some(*b)),
        _ => Err("invalid_nullable_bool_field"),
    }
}

fn validate_cli_gate_and_candidate(gate: &JsonVal, cand: &JsonVal) -> Result<(), &'static str> {
    if gate.field_str("requestSchema") != Some("nnanything.unified-step.v1")
        || gate.field_bool("candidateGroupEnumerationComplete") != Some(true)
    {
        return Err("cli_gate_rejected");
    }
    match gate.field_f64("unassessedScopeCount") {
        Some(n) if n.is_finite() && n == 0.0 => {}
        _ => return Err("cli_gate_rejected"),
    }
    let allowed_scope = gate
        .field_str("allowedSandboxScopeRef")
        .filter(|s| !s.is_empty())
        .ok_or("missing_allowed_scope")?;
    let cref = cand
        .field_str("candidateRef")
        .filter(|s| !s.is_empty())
        .ok_or("invalid_candidate_ref")?;
    let _ = cref;
    if cand.field_str("candidateKind") != Some("action")
        || cand.field_str("optionSemantics") != Some("select")
    {
        return Err("invalid_candidate_contract");
    }
    let cand_scope = cand
        .field_str("scopeRef")
        .filter(|s| !s.is_empty())
        .ok_or("missing_candidate_scope")?;
    if cand_scope != allowed_scope {
        return Err("cli_scope_mismatch");
    }
    Ok(())
}

fn encode_cli_command_candidate(
    gate: &JsonVal,
    goal_state: &JsonVal,
    cand: &JsonVal,
    scorable_count: usize,
) -> Result<[f64; 64], &'static str> {
    validate_cli_gate_and_candidate(gate, cand)?;

    let gs_complete = goal_state
        .field_bool("goalStateObservationComplete")
        .ok_or("missing_goal_state_complete")?;
    let req_head = nullable_str_field(goal_state, "requestedHead")?;
    let native_tool = nullable_str_field(goal_state, "nativeSearchTool")?;
    let follow_up = nullable_bool_field(goal_state, "followUpRead")?;
    if gs_complete && (req_head.is_none() || native_tool.is_none() || follow_up.is_none()) {
        return Err("incomplete_goal_state_observation");
    }

    let head = cand.field_str("head").ok_or("missing_candidate_head")?;
    let param_complete = cand
        .field_bool("parameterSlotsComplete")
        .ok_or("missing_parameter_slots_complete")?;
    let prior_attempted = cand
        .field_bool("priorAttempted")
        .ok_or("missing_prior_attempted")?;
    let prior_failure = cand
        .field_bool("priorFailure")
        .ok_or("missing_prior_failure")?;

    let mut x = [0.0f64; 64];
    x[0] = 1.0;
    x[1] = 1.0;
    x[2] = 1.0;
    x[3] = 1.0;

    match req_head {
        None => {
            x[8] = 0.0;
            for i in 0..10 {
                x[22 + i] = 1.0;
            }
        }
        Some(h) => {
            let idx = stage0_head_index(h).ok_or("unknown_requested_head")?;
            x[8] = 1.0;
            x[12 + idx] = 1.0;
        }
    }

    match native_tool {
        None => {
            x[9] = 0.0;
            x[35] = 1.0;
            x[36] = 1.0;
            x[37] = 1.0;
        }
        Some(t) => {
            let code = native_search_tool_code(t).ok_or("unknown_native_search_tool")?;
            x[9] = 1.0;
            if code > 0 {
                x[32 + (code - 1)] = 1.0;
            }
        }
    }

    x[10] = if follow_up.is_some() { 1.0 } else { 0.0 };
    x[11] = if gs_complete { 1.0 } else { 0.0 };
    match follow_up {
        None => x[39] = 1.0,
        Some(v) => x[38] = if v { 1.0 } else { 0.0 },
    }

    let is_control = matches!(head, "unsupported" | "DEFER" | "NOOP");
    x[if is_control { 41 } else { 40 }] = 1.0;
    if let Some(idx) = stage0_head_index(head) {
        x[42 + idx] = 1.0;
    } else if let Some(code) = native_search_tool_code(head) {
        if code == 0 {
            return Err("invalid_candidate_head");
        }
        x[55] = code as f64;
    } else {
        return Err("invalid_candidate_head");
    }

    x[52] = if param_complete { 1.0 } else { 0.0 };
    x[53] = if prior_attempted { 1.0 } else { 0.0 };
    x[54] = if prior_failure { 1.0 } else { 0.0 };
    x[56] = 1.0;
    x[57] = 1.0;
    x[58] = 1.0;
    x[59] = if scorable_count > 1 { 1.0 } else { 0.0 };
    x[60] = if scorable_count == 1 { 1.0 } else { 0.0 };
    Ok(x)
}

fn raw_property_slot(group: &str) -> Option<usize> {
    match group {
        "sessionCwd" => Some(12),
        "directoryEntries" => Some(13),
        "pathAbsolute" => Some(14),
        "pathRelative" => Some(15),
        "pathParts" => Some(16),
        "entryInspect" => Some(17),
        "unregistered" => Some(18),
        _ => None,
    }
}

fn raw_predicate_slot(kind: &str) -> Option<usize> {
    match kind {
        "observe" => Some(19),
        "equals" => Some(20),
        "unregistered" => Some(21),
        _ => None,
    }
}

fn encode_cli_raw_command_candidate(
    gate: &JsonVal,
    goal_state: &JsonVal,
    cand: &JsonVal,
    scorable_count: usize,
) -> Result<[f64; 64], &'static str> {
    validate_cli_gate_and_candidate(gate, cand)?;

    let gs_complete = goal_state
        .field_bool("goalStateObservationComplete")
        .ok_or("missing_goal_state_complete")?;
    let prop_group = nullable_str_field(goal_state, "propertyGroup")?;
    let pred_kind = nullable_str_field(goal_state, "predicateKind")?;
    let has_fresh = nullable_bool_field(goal_state, "hasFreshEvidence")?;
    let cond_holds = nullable_bool_field(goal_state, "requiredConditionHolds")?;
    let unresolved = nullable_bool_field(goal_state, "hasUnresolvedBinding")?;
    let has_dest = nullable_bool_field(goal_state, "hasDestinationRef")?;
    let native_tool = nullable_str_field(goal_state, "nativeSearchTool")?;
    let follow_up = nullable_bool_field(goal_state, "followUpRead")?;
    if gs_complete
        && (prop_group.is_none()
            || pred_kind.is_none()
            || has_fresh.is_none()
            || cond_holds.is_none()
            || unresolved.is_none()
            || has_dest.is_none()
            || native_tool.is_none()
            || follow_up.is_none())
    {
        return Err("incomplete_raw_goal_state");
    }

    let head = cand.field_str("head").ok_or("missing_candidate_head")?;
    let param_complete = cand
        .field_bool("parameterSlotsComplete")
        .ok_or("missing_parameter_slots_complete")?;
    let prior_attempted = cand
        .field_bool("priorAttempted")
        .ok_or("missing_prior_attempted")?;
    let prior_failure = cand
        .field_bool("priorFailure")
        .ok_or("missing_prior_failure")?;

    let mut x = [0.0f64; 64];
    x[0] = 1.0;
    x[1] = 1.0;
    x[2] = 1.0;
    x[3] = 1.0;
    x[8] = if prop_group.is_some() && pred_kind.is_some() { 1.0 } else { 0.0 };

    match prop_group {
        None => x[26] = 1.0,
        Some(g) => x[raw_property_slot(g).ok_or("unknown_property_group")?] = 1.0,
    }
    match pred_kind {
        None => x[27] = 1.0,
        Some(k) => x[raw_predicate_slot(k).ok_or("unknown_predicate_kind")?] = 1.0,
    }
    for (val, v_slot, m_slot) in [
        (has_fresh, 22usize, 28usize),
        (cond_holds, 23, 29),
        (unresolved, 24, 30),
        (has_dest, 25, 31),
    ] {
        match val {
            None => x[m_slot] = 1.0,
            Some(b) => x[v_slot] = if b { 1.0 } else { 0.0 },
        }
    }

    match native_tool {
        None => {
            x[9] = 0.0;
            x[35] = 1.0;
            x[36] = 1.0;
            x[37] = 1.0;
        }
        Some(t) => {
            let code = native_search_tool_code(t).ok_or("unknown_native_search_tool")?;
            x[9] = 1.0;
            if code > 0 {
                x[32 + (code - 1)] = 1.0;
            }
        }
    }
    x[10] = if follow_up.is_some() { 1.0 } else { 0.0 };
    x[11] = if gs_complete { 1.0 } else { 0.0 };
    match follow_up {
        None => x[39] = 1.0,
        Some(v) => x[38] = if v { 1.0 } else { 0.0 },
    }

    let is_control = matches!(head, "unsupported" | "DEFER" | "NOOP");
    x[if is_control { 41 } else { 40 }] = 1.0;
    if let Some(idx) = stage0_head_index(head) {
        x[42 + idx] = 1.0;
    } else if let Some(code) = native_search_tool_code(head) {
        if code == 0 {
            return Err("invalid_candidate_head");
        }
        x[55] = code as f64;
    } else {
        return Err("invalid_candidate_head");
    }

    x[52] = if param_complete { 1.0 } else { 0.0 };
    x[53] = if prior_attempted { 1.0 } else { 0.0 };
    x[54] = if prior_failure { 1.0 } else { 0.0 };
    x[56] = 1.0;
    x[57] = 1.0;
    x[58] = 1.0;
    x[59] = if scorable_count > 1 { 1.0 } else { 0.0 };
    x[60] = if scorable_count == 1 { 1.0 } else { 0.0 };
    Ok(x)
}

pub fn adaptive_decide<F: Fn(&[f64; 64]) -> f64>(
    encoder_version: &str,
    body: &JsonVal,
    forward: &F,
) -> Result<String, &'static str> {
    match encoder_version {
        "nnanything.cli.command-policy.encoder.v1" | "nnanything.cli.command-policy.raw.encoder.v1" => {
            let is_raw = encoder_version == "nnanything.cli.command-policy.raw.encoder.v1";
            let gate = body.field("gate").ok_or("missing_gate")?;
            let goal_state = body.field("goalState").ok_or("missing_goal_state")?;
            let cands = body
                .field("candidates")
                .and_then(|v| v.as_arr())
                .ok_or("missing_candidates")?;
            if cands.is_empty() {
                return Err("empty_candidates");
            }
            let scorable_count = cands.len();
            let mut seen_refs = HashSet::with_capacity(scorable_count);
            let mut scored: Vec<(String, String, f64)> = Vec::with_capacity(scorable_count);
            for cand in cands {
                let vec = if is_raw {
                    encode_cli_raw_command_candidate(gate, goal_state, cand, scorable_count)?
                } else {
                    encode_cli_command_candidate(gate, goal_state, cand, scorable_count)?
                };
                let cref = cand
                    .field_str("candidateRef")
                    .filter(|s| !s.is_empty())
                    .ok_or("invalid_candidate_ref")?;
                if !seen_refs.insert(cref) {
                    return Err("duplicate_candidate_ref");
                }
                let score = forward(&vec);
                let head = cand.field_str("head").unwrap_or("").to_string();
                scored.push((cref.to_string(), head, score));
            }
            let mut best_idx = 0usize;
            for (i, item) in scored.iter().enumerate() {
                if item.2 > scored[best_idx].2 {
                    best_idx = i;
                }
            }
            let json_items: Vec<String> = scored
                .iter()
                .map(|(cref, head, sc)| {
                    format!(
                        "{{\"candidateRef\":{},\"head\":{},\"score\":{:.17}}}",
                        escape_json_str(cref),
                        escape_json_str(head),
                        sc
                    )
                })
                .collect();
            Ok(format!(
                "{{\"chosen\":{{\"candidateRef\":{},\"head\":{},\"score\":{:.17}}},\"candidates\":[{}]}}",
                escape_json_str(&scored[best_idx].0),
                escape_json_str(&scored[best_idx].1),
                scored[best_idx].2,
                json_items.join(",")
            ))
        }
        _ => Err("unsupported_encoder_version"),
    }
}
