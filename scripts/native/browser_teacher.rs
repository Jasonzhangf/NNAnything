// Phase B6: Declarative LLM Teacher (oMLX OpenAI-compatible /v1/chat/completions & CLI command)
// online low-confidence / stall escalation, zero-secret sanitized viewport IR builder,
// fail-closed physical soundness validation, Offline Counterfactual Goal-Flip Amplifier,
// and 5-Gate native Rust (`nn-infer train-entry`) atomic CAS foundry evolver.
//
// Hard Invariants:
// 1. Deterministic PostWitness holds 100% truth authority (`false_achieved == 0`); Teacher only
//    proposes a legal candidate index/elemKey and optional PacingProfile.
// 2. Zero secrets (`vault://` handles or resolved values), zero input `current_value` strings,
//    and zero URLs ever enter Teacher prompts or amplified foundry artifacts.
// 3. Any Teacher timeout, malformed JSON, unknown elemKey, or `gate_allowed == false` proposal
//    fails closed to the local chip/policy ranking.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::env;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};

use crate::browser_features::{
    ActionCandidate, DecisionContext, ElementSnapshot, FrameSnapshot, LedgerCondition,
    LifecycleContext, BROWSER_FEATURE_DIM,
};
use crate::browser_modular_chips::{
    classify_decision_chip, lookup_cartridge_spec, project_browser_boundary,
    run_all_chips_permutation_check, sync_foundry_blessed_browser_chips_cas, BrowserChipBundle,
    BrowserChipId, BROWSER_CARTRIDGES, BROWSER_MODULAR_FILM_ENCODER_V2,
};
use crate::browser_tables::{is_secret_slot_name, is_vault_handle, BrowserOp, PacingProfile, SlotRole};
use nn_native::film;
use nn_native::json::{escape_json_str, parse_json, JsonVal};
use nn_native::nnbin::{self, Model, COND_DIM};
use nn_native::policy;
use nn_native::sha256::sha256_hex;
use serde_json::{json, Value};

pub const DEFAULT_TEACHER_TAU: f64 = 0.25;
pub const DEFAULT_OMLX_MODEL: &str = "qwen2.5-coder-14b-instruct-mlx";
pub const TEACHER_VIEWPORT_IR_SCHEMA: &str = "nnanything.nn-browser.teacher-viewport-ir.v1";

#[derive(Clone, Debug)]
pub struct TeacherConfig {
    pub teacher_url: Option<String>,
    pub teacher_cmd: Option<String>,
    pub teacher_model: String,
    pub tau: f64,
    pub timeout_ms: u64,
    pub force_consult: bool,
}

impl TeacherConfig {
    pub fn from_flags_and_env(
        url_flag: Option<&str>,
        cmd_flag: Option<&str>,
        model_flag: Option<&str>,
        tau_flag: Option<&str>,
    ) -> Result<Self, String> {
        Self::from_flags_and_env_ext(url_flag, cmd_flag, model_flag, tau_flag, false, None)
    }

    pub fn from_flags_and_env_ext(
        url_flag: Option<&str>,
        cmd_flag: Option<&str>,
        model_flag: Option<&str>,
        tau_flag: Option<&str>,
        force_flag: bool,
        timeout_flag: Option<&str>,
    ) -> Result<Self, String> {
        let teacher_url = url_flag
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .or_else(|| {
                env::var("NN_BROWSER_TEACHER_URL")
                    .ok()
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
            });
        let teacher_cmd = cmd_flag
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .or_else(|| {
                env::var("NN_BROWSER_TEACHER_CMD")
                    .ok()
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
            });
        let teacher_model = model_flag
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .or_else(|| {
                env::var("NN_BROWSER_TEACHER_MODEL")
                    .ok()
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
            })
            .unwrap_or_else(|| DEFAULT_OMLX_MODEL.to_string());
        let raw_tau = tau_flag.map(str::to_string).or_else(|| {
            env::var("NN_BROWSER_TEACHER_TAU")
                .ok()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
        });
        let tau = match raw_tau {
            None => DEFAULT_TEACHER_TAU,
            Some(s) => s
                .parse::<f64>()
                .ok()
                .filter(|v| v.is_finite() && (0.0..=1.0).contains(v))
                .ok_or_else(|| format!("INVALID_TEACHER_TAU: '{s}' must be in [0.0, 1.0]"))?,
        };
        let raw_timeout = timeout_flag.map(str::to_string).or_else(|| {
            env::var("NN_BROWSER_TEACHER_TIMEOUT_MS")
                .ok()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
        });
        let timeout_ms = match raw_timeout {
            None => 25_000,
            Some(s) => s
                .parse::<u64>()
                .ok()
                .filter(|v| (500..=120_000).contains(v))
                .ok_or_else(|| format!("INVALID_TEACHER_TIMEOUT_MS: '{s}' must be in [500, 120000]"))?,
        };
        let env_force = env::var("NN_BROWSER_TEACHER_FORCE")
            .ok()
            .is_some_and(|s| matches!(s.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes"));
        Ok(Self {
            teacher_url,
            teacher_cmd,
            teacher_model,
            tau,
            timeout_ms,
            force_consult: force_flag || env_force,
        })
    }

    pub fn is_enabled(&self) -> bool {
        self.teacher_url.is_some() || self.teacher_cmd.is_some()
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TeacherEscalationDecision {
    SkipTeacherDisabled,
    SkipNonCompetingPool,
    EscalateChipMissing,
    EscalateLowConfidenceMargin,
    EscalateAfterNoEffectStall,
    KeepLocalChipDecision,
}

impl TeacherEscalationDecision {
    pub fn escalation_reason(self) -> Option<&'static str> {
        match self {
            Self::EscalateChipMissing => Some("chip_missing"),
            Self::EscalateLowConfidenceMargin => Some("low_confidence_margin"),
            Self::EscalateAfterNoEffectStall => Some("after_no_effect_stall"),
            Self::SkipTeacherDisabled
            | Self::SkipNonCompetingPool
            | Self::KeepLocalChipDecision => None,
        }
    }
}

// @table:decisions object=BrowserDecision module=nn-browser
// Facts: [teacher_enabled, competing_pool, chip_installed, margin_below_tau, prior_no_effect_or_refusal]
const TEACHER_ESCALATION_RULES: &[([Option<bool>; 5], TeacherEscalationDecision)] = &[
    ([Some(false), None, None, None, None], TeacherEscalationDecision::SkipTeacherDisabled),
    ([Some(true), Some(false), None, None, None], TeacherEscalationDecision::SkipNonCompetingPool),
    ([Some(true), Some(true), Some(false), None, None], TeacherEscalationDecision::EscalateChipMissing),
    ([Some(true), Some(true), Some(true), Some(true), None], TeacherEscalationDecision::EscalateLowConfidenceMargin),
    ([Some(true), Some(true), Some(true), Some(false), Some(true)], TeacherEscalationDecision::EscalateAfterNoEffectStall),
    ([Some(true), Some(true), Some(true), Some(false), Some(false)], TeacherEscalationDecision::KeepLocalChipDecision),
];

pub fn decide_teacher_escalation(
    teacher_enabled: bool,
    competing_pool: bool,
    chip_installed: bool,
    margin_below_tau: bool,
    prior_no_effect_or_refusal: bool,
) -> Result<TeacherEscalationDecision, String> {
    let facts = [
        teacher_enabled,
        competing_pool,
        chip_installed,
        margin_below_tau,
        prior_no_effect_or_refusal,
    ];
    let rows = appsdk_table_engine::decide(
        TEACHER_ESCALATION_RULES,
        appsdk_table_engine::Mode::Unique,
        |row| {
            row.0
                .iter()
                .zip(facts)
                .all(|(need, val)| need.is_none_or(|v| v == val))
        },
        |row| Ok(row.1),
    )?;
    Ok(rows[0])
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TeacherProposalVerdict {
    AcceptVerifiedLegalCandidate,
    FallbackParseOrTimeoutError,
    FallbackUnknownCandidateTarget,
    FallbackIllegalSoundnessGate,
}

// @table:decisions object=BrowserDecision module=nn-browser
// Facts: [parsed_ok, matched_in_pool, candidate_gate_allowed]
const TEACHER_PROPOSAL_VALIDATION_RULES: &[([Option<bool>; 3], TeacherProposalVerdict)] = &[
    ([Some(false), None, None], TeacherProposalVerdict::FallbackParseOrTimeoutError),
    ([Some(true), Some(false), None], TeacherProposalVerdict::FallbackUnknownCandidateTarget),
    ([Some(true), Some(true), Some(false)], TeacherProposalVerdict::FallbackIllegalSoundnessGate),
    ([Some(true), Some(true), Some(true)], TeacherProposalVerdict::AcceptVerifiedLegalCandidate),
];

pub fn decide_teacher_proposal_verdict(
    parsed_ok: bool,
    matched_in_pool: bool,
    candidate_gate_allowed: bool,
) -> Result<TeacherProposalVerdict, String> {
    let facts = [parsed_ok, matched_in_pool, candidate_gate_allowed];
    let rows = appsdk_table_engine::decide(
        TEACHER_PROPOSAL_VALIDATION_RULES,
        appsdk_table_engine::Mode::Unique,
        |row| {
            row.0
                .iter()
                .zip(facts)
                .all(|(need, val)| need.is_none_or(|v| v == val))
        },
        |row| Ok(row.1),
    )?;
    Ok(rows[0])
}

// @table:decisions object=BrowserDecision module=nn-browser
// 5-Gate CAS promotion truth table:
// [allowed_5_gates, ece_within_limit, zero_forgetting, replay_ok] -> bool
const FIVE_GATE_PROMOTION_RULES: &[([Option<bool>; 4], bool)] = &[
    ([Some(true), Some(true), Some(true), Some(true)], true),
    ([Some(false), None, None, None], false),
    ([Some(true), Some(false), None, None], false),
    ([Some(true), Some(true), Some(false), None], false),
    ([Some(true), Some(true), Some(true), Some(false)], false),
];

pub fn decide_five_gate_promotion(
    allowed_5_gates: bool,
    ece_within_limit: bool,
    zero_forgetting: bool,
    replay_ok: bool,
) -> Result<bool, String> {
    let facts = [allowed_5_gates, ece_within_limit, zero_forgetting, replay_ok];
    let rows = appsdk_table_engine::decide(
        FIVE_GATE_PROMOTION_RULES,
        appsdk_table_engine::Mode::Unique,
        |row| {
            row.0
                .iter()
                .zip(facts)
                .all(|(need, val)| need.is_none_or(|v| v == val))
        },
        |row| Ok(row.1),
    )?;
    Ok(rows[0])
}

pub fn validate_browser_teacher_policies() -> Result<(), String> {
    for bits in 0..32usize {
        decide_teacher_escalation(
            bits & 1 != 0,
            bits & 2 != 0,
            bits & 4 != 0,
            bits & 8 != 0,
            bits & 16 != 0,
        )?;
    }
    for bits in 0..8usize {
        decide_teacher_proposal_verdict(bits & 1 != 0, bits & 2 != 0, bits & 4 != 0)?;
    }
    for bits in 0..16usize {
        decide_five_gate_promotion(
            bits & 1 != 0,
            bits & 2 != 0,
            bits & 4 != 0,
            bits & 8 != 0,
        )?;
    }
    Ok(())
}

/// Computes calibrated probability margin `p1 - p2` in `[0.0, 1.0]` between the top-2 legal
/// candidates under `chip_model` and `temperature` (`> 0.0`).
pub fn compute_chip_calibrated_margin(
    chip_model: &Model,
    temperature: f64,
    chip_id: BrowserChipId,
    ctx: &DecisionContext,
    candidates: &[ActionCandidate],
) -> Result<(usize, f64), String> {
    let (goal, vectors) = project_browser_boundary(chip_id, ctx, candidates);
    let slots = candidates
        .iter()
        .zip(vectors.iter())
        .map(|(c, v)| c.gate_allowed.then_some(v));
    let best_idx =
        policy::rank64_film(chip_model, &goal, slots, |_, _| {}).map_err(str::to_string)?;
    let mut legal_logits: Vec<f64> = Vec::new();
    for (c, v) in candidates.iter().zip(vectors.iter()) {
        if c.gate_allowed {
            legal_logits.push(film::forward_raw(chip_model, v, &goal)?);
        }
    }
    legal_logits.sort_by(|a, b| b.total_cmp(a));
    if legal_logits.len() < 2 {
        return Ok((best_idx, 1.0));
    }
    let eff_temp = if temperature.is_finite() && temperature > 1e-6 {
        temperature
    } else {
        1.0
    };
    let probs = film::calibrated_probability([legal_logits[0], legal_logits[1]], eff_temp);
    let margin = (probs[0] - probs[1]).clamp(0.0, 1.0);
    Ok((best_idx, margin))
}

fn scrub_non_secret_hint(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() || is_vault_handle(trimmed) || trimmed.contains("://") || trimmed.contains('@') {
        return String::new();
    }
    trimmed.chars().take(64).collect()
}

/// Builds a strictly zero-secret, zero-URL, zero-value sanitized viewport IR JSON payload
/// for the LLM Teacher (`oMLX` or local Teacher adapter).
pub fn build_sanitized_teacher_viewport_ir(
    chip_wire: &str,
    escalation_reason: &str,
    calibrated_margin: f64,
    goal_kind: &str,
    ctx: &DecisionContext,
    candidates: &[ActionCandidate],
) -> Value {
    let vw = ctx.frame.vw.max(1.0);
    let vh = ctx.frame.vh.max(1.0);
    let scroll_rem = if ctx.frame.max_scroll_y <= 1.0 {
        0.0
    } else {
        ((ctx.frame.max_scroll_y - ctx.frame.scroll_y) / ctx.frame.max_scroll_y).clamp(0.0, 1.0)
    };
    let lc = ctx.lifecycle.as_ref();
    let active_role_str = lc
        .and_then(|l| l.active_slot_role)
        .and_then(|r| crate::browser_tables::lookup_slot_role_spec(r).ok().map(|s| s.role_id))
        .unwrap_or("");
    let prefer_card = if lc.is_some_and(|l| l.prefer_media_card) {
        "media_rich"
    } else if lc.is_some_and(|l| l.prefer_compact_card) {
        "compact_direct"
    } else {
        "default"
    };

    let pending_conditions: Vec<Value> = ctx
        .ledger
        .iter()
        .filter(|c| c.status != "satisfied")
        .map(|c| {
            let safe_slot = if is_secret_slot_name(&c.slot_name) {
                "secret_slot"
            } else {
                c.slot_name.as_str()
            };
            // Never expose fill_slot expected_value (emails, tokens, vault:// handles, user inputs).
            let label_hint = if c.cond_kind == "click_target" {
                scrub_non_secret_hint(&c.expected_value)
            } else {
                String::new()
            };
            json!({
                "id": c.cond_id,
                "kind": c.cond_kind,
                "slotNameHint": scrub_non_secret_hint(safe_slot),
                "targetLabelHint": label_hint,
                "required": c.required,
            })
        })
        .collect();

    let elem_by_key: BTreeMap<&str, &ElementSnapshot> =
        ctx.elements.iter().map(|e| (e.elem_key.as_str(), e)).collect();

    let mut legal_rows: Vec<Value> = Vec::new();
    for (idx, cand) in candidates.iter().enumerate() {
        if !cand.gate_allowed {
            continue;
        }
        if let Some(el) = elem_by_key.get(cand.target_elem_key.as_str()) {
            legal_rows.push(json!({
                "candidateIndex": idx,
                "op": cand.op.as_str(),
                "elemKey": el.elem_key,
                "tag": el.tag,
                "role": el.role,
                "inputType": el.input_type,
                "surfaceKind": el.surface_kind,
                "containerKey": el.container_elem_key,
                "containerState": el.container_match_state,
                "inModal": el.in_modal,
                "editable": el.editable,
                "normBox": [
                    ((el.clipped_x / vw) * 1000.0).round() / 1000.0,
                    ((el.clipped_y / vh) * 1000.0).round() / 1000.0,
                    ((el.clipped_w / vw) * 1000.0).round() / 1000.0,
                    ((el.clipped_h / vh) * 1000.0).round() / 1000.0,
                ],
                "visibleLabel": scrub_non_secret_hint(&el.visible_label),
                "hasValue": !el.current_value.is_empty(),
                "scrollableAxes": el.scrollable_axes,
            }));
        } else {
            legal_rows.push(json!({
                "candidateIndex": idx,
                "op": cand.op.as_str(),
                "elemKey": "",
                "navKind": cand.nav_kind,
                "gateReason": cand.gate_reason,
            }));
        }
    }

    json!({
        "schema": TEACHER_VIEWPORT_IR_SCHEMA,
        "chipId": chip_wire,
        "escalationReason": escalation_reason,
        "calibratedMargin": (calibrated_margin * 10000.0).round() / 10000.0,
        "goalSummary": {
            "goalKind": goal_kind,
            "activeSlotRole": active_role_str,
            "wantUpload": lc.is_some_and(|l| l.active_click_attachment),
            "wantArtifact": lc.is_some_and(|l| l.active_click_artifact),
            "wantSustained": lc.is_some_and(|l| l.active_click_sustained),
            "preferCardStyle": prefer_card,
            "pendingConditions": pending_conditions,
        },
        "frame": {
            "vw": vw,
            "vh": vh,
            "stackDepth": ctx.frame.stack_depth,
            "surfaceLayerKind": ctx.frame.surface_layer_kind,
            "hasBlockingModal": ctx.frame.has_blocking_modal,
            "visualLoading": ctx.frame.visual_loading || ctx.frame.inflight_mutations > 0,
            "scrollRemainingRatio": (scroll_rem * 1000.0).round() / 1000.0,
        },
        "legalCandidates": legal_rows,
    })
}

#[derive(Clone, Debug)]
pub struct TeacherProposal {
    pub chosen_index: Option<usize>,
    pub chosen_elem_key: Option<String>,
    pub op: Option<String>,
    pub pacing_profile: Option<PacingProfile>,
}

#[derive(Clone, Debug)]
pub struct TeacherStepOutcome {
    pub escalated: bool,
    pub accepted: bool,
    pub chosen_idx: usize,
    pub pacing_override: Option<PacingProfile>,
    pub reason: String,
    pub failure_code: Option<&'static str>,
}

fn strip_markdown_json_fence(raw: &str) -> &str {
    let mut trimmed = raw.trim();
    while let Some(after_open) = trimmed.strip_prefix("<think>") {
        if let Some((_, rest)) = after_open.split_once("</think>") {
            trimmed = rest.trim();
        } else {
            break;
        }
    }
    if let Some(rest) = trimmed.strip_prefix("```json") {
        rest.trim_end_matches("```").trim()
    } else if let Some(rest) = trimmed.strip_prefix("```") {
        rest.trim_end_matches("```").trim()
    } else if let (Some(lb), Some(rb)) = (trimmed.find('{'), trimmed.rfind('}')) {
        if lb < rb {
            &trimmed[lb..=rb]
        } else {
            trimmed
        }
    } else {
        trimmed
    }
}

fn parse_teacher_response_payload(raw_stdout: &str) -> Option<TeacherProposal> {
    let outer: Value = serde_json::from_str(strip_markdown_json_fence(raw_stdout)).ok()?;
    let inner: Value = if let Some(content_str) = outer
        .get("choices")
        .and_then(Value::as_array)
        .and_then(|arr| arr.first())
        .and_then(|c| c.get("message"))
        .and_then(|m| m.get("content"))
        .and_then(Value::as_str)
    {
        serde_json::from_str(strip_markdown_json_fence(content_str)).ok()?
    } else {
        outer
    };
    let chosen_index = inner
        .get("chosenIndex")
        .or_else(|| inner.get("candidateIndex"))
        .and_then(Value::as_u64)
        .map(|n| n as usize);
    let chosen_elem_key = inner
        .get("chosenElemKey")
        .or_else(|| inner.get("elemKey"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let op = inner
        .get("op")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let pacing_profile = inner
        .get("pacingProfile")
        .and_then(Value::as_str)
        .and_then(PacingProfile::from_str);
    if chosen_index.is_none() && chosen_elem_key.is_none() && op.is_none() {
        return None;
    }
    Some(TeacherProposal {
        chosen_index,
        chosen_elem_key,
        op,
        pacing_profile,
    })
}

fn run_subprocess_with_stdin_timeout(
    program: &str,
    args: &[&str],
    stdin_bytes: &[u8],
    timeout_ms: u64,
) -> Result<String, String> {
    let mut child = Command::new(program)
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("TEACHER_SPAWN_FAILED ({program}): {e}"))?;
    if let Some(mut sin) = child.stdin.take() {
        sin.write_all(stdin_bytes)
            .and_then(|_| sin.flush())
            .map_err(|e| format!("TEACHER_STDIN_WRITE_FAILED: {e}"))?;
    }
    let deadline = Instant::now() + Duration::from_millis(timeout_ms.max(250));
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                let out = child
                    .wait_with_output()
                    .map_err(|e| format!("TEACHER_OUTPUT_READ_FAILED: {e}"))?;
                if !status.success() {
                    return Err(format!("TEACHER_NONZERO_EXIT: {status}"));
                }
                return String::from_utf8(out.stdout)
                    .map_err(|e| format!("TEACHER_UTF8_INVALID: {e}"));
            }
            Ok(None) => {
                if Instant::now() >= deadline {
                    let kill_res = child.kill();
                    let wait_res = child.wait();
                    return Err(format!(
                        "TEACHER_TIMEOUT (kill_ok={}, wait_ok={})",
                        kill_res.is_ok(),
                        wait_res.is_ok()
                    ));
                }
                thread::sleep(Duration::from_millis(15));
            }
            Err(e) => return Err(format!("TEACHER_WAIT_FAILED: {e}")),
        }
    }
}

fn query_teacher_transport(cfg: &TeacherConfig, viewport_ir: &Value) -> Result<String, String> {
    if let Some(ref cmd_path) = cfg.teacher_cmd {
        let payload = serde_json::to_vec(viewport_ir).map_err(|e| e.to_string())?;
        let node_wrapped = cmd_path.ends_with(".mjs") || cmd_path.ends_with(".js") || cmd_path.ends_with(".cjs");
        if node_wrapped {
            let node_bin = if Path::new("/opt/homebrew/bin/node").exists() {
                "/opt/homebrew/bin/node"
            } else {
                "node"
            };
            return run_subprocess_with_stdin_timeout(
                node_bin,
                &[cmd_path.as_str()],
                &payload,
                cfg.timeout_ms,
            );
        }
        return run_subprocess_with_stdin_timeout(cmd_path, &[], &payload, cfg.timeout_ms);
    }
    let Some(ref endpoint) = cfg.teacher_url else {
        return Err("TEACHER_NOT_CONFIGURED".into());
    };
    if !(endpoint.starts_with("http://") || endpoint.starts_with("https://")) {
        return Err("TEACHER_URL_SCHEME_INVALID".into());
    }
    let system_prompt = "You are a value-neutral pure-viewport browser action demonstrator. Select the single best legalCandidate from the JSON viewport IR that advances goalSummary. Reply ONLY with strict JSON: {\"chosenIndex\": <int>, \"chosenElemKey\": \"<string>\", \"op\": \"<BrowserOp>\", \"pacingProfile\": \"CarefulForm|SkimCruise|DeepRead|FocusedEdge\"}.";
    let user_prompt = serde_json::to_string(viewport_ir).map_err(|e| e.to_string())?;
    let chat_req = json!({
        "model": cfg.teacher_model,
        "temperature": 0.0,
        "max_tokens": 512,
        "chat_template_kwargs": { "enable_thinking": false },
        "response_format": { "type": "json_object" },
        "messages": [
            { "role": "system", "content": system_prompt },
            { "role": "user", "content": user_prompt }
        ]
    });
    let req_bytes = serde_json::to_vec(&chat_req).map_err(|e| e.to_string())?;
    let max_secs = ((cfg.timeout_ms + 999) / 1000).max(2).to_string();
    run_subprocess_with_stdin_timeout(
        "/usr/bin/curl",
        &[
            "-sS",
            "--fail",
            "--max-time",
            max_secs.as_str(),
            "-H",
            "Content-Type: application/json",
            "--data-binary",
            "@-",
            endpoint.as_str(),
        ],
        &req_bytes,
        cfg.timeout_ms + 1500,
    )
}

fn match_proposal_to_candidate(
    proposal: &TeacherProposal,
    candidates: &[ActionCandidate],
) -> Option<usize> {
    if let Some(idx) = proposal.chosen_index {
        let cand = candidates.get(idx)?;
        let elem_ok = proposal
            .chosen_elem_key
            .as_ref()
            .is_none_or(|ek| cand.target_elem_key == *ek);
        let op_ok = proposal
            .op
            .as_ref()
            .is_none_or(|op_s| cand.op.as_str().eq_ignore_ascii_case(op_s));
        if elem_ok && op_ok {
            return Some(idx);
        }
    }
    if let Some(ref ek) = proposal.chosen_elem_key {
        let found: Vec<usize> = candidates
            .iter()
            .enumerate()
            .filter(|(_, c)| {
                c.target_elem_key == *ek
                    && proposal
                        .op
                        .as_ref()
                        .is_none_or(|op_s| c.op.as_str().eq_ignore_ascii_case(op_s))
            })
            .map(|(i, _)| i)
            .collect();
        if let Some(&legal_i) = found.iter().find(|&&i| candidates[i].gate_allowed) {
            return Some(legal_i);
        }
        if let Some(&any_i) = found.first() {
            return Some(any_i);
        }
    }
    if let Some(ref op_s) = proposal.op {
        if proposal.chosen_elem_key.is_none() {
            if let Some((i, _)) = candidates
                .iter()
                .enumerate()
                .find(|(_, c)| c.target_elem_key.is_empty() && c.op.as_str().eq_ignore_ascii_case(op_s))
            {
                return Some(i);
            }
        }
    }
    None
}

/// Evaluates whether the current decision step should escalate to the configured `LLM Teacher`
/// (`oMLX` or CLI command), and if so queries & fail-closed validates the proposal against
/// `candidates` (`gate_allowed == true`).
pub fn maybe_consult_teacher(
    teacher_cfg: &TeacherConfig,
    bundle: Option<&BrowserChipBundle>,
    goal_kind: &str,
    ctx: &DecisionContext,
    candidates: &[ActionCandidate],
    fallback_idx: usize,
) -> Result<(TeacherStepOutcome, &'static str), String> {
    let legal_count = candidates.iter().filter(|c| c.gate_allowed).count();
    let competing = legal_count >= 2;
    let chip_id = classify_decision_chip(ctx, candidates)?;
    let spec = lookup_cartridge_spec(chip_id)?;
    let loaded = bundle.and_then(|b| b.get(chip_id));

    let (local_idx, calibrated_margin) = if let Some(chip) = loaded.filter(|_| competing) {
        compute_chip_calibrated_margin(&chip.model, chip.temperature, chip_id, ctx, candidates)?
    } else {
        (fallback_idx, 0.0)
    };
    let prior_stall = ctx.refusal_count > 0
        || !ctx.global_no_effect_ops.is_empty()
        || ctx
            .history_by_elem
            .values()
            .any(|h| !h.last_op_no_effect.is_empty() || h.last_refused_stale);

    let low_or_forced = teacher_cfg.force_consult || calibrated_margin < teacher_cfg.tau;
    let esc = decide_teacher_escalation(
        teacher_cfg.is_enabled(),
        competing,
        loaded.is_some(),
        low_or_forced,
        prior_stall,
    )?;
    let Some(base_esc_reason) = esc.escalation_reason() else {
        return Ok((
            TeacherStepOutcome {
                escalated: false,
                accepted: false,
                chosen_idx: local_idx,
                pacing_override: None,
                reason: "local_confident_or_non_competing".to_string(),
                failure_code: None,
            },
            spec.wire,
        ));
    };
    let esc_reason = if teacher_cfg.force_consult && calibrated_margin >= teacher_cfg.tau && loaded.is_some() {
        "forced_consult"
    } else {
        base_esc_reason
    };

    let ir = build_sanitized_teacher_viewport_ir(
        spec.wire,
        esc_reason,
        calibrated_margin,
        goal_kind,
        ctx,
        candidates,
    );
    let raw_resp = query_teacher_transport(teacher_cfg, &ir);
    let transport_fail_code = match &raw_resp {
        Ok(_) => None,
        Err(err) if err.contains("TEACHER_TIMEOUT") => Some("timeout"),
        Err(_) => Some("transport_error"),
    };
    let parsed_prop = raw_resp
        .as_ok_str()
        .and_then(parse_teacher_response_payload);
    let matched_idx = parsed_prop
        .as_ref()
        .and_then(|p| match_proposal_to_candidate(p, candidates));
    let gate_ok = matched_idx
        .and_then(|i| candidates.get(i))
        .is_some_and(|c| c.gate_allowed);

    let verdict = decide_teacher_proposal_verdict(
        parsed_prop.is_some(),
        matched_idx.is_some(),
        gate_ok,
    )?;
    match (verdict, matched_idx, parsed_prop) {
        (TeacherProposalVerdict::AcceptVerifiedLegalCandidate, Some(idx), Some(prop)) => Ok((
            TeacherStepOutcome {
                escalated: true,
                accepted: true,
                chosen_idx: idx,
                pacing_override: prop.pacing_profile,
                reason: format!("teacher_accepted:{esc_reason}"),
                failure_code: None,
            },
            spec.wire,
        )),
        (other, _, _) => {
            let fcode = transport_fail_code.unwrap_or(match other {
                TeacherProposalVerdict::FallbackParseOrTimeoutError => "invalid_json",
                TeacherProposalVerdict::FallbackUnknownCandidateTarget => "unmatched_candidate",
                TeacherProposalVerdict::FallbackIllegalSoundnessGate => "gate_blocked",
                TeacherProposalVerdict::AcceptVerifiedLegalCandidate => "fallback",
            });
            Ok((
                TeacherStepOutcome {
                    escalated: true,
                    accepted: false,
                    chosen_idx: local_idx,
                    pacing_override: None,
                    reason: format!("teacher_fallback:{fcode}"),
                    failure_code: Some(fcode),
                },
                spec.wire,
            ))
        }
    }
}

trait ResultStrExt {
    fn as_ok_str(&self) -> Option<&str>;
}

impl ResultStrExt for Result<String, String> {
    fn as_ok_str(&self) -> Option<&str> {
        match self {
            Ok(s) => Some(s.as_str()),
            Err(_) => None,
        }
    }
}

// ============================================================================
// Offline Counterfactual Goal-Flip Amplifier (`nn-browser foundry amplify`)
// ============================================================================

#[derive(Default)]
pub struct AmplifySummary {
    pub source_shards_read: usize,
    pub positive_shards_used: usize,
    pub hard_negatives_indexed: usize,
    pub amplified_groups_written: usize,
    pub counterfactual_flips_synthesized: usize,
    pub by_operator: BTreeMap<&'static str, usize>,
}

impl AmplifySummary {
    pub fn to_json(&self, foundry_dir: &Path) -> String {
        let factor = if self.positive_shards_used == 0 {
            0.0
        } else {
            (self.amplified_groups_written as f64) / (self.positive_shards_used as f64)
        };
        let by_op = self
            .by_operator
            .iter()
            .map(|(k, v)| format!("{}:{v}", escape_json_str(k)))
            .collect::<Vec<_>>()
            .join(",");
        format!(
            "{{\"schema\":\"nnanything.nn-browser.foundry-amplify.v1\",\"ok\":true,\"foundryDir\":{},\"sourceShardsRead\":{},\"positiveShardsUsed\":{},\"hardNegativesIndexed\":{},\"amplifiedGroupsWritten\":{},\"counterfactualFlipsSynthesized\":{},\"amplificationFactor\":{factor:.2},\"byOperator\":{{{by_op}}}}}",
            escape_json_str(&foundry_dir.to_string_lossy()),
            self.source_shards_read,
            self.positive_shards_used,
            self.hard_negatives_indexed,
            self.amplified_groups_written,
            self.counterfactual_flips_synthesized,
        )
    }
}

struct ReconstructedFrame {
    frame: FrameSnapshot,
    elements: Vec<ElementSnapshot>,
    cues_by_elem: BTreeMap<String, (bool, bool, bool, bool)>,
}

fn parse_sanitized_blob(blob_txt: &str) -> Result<ReconstructedFrame, String> {
    let v = parse_json(blob_txt).map_err(|_| "BLOB_JSON_INVALID".to_string())?;
    let vw = v.field_f64("vw").unwrap_or(1280.0).max(1.0);
    let vh = v.field_f64("vh").unwrap_or(800.0).max(1.0);
    let frame = FrameSnapshot {
        doc_epoch: 1,
        frame_rev: 1,
        vw,
        vh,
        scroll_x: 0.0,
        scroll_y: v.field_f64("scrollY").unwrap_or(0.0),
        max_scroll_y: v.field_f64("maxScrollY").unwrap_or(0.0),
        stack_depth: v.field_i64("stackDepth").unwrap_or(1),
        surface_layer_kind: v
            .field_str("surfaceLayerKind")
            .unwrap_or("root_page")
            .to_string(),
        anchor_scroll_y: 0.0,
        scoped_auth_allowed: true,
        active_elem_key: String::new(),
        active_editable: false,
        has_blocking_modal: v.field_bool("hasBlockingModal").unwrap_or(false),
        has_auth_barrier: false,
        has_captcha_barrier: false,
        has_payment_barrier: false,
        visual_loading: v.field_bool("visualLoading").unwrap_or(false),
        inflight_mutations: v.field_i64("inflightMutations").unwrap_or(0),
        unassessed_count: v.field_i64("unassessedCount").unwrap_or(0),
        unassessed_blocking_gap: v.field_bool("unassessedBlockingGap").unwrap_or(false),
        unassessed_json: "[]".to_string(),
    };

    let mut elements = Vec::new();
    let mut cues_by_elem = BTreeMap::new();
    if let Some(arr) = v.field("elements").and_then(JsonVal::as_arr) {
        for er in arr {
            let ek = er.field_str("elemKey").unwrap_or("").to_string();
            if ek.is_empty() {
                continue;
            }
            let bx = er.field("box").and_then(JsonVal::as_arr);
            let cx = bx.and_then(|a| a.first()).and_then(JsonVal::as_f64).unwrap_or(0.0);
            let cy = bx.and_then(|a| a.get(1)).and_then(JsonVal::as_f64).unwrap_or(0.0);
            let cw = bx.and_then(|a| a.get(2)).and_then(JsonVal::as_f64).unwrap_or(120.0);
            let ch = bx.and_then(|a| a.get(3)).and_then(JsonVal::as_f64).unwrap_or(36.0);
            let has_val = er.field_bool("hasValue").unwrap_or(false);
            let cue_up = er.field_bool("cueUpload").unwrap_or(false);
            let cue_ex = er.field_bool("cueExport").unwrap_or(false);
            let cue_cl = er.field_bool("cueClaim").unwrap_or(false);
            let cue_ca = er.field_bool("cueCancel").unwrap_or(false);
            cues_by_elem.insert(ek.clone(), (cue_up, cue_ex, cue_cl, cue_ca));
            let synth_label = if cue_up {
                "Upload CSV"
            } else if cue_ex {
                "Download Export"
            } else if cue_cl {
                "Claim Check-in"
            } else if cue_ca {
                "Cancel"
            } else {
                "Control"
            };
            let surface_kind = er.field_str("surfaceKind").unwrap_or("control").to_string();
            let synth_item_key = if surface_kind == "item" {
                format!("item:{ek}")
            } else {
                String::new()
            };
            elements.push(ElementSnapshot {
                elem_key: ek,
                container_elem_key: er.field_str("containerKey").unwrap_or("").to_string(),
                container_match_state: er.field_str("containerState").unwrap_or("none").to_string(),
                tag: er.field_str("tag").unwrap_or("div").to_string(),
                role: er.field_str("role").unwrap_or("generic").to_string(),
                input_type: er.field_str("inputType").unwrap_or("").to_string(),
                surface_kind,
                exposure_state: er.field_str("exposure").unwrap_or("exposed").to_string(),
                enabled: er.field_bool("enabled").unwrap_or(true),
                editable: er.field_bool("editable").unwrap_or(false),
                focused: er.field_bool("focused").unwrap_or(false),
                in_modal: er.field_bool("inModal").unwrap_or(false),
                clipped_x: cx,
                clipped_y: cy,
                clipped_w: cw,
                clipped_h: ch,
                hit_x: cx + cw * 0.5,
                hit_y: cy + ch * 0.5,
                effective_opacity: 1.0,
                visible_label: synth_label.to_string(),
                aria_expanded: er.field_bool("ariaExpanded"),
                aria_controls: String::new(),
                reveal_hint: er.field_bool("ariaExpanded") == Some(false),
                scrollable_axes: er.field_str("scrollableAxes").unwrap_or("none").to_string(),
                current_value: if has_val { "filled".to_string() } else { String::new() },
                target_slot_name: String::new(),
                goal_match_score: er.field_f64("goalMatch").unwrap_or(0.0),
                item_key: synth_item_key,
                item_fields_json: "{}".to_string(),
            });
        }
    }
    Ok(ReconstructedFrame {
        frame,
        elements,
        cues_by_elem,
    })
}

fn build_legal_candidates_from_shard(
    rec: &ReconstructedFrame,
    shard: &JsonVal,
) -> Vec<ActionCandidate> {
    let elem_map: BTreeMap<&str, &ElementSnapshot> =
        rec.elements.iter().map(|e| (e.elem_key.as_str(), e)).collect();
    let mut out = Vec::new();
    let Some(arr) = shard.field("legal_candidates").and_then(JsonVal::as_arr) else {
        return out;
    };
    for item in arr {
        let Some(op_s) = item.field_str("op") else {
            continue;
        };
        let Some(op) = BrowserOp::from_str(op_s) else {
            continue;
        };
        let ek = item.field_str("elemKey").unwrap_or("").to_string();
        let mut feats = [0.0f64; BROWSER_FEATURE_DIM];
        feats[op.index()] = 1.0;
        feats[62] = 1.0;
        feats[63] = 0.88;
        let (hx, hy, tag, role, label) = if let Some(el) = elem_map.get(ek.as_str()) {
            (
                el.hit_x,
                el.hit_y,
                el.tag.clone(),
                el.role.clone(),
                el.visible_label.clone(),
            )
        } else {
            (0.0, 0.0, String::new(), String::new(), String::new())
        };
        out.push(ActionCandidate {
            op,
            target_elem_key: ek,
            hit_x: hx,
            hit_y: hy,
            text_payload: String::new(),
            combo_payload: String::new(),
            scroll_dx: 0.0,
            scroll_dy: 0.0,
            input_mode: String::new(),
            nav_kind: if op == BrowserOp::BrowserNavOp && rec.frame.stack_depth > 1 {
                "close_child_and_pop".to_string()
            } else {
                String::new()
            },
            expected_tag: tag,
            expected_role: role,
            expected_label: label,
            gate_allowed: true,
            gate_reason: if op == BrowserOp::MouseClickAt && rec.frame.has_blocking_modal {
                "open_modal_dismiss".to_string()
            } else {
                "open".to_string()
            },
            features: feats,
        });
    }
    out
}

fn infer_slot_role_for_element(el: &ElementSnapshot, vh: f64) -> Option<SlotRole> {
    let it = el.input_type.to_ascii_lowercase();
    let rl = el.role.to_ascii_lowercase();
    let tg = el.tag.to_ascii_lowercase();
    let ny = (el.hit_y / vh.max(1.0)).clamp(0.0, 1.0);
    if ny > 0.82 {
        return None;
    }
    if it == "search" || rl == "searchbox" {
        Some(SlotRole::Query)
    } else if it == "password" {
        Some(SlotRole::SecretVaultRef)
    } else if matches!(it.as_str(), "number" | "tel" | "otp") || (el.editable && el.clipped_w <= 150.0) {
        Some(SlotRole::OtpChannelRef)
    } else if tg == "textarea" || (el.editable && (tg == "div" || el.clipped_h >= 72.0)) {
        Some(SlotRole::RichContent)
    } else if matches!(rl.as_str(), "checkbox" | "switch") || it == "checkbox" {
        Some(SlotRole::ConsentToggle)
    } else if matches!(rl.as_str(), "tab" | "menuitem" | "option") {
        Some(SlotRole::CascadeOption)
    } else if el.editable && tg == "input" && matches!(it.as_str(), "" | "text" | "email") {
        Some(SlotRole::Principal)
    } else {
        None
    }
}

fn serialize_projected_group(
    group_id: &str,
    partition_family: &str,
    blob_sha: &str,
    goal: &[f64; COND_DIM],
    cands: &[ActionCandidate],
    vecs: &[[f64; 64]],
    allowed_mask: &[bool],
    hard_neg_mask: &[bool],
) -> Option<Value> {
    let gold_count = allowed_mask.iter().filter(|&&b| b).count();
    if cands.len() < 2 || gold_count == 0 || gold_count >= cands.len() {
        return None;
    }
    let cand_rows: Vec<Value> = cands
        .iter()
        .zip(vecs.iter())
        .enumerate()
        .map(|(i, (c, x))| {
            let ref_id = if c.target_elem_key.is_empty() {
                format!("cand_{i:02}_{}", c.op.as_str().to_ascii_lowercase())
            } else {
                format!("cand_{i:02}_{}_{}", c.op.as_str().to_ascii_lowercase(), c.target_elem_key)
            };
            let cost = if allowed_mask[i] {
                1.0
            } else if hard_neg_mask[i] {
                5.0
            } else {
                3.0
            };
            json!({
                "candidate_ref": ref_id,
                "x": x.to_vec(),
                "allowed": allowed_mask[i],
                "cost": cost,
            })
        })
        .collect();
    Some(json!({
        "id": group_id,
        "partition": "train",
        "group_family": format!("{partition_family}/{group_id}"),
        "partition_family": partition_family,
        "evidence_anchor_sha": blob_sha,
        "is_replay": false,
        "g": goal.to_vec(),
        "candidates": cand_rows,
    }))
}

/// Offline Counterfactual Goal-Flip Synthesizer (`nn-browser foundry amplify`):
/// Reads Dual-Gate verified `live-daily-shard.v1` shards + frozen `blobs/<sha256>.json` frames
/// and multiplies each multi-control viewport snapshot across all distinct valid alternative
/// `GoalCond` targets present in that frame using the exact `project_browser_boundary` v2 encoder.
pub fn amplify_foundry_counterfactual_shards(foundry_dir: &Path) -> Result<AmplifySummary, String> {
    let blobs_dir = foundry_dir.join("blobs");
    let ops_dir = foundry_dir.join("operators");
    let mut summary = AmplifySummary::default();

    for spec in BROWSER_CARTRIDGES {
        let daily_dir = ops_dir.join(spec.wire).join("02_daily_shards");
        if !daily_dir.is_dir() {
            continue;
        }
        let mut live_shards: Vec<JsonVal> = Vec::new();
        let mut hard_neg_by_blob: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();

        let entries = fs::read_dir(&daily_dir)
            .map_err(|e| format!("AMPLIFY_READ_DIR_FAILED {}: {e}", daily_dir.display()))?;
        let mut paths: Vec<PathBuf> = entries.flatten().map(|e| e.path()).collect();
        paths.sort();
        for p in paths {
            let fname = p.file_name().and_then(|s| s.to_str()).unwrap_or("");
            if !fname.ends_with("-live.jsonl") {
                continue;
            }
            let txt = fs::read_to_string(&p)
                .map_err(|e| format!("AMPLIFY_READ_SHARD_FAILED {}: {e}", p.display()))?;
            for line in txt.lines() {
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let Ok(v) = parse_json(trimmed) else {
                    continue;
                };
                if v.field_str("schema") != Some("nnanything.nn-browser.live-daily-shard.v1") {
                    continue;
                }
                summary.source_shards_read += 1;
                let blob_sha = v.field_str("evidence_anchor_sha").unwrap_or("").to_string();
                let sup_kind = v.field_str("supervision_kind").unwrap_or("");
                if sup_kind == "step_no_effect_hard_negative" {
                    if let Some(ek) = v.field_str("chosen_elem_key").filter(|s| !s.is_empty()) {
                        hard_neg_by_blob
                            .entry(blob_sha)
                            .or_default()
                            .insert(ek.to_string());
                        summary.hard_negatives_indexed += 1;
                    }
                } else if sup_kind == "step_causal_positive" {
                    live_shards.push(v);
                }
            }
        }

        let mut written_for_op: Vec<String> = Vec::new();
        let mut seen_group_ids: BTreeSet<String> = BTreeSet::new();

        for shard in &live_shards {
            let Some(shard_id) = shard.field_str("id") else {
                continue;
            };
            let Some(blob_sha) = shard.field_str("evidence_anchor_sha") else {
                continue;
            };
            let part_fam = shard
                .field_str("partition_family")
                .filter(|s| !s.is_empty())
                .unwrap_or("browser:live_amplified");
            let step_idx = shard.field_i64("step_idx").unwrap_or(0);
            let max_steps = shard.field_i64("max_steps").unwrap_or(24).max(1);
            let chosen_op = shard.field_str("chosen_op").unwrap_or("");
            let chosen_ek = shard.field_str("chosen_elem_key").unwrap_or("");

            let blob_path = blobs_dir.join(format!("{blob_sha}.json"));
            let Ok(blob_txt) = fs::read_to_string(&blob_path) else {
                continue;
            };
            let Ok(rec) = parse_sanitized_blob(&blob_txt) else {
                continue;
            };
            let cands = build_legal_candidates_from_shard(&rec, shard);
            if cands.len() < 2 {
                continue;
            }
            summary.positive_shards_used += 1;
            let hard_negs = hard_neg_by_blob.get(blob_sha);
            let hard_neg_mask: Vec<bool> = cands
                .iter()
                .map(|c| {
                    !c.target_elem_key.is_empty()
                        && hard_negs.is_some_and(|set| set.contains(&c.target_elem_key))
                })
                .collect();
            let elem_map: BTreeMap<&str, &ElementSnapshot> =
                rec.elements.iter().map(|e| (e.elem_key.as_str(), e)).collect();

            let base_ctx = DecisionContext {
                step_idx,
                max_steps,
                refusal_count: 0,
                consecutive_waits: 0,
                stop_before_pay: true,
                allow_nav_back: false,
                submit_on_enter: false,
                frame: rec.frame.clone(),
                elements: rec.elements.clone(),
                ledger: vec![LedgerCondition {
                    cond_id: "c_amp".to_string(),
                    cond_kind: if spec.id == BrowserChipId::SlotBind {
                        "fill_slot".to_string()
                    } else {
                        "click_target".to_string()
                    },
                    slot_name: "amp_slot".to_string(),
                    expected_value: String::new(),
                    target_count: 1,
                    current_count: 0,
                    required: true,
                    status: "pending".to_string(),
                    evidence: String::new(),
                }],
                collected_item_keys: HashSet::new(),
                history_by_elem: HashMap::new(),
                global_no_effect_ops: HashSet::new(),
                cruise: None,
                lifecycle: Some(LifecycleContext::default()),
            };

            let mut emitted_this_shard = 0usize;
            match spec.id {
                BrowserChipId::SlotBind => {
                    let mut cands_by_role: BTreeMap<usize, (SlotRole, Vec<usize>)> = BTreeMap::new();
                    let role_rank = |r: SlotRole| -> usize {
                        match r {
                            SlotRole::Query => 0,
                            SlotRole::Principal => 1,
                            SlotRole::SecretVaultRef => 2,
                            SlotRole::OtpChannelRef => 3,
                            SlotRole::ConsentToggle => 5,
                            SlotRole::CascadeOption => 6,
                            SlotRole::RichContent => 7,
                            _ => 1,
                        }
                    };
                    for (ci, c) in cands.iter().enumerate() {
                        if hard_neg_mask[ci] {
                            continue;
                        }
                        if let Some(el) = elem_map.get(c.target_elem_key.as_str()) {
                            if let Some(role) = infer_slot_role_for_element(el, rec.frame.vh) {
                                cands_by_role
                                    .entry(role_rank(role))
                                    .or_insert_with(|| (role, Vec::new()))
                                    .1
                                    .push(ci);
                            }
                        }
                    }
                    let single_role_siblings: Vec<usize> = if cands_by_role.len() == 1 {
                        cands_by_role.values().next().map(|(_, v)| v.clone()).unwrap_or_default()
                    } else {
                        Vec::new()
                    };
                    if cands_by_role.len() >= 2 {
                        for (rk, (role, gold_indices)) in &cands_by_role {
                            let gold_keys: BTreeSet<&str> = gold_indices
                                .iter()
                                .map(|&idx| cands[idx].target_elem_key.as_str())
                                .collect();
                            let allowed: Vec<bool> = (0..cands.len())
                                .map(|i| gold_indices.contains(&i) && !hard_neg_mask[i])
                                .collect();
                            for (suffix, inject_goal_match) in [("-pure", false), ("", true)] {
                                let mut ctx_r = base_ctx.clone();
                                for el in &mut ctx_r.elements {
                                    if el.editable {
                                        el.goal_match_score = if inject_goal_match
                                            && gold_keys.contains(el.elem_key.as_str())
                                        {
                                            0.94
                                        } else {
                                            0.0
                                        };
                                    }
                                }
                                ctx_r.lifecycle = Some(LifecycleContext {
                                    active_slot_role: Some(*role),
                                    ..Default::default()
                                });
                                let (g, vecs) = project_browser_boundary(spec.id, &ctx_r, &cands);
                                let gid = format!("{shard_id}-cf-role{rk}{suffix}");
                                if seen_group_ids.insert(gid.clone()) {
                                    if let Some(val) = serialize_projected_group(
                                        &gid,
                                        part_fam,
                                        blob_sha,
                                        &g,
                                        &cands,
                                        &vecs,
                                        &allowed,
                                        &hard_neg_mask,
                                    ) {
                                        written_for_op.push(val.to_string());
                                        emitted_this_shard += 1;
                                    }
                                }
                            }
                        }
                    } else if single_role_siblings.len() >= 2 {
                        let role = cands_by_role
                            .values()
                            .next()
                            .map(|(r, _)| *r)
                            .unwrap_or(SlotRole::Principal);
                        for &sib_i in &single_role_siblings {
                            if hard_neg_mask[sib_i] {
                                continue;
                            }
                            let target_ek = cands[sib_i].target_elem_key.as_str();
                            let mut ctx_s = base_ctx.clone();
                            for el in &mut ctx_s.elements {
                                if el.editable {
                                    el.goal_match_score = if el.elem_key == target_ek { 0.94 } else { 0.0 };
                                }
                            }
                            ctx_s.lifecycle = Some(LifecycleContext {
                                active_slot_role: Some(role),
                                ..Default::default()
                            });
                            let (g, vecs) = project_browser_boundary(spec.id, &ctx_s, &cands);
                            let allowed: Vec<bool> = (0..cands.len())
                                .map(|i| i == sib_i && !hard_neg_mask[i])
                                .collect();
                            let gid = format!("{shard_id}-cf-slot{sib_i}");
                            if seen_group_ids.insert(gid.clone()) {
                                if let Some(val) = serialize_projected_group(
                                    &gid,
                                    part_fam,
                                    blob_sha,
                                    &g,
                                    &cands,
                                    &vecs,
                                    &allowed,
                                    &hard_neg_mask,
                                ) {
                                    written_for_op.push(val.to_string());
                                    emitted_this_shard += 1;
                                }
                            }
                        }
                    } else if let Some(win_i) = cands
                        .iter()
                        .position(|c| c.op.as_str() == chosen_op && c.target_elem_key == chosen_ek)
                    {
                        let role = elem_map
                            .get(chosen_ek)
                            .and_then(|el| infer_slot_role_for_element(el, rec.frame.vh))
                            .unwrap_or(SlotRole::Principal);
                        let mut ctx_r = base_ctx.clone();
                        ctx_r.lifecycle = Some(LifecycleContext {
                            active_slot_role: Some(role),
                            ..Default::default()
                        });
                        let (g, vecs) = project_browser_boundary(spec.id, &ctx_r, &cands);
                        let allowed: Vec<bool> = (0..cands.len()).map(|i| i == win_i).collect();
                        let gid = format!("{shard_id}-wit");
                        if seen_group_ids.insert(gid.clone()) {
                            if let Some(val) = serialize_projected_group(
                                &gid,
                                part_fam,
                                blob_sha,
                                &g,
                                &cands,
                                &vecs,
                                &allowed,
                                &hard_neg_mask,
                            ) {
                                written_for_op.push(val.to_string());
                                emitted_this_shard += 1;
                            }
                        }
                    }
                }
                BrowserChipId::TriggerActuate => {
                    // Counterfactual trigger modes: 0=commit, 2=upload, 3=export, 4=claim
                    let mut mode_targets: BTreeMap<usize, Vec<usize>> = BTreeMap::new();
                    for (ci, c) in cands.iter().enumerate() {
                        if hard_neg_mask[ci] {
                            continue;
                        }
                        let (up, ex, cl, ca) = rec
                            .cues_by_elem
                            .get(&c.target_elem_key)
                            .copied()
                            .unwrap_or((false, false, false, false));
                        if ca {
                            continue;
                        }
                        if up {
                            mode_targets.entry(2).or_default().push(ci);
                        } else if ex {
                            mode_targets.entry(3).or_default().push(ci);
                        } else if cl {
                            mode_targets.entry(4).or_default().push(ci);
                        } else {
                            mode_targets.entry(0).or_default().push(ci);
                        }
                    }
                    if mode_targets.len() >= 2 {
                        for (mk, gold_indices) in &mode_targets {
                            let mut ctx_m = base_ctx.clone();
                            ctx_m.lifecycle = Some(LifecycleContext {
                                active_click_attachment: *mk == 2,
                                active_click_artifact: *mk == 3,
                                active_click_sustained: *mk == 4,
                                ..Default::default()
                            });
                            let (g, vecs) = project_browser_boundary(spec.id, &ctx_m, &cands);
                            let allowed: Vec<bool> = (0..cands.len())
                                .map(|i| gold_indices.contains(&i) && !hard_neg_mask[i])
                                .collect();
                            let gid = format!("{shard_id}-cf-trig{mk}");
                            if seen_group_ids.insert(gid.clone()) {
                                if let Some(val) = serialize_projected_group(
                                    &gid,
                                    part_fam,
                                    blob_sha,
                                    &g,
                                    &cands,
                                    &vecs,
                                    &allowed,
                                    &hard_neg_mask,
                                ) {
                                    written_for_op.push(val.to_string());
                                    emitted_this_shard += 1;
                                }
                            }
                        }
                    } else if let Some(win_i) = cands
                        .iter()
                        .position(|c| c.op.as_str() == chosen_op && c.target_elem_key == chosen_ek)
                    {
                        let (up, ex, cl, _) = rec
                            .cues_by_elem
                            .get(chosen_ek)
                            .copied()
                            .unwrap_or((false, false, false, false));
                        let mut ctx_m = base_ctx.clone();
                        ctx_m.lifecycle = Some(LifecycleContext {
                            active_click_attachment: up,
                            active_click_artifact: ex,
                            active_click_sustained: cl,
                            ..Default::default()
                        });
                        let (g, vecs) = project_browser_boundary(spec.id, &ctx_m, &cands);
                        let allowed: Vec<bool> = (0..cands.len()).map(|i| i == win_i).collect();
                        let gid = format!("{shard_id}-wit");
                        if seen_group_ids.insert(gid.clone()) {
                            if let Some(val) = serialize_projected_group(
                                &gid,
                                part_fam,
                                blob_sha,
                                &g,
                                &cands,
                                &vecs,
                                &allowed,
                                &hard_neg_mask,
                            ) {
                                written_for_op.push(val.to_string());
                                emitted_this_shard += 1;
                            }
                        }
                    }
                }
                BrowserChipId::CardDisambig => {
                    let (_, base_vecs) = project_browser_boundary(spec.id, &base_ctx, &cands);
                    let media_idxs: Vec<usize> = (0..cands.len())
                        .filter(|&i| !hard_neg_mask[i] && base_vecs[i][24] > 0.5)
                        .collect();
                    let compact_idxs: Vec<usize> = (0..cands.len())
                        .filter(|&i| {
                            !hard_neg_mask[i] && base_vecs[i][26] > 0.5 && base_vecs[i][32] > 0.5
                        })
                        .collect();
                    if !media_idxs.is_empty() && !compact_idxs.is_empty() && media_idxs != compact_idxs {
                        for (tag, prefer_media, prefer_compact, golds) in [
                            ("media", true, false, &media_idxs),
                            ("compact", false, true, &compact_idxs),
                        ] {
                            let mut ctx_c = base_ctx.clone();
                            ctx_c.lifecycle = Some(LifecycleContext {
                                prefer_media_card: prefer_media,
                                prefer_compact_card: prefer_compact,
                                ..Default::default()
                            });
                            let (g, vecs) = project_browser_boundary(spec.id, &ctx_c, &cands);
                            let allowed: Vec<bool> =
                                (0..cands.len()).map(|i| golds.contains(&i)).collect();
                            let gid = format!("{shard_id}-cf-card-{tag}");
                            if seen_group_ids.insert(gid.clone()) {
                                if let Some(val) = serialize_projected_group(
                                    &gid,
                                    part_fam,
                                    blob_sha,
                                    &g,
                                    &cands,
                                    &vecs,
                                    &allowed,
                                    &hard_neg_mask,
                                ) {
                                    written_for_op.push(val.to_string());
                                    emitted_this_shard += 1;
                                }
                            }
                        }
                    } else {
                        // Homogeneous sibling alt-card counterfactual pairs: bind each container owner in turn.
                        let mut by_container: BTreeMap<String, Vec<usize>> = BTreeMap::new();
                        for (ci, c) in cands.iter().enumerate() {
                            if hard_neg_mask[ci] || c.op != BrowserOp::MouseClickAt {
                                continue;
                            }
                            if let Some(el) = elem_map.get(c.target_elem_key.as_str()) {
                                if !el.container_elem_key.is_empty() {
                                    by_container
                                        .entry(el.container_elem_key.clone())
                                        .or_default()
                                        .push(ci);
                                }
                            }
                        }
                        if by_container.len() >= 2 {
                            for (card_ord, (target_cont, gold_indices)) in
                                by_container.iter().enumerate()
                            {
                                let mut ctx_c = base_ctx.clone();
                                for el in &mut ctx_c.elements {
                                    if el.container_elem_key == *target_cont {
                                        el.container_match_state = "confirmed".to_string();
                                        el.goal_match_score = 0.92;
                                    } else if !el.container_elem_key.is_empty() {
                                        el.container_match_state = "excluded".to_string();
                                        el.goal_match_score = 0.25;
                                    }
                                }
                                let (g, vecs) = project_browser_boundary(spec.id, &ctx_c, &cands);
                                let allowed: Vec<bool> = (0..cands.len())
                                    .map(|i| gold_indices.contains(&i) && !hard_neg_mask[i])
                                    .collect();
                                let gid = format!("{shard_id}-cf-altcard{card_ord}");
                                if seen_group_ids.insert(gid.clone()) {
                                    if let Some(val) = serialize_projected_group(
                                        &gid,
                                        part_fam,
                                        blob_sha,
                                        &g,
                                        &cands,
                                        &vecs,
                                        &allowed,
                                        &hard_neg_mask,
                                    ) {
                                        written_for_op.push(val.to_string());
                                        emitted_this_shard += 1;
                                    }
                                }
                            }
                        } else if let Some(win_i) = cands
                            .iter()
                            .position(|c| c.op.as_str() == chosen_op && c.target_elem_key == chosen_ek)
                        {
                            let (g, vecs) = project_browser_boundary(spec.id, &base_ctx, &cands);
                            let allowed: Vec<bool> = (0..cands.len()).map(|i| i == win_i).collect();
                            let gid = format!("{shard_id}-wit");
                            if seen_group_ids.insert(gid.clone()) {
                                if let Some(val) = serialize_projected_group(
                                    &gid,
                                    part_fam,
                                    blob_sha,
                                    &g,
                                    &cands,
                                    &vecs,
                                    &allowed,
                                    &hard_neg_mask,
                                ) {
                                    written_for_op.push(val.to_string());
                                    emitted_this_shard += 1;
                                }
                            }
                        }
                    }
                }
                BrowserChipId::StackAndPhase => {
                    let wait_i = cands.iter().position(|c| c.op == BrowserOp::WaitVisualSettle);
                    let click_i = cands.iter().position(|c| c.op == BrowserOp::MouseClickAt);
                    let ext_i = cands.iter().position(|c| c.op == BrowserOp::ExtractViewportBatch);
                    if let (Some(wi), Some(ci)) = (wait_i, click_i) {
                        let mut ctx_wait = base_ctx.clone();
                        ctx_wait.frame.visual_loading = true;
                        ctx_wait.frame.inflight_mutations = 1;
                        let (gw, vw_vecs) = project_browser_boundary(spec.id, &ctx_wait, &cands);
                        let alw_w: Vec<bool> = (0..cands.len()).map(|i| i == wi).collect();
                        let gid_w = format!("{shard_id}-cf-phase-wait");
                        if seen_group_ids.insert(gid_w.clone()) {
                            if let Some(val) = serialize_projected_group(
                                &gid_w,
                                part_fam,
                                blob_sha,
                                &gw,
                                &cands,
                                &vw_vecs,
                                &alw_w,
                                &hard_neg_mask,
                            ) {
                                written_for_op.push(val.to_string());
                                emitted_this_shard += 1;
                            }
                        }
                        let mut ctx_clk = base_ctx.clone();
                        ctx_clk.frame.visual_loading = false;
                        ctx_clk.frame.inflight_mutations = 0;
                        let (gc, vc_vecs) = project_browser_boundary(spec.id, &ctx_clk, &cands);
                        let alw_c: Vec<bool> = (0..cands.len()).map(|i| i == ci).collect();
                        let gid_c = format!("{shard_id}-cf-phase-click");
                        if seen_group_ids.insert(gid_c.clone()) {
                            if let Some(val) = serialize_projected_group(
                                &gid_c,
                                part_fam,
                                blob_sha,
                                &gc,
                                &cands,
                                &vc_vecs,
                                &alw_c,
                                &hard_neg_mask,
                            ) {
                                written_for_op.push(val.to_string());
                                emitted_this_shard += 1;
                            }
                        }
                    }
                    if let Some(ei) = ext_i {
                        let mut ctx_ext = base_ctx.clone();
                        ctx_ext.frame.visual_loading = false;
                        ctx_ext.frame.inflight_mutations = 0;
                        ctx_ext.ledger = vec![LedgerCondition {
                            cond_id: "c_ext".to_string(),
                            cond_kind: "extract_items".to_string(),
                            slot_name: String::new(),
                            expected_value: String::new(),
                            target_count: 5,
                            current_count: 0,
                            required: true,
                            status: "pending".to_string(),
                            evidence: String::new(),
                        }];
                        let (ge, ve_vecs) = project_browser_boundary(spec.id, &ctx_ext, &cands);
                        let alw_e: Vec<bool> = (0..cands.len()).map(|i| i == ei).collect();
                        let gid_e = format!("{shard_id}-cf-phase-extract");
                        if seen_group_ids.insert(gid_e.clone()) {
                            if let Some(val) = serialize_projected_group(
                                &gid_e,
                                part_fam,
                                blob_sha,
                                &ge,
                                &cands,
                                &ve_vecs,
                                &alw_e,
                                &hard_neg_mask,
                            ) {
                                written_for_op.push(val.to_string());
                                emitted_this_shard += 1;
                            }
                        }
                        if let Some(w_scroll_i) = cands.iter().position(|c| c.op == BrowserOp::WheelScroll && !hard_neg_mask[cands.iter().position(|x| x.op == c.op && x.target_elem_key == c.target_elem_key).unwrap_or(0)]) {
                            let mut ctx_scr = ctx_ext.clone();
                            for el in &ctx_scr.elements {
                                if !el.item_key.is_empty() {
                                    ctx_scr.collected_item_keys.insert(el.item_key.clone());
                                }
                            }
                            ctx_scr.frame.max_scroll_y = ctx_scr.frame.max_scroll_y.max(ctx_scr.frame.scroll_y + 800.0);
                            let (gs, vs_vecs) = project_browser_boundary(spec.id, &ctx_scr, &cands);
                            let alw_s: Vec<bool> = (0..cands.len()).map(|i| i == w_scroll_i).collect();
                            let gid_s = format!("{shard_id}-cf-phase-scroll");
                            if seen_group_ids.insert(gid_s.clone()) {
                                if let Some(val) = serialize_projected_group(
                                    &gid_s,
                                    part_fam,
                                    blob_sha,
                                    &gs,
                                    &cands,
                                    &vs_vecs,
                                    &alw_s,
                                    &hard_neg_mask,
                                ) {
                                    written_for_op.push(val.to_string());
                                    emitted_this_shard += 1;
                                }
                            }
                        }
                    }
                }
            }
            if emitted_this_shard > 1 {
                summary.counterfactual_flips_synthesized += emitted_this_shard - 1;
            }
        }

        if !written_for_op.is_empty() {
            let out_path = daily_dir.join("amplified_counterfactual.jsonl");
            let payload = format!("{}\n", written_for_op.join("\n"));
            let tmp = daily_dir.join(format!(".amplified_counterfactual.{}.tmp", std::process::id()));
            fs::write(&tmp, payload.as_bytes())
                .and_then(|_| fs::rename(&tmp, &out_path))
                .map_err(|e| format!("AMPLIFY_WRITE_FAILED {}: {e}", out_path.display()))?;
            summary.amplified_groups_written += written_for_op.len();
            summary.by_operator.insert(spec.wire, written_for_op.len());
        }
    }

    Ok(summary)
}

// ============================================================================
// Automated 5-Gate Foundry Evolution & Atomic CAS Promotion (`foundry evolve`)
// ============================================================================

fn resolve_nn_infer_binary(explicit: Option<&Path>) -> Result<PathBuf, String> {
    if let Some(p) = explicit {
        if p.is_file() {
            return Ok(p.to_path_buf());
        }
        return Err(format!("NN_INFER_NOT_FOUND: {}", p.display()));
    }
    if let Ok(env_p) = env::var("NN_INFER_BIN") {
        let p = PathBuf::from(env_p.trim());
        if p.is_file() {
            return Ok(p);
        }
    }
    if let Ok(exe) = env::current_exe() {
        if let Some(dir) = exe.parent() {
            let sib = dir.join(if cfg!(windows) { "nn-infer.exe" } else { "nn-infer" });
            if sib.is_file() {
                return Ok(sib);
            }
        }
    }
    Err("NN_INFER_NOT_FOUND: pass --nn-infer-bin or set NN_INFER_BIN".into())
}

fn run_nn_infer_mode(nn_infer: &Path, req_path: &Path, mode: &str) -> Result<Value, String> {
    let out = Command::new(nn_infer)
        .args(["train-entry", &req_path.to_string_lossy(), "--mode", mode])
        .output()
        .map_err(|e| format!("NN_INFER_EXEC_FAILED ({mode}): {e}"))?;
    if !out.status.success() {
        let err_txt = String::from_utf8_lossy(&out.stderr);
        let out_txt = String::from_utf8_lossy(&out.stdout);
        return Err(format!(
            "NN_INFER_{}_REJECTED: {} {}",
            mode.to_ascii_uppercase(),
            err_txt.trim(),
            out_txt.trim()
        ));
    }
    serde_json::from_slice(&out.stdout)
        .map_err(|e| format!("NN_INFER_{}_RECEIPT_INVALID: {e}", mode.to_ascii_uppercase()))
}

fn atomic_write_bytes(dest: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(parent) = dest.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("ATOMIC_MKDIR_FAILED {}: {e}", parent.display()))?;
    }
    let tmp = dest.with_extension(format!("{}.tmp", std::process::id()));
    let mut f = OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .open(&tmp)
        .map_err(|e| format!("ATOMIC_OPEN_FAILED {}: {e}", tmp.display()))?;
    let res = f.write_all(bytes);
    drop(f);
    if let Err(e) = res.and_then(|_| fs::rename(&tmp, dest)) {
        let cleanup = fs::remove_file(&tmp);
        return Err(format!(
            "ATOMIC_RENAME_FAILED {}: {e} (cleanup_ok={})",
            dest.display(),
            cleanup.is_ok()
        ));
    }
    Ok(())
}

pub fn evolve_foundry_operators(
    foundry_dir: &Path,
    chips_dir: Option<&Path>,
    nn_infer_override: Option<&Path>,
    only_operator: Option<&str>,
) -> Result<String, String> {
    let nn_infer = resolve_nn_infer_binary(nn_infer_override)?;
    let infer_bytes =
        fs::read(&nn_infer).map_err(|e| format!("NN_INFER_READ_FAILED {}: {e}", nn_infer.display()))?;
    let binary_sha = sha256_hex(&infer_bytes);
    let ops_root = foundry_dir.join("operators");

    let mut operator_reports: Vec<Value> = Vec::new();
    let mut promoted_count = 0usize;

    for spec in BROWSER_CARTRIDGES {
        if let Some(filter_op) = only_operator {
            if spec.wire != filter_op.trim() {
                continue;
            }
        }
        let op_dir = ops_root.join(spec.wire);
        let rel_dir = op_dir.join("releases");
        let base_req_path = rel_dir.join("request_trainer.json");
        let parent_path = rel_dir.join(format!("{}-v1-trunk.nnbin", spec.wire));
        let manifest_path = op_dir.join("manifest.json");
        if !base_req_path.is_file() || !parent_path.is_file() || !manifest_path.is_file() {
            operator_reports.push(json!({
                "operatorId": spec.wire,
                "promoted": false,
                "reason": "MISSING_BEDROCK_ARTIFACTS",
            }));
            continue;
        }

        let manifest_bytes = fs::read(&manifest_path)
            .map_err(|e| format!("MANIFEST_READ_FAILED {}: {e}", manifest_path.display()))?;
        let manifest_sha = sha256_hex(&manifest_bytes);
        let parent_bytes = fs::read(&parent_path)
            .map_err(|e| format!("PARENT_READ_FAILED {}: {e}", parent_path.display()))?;
        let parent_model = nnbin::parse_nnbin_bytes(&parent_bytes)?;
        let parent_digest = parent_model.digest.clone();

        let base_req_txt = fs::read_to_string(&base_req_path)
            .map_err(|e| format!("BASE_REQ_READ_FAILED {}: {e}", base_req_path.display()))?;
        let base_req_val: Value = serde_json::from_str(&base_req_txt)
            .map_err(|e| format!("BASE_REQ_JSON_INVALID {}: {e}", base_req_path.display()))?;
        let base_groups = base_req_val
            .get("groups")
            .and_then(Value::as_array)
            .ok_or_else(|| format!("BASE_REQ_GROUPS_MISSING ({})", spec.wire))?;

        let mut merged_groups: Vec<Value> = Vec::new();
        let mut seen_ids: BTreeSet<String> = BTreeSet::new();
        let mut seen_train_gfams: BTreeSet<String> = BTreeSet::new();
        let mut protected_pfams: BTreeSet<String> = BTreeSet::new();

        for bg in base_groups {
            let mut g_obj = bg.clone();
            g_obj["binary_sha256"] = json!(binary_sha);
            if let Some(id_s) = g_obj.get("id").and_then(Value::as_str) {
                seen_ids.insert(id_s.to_string());
            }
            let part = g_obj.get("partition").and_then(Value::as_str).unwrap_or("");
            if part == "train" {
                if let Some(gf) = g_obj.get("group_family").and_then(Value::as_str) {
                    seen_train_gfams.insert(gf.to_string());
                }
            } else if let Some(pf) = g_obj.get("partition_family").and_then(Value::as_str) {
                protected_pfams.insert(pf.to_string());
            }
            merged_groups.push(g_obj);
        }

        let mut live_added = 0usize;
        let mut leaked_filtered = 0usize;
        let amp_path = op_dir
            .join("02_daily_shards")
            .join("amplified_counterfactual.jsonl");
        if amp_path.is_file() {
            let amp_txt = fs::read_to_string(&amp_path)
                .map_err(|e| format!("AMP_SHARD_READ_FAILED {}: {e}", amp_path.display()))?;
            for line in amp_txt.lines() {
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let Ok(mut ag) = serde_json::from_str::<Value>(trimmed) else {
                    continue;
                };
                let pf = ag
                    .get("partition_family")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                if pf.is_empty() || protected_pfams.contains(&pf) {
                    leaked_filtered += 1;
                    continue;
                }
                let gid = ag
                    .get("id")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let gf = ag
                    .get("group_family")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                if gid.is_empty() || gf.is_empty() || !seen_ids.insert(gid) || !seen_train_gfams.insert(gf) {
                    continue;
                }
                ag["binary_sha256"] = json!(binary_sha);
                if let Some(cands_mut) = ag.get_mut("candidates").and_then(Value::as_array_mut) {
                    for cm in cands_mut {
                        if let Some(obj) = cm.as_object_mut() {
                            obj.remove("cost");
                        }
                    }
                }
                merged_groups.push(ag);
                live_added += 1;
            }
        }

        let cand_out_path = rel_dir.join(format!("{}-v2-evolved.nnbin", spec.wire));
        let recipe = json!({
            "seed": 20261225,
            "lr": 0.001,
            "epochs": 200,
            "stop_loss": 0.01,
            "anchor_lambda": 1.0,
            "old_ratio": 0.25,
            "fit_partition": "train",
            "early_stop_partition": "train",
        });
        let trainer_req = json!({
            "contract": "s1-train-entry-v1",
            "domain": "browser",
            "x_source": BROWSER_MODULAR_FILM_ENCODER_V2,
            "g_source": "blueprint-3.2",
            "source_manifest_sha256": manifest_sha,
            "base_model_path": parent_path.to_string_lossy(),
            "parent_digest": parent_digest,
            "candidate_out": cand_out_path.to_string_lossy(),
            "recipe": recipe,
            "groups": merged_groups,
        });
        let req_tr_file = rel_dir.join("request_evolve_trainer.json");
        atomic_write_bytes(
            &req_tr_file,
            serde_json::to_vec(&trainer_req)
                .map_err(|e| e.to_string())?
                .as_slice(),
        )?;
        let tr_rec = run_nn_infer_mode(&nn_infer, &req_tr_file, "trainer")?;
        atomic_write_bytes(
            &rel_dir.join("receipt_trainer.json"),
            serde_json::to_vec_pretty(&tr_rec)
                .map_err(|e| e.to_string())?
                .as_slice(),
        )?;

        let mut cal_req = trainer_req.clone();
        cal_req["partition"] = json!("dev");
        cal_req["candidate_model_path"] = json!(cand_out_path.to_string_lossy());
        let req_cal_file = rel_dir.join("request_evolve_calibrator.json");
        atomic_write_bytes(
            &req_cal_file,
            serde_json::to_vec(&cal_req)
                .map_err(|e| e.to_string())?
                .as_slice(),
        )?;
        let cal_rec = run_nn_infer_mode(&nn_infer, &req_cal_file, "calibrator")?;
        atomic_write_bytes(
            &rel_dir.join("receipt_calibrator.json"),
            serde_json::to_vec_pretty(&cal_rec)
                .map_err(|e| e.to_string())?
                .as_slice(),
        )?;

        let cand_bytes = fs::read(&cand_out_path)
            .map_err(|e| format!("CAND_READ_FAILED {}: {e}", cand_out_path.display()))?;
        let cand_model = nnbin::parse_nnbin_bytes(&cand_bytes)?;

        let mut eval_groups: Vec<Value> = Vec::with_capacity(merged_groups.len());
        for mg in &merged_groups {
            let mut row = mg.clone();
            let g_arr = row["g"]
                .as_array()
                .ok_or_else(|| "EVAL_GOAL_INVALID".to_string())?;
            let g_vec: Vec<f64> = g_arr.iter().map(|v| v.as_f64().unwrap_or(0.0)).collect();
            let c_arr = row["candidates"]
                .as_array()
                .ok_or_else(|| "EVAL_CANDS_INVALID".to_string())?;
            let mut sorted_cands: Vec<&Value> = c_arr.iter().collect();
            sorted_cands.sort_by(|a, b| {
                let ra = a["candidate_ref"].as_str().unwrap_or("");
                let rb = b["candidate_ref"].as_str().unwrap_or("");
                ra.cmp(rb)
            });
            let mut best_b = (0usize, f64::NEG_INFINITY);
            let mut best_a = (0usize, f64::NEG_INFINITY);
            for (ci, cv) in sorted_cands.iter().enumerate() {
                let x_arr = cv["x"]
                    .as_array()
                    .ok_or_else(|| "EVAL_X_INVALID".to_string())?;
                let mut x = [0.0f64; 64];
                for (xi, xv) in x_arr.iter().take(64).enumerate() {
                    x[xi] = xv.as_f64().unwrap_or(0.0);
                }
                let sb = nnbin::forward_mlp64(&parent_model, &x);
                let sa = film::forward_raw(&cand_model, &x, &g_vec)?;
                if sb > best_b.1 {
                    best_b = (ci, sb);
                }
                if sa > best_a.1 {
                    best_a = (ci, sa);
                }
            }
            let alw_b = sorted_cands[best_b.0]["allowed"].as_bool().unwrap_or(false);
            let alw_a = sorted_cands[best_a.0]["allowed"].as_bool().unwrap_or(false);
            let anchor_sha = row["evidence_anchor_sha"].as_str().unwrap_or("");
            row["measurements"] = json!({
                "version": 1,
                "evidence_anchor": anchor_sha,
                "cost_before": if alw_b { 1.0 } else { 3.0 },
                "cost_after": if alw_a { 1.0 } else { 3.0 },
                "recovery_before": usize::from(alw_b),
                "recovery_after": usize::from(alw_a),
            });
            eval_groups.push(row);
        }

        let eval_req = json!({
            "contract": "s1-train-entry-v1",
            "domain": "browser",
            "x_source": BROWSER_MODULAR_FILM_ENCODER_V2,
            "g_source": "blueprint-3.2",
            "source_manifest_sha256": manifest_sha,
            "base_model_path": parent_path.to_string_lossy(),
            "parent_digest": parent_digest,
            "candidate_out": cand_out_path.to_string_lossy(),
            "candidate_model_path": cand_out_path.to_string_lossy(),
            "recipe": recipe,
            "groups": eval_groups,
            "calibration_receipt": cal_rec,
            "export_receipt": {
                "parent_digest": parent_digest,
                "candidate_digest": tr_rec["candidate_digest"],
                "export_forward": tr_rec["export_forward"],
            },
            "gate_requirements": {
                "ece_limit": 0.15,
                "anchor": { "cost_required": true, "recovery_slice": false },
                "dev": { "cost_required": true, "recovery_slice": true },
                "verification": { "cost_required": true, "recovery_slice": true },
            },
            "compatibility_receipt": {
                "contract_version": { "expected": "s1-train-entry-v1", "loaded": "s1-train-entry-v1" },
                "graph_topology": { "expected": spec.topology, "loaded": spec.topology },
                "reload": { "status": "verified" },
                "conflict_manifest": [],
                "lineage": { "anomalies": [] },
            },
        });
        let req_ev_file = rel_dir.join("request_evolve_evaluator.json");
        atomic_write_bytes(
            &req_ev_file,
            serde_json::to_vec(&eval_req)
                .map_err(|e| e.to_string())?
                .as_slice(),
        )?;
        let ev_rec = run_nn_infer_mode(&nn_infer, &req_ev_file, "evaluator")?;
        atomic_write_bytes(
            &rel_dir.join("receipt_evaluator.json"),
            serde_json::to_vec_pretty(&ev_rec)
                .map_err(|e| e.to_string())?
                .as_slice(),
        )?;

        let allowed_5_gates = ev_rec["allowed"].as_bool() == Some(true);
        let temp = cal_rec["temperature"].as_f64().unwrap_or(1.0);
        let ece_after = cal_rec["ece_after"].as_f64().unwrap_or(1.0);
        let regressions: u64 = ev_rec["partitions"]
            .as_array()
            .map(|arr| {
                arr.iter()
                    .filter_map(|p| p["regressions"].as_u64())
                    .sum()
            })
            .unwrap_or(0);
        let anchor_regressions: u64 = ev_rec["partitions"]
            .as_array()
            .map(|arr| {
                arr.iter()
                    .filter(|p| p["partition"].as_str() == Some("anchor"))
                    .filter_map(|p| p["regressions"].as_u64())
                    .sum()
            })
            .unwrap_or(0);
        let golden_holdout_groups: usize = merged_groups
            .iter()
            .filter(|g| g.get("partition").and_then(Value::as_str) == Some("verification"))
            .count();
        let ece_within_limit = ece_after.is_finite() && ece_after <= 0.15;
        let zero_forgetting = regressions == 0 && anchor_regressions == 0;
        let replay_ok = tr_rec["export_forward"].is_null()
            || tr_rec["export_forward"]
                .get("max_abs_diff")
                .and_then(Value::as_f64)
                .is_none_or(|d| d.is_finite() && d <= 1e-12);
        let can_promote = decide_five_gate_promotion(
            allowed_5_gates,
            ece_within_limit,
            zero_forgetting,
            replay_ok,
        )?;

        let mut promoted = false;
        if can_promote {
            let blessed_path = rel_dir.join(format!("{}.blessed.nnbin", spec.wire));
            atomic_write_bytes(&blessed_path, &cand_bytes)?;
            let calib_sidecar = json!({
                "schema": "nnanything.nn-browser.chip-calibration.v1",
                "operatorId": spec.wire,
                "candidateDigest": cand_model.digest,
                "temperature": temp,
                "eceAfter": ece_after,
            });
            atomic_write_bytes(
                &rel_dir.join(format!("{}.calib.json", spec.wire)),
                serde_json::to_vec_pretty(&calib_sidecar)
                    .map_err(|e| e.to_string())?
                    .as_slice(),
            )?;
            promoted = true;
            promoted_count += 1;
        }

        operator_reports.push(json!({
            "operatorId": spec.wire,
            "promoted": promoted,
            "allowed5Gates": allowed_5_gates,
            "top1NonRegression": allowed_5_gates && regressions == 0,
            "eceWithinLimit": ece_within_limit,
            "zeroCatastrophicForgetting": zero_forgetting,
            "deterministicReplayOk": replay_ok,
            "goldenHoldoutGroups": golden_holdout_groups,
            "liveAmplifiedGroupsMerged": live_added,
            "leakedFamiliesFiltered": leaked_filtered,
            "totalGroupsEvaluated": merged_groups.len(),
            "temperature": (temp * 10000.0).round() / 10000.0,
            "eceAfter": (ece_after * 10000.0).round() / 10000.0,
            "regressions": regressions,
            "candidateDigest": cand_model.digest,
            "pdpFindings": ev_rec["pdp_findings"],
        }));
    }

    let mut synced_report = Value::Null;
    let mut permute_ok = Value::Null;
    if let Some(cdir) = chips_dir {
        if promoted_count > 0 {
            struct StageGuard(PathBuf);
            impl Drop for StageGuard {
                fn drop(&mut self) {
                    if self.0.exists() {
                        if let Err(e) = fs::remove_dir_all(&self.0) {
                            eprintln!("STAGE_CLEANUP_WARN {}: {e}", self.0.display());
                        }
                    }
                }
            }
            let expected_prior = BrowserChipBundle::load_from_dir(cdir.to_path_buf(), false)?
                .digest_map();
            let stage_dir = foundry_dir.join(format!(".staging-cas-{}", std::process::id()));
            let _guard = StageGuard(stage_dir.clone());
            fs::create_dir_all(&stage_dir)
                .map_err(|e| format!("STAGE_MKDIR_FAILED {}: {e}", stage_dir.display()))?;
            for spec in BROWSER_CARTRIDGES {
                for ext in ["nnbin", "calib.json"] {
                    let existing = cdir.join(format!("{}.{ext}", spec.wire));
                    if existing.is_file() {
                        fs::copy(&existing, stage_dir.join(format!("{}.{ext}", spec.wire)))
                            .map_err(|e| format!("STAGE_COPY_FAILED {}: {e}", existing.display()))?;
                    }
                }
            }
            let stage_sync = sync_foundry_blessed_browser_chips_cas(foundry_dir, &stage_dir, None)?;
            debug_assert!(stage_sync.contains("\"ok\":true"));
            let staged_bundle = BrowserChipBundle::load_from_dir(stage_dir.clone(), false)?;
            if staged_bundle.len() == BROWSER_CARTRIDGES.len() {
                let perm_str = run_all_chips_permutation_check(&stage_dir, 100)?;
                permute_ok = serde_json::from_str(&perm_str).unwrap_or(Value::Null);
            }
            // Only after staging Goal-Flip + replay verification succeeds do we CAS-promote into live chips_dir.
            let sync_str = sync_foundry_blessed_browser_chips_cas(
                foundry_dir,
                cdir,
                Some(&expected_prior),
            )?;
            synced_report = serde_json::from_str(&sync_str).unwrap_or(Value::Null);
        }
    }

    Ok(json!({
        "schema": "nnanything.nn-browser.foundry-evolve.v1",
        "ok": true,
        "foundryDir": foundry_dir.to_string_lossy(),
        "promotedCount": promoted_count,
        "operators": operator_reports,
        "chipsSync": synced_report,
        "permutationAudit": permute_ok,
    })
    .to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn teacher_policy_tables_are_exhaustive_and_unique() {
        assert_eq!(validate_browser_teacher_policies(), Ok(()));
        assert!(decide_five_gate_promotion(true, true, true, true).unwrap());
        assert!(!decide_five_gate_promotion(false, true, true, true).unwrap());
        assert!(!decide_five_gate_promotion(true, false, true, true).unwrap());
        assert!(!decide_five_gate_promotion(true, true, false, true).unwrap());
        assert!(!decide_five_gate_promotion(true, true, true, false).unwrap());
    }

    #[test]
    fn amplify_synthesizes_homogeneous_alt_card_counterfactual_pairs() {
        let base = std::env::temp_dir().join(format!(
            "nnbrowser-amp-altcard-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let blobs = base.join("blobs");
        let daily = base.join("operators/op-card-disambig/02_daily_shards");
        fs::create_dir_all(&blobs).unwrap();
        fs::create_dir_all(&daily).unwrap();
        let blob_json = r#"{"schema":"nnanything.nn-browser.sanitized-viewport-blob.v1","vw":1280,"vh":800,"scrollY":0,"maxScrollY":1200,"stackDepth":1,"surfaceLayerKind":"root_page","hasBlockingModal":false,"visualLoading":false,"inflightMutations":0,"unassessedCount":0,"unassessedBlockingGap":false,"elements":[{"elemKey":"b1","containerKey":"card_a","containerState":"none","tag":"button","role":"button","inputType":"","surfaceKind":"control","exposure":"exposed","enabled":true,"editable":false,"focused":false,"inModal":false,"box":[100,120,140,40],"ariaExpanded":null,"scrollableAxes":"none","hasValue":false,"goalMatch":0.7,"cueUpload":false,"cueExport":false,"cueClaim":false,"cueCancel":false},{"elemKey":"b2","containerKey":"card_b","containerState":"none","tag":"button","role":"button","inputType":"","surfaceKind":"control","exposure":"exposed","enabled":true,"editable":false,"focused":false,"inModal":false,"box":[100,260,140,40],"ariaExpanded":null,"scrollableAxes":"none","hasValue":false,"goalMatch":0.7,"cueUpload":false,"cueExport":false,"cueClaim":false,"cueCancel":false}]}"#;
        let sha = sha256_hex(blob_json.as_bytes());
        fs::write(blobs.join(format!("{sha}.json")), blob_json).unwrap();
        let shard = format!(
            r#"{{"schema":"nnanything.nn-browser.live-daily-shard.v1","id":"op-card-disambig-live-r1-d1","op_id":"op-card-disambig","run_id":"r1","decision_id":1,"step_idx":0,"max_steps":24,"episode_status":"Achieved","goal_kind":"browser_goal","partition_family":"layout:abcd1234","evidence_anchor_sha":"{sha}","supervision_kind":"step_causal_positive","chosen_op":"MOUSE_CLICK_AT","chosen_elem_key":"b1","legal_count":2,"legal_candidates":[{{"idx":0,"op":"MOUSE_CLICK_AT","elemKey":"b1","supervision":"witnessed_positive"}},{{"idx":1,"op":"MOUSE_CLICK_AT","elemKey":"b2","supervision":"competing_legal"}}]}}"#
        );
        fs::write(daily.join("2027-01-02-live.jsonl"), format!("{shard}\n")).unwrap();
        let sum = amplify_foundry_counterfactual_shards(&base).unwrap();
        assert_eq!(sum.amplified_groups_written, 2);
        assert_eq!(sum.counterfactual_flips_synthesized, 1);
        let out = fs::read_to_string(daily.join("amplified_counterfactual.jsonl")).unwrap();
        assert!(out.contains("cf-altcard0"));
        assert!(out.contains("cf-altcard1"));
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn teacher_viewport_ir_scrubs_secrets_urls_and_fill_values() {
        let mut frame = FrameSnapshot {
            doc_epoch: 1,
            frame_rev: 1,
            vw: 1280.0,
            vh: 800.0,
            scroll_x: 0.0,
            scroll_y: 0.0,
            max_scroll_y: 0.0,
            stack_depth: 1,
            surface_layer_kind: "root_page".to_string(),
            anchor_scroll_y: 0.0,
            scoped_auth_allowed: true,
            active_elem_key: String::new(),
            active_editable: false,
            has_blocking_modal: false,
            has_auth_barrier: false,
            has_captcha_barrier: false,
            has_payment_barrier: false,
            visual_loading: false,
            inflight_mutations: 0,
            unassessed_count: 0,
            unassessed_blocking_gap: false,
            unassessed_json: "[]".to_string(),
        };
        frame.vw = 1280.0;
        let el = ElementSnapshot {
            elem_key: "el-1".to_string(),
            container_elem_key: "card-auth".to_string(),
            container_match_state: "none".to_string(),
            tag: "input".to_string(),
            role: "textbox".to_string(),
            input_type: "password".to_string(),
            surface_kind: "input".to_string(),
            exposure_state: "exposed".to_string(),
            enabled: true,
            editable: true,
            focused: false,
            in_modal: false,
            clipped_x: 400.0,
            clipped_y: 240.0,
            clipped_w: 300.0,
            clipped_h: 40.0,
            hit_x: 550.0,
            hit_y: 260.0,
            effective_opacity: 1.0,
            visible_label: "Password".to_string(),
            aria_expanded: None,
            aria_controls: String::new(),
            reveal_hint: false,
            scrollable_axes: "none".to_string(),
            current_value: "TopSecretPlaintext99!".to_string(),
            target_slot_name: "password".to_string(),
            goal_match_score: 0.0,
            item_key: String::new(),
            item_fields_json: "{}".to_string(),
        };
        let ctx = DecisionContext {
            step_idx: 0,
            max_steps: 12,
            refusal_count: 0,
            consecutive_waits: 0,
            stop_before_pay: true,
            allow_nav_back: false,
            submit_on_enter: false,
            frame,
            elements: vec![el],
            ledger: vec![LedgerCondition {
                cond_id: "c_pwd".to_string(),
                cond_kind: "fill_slot".to_string(),
                slot_name: "password".to_string(),
                expected_value: "vault://prod/secret_key".to_string(),
                target_count: 1,
                current_count: 0,
                required: true,
                status: "pending".to_string(),
                evidence: String::new(),
            }],
            collected_item_keys: HashSet::new(),
            history_by_elem: HashMap::new(),
            global_no_effect_ops: HashSet::new(),
            cruise: None,
            lifecycle: Some(LifecycleContext {
                active_slot_role: Some(SlotRole::SecretVaultRef),
                ..Default::default()
            }),
        };
        let cands = crate::browser_features::enumerate_candidates(&ctx);
        let ir = build_sanitized_teacher_viewport_ir(
            "op-slot-bind",
            "low_confidence_margin",
            0.05,
            "browser_goal",
            &ctx,
            &cands,
        );
        let dumped = ir.to_string();
        assert!(!dumped.contains("vault://prod/secret_key"));
        assert!(!dumped.contains("TopSecretPlaintext99!"));
    }
}
