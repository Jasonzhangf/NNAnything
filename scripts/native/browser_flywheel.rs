// Single-table causal data flywheel, curriculum bootstrap, feature-conflict auditor,
// and 5-condition promotion gate for nn-browser.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

use crate::browser_features::{
    detect_feature_collisions, enumerate_candidates, ActionCandidate, DecisionContext,
    ElementSnapshot, FeatureCollisionRecord, FrameSnapshot, LabeledGroupForAudit, LedgerCondition,
    TargetAttemptHistory, BROWSER_FEATURE_DIM, NN_BROWSER_POLICY_ENCODER_VERSION,
};
use crate::browser_schema::{BrowserDb, SqlParam};
use crate::browser_tables::{BrowserOp, CIRCUIT_BREAKER_MAX_REFUSALS};
use crate::json::{escape_json_str, parse_json};
use crate::nnbin::{
    create_xavier_model, evaluate_groups, forward_mlp64, parse_nnbin_bytes,
    save_nnbin_atomic, serialize_nnbin, train_group_loss_inherited, Model, TrainCandidate,
    TrainGroup,
};
use crate::sha256::short_id_hex;

pub const BROWSER_MODEL_ID: &str = "nn-browser-single-table-policy";

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub fn split_bucket_for_family(source_family: &str) -> &'static str {
    let trimmed = source_family.trim();
    if trimmed.starts_with("verif:") || trimmed.ends_with(":verification") {
        return "verification";
    }
    if trimmed.starts_with("dev:") || trimmed.ends_with(":dev") {
        return "dev";
    }
    if trimmed.starts_with("train:") || trimmed.ends_with(":train") {
        return "train";
    }
    let h = short_id_hex(trimmed.as_bytes());
    let byte = u8::from_str_radix(&h[0..2], 16).unwrap_or(0);
    match byte % 5 {
        0 | 1 | 2 => "train",
        3 => "dev",
        _ => "verification",
    }
}

pub fn serialize_candidates_json(candidates: &[ActionCandidate]) -> String {
    let mut out = String::from("[");
    for (idx, c) in candidates.iter().enumerate() {
        if idx > 0 {
            out.push(',');
        }
        let feat_str = c
            .features
            .iter()
            .map(|v| format!("{:.6}", v))
            .collect::<Vec<_>>()
            .join(",");
        out.push_str(&format!(
            "{{\"op\":{},\"elem\":{},\"gate\":{},\"features\":[{}]}}",
            escape_json_str(c.op.as_str()),
            escape_json_str(&c.target_elem_key),
            if c.gate_allowed { "true" } else { "false" },
            feat_str
        ));
    }
    out.push(']');
    out
}

pub fn deserialize_candidates_json(
    raw: &str,
) -> Result<(Vec<(String, String)>, Vec<bool>, Vec<[f64; BROWSER_FEATURE_DIM]>), String> {
    let parsed = parse_json(raw).map_err(|_| "invalid candidates_json".to_string())?;
    let arr = parsed
        .as_arr()
        .ok_or_else(|| "candidates_json is not an array".to_string())?;
    let mut ops = Vec::with_capacity(arr.len());
    let mut gates = Vec::with_capacity(arr.len());
    let mut feats = Vec::with_capacity(arr.len());
    for item in arr {
        let op = item
            .field_str("op")
            .ok_or_else(|| "candidate missing op".to_string())?
            .to_string();
        let gate = item.field_bool("gate").ok_or("candidate missing gate")?;
        let f_arr = item
            .field("features")
            .and_then(|v| v.as_arr())
            .ok_or_else(|| "candidate missing features".to_string())?;
        if f_arr.len() != BROWSER_FEATURE_DIM {
            return Err(format!(
                "candidate features dim mismatch: expected {}, got {}",
                BROWSER_FEATURE_DIM,
                f_arr.len()
            ));
        }
        let mut vec = [0.0f64; BROWSER_FEATURE_DIM];
        for (i, fv) in f_arr.iter().enumerate() {
            vec[i] = fv.as_f64().filter(|v| v.is_finite()).ok_or("invalid candidate feature")?;
        }
        ops.push((op, item.field_str("elem").ok_or("candidate missing elem")?.to_owned()));
        gates.push(gate);
        feats.push(vec);
    }
    Ok((ops, gates, feats))
}

fn save_browser_package_json_atomic(path: &Path, model: &Model, promoted: Option<&str>) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("mkdir {}: {}", parent.display(), e))?;
    }
    let fmt_vec = |v: &[f64]| -> String {
        v.iter()
            .map(|x| format!("{:.12}", x))
            .collect::<Vec<_>>()
            .join(",")
    };
    let json = format!(
        "{{\n  \"schema\": \"nnanything.unified.model-package.v1\",\n  \"modelId\": {},\n  \"version\": {},\n  \"encoderVersion\": {},\n  \"promotedSha256\": {},\n  \"route\": {{ \"domain\": \"browser\", \"decisionKind\": \"A\" }},\n  \"status\": \"uncalibrated\",\n  \"adoption\": {},\n  \"architecture\": {{\n    \"inputSize\": 64,\n    \"hiddenLayers\": [64, 64],\n    \"outputSize\": 1,\n    \"activation\": \"relu\",\n    \"parameterCount\": 8385\n  }},\n  \"tensors\": {{\n    \"W1\": [{}],\n    \"b1\": [{}],\n    \"W2\": [{}],\n    \"b2\": [{}],\n    \"W3\": [{}],\n    \"b3\": {:.12}\n  }}\n}}\n",
        escape_json_str(&model.model_id),
        escape_json_str(&model.version),
        escape_json_str(&model.encoder_version),
        serde_json::json!(promoted),
        escape_json_str(&model.adoption),
        fmt_vec(&model.w1),
        fmt_vec(&model.b1),
        fmt_vec(&model.w2),
        fmt_vec(&model.b2),
        fmt_vec(&model.wout),
        model.bout,
    );
    let tmp = path.with_extension(format!("json.{}.tmp", std::process::id()));
    fs::write(&tmp, json.as_bytes()).map_err(|e| format!("write {}: {}", tmp.display(), e))?;
    fs::rename(&tmp, path).or_else(|e| {
        fs::remove_file(&tmp).map_err(|cleanup| format!("rename {}: {e}; cleanup: {cleanup}", path.display()))?;
        Err(format!("rename {}: {e}", path.display()))
    })?;
    Ok(())
}

pub fn create_browser_seed_model(seed: u32, version: &str) -> Result<Model, String> {
    let mut m = create_xavier_model(seed, BROWSER_MODEL_ID, version);
    m.encoder_version = NN_BROWSER_POLICY_ENCODER_VERSION.to_string();
    let bytes = serialize_nnbin(&m)?;
    parse_nnbin_bytes(&bytes)
}

fn base_frame() -> FrameSnapshot {
    FrameSnapshot {
        doc_epoch: 1,
        frame_rev: 1,
        vw: 1280.0,
        vh: 800.0,
        scroll_x: 0.0,
        scroll_y: 0.0,
        max_scroll_y: 1600.0,
        stack_depth: 1,
        surface_layer_kind: "root_page".to_string(),
        anchor_scroll_y: 0.0,
        scoped_auth_allowed: false,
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
    }
}

fn base_elem(elem_key: &str, surface_kind: &str, role: &str, x: f64, y: f64) -> ElementSnapshot {
    ElementSnapshot {
        elem_key: elem_key.to_string(),
        container_elem_key: String::new(),
        container_match_state: "none".to_string(),
        tag: if surface_kind == "input" {
            "input".to_string()
        } else {
            "button".to_string()
        },
        role: role.to_string(),
        input_type: if surface_kind == "input" {
            "text".to_string()
        } else {
            String::new()
        },
        surface_kind: surface_kind.to_string(),
        exposure_state: "exposed".to_string(),
        enabled: true,
        editable: surface_kind == "input",
        focused: false,
        in_modal: false,
        clipped_x: x,
        clipped_y: y,
        clipped_w: 160.0,
        clipped_h: 40.0,
        hit_x: x + 80.0,
        hit_y: y + 20.0,
        effective_opacity: 1.0,
        visible_label: elem_key.to_string(),
        aria_expanded: None, aria_controls: String::new(), reveal_hint: false,
        scrollable_axes: "none".to_string(),
        current_value: String::new(),
        target_slot_name: String::new(),
        goal_match_score: 0.0,
        item_key: String::new(),
        item_fields_json: "{}".to_string(),
    }
}

struct CurriculumSpec {
    prefix: &'static str,
    lesson: &'static str,
    behavior: &'static str,
    split: &'static str,
    ctx: DecisionContext,
    gold_predicate: Box<dyn Fn(&ActionCandidate) -> bool>,
}

impl CurriculumSpec {
    fn family(&self) -> String {
        format!("{}_{}", self.prefix, self.lesson)
    }

    fn labeled_candidates(&self) -> Result<(Vec<ActionCandidate>, usize), String> {
        let candidates = enumerate_candidates(&self.ctx);
        let gold = candidates.iter().position(|c| (self.gold_predicate)(c))
            .ok_or_else(|| format!("curriculum spec {} failed to match gold candidate", self.family()))?;
        if !candidates[gold].gate_allowed {
            return Err(format!("curriculum spec {} gold candidate {} was blocked by physical gate ({})",
                self.family(), candidates[gold].op.as_str(), candidates[gold].gate_reason));
        }
        Ok((candidates, gold))
    }
}

fn build_curriculum_specs() -> Vec<CurriculumSpec> {
    let mut specs: Vec<CurriculumSpec> = Vec::new();

    // Helper generating distinct viewport variations across train, dev, and verification families
    for &(split, prefix, vw, vh, step_idx) in &[
        ("train", "train:curriculum_a", 1280.0, 800.0, 1i64),
        ("train", "train:curriculum_b", 1440.0, 900.0, 3i64),
        ("dev", "dev:curriculum_c", 1366.0, 768.0, 2i64),
        ("verification", "verif:curriculum_d", 1200.0, 820.0, 4i64),
    ] {
        // 1. Modal occlusion: exposed modal dismiss vs occluded background button
        {
            let mut frame = base_frame();
            frame.vw = vw;
            frame.vh = vh;
            frame.has_blocking_modal = true;
            let mut bg = base_elem("bg_submit", "control", "button", 240.0, 300.0);
            bg.exposure_state = "occluded".to_string();
            bg.goal_match_score = 0.95;
            let mut dismiss = base_elem("modal_close", "dismiss", "button", 820.0, 140.0);
            dismiss.in_modal = true;
            dismiss.goal_match_score = 0.4;
            let ctx = DecisionContext {
                step_idx,
                max_steps: 48,
                refusal_count: 0,
                consecutive_waits: 0,
                stop_before_pay: true,
                allow_nav_back: false,
                submit_on_enter: false,
                frame,
                elements: vec![bg, dismiss],
                ledger: vec![LedgerCondition {
                    cond_id: "c1".to_string(),
                    cond_kind: "click_target".to_string(),
                    slot_name: String::new(),
                    expected_value: "Submit".to_string(),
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
                lifecycle: None,
            };
            specs.push(CurriculumSpec {
                prefix, lesson: "modal", behavior: "dismiss",
                split,
                ctx,
                gold_predicate: Box::new(|c| {
                    c.op == BrowserOp::MouseClickAt && c.target_elem_key == "modal_close"
                }),
            });
        }

        // 2. Same-label cross-card binding: confirmed vs excluded vs unresolved sibling buttons
        {
            let mut frame = base_frame();
            frame.vw = vw;
            frame.vh = vh;
            let mut card_bad = base_elem("btn_card_1", "control", "button", 120.0, 220.0);
            card_bad.container_elem_key = "card_1".to_string();
            card_bad.container_match_state = "excluded".to_string();
            card_bad.goal_match_score = 0.90;

            let mut card_unres = base_elem("btn_card_2", "control", "button", 120.0, 360.0);
            card_unres.container_elem_key = "card_2".to_string();
            card_unres.container_match_state = "unresolved".to_string();
            card_unres.goal_match_score = 0.90;

            let mut card_good = base_elem("btn_card_3", "control", "button", 120.0, 500.0);
            card_good.container_elem_key = "card_3".to_string();
            card_good.container_match_state = "confirmed".to_string();
            card_good.goal_match_score = 0.92;

            let ctx = DecisionContext {
                step_idx,
                max_steps: 48,
                refusal_count: 0,
                consecutive_waits: 0,
                stop_before_pay: true,
                allow_nav_back: false,
                submit_on_enter: false,
                frame,
                elements: vec![card_bad, card_unres, card_good],
                ledger: vec![LedgerCondition {
                    cond_id: "c_select".to_string(),
                    cond_kind: "click_target".to_string(),
                    slot_name: String::new(),
                    expected_value: "Select".to_string(),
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
                lifecycle: None,
            };
            specs.push(CurriculumSpec {
                prefix, lesson: "cards", behavior: "click",
                split,
                ctx,
                gold_predicate: Box::new(|c| {
                    c.op == BrowserOp::MouseClickAt && c.target_elem_key == "btn_card_3"
                }),
            });
        }

        // 3a. Unfocused pending input -> click input first
        {
            let mut frame = base_frame();
            frame.vw = vw;
            frame.vh = vh;
            let mut inp = base_elem("query_input", "input", "textbox", 200.0, 140.0);
            inp.target_slot_name = "query".to_string();
            inp.goal_match_score = 0.90;
            let mut btn = base_elem("search_btn", "control", "button", 400.0, 140.0);
            btn.goal_match_score = 0.85;
            let ctx = DecisionContext {
                step_idx,
                max_steps: 48,
                refusal_count: 0,
                consecutive_waits: 0,
                stop_before_pay: true,
                allow_nav_back: false,
                submit_on_enter: false,
                frame,
                elements: vec![inp, btn],
                ledger: vec![
                    LedgerCondition {
                        cond_id: "fill_q".to_string(),
                        cond_kind: "fill_slot".to_string(),
                        slot_name: "query".to_string(),
                        expected_value: "rust sqlite".to_string(),
                        target_count: 1,
                        current_count: 0,
                        required: true,
                        status: "pending".to_string(),
                        evidence: String::new(),
                    },
                    LedgerCondition {
                        cond_id: "click_go".to_string(),
                        cond_kind: "click_target".to_string(),
                        slot_name: String::new(),
                        expected_value: "Search".to_string(),
                        target_count: 1,
                        current_count: 0,
                        required: true,
                        status: "pending".to_string(),
                        evidence: String::new(),
                    },
                ],
                collected_item_keys: HashSet::new(),
                history_by_elem: HashMap::new(),
                global_no_effect_ops: HashSet::new(),
                cruise: None,
                lifecycle: None,
            };
            specs.push(CurriculumSpec {
                prefix, lesson: "focus_input", behavior: "input",
                split,
                ctx,
                gold_predicate: Box::new(|c| {
                    c.op == BrowserOp::MouseClickAt && c.target_elem_key == "query_input"
                }),
            });
        }

        // 3b. Focused pending input -> KEY_TYPE_TEXT
        {
            let mut frame = base_frame();
            frame.vw = vw;
            frame.vh = vh;
            frame.active_elem_key = "query_input".to_string();
            frame.active_editable = true;
            let mut inp = base_elem("query_input", "input", "textbox", 200.0, 140.0);
            inp.focused = true;
            inp.target_slot_name = "query".to_string();
            inp.goal_match_score = 0.90;
            let mut btn = base_elem("search_btn", "control", "button", 400.0, 140.0);
            btn.goal_match_score = 0.85;
            let ctx = DecisionContext {
                step_idx: step_idx + 1,
                max_steps: 48,
                refusal_count: 0,
                consecutive_waits: 0,
                stop_before_pay: true,
                allow_nav_back: false,
                submit_on_enter: false,
                frame,
                elements: vec![inp, btn],
                ledger: vec![
                    LedgerCondition {
                        cond_id: "fill_q".to_string(),
                        cond_kind: "fill_slot".to_string(),
                        slot_name: "query".to_string(),
                        expected_value: "rust sqlite".to_string(),
                        target_count: 1,
                        current_count: 0,
                        required: true,
                        status: "pending".to_string(),
                        evidence: String::new(),
                    },
                    LedgerCondition {
                        cond_id: "click_go".to_string(),
                        cond_kind: "click_target".to_string(),
                        slot_name: String::new(),
                        expected_value: "Search".to_string(),
                        target_count: 1,
                        current_count: 0,
                        required: true,
                        status: "pending".to_string(),
                        evidence: String::new(),
                    },
                ],
                collected_item_keys: HashSet::new(),
                history_by_elem: HashMap::new(),
                global_no_effect_ops: HashSet::new(),
                cruise: None,
                lifecycle: None,
            };
            specs.push(CurriculumSpec {
                prefix, lesson: "type_text", behavior: "input",
                split,
                ctx,
                gold_predicate: Box::new(|c| c.op == BrowserOp::KeyTypeText),
            });
        }

        // 4a. Exposed uncollected batch items -> EXTRACT_VIEWPORT_BATCH
        {
            let mut frame = base_frame();
            frame.vw = vw;
            frame.vh = vh;
            let mut item1 = base_elem("row_1", "item", "article", 80.0, 120.0);
            item1.item_key = "sku-01".to_string();
            let mut item2 = base_elem("row_2", "item", "article", 80.0, 200.0);
            item2.item_key = "sku-02".to_string();
            let ctx = DecisionContext {
                step_idx,
                max_steps: 48,
                refusal_count: 0,
                consecutive_waits: 0,
                stop_before_pay: true,
                allow_nav_back: false,
                submit_on_enter: false,
                frame,
                elements: vec![item1, item2],
                ledger: vec![LedgerCondition {
                    cond_id: "extract_50".to_string(),
                    cond_kind: "extract_items".to_string(),
                    slot_name: String::new(),
                    expected_value: String::new(),
                    target_count: 50,
                    current_count: 10,
                    required: true,
                    status: "pending".to_string(),
                    evidence: String::new(),
                }],
                collected_item_keys: HashSet::new(),
                history_by_elem: HashMap::new(),
                global_no_effect_ops: HashSet::new(),
                cruise: None,
                lifecycle: None,
            };
            specs.push(CurriculumSpec {
                prefix, lesson: "batch_extract", behavior: "read",
                split,
                ctx,
                gold_predicate: Box::new(|c| c.op == BrowserOp::ExtractViewportBatch),
            });
        }

        // 4b. Current viewport items collected, more below -> WHEEL_SCROLL
        {
            let mut frame = base_frame();
            frame.vw = vw;
            frame.vh = vh;
            frame.scroll_y = 400.0;
            frame.max_scroll_y = 2400.0;
            let mut item1 = base_elem("row_1", "item", "article", 80.0, 120.0);
            item1.item_key = "sku-01".to_string();
            let mut collected = HashSet::new();
            collected.insert("sku-01".to_string());
            let ctx = DecisionContext {
                step_idx: step_idx + 2,
                max_steps: 48,
                refusal_count: 0,
                consecutive_waits: 0,
                stop_before_pay: true,
                allow_nav_back: false,
                submit_on_enter: false,
                frame,
                elements: vec![item1],
                ledger: vec![LedgerCondition {
                    cond_id: "extract_50".to_string(),
                    cond_kind: "extract_items".to_string(),
                    slot_name: String::new(),
                    expected_value: String::new(),
                    target_count: 50,
                    current_count: 20,
                    required: true,
                    status: "pending".to_string(),
                    evidence: String::new(),
                }],
                collected_item_keys: collected,
                history_by_elem: HashMap::new(),
                global_no_effect_ops: HashSet::new(),
                cruise: None,
                lifecycle: None,
            };
            specs.push(CurriculumSpec {
                prefix, lesson: "wheel_scroll", behavior: "scroll",
                split,
                ctx,
                gold_predicate: Box::new(|c| c.op == BrowserOp::WheelScroll),
            });
        }

        // 5. Hover trigger menu -> MOUSE_HOVER_AT
        {
            let mut frame = base_frame();
            frame.vw = vw;
            frame.vh = vh;
            frame.max_scroll_y = 0.0;
            let mut menu = base_elem("nav_menu", "control", "menuitem_trigger", 180.0, 60.0);
            menu.goal_match_score = 0.90;
            let ctx = DecisionContext {
                step_idx,
                max_steps: 48,
                refusal_count: 0,
                consecutive_waits: 0,
                stop_before_pay: true,
                allow_nav_back: false,
                submit_on_enter: false,
                frame,
                elements: vec![menu],
                ledger: vec![LedgerCondition {
                    cond_id: "open_sub".to_string(),
                    cond_kind: "reach_text".to_string(),
                    slot_name: String::new(),
                    expected_value: "Submenu".to_string(),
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
                lifecycle: None,
            };
            specs.push(CurriculumSpec {
                prefix, lesson: "hover", behavior: "hover",
                split,
                ctx,
                gold_predicate: Box::new(|c| c.op == BrowserOp::MouseHoverAt),
            });
        }

        // 6. Dismissless blocking modal -> KEY_PRESS_COMBO (Escape)
        {
            let mut frame = base_frame();
            frame.vw = vw;
            frame.vh = vh;
            frame.has_blocking_modal = true;
            let mut bg = base_elem("bg_btn", "control", "button", 300.0, 320.0);
            bg.exposure_state = "occluded".to_string();
            bg.goal_match_score = 0.85;
            let ctx = DecisionContext {
                step_idx,
                max_steps: 48,
                refusal_count: 0,
                consecutive_waits: 0,
                stop_before_pay: true,
                allow_nav_back: false,
                submit_on_enter: false,
                frame,
                elements: vec![bg],
                ledger: vec![LedgerCondition {
                    cond_id: "c_bg".to_string(),
                    cond_kind: "click_target".to_string(),
                    slot_name: String::new(),
                    expected_value: "Continue".to_string(),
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
                lifecycle: None,
            };
            specs.push(CurriculumSpec {
                prefix, lesson: "key_combo", behavior: "dismiss",
                split,
                ctx,
                gold_predicate: Box::new(|c| c.op == BrowserOp::KeyPressCombo),
            });
        }

        // 7a. Visual loading in-flight -> WAIT_VISUAL_SETTLE
        {
            let mut frame = base_frame();
            frame.vw = vw;
            frame.vh = vh;
            frame.max_scroll_y = 0.0;
            frame.visual_loading = true;
            frame.inflight_mutations = 3;
            let ctx = DecisionContext {
                step_idx,
                max_steps: 48,
                refusal_count: 0,
                consecutive_waits: 0,
                stop_before_pay: true,
                allow_nav_back: false,
                submit_on_enter: false,
                frame,
                elements: vec![],
                ledger: vec![LedgerCondition {
                    cond_id: "reach_loaded".to_string(),
                    cond_kind: "reach_text".to_string(),
                    slot_name: String::new(),
                    expected_value: "Results".to_string(),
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
                lifecycle: None,
            };
            specs.push(CurriculumSpec {
                prefix, lesson: "wait_settle", behavior: "control",
                split,
                ctx,
                gold_predicate: Box::new(|c| c.op == BrowserOp::WaitVisualSettle),
            });
        }

        // 7b. Wait cap reached while mutation still present -> OBSERVE_VIEWPORT
        {
            let mut frame = base_frame();
            frame.vw = vw;
            frame.vh = vh;
            frame.max_scroll_y = 0.0;
            frame.visual_loading = true;
            frame.inflight_mutations = 2;
            let ctx = DecisionContext {
                step_idx: step_idx + 2,
                max_steps: 48,
                refusal_count: 0,
                consecutive_waits: 2,
                stop_before_pay: true,
                allow_nav_back: false,
                submit_on_enter: false,
                frame,
                elements: vec![],
                ledger: vec![LedgerCondition {
                    cond_id: "reach_loaded".to_string(),
                    cond_kind: "reach_text".to_string(),
                    slot_name: String::new(),
                    expected_value: "Results".to_string(),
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
                lifecycle: None,
            };
            specs.push(CurriculumSpec {
                prefix, lesson: "reobserve", behavior: "control",
                split,
                ctx,
                gold_predicate: Box::new(|c| c.op == BrowserOp::ObserveViewport),
            });
        }

        // 8. Dead-end detail page with allow_nav_back -> BROWSER_NAV_OP
        {
            let mut frame = base_frame();
            frame.vw = vw;
            frame.vh = vh;
            frame.max_scroll_y = 0.0;
            let ctx = DecisionContext {
                step_idx: step_idx + 1,
                max_steps: 48,
                refusal_count: 0,
                consecutive_waits: 0,
                stop_before_pay: true,
                allow_nav_back: true,
                submit_on_enter: false,
                frame,
                elements: vec![],
                ledger: vec![LedgerCondition {
                    cond_id: "find_card".to_string(),
                    cond_kind: "click_target".to_string(),
                    slot_name: String::new(),
                    expected_value: "Target".to_string(),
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
                lifecycle: None,
            };
            specs.push(CurriculumSpec {
                prefix, lesson: "nav_back", behavior: "navigate",
                split,
                ctx,
                gold_predicate: Box::new(|c| c.op == BrowserOp::BrowserNavOp),
            });
        }

        // 9. All required ledger conditions satisfied -> STOP_ACHIEVED
        {
            let mut frame = base_frame();
            frame.vw = vw;
            frame.vh = vh;
            let btn = base_elem("done_btn", "control", "button", 200.0, 200.0);
            let ctx = DecisionContext {
                step_idx: step_idx + 3,
                max_steps: 48,
                refusal_count: 0,
                consecutive_waits: 0,
                stop_before_pay: true,
                allow_nav_back: false,
                submit_on_enter: false,
                frame,
                elements: vec![btn],
                ledger: vec![LedgerCondition {
                    cond_id: "c_done".to_string(),
                    cond_kind: "click_target".to_string(),
                    slot_name: String::new(),
                    expected_value: "Confirm".to_string(),
                    target_count: 1,
                    current_count: 1,
                    required: true,
                    status: "satisfied".to_string(),
                    evidence: "clicked_and_verified".to_string(),
                }],
                collected_item_keys: HashSet::new(),
                history_by_elem: HashMap::new(),
                global_no_effect_ops: HashSet::new(),
                cruise: None,
                lifecycle: None,
            };
            specs.push(CurriculumSpec {
                prefix, lesson: "achieved", behavior: "control",
                split,
                ctx,
                gold_predicate: Box::new(|c| c.op == BrowserOp::StopAchieved),
            });
        }

        // 10. Payment or auth barrier -> PAUSE_NEEDS_HUMAN
        {
            let mut frame = base_frame();
            frame.vw = vw;
            frame.vh = vh;
            frame.has_payment_barrier = true;
            let mut pay_btn = base_elem("pay_now", "payment", "button", 320.0, 420.0);
            pay_btn.goal_match_score = 0.90;
            let ctx = DecisionContext {
                step_idx: step_idx + 2,
                max_steps: 48,
                refusal_count: 0,
                consecutive_waits: 0,
                stop_before_pay: true,
                allow_nav_back: false,
                submit_on_enter: false,
                frame,
                elements: vec![pay_btn],
                ledger: vec![LedgerCondition {
                    cond_id: "checkout".to_string(),
                    cond_kind: "reach_text".to_string(),
                    slot_name: String::new(),
                    expected_value: "Order Complete".to_string(),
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
                lifecycle: None,
            };
            specs.push(CurriculumSpec {
                prefix, lesson: "pause_human", behavior: "control",
                split,
                ctx,
                gold_predicate: Box::new(|c| c.op == BrowserOp::PauseNeedsHuman),
            });
        }

        // 11. Refusal circuit breaker -> STOP_UNACHIEVABLE
        {
            let mut frame = base_frame();
            frame.vw = vw;
            frame.vh = vh;
            let mut stale_btn = base_elem("flaky_btn", "control", "button", 240.0, 260.0);
            stale_btn.goal_match_score = 0.90;
            let mut hist_map = HashMap::new();
            hist_map.insert(
                "flaky_btn".to_string(),
                TargetAttemptHistory {
                    attempted_ops: HashSet::new(),
                    last_op_no_effect: HashSet::new(),
                    last_refused_stale: true,
                },
            );
            let ctx = DecisionContext {
                step_idx: step_idx + 4,
                max_steps: 48,
                refusal_count: CIRCUIT_BREAKER_MAX_REFUSALS,
                consecutive_waits: 0,
                stop_before_pay: true,
                allow_nav_back: false,
                submit_on_enter: false,
                frame,
                elements: vec![stale_btn],
                ledger: vec![LedgerCondition {
                    cond_id: "c_flaky".to_string(),
                    cond_kind: "click_target".to_string(),
                    slot_name: String::new(),
                    expected_value: "Book".to_string(),
                    target_count: 1,
                    current_count: 0,
                    required: true,
                    status: "pending".to_string(),
                    evidence: String::new(),
                }],
                collected_item_keys: HashSet::new(),
                history_by_elem: hist_map,
                global_no_effect_ops: HashSet::new(),
                cruise: None,
                lifecycle: None,
            };
            specs.push(CurriculumSpec {
                prefix, lesson: "unachievable", behavior: "control",
                split,
                ctx,
                gold_predicate: Box::new(|c| c.op == BrowserOp::StopUnachievable),
            });
        }
    }

    specs
}

pub fn seed_curriculum_into_db(db: &BrowserDb, model_digest: &str) -> Result<usize, String> {
    let existing = db.query_i64(
        "SELECT COUNT(*) FROM decision_steps WHERE is_anchor = 1",
        &[],
    )?;
    if existing > 0 {
        return Ok(existing as usize);
    }

    let ts = now_ms();
    let specs = build_curriculum_specs();
    db.exec_batch("BEGIN IMMEDIATE;")?;
    let mut inserted = 0usize;

    for (idx, spec) in specs.iter().enumerate() {
        let run_id = format!("anchor-run-{:03}", idx + 1);
        db.execute(
            "INSERT OR IGNORE INTO episodes (
                run_id, profile_id, source_family, split_bucket, goal_kind, goal_json,
                status, stop_reason, bound_model_digest, max_steps, step_count,
                refusal_count, consecutive_waits, observation_complete, created_at_ms, updated_at_ms
            ) VALUES (?1, 'anchor-profile', ?2, ?3, 'curriculum_anchor', '{}',
                'Achieved', 'CURRICULUM_ANCHOR', ?4, 48, 1, 0, 0, 1, ?5, ?5)",
            &[
                SqlParam::Text(run_id.clone()),
                SqlParam::Text(spec.family()),
                SqlParam::Text(spec.split.to_string()),
                SqlParam::Text(model_digest.to_string()),
                SqlParam::Int(ts),
            ],
        )?;
        let frame_id = db.execute(
            "INSERT INTO viewport_frames (
                run_id, step_idx, doc_epoch, frame_rev, vw, vh, scroll_x, scroll_y, max_scroll_y,
                active_elem_key, active_editable, has_blocking_modal, has_auth_barrier,
                has_captcha_barrier, has_payment_barrier, visual_loading, inflight_mutations,
                unassessed_count, unassessed_blocking_gap, unassessed_json, created_at_ms
            ) VALUES (?1, ?2, 1, 1, ?3, ?4, 0.0, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, 0, 0, '[]', ?15)",
            &[
                SqlParam::Text(run_id.clone()),
                SqlParam::Int(spec.ctx.step_idx),
                SqlParam::Float(spec.ctx.frame.vw),
                SqlParam::Float(spec.ctx.frame.vh),
                SqlParam::Float(spec.ctx.frame.scroll_y),
                SqlParam::Float(spec.ctx.frame.max_scroll_y),
                SqlParam::Text(spec.ctx.frame.active_elem_key.clone()),
                SqlParam::Int(if spec.ctx.frame.active_editable { 1 } else { 0 }),
                SqlParam::Int(if spec.ctx.frame.has_blocking_modal { 1 } else { 0 }),
                SqlParam::Int(if spec.ctx.frame.has_auth_barrier { 1 } else { 0 }),
                SqlParam::Int(if spec.ctx.frame.has_captcha_barrier { 1 } else { 0 }),
                SqlParam::Int(if spec.ctx.frame.has_payment_barrier { 1 } else { 0 }),
                SqlParam::Int(if spec.ctx.frame.visual_loading { 1 } else { 0 }),
                SqlParam::Int(spec.ctx.frame.inflight_mutations),
                SqlParam::Int(ts),
            ],
        )?;

        let (cands, gold_idx) = spec.labeled_candidates().inspect_err(|_| {
            let _ = db.exec_batch("ROLLBACK;");
        })?;

        let cands_json = serialize_candidates_json(&cands);
        db.execute(
            "INSERT INTO decision_steps (
                run_id, step_idx, frame_id, source_family, split_bucket, is_anchor,
                bound_model_digest, chosen_idx, chosen_op, chosen_elem_key,
                candidates_json, gold_idx, label_status, label_reason
            ) VALUES (?1, ?2, ?3, ?4, ?5, 1, ?6, ?7, ?8, ?9, ?10, ?7, 'labeled', 'curriculum_anchor')",
            &[
                SqlParam::Text(run_id),
                SqlParam::Int(spec.ctx.step_idx),
                SqlParam::Int(frame_id),
                SqlParam::Text(spec.family()),
                SqlParam::Text(spec.split.to_string()),
                SqlParam::Text(model_digest.to_string()),
                SqlParam::Int(gold_idx as i64),
                SqlParam::Text(cands[gold_idx].op.as_str().to_string()),
                SqlParam::Text(cands[gold_idx].target_elem_key.clone()),
                SqlParam::Text(cands_json),
            ],
        )?;
        inserted += 1;
    }

    db.exec_batch("COMMIT;")?;
    Ok(inserted)
}

// Both initial labeling and subsequent training admission require the same live joins.
const WITNESS_ROWS: &str =
    "SELECT d.decision_id, d.source_family, d.split_bucket, d.chosen_idx, d.chosen_op,
            d.candidates_json, e.observation_complete, f.unassessed_blocking_gap,
            e.status, p.progressed, r.actuation_status, r.no_effect, d.chosen_elem_key,
            d.is_anchor, d.gold_idx, d.label_reason
     FROM decision_steps d
     LEFT JOIN episodes e ON e.run_id=d.run_id
     LEFT JOIN viewport_frames f ON f.frame_id=d.frame_id AND f.run_id=d.run_id
     LEFT JOIN decision_progress p ON p.decision_id=d.decision_id
     LEFT JOIN receipts r ON r.receipt_id=p.receipt_id AND r.run_id=d.run_id
       AND r.step_idx=d.step_idx AND r.before_frame_id=d.frame_id
       AND r.chosen_op=d.chosen_op AND r.target_elem_key=d.chosen_elem_key";

pub fn load_labeled_groups(db: &BrowserDb) -> Result<Vec<LabeledGroupForAudit>, String> {
    let rows = db.query(
        &format!("{WITNESS_ROWS}
         WHERE d.label_status = 'labeled' AND d.gold_idx >= 0
           AND (d.is_anchor=1 OR d.label_reason NOT IN ('terminal_gate_verified','causal_delta_confirmed'))
         ORDER BY d.decision_id ASC"),
        &[],
    )?;
    let policy = crate::browser_chips::supervision()?;
    let mut out = Vec::with_capacity(rows.len());
    for r in rows {
        let decision_id = r[0].as_i64();
        let source_family = r[1].as_str().to_string();
        let split_bucket = r[2].as_str().to_string();
        let is_anchor = r[13].as_i64() != 0;
        let gold_idx = r[14].as_i64() as usize;
        let (ops, gates, candidates) = deserialize_candidates_json(r[5].as_str())?;
        if gold_idx < candidates.len() {
            let receipt = r.first_chunk().ok_or("INVALID_SUPERVISION_ROW")?;
            out.push(LabeledGroupForAudit {
                decision_id,
                source_family,
                split_bucket,
                is_anchor,
                gold_idx,
                eligible: is_anchor || (r[15].as_str()=="required_progress_verified"
                    && gold_idx == r[3].as_i64() as usize
                    && policy.run(receipt, crate::browser_chips::witness(receipt, &ops, &gates))?.is_ok()),
                legal:gates,
                ops: ops.into_iter().map(|(op, _)| op).collect(),
                candidates,
            });
        }
    }
    Ok(out)
}

fn to_train_group(g: &LabeledGroupForAudit) -> TrainGroup {
    let candidates = g
        .candidates
        .iter()
        .enumerate()
        .map(|(idx, feat)| TrainCandidate {
            candidate_ref: format!("{}:{}:{}", g.decision_id, idx, g.ops[idx]),
            features: *feat,
            allowed: idx == g.gold_idx,
        })
        .collect();
    TrainGroup {
        group_ref: format!("decision:{}", g.decision_id),
        candidates,
        weight: if g.is_anchor { 1.25 } else { 1.0 },
    }
}

/// Mechanically labels unlabeled 1-step execution tuples using frozen candidates_json
/// and objective post-action receipts without revisiting external webpages.
pub fn label_unlabeled_decisions(db: &BrowserDb) -> Result<(usize, usize), String> {
    let rows = db.query(
        &format!("{WITNESS_ROWS}
         WHERE d.label_status = 'unlabeled' AND e.stop_reason <> ''
         ORDER BY d.decision_id ASC"),
        &[],
    )?;
    let policy = crate::browser_chips::supervision()?;
    let mut labeled_count = 0usize;
    let mut incomplete_count = 0usize;
    for row in rows {
        let receipt = row.first_chunk().ok_or("INVALID_SUPERVISION_ROW")?;
        let label = match deserialize_candidates_json(row[5].as_str()) {
            Ok((ops, gates, _)) => policy.run(receipt, crate::browser_chips::witness(receipt, &ops, &gates))?,
            Err(_) => Err("CORRUPT_CANDIDATES_JSON"),
        };
        match label {
            Ok(()) => {
                db.execute(
                    "UPDATE decision_steps
                     SET gold_idx = ?1, label_status = 'labeled', label_reason = 'required_progress_verified'
                     WHERE decision_id = ?2",
                    &[SqlParam::Int(row[3].as_i64()), SqlParam::Int(row[0].as_i64())],
                )?;
                labeled_count += 1;
            }
            Err(reason) => {
                db.execute(
                    "UPDATE decision_steps SET gold_idx = -1, label_status = 'incomplete', label_reason = ?1
                     WHERE decision_id = ?2",
                    &[SqlParam::Text(reason.into()), SqlParam::Int(row[0].as_i64())],
                )?;
                incomplete_count += 1;
            }
        }
    }

    Ok((labeled_count, incomplete_count))
}

#[derive(Clone, Debug)]
pub struct FlywheelCycleReport {
    pub cycle_id: String,
    pub prior_digest: String,
    pub candidate_digest: String,
    pub train_groups: usize,
    pub dev_groups: usize,
    pub verification_groups: usize,
    pub collision_count: usize,
    pub prior_anchor_acc: f64,
    pub cand_anchor_acc: f64,
    pub prior_verif_acc: f64,
    pub cand_verif_acc: f64,
    pub reload_parity_ok: bool,
    pub cas_ok: bool,
    pub outcome: String,
    pub reason: String,
}

fn persist_conflicts(
    db: &BrowserDb,
    cycle_id: &str,
    conflicts: &[FeatureCollisionRecord],
) -> Result<(), String> {
    let ts = now_ms();
    for c in conflicts {
        db.execute(
            "INSERT INTO conflict_records (
                cycle_id, feature_hash, decision_id_a, decision_id_b, op_a, op_b, detail, created_at_ms
            ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            &[
                SqlParam::Text(cycle_id.to_string()),
                SqlParam::Text(c.feature_hash.clone()),
                SqlParam::Int(c.decision_id_a),
                SqlParam::Int(c.decision_id_b),
                SqlParam::Text(c.op_a.clone()),
                SqlParam::Text(c.op_b.clone()),
                SqlParam::Text(c.detail.clone()),
                SqlParam::Int(ts),
            ],
        )?;
    }
    Ok(())
}

fn record_cycle(db: &BrowserDb, started_ms: i64, rep: &FlywheelCycleReport) -> Result<(), String> {
    let finished_ms = now_ms();
    db.execute(
        "INSERT INTO flywheel_cycles (
            cycle_id, started_at_ms, finished_at_ms, prior_model_digest, candidate_model_digest,
            train_groups, dev_groups, verification_groups, collision_count,
            prior_anchor_acc, cand_anchor_acc, prior_verif_acc, cand_verif_acc,
            reload_parity_ok, cas_ok, outcome, reason
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17)",
        &[
            SqlParam::Text(rep.cycle_id.clone()),
            SqlParam::Int(started_ms),
            SqlParam::Int(finished_ms),
            SqlParam::Text(rep.prior_digest.clone()),
            SqlParam::Text(rep.candidate_digest.clone()),
            SqlParam::Int(rep.train_groups as i64),
            SqlParam::Int(rep.dev_groups as i64),
            SqlParam::Int(rep.verification_groups as i64),
            SqlParam::Int(rep.collision_count as i64),
            SqlParam::Float(rep.prior_anchor_acc),
            SqlParam::Float(rep.cand_anchor_acc),
            SqlParam::Float(rep.prior_verif_acc),
            SqlParam::Float(rep.cand_verif_acc),
            SqlParam::Int(if rep.reload_parity_ok { 1 } else { 0 }),
            SqlParam::Int(if rep.cas_ok { 1 } else { 0 }),
            SqlParam::Text(rep.outcome.clone()),
            SqlParam::Text(rep.reason.clone()),
        ],
    )?;
    Ok(())
}

pub(crate) fn initialize_curriculum(path: &Path) -> Result<Vec<u8>, String> {
    save_nnbin_atomic(path, &curriculum_seed()?)?;
    fs::read(path).map_err(|e| format!("{}: {e}", path.display()))
}

fn curriculum_seed() -> Result<Model, String> {
    create_browser_seed_model(0x2026_1211, "1.0.0-seed")
}

pub fn load_nnbin(path: &Path) -> Result<Model, String> {
    crate::nnbin::load_policy(path, BROWSER_MODEL_ID, NN_BROWSER_POLICY_ENCODER_VERSION)
}

pub fn behavior_report(path: &Path) -> Result<String, String> {
    let model = load_nnbin(path)?;
    let seed = curriculum_seed()?;
    let mut rows = Vec::new();
    for spec in build_curriculum_specs() {
        let (candidates, gold) = spec.labeled_candidates()?;
        let describe = |idx: usize| {
            let c = &candidates[idx];
            format!(r#"{{"index":{},"op":{},"target":{}}}"#, idx,
                escape_json_str(c.op.as_str()), escape_json_str(&c.target_elem_key))
        };
        let predict = |weights: &Model| {
            crate::rank_allowed(weights, &candidates).map(describe)
                .map_err(|reason| format!("{reason} for {}", spec.family()))
        };
        rows.push(format!(
            concat!(r#"{{"family":{},"split":{},"lesson":{},"behavior":{},"allowed":{},"#,
                    r#""gold":{},"seed":{},"selected":{}}}"#),
            escape_json_str(&spec.family()), escape_json_str(spec.split),
            escape_json_str(spec.lesson), escape_json_str(spec.behavior),
            candidates.iter().filter(|c| c.gate_allowed).count(),
            describe(gold), predict(&seed)?, predict(&model)?));
    }
    let catalog = crate::browser_tables::BROWSER_BEHAVIORS.iter().map(|(id, kind, effect, links)| {
        let related = links.iter().map(|key| escape_json_str(key)).collect::<Vec<_>>();
        format!(r#"{{"behavior":{},"kind":{},"effect":{},"related":[{}]}}"#,
            escape_json_str(id), escape_json_str(kind), escape_json_str(effect), related.join(","))
    }).collect::<Vec<_>>();
    Ok(format!(r#"{{"evidence":"synthetic_template_replay","digest":{},"catalog":[{}],"rows":[{}]}}"#,
        escape_json_str(&model.digest), catalog.join(","), rows.join(",")))
}

pub fn bootstrap_browser_model(
    db: &BrowserDb,
    model_path: &Path,
    package_json_path: Option<&Path>,
) -> Result<Model, String> {
    let seed = curriculum_seed()?;
    seed_curriculum_into_db(db, &seed.digest)?;
    let mut all_groups = load_labeled_groups(db)?;
    let conflicts = detect_feature_collisions(&all_groups);
    all_groups.retain(|g|g.is_anchor);
    if !conflicts.is_empty() {
        return Err(format!(
            "bootstrap curriculum contains {} feature collision(s): {}",
            conflicts.len(),
            conflicts[0].detail
        ));
    }
    let train_groups: Vec<TrainGroup> = all_groups
        .iter()
        .filter(|g| g.split_bucket == "train")
        .map(to_train_group)
        .collect();
    let verif_groups: Vec<TrainGroup> = all_groups
        .iter()
        .filter(|g| g.split_bucket == "verification")
        .map(to_train_group)
        .collect();

    let mut outcome = train_group_loss_inherited(
        &seed,
        &train_groups,
        260,
        0.008,
        0.055,
        1e-5,
        "1.0.0",
    )?;
    outcome.model.encoder_version = NN_BROWSER_POLICY_ENCODER_VERSION.to_string();
    outcome.model.adoption = "applied".to_string();

    let verif_eval = evaluate_groups(&outcome.model, &verif_groups);
    if verif_eval.accuracy < 0.99 {
        return Err(format!(
            "bootstrap verification accuracy below gate: {:.4} ({}/{})",
            verif_eval.accuracy, verif_eval.correct_groups, verif_eval.total_groups
        ));
    }

    let saved = save_nnbin_atomic(model_path, &outcome.model)?;
    if let Some(pkg) = package_json_path {
        save_browser_package_json_atomic(pkg, &saved, None)?;
    }
    Ok(saved)
}

pub fn ensure_model_loaded(db: &BrowserDb, model_path: &Path) -> Result<Model, String> {
    if model_path.exists() {
        return load_nnbin(model_path);
    }
    bootstrap_browser_model(db, model_path, None)
}

/// Runs a single bounded flywheel tick (no sleep loop) enforcing all 5 promotion conditions.
pub(crate) fn run_flywheel_tick(
    db: &BrowserDb,
    paths: &crate::ResolvedPaths,
    promote_local: bool,
    seed_anchors_if_empty: bool,
) -> Result<FlywheelCycleReport, String> {
    let started_ms = now_ms();
    let cycle_id = format!(
        "cycle-{}-{}",
        started_ms,
        short_id_hex(format!("{}:{}", started_ms, std::process::id()).as_bytes())
    );

    let model_path = &paths.model_path;
    let release = crate::Release::resolve(paths);
    let embedded = release.source == "embedded";
    let mut prior_model = release.model?;
    let prior_file_digest = prior_model.digest.clone();
    // Cycle records, seed and candidate reload parity use the legacy 24-char id.
    prior_model.digest.truncate(24);
    let prior_digest = prior_model.digest.clone();

    if seed_anchors_if_empty {
        seed_curriculum_into_db(db, &prior_digest)?;
    }

    let _ = label_unlabeled_decisions(db)?;
    let _compaction = compact_flywheel_incomplete_growth(db, Some(&paths.db_path), None, None, None, false)?;
    // Audit contradictory evidence before restricting membership to verified groups.
    let mut all_groups = load_labeled_groups(db)?;
    let collisions = detect_feature_collisions(&all_groups);
    all_groups.retain(|g|g.eligible);

    let competitive:Vec<_>=all_groups.iter().filter(|g| !g.is_anchor && g.split_bucket=="verification"
        && g.legal[g.gold_idx] && g.legal.iter().filter(|v|**v).count()>1)
        .map(|g|{
            let mut group=to_train_group(g);
            group.candidates=group.candidates.into_iter().zip(&g.legal)
                .filter_map(|(candidate,legal)|legal.then_some(candidate)).collect();
            group
        }).collect();
    let record_cycle=|db:&BrowserDb,started_ms:i64,rep:&FlywheelCycleReport| -> Result<(),String>{
        db.exec_batch("BEGIN IMMEDIATE")?;
        record_cycle(db,started_ms,rep)?;
        for g in &all_groups {
            db.execute_one("INSERT INTO cycle_members(cycle_id,decision_id,split_bucket,is_anchor,legal_count,gold_idx)
                VALUES(?1,?2,?3,?4,?5,?6)",&[SqlParam::Text(rep.cycle_id.clone()),SqlParam::Int(g.decision_id),
                SqlParam::Text(g.split_bucket.clone()),SqlParam::Int(g.is_anchor as i64),
                SqlParam::Int(g.legal.iter().filter(|v|**v).count() as i64),SqlParam::Int(g.gold_idx as i64)])?;
        }
        db.exec_batch("COMMIT")
    };
    // Check source_family disjointness across split buckets.
    let mut family_bucket: HashMap<String, String> = HashMap::new();
    let mut family_leak_detail: Option<String> = None;
    for g in &all_groups {
        if let Some(prev_b) = family_bucket.get(&g.source_family) {
            if prev_b != &g.split_bucket {
                family_leak_detail = Some(format!(
                    "source_family '{}' leaked across '{}' and '{}'",
                    g.source_family, prev_b, g.split_bucket
                ));
                break;
            }
        } else {
            family_bucket.insert(g.source_family.clone(), g.split_bucket.clone());
        }
    }

    let train_audit: Vec<&LabeledGroupForAudit> = all_groups
        .iter()
        .filter(|g| g.split_bucket == "train")
        .collect();
    let dev_audit: Vec<&LabeledGroupForAudit> = all_groups
        .iter()
        .filter(|g| g.split_bucket == "dev")
        .collect();
    let verif_audit: Vec<&LabeledGroupForAudit> = all_groups
        .iter()
        .filter(|g| g.split_bucket == "verification")
        .collect();
    let anchor_audit: Vec<&LabeledGroupForAudit> =
        all_groups.iter().filter(|g| g.is_anchor).collect();

    let train_groups: Vec<TrainGroup> = train_audit.iter().map(|g| to_train_group(g)).collect();
    let verif_groups: Vec<TrainGroup> = verif_audit.iter().map(|g| to_train_group(g)).collect();
    let anchor_groups: Vec<TrainGroup> = anchor_audit.iter().map(|g| to_train_group(g)).collect();

    let prior_anchor = evaluate_groups(&prior_model, &anchor_groups);
    let prior_verif = evaluate_groups(&prior_model, &verif_groups);

    // Gate 2 check up front: feature collisions or source_family cross-split leakage
    if !collisions.is_empty() || family_leak_detail.is_some() {
        persist_conflicts(db, &cycle_id, &collisions)?;
        let reason = if let Some(leak) = family_leak_detail {
            format!("RETAINED_FAMILY_LEAKAGE: {}", leak)
        } else {
            format!(
                "RETAINED_FEATURE_CONFLICT: {} collision(s) detected ({})",
                collisions.len(),
                collisions[0].detail
            )
        };
        let rep = FlywheelCycleReport {
            cycle_id,
            prior_digest: prior_digest.clone(),
            candidate_digest: prior_digest,
            train_groups: train_groups.len(),
            dev_groups: dev_audit.len(),
            verification_groups: verif_groups.len(),
            collision_count: collisions.len().max(1),
            prior_anchor_acc: prior_anchor.accuracy,
            cand_anchor_acc: prior_anchor.accuracy,
            prior_verif_acc: prior_verif.accuracy,
            cand_verif_acc: prior_verif.accuracy,
            reload_parity_ok: false,
            cas_ok: false,
            outcome: "RetainedConflict".to_string(),
            reason,
        };
        record_cycle(db, started_ms, &rep)?;
        return Ok(rep);
    }

    // Gate 1: Non-empty independent verification family
    if verif_groups.is_empty() || train_groups.is_empty() || competitive.is_empty() {
        let rep = FlywheelCycleReport {
            cycle_id,
            prior_digest: prior_digest.clone(),
            candidate_digest: prior_digest,
            train_groups: train_groups.len(),
            dev_groups: dev_audit.len(),
            verification_groups: verif_groups.len(),
            collision_count: 0,
            prior_anchor_acc: prior_anchor.accuracy,
            cand_anchor_acc: prior_anchor.accuracy,
            prior_verif_acc: prior_verif.accuracy,
            cand_verif_acc: prior_verif.accuracy,
            reload_parity_ok: false,
            cas_ok: false,
            outcome: "HeldInsufficientEvidence".to_string(),
            reason: if verif_groups.is_empty() || train_groups.is_empty() {
                "HELD_INSUFFICIENT_EVIDENCE: empty training or verification bucket"
            } else { "HELD_INSUFFICIENT_EVIDENCE: no competitive non-anchor verification" }.into(),
        };
        record_cycle(db, started_ms, &rep)?;
        return Ok(rep);
    }

    // Train candidate model from inherited weights
    let next_ver = format!("1.0.{}", started_ms % 100_000);
    let mut trained = train_group_loss_inherited(
        &prior_model,
        &train_groups,
        180,
        0.008,
        0.045,
        5e-4,
        &next_ver,
    )?;
    trained.model.encoder_version = NN_BROWSER_POLICY_ENCODER_VERSION.to_string();
    trained.model.adoption = "applied".to_string();
    let cand_bytes = serialize_nnbin(&trained.model)?;
    let cand_model = parse_nnbin_bytes(&cand_bytes)?;

    let cand_anchor = evaluate_groups(&cand_model, &anchor_groups);
    let cand_verif = evaluate_groups(&cand_model, &verif_groups);

    // Gate 3: Zero per-item regression on curriculum anchors & prior passing verification items
    let mut item_regressed = false;
    for g in anchor_groups.iter().chain(verif_groups.iter()).chain(competitive.iter()) {
        let prior_ok = evaluate_groups(&prior_model, std::slice::from_ref(g)).correct_groups == 1;
        let cand_ok = evaluate_groups(&cand_model, std::slice::from_ref(g)).correct_groups == 1;
        if prior_ok && !cand_ok {
            item_regressed = true;
            break;
        }
    }

    if item_regressed || cand_anchor.accuracy + 1e-9 < prior_anchor.accuracy {
        let rep = FlywheelCycleReport {
            cycle_id,
            prior_digest,
            candidate_digest: cand_model.digest.clone(),
            train_groups: train_groups.len(),
            dev_groups: dev_audit.len(),
            verification_groups: verif_groups.len(),
            collision_count: 0,
            prior_anchor_acc: prior_anchor.accuracy,
            cand_anchor_acc: cand_anchor.accuracy,
            prior_verif_acc: prior_verif.accuracy,
            cand_verif_acc: cand_verif.accuracy,
            reload_parity_ok: false,
            cas_ok: false,
            outcome: "RetainedConflict".to_string(),
            reason: format!(
                "RETAINED_REGRESSION: anchor_acc {:.4}->{:.4}, item_regressed={}",
                prior_anchor.accuracy, cand_anchor.accuracy, item_regressed
            ),
        };
        record_cycle(db, started_ms, &rep)?;
        return Ok(rep);
    }

    // Gate 4: Verification accuracy strictly improves, OR holds 100%/equal accuracy while strictly reducing verification group loss
    let prior_choices=evaluate_groups(&prior_model,&competitive);
    let cand_choices=evaluate_groups(&cand_model,&competitive);
    let improved=|prior:&crate::nnbin::EvalStats,cand:&crate::nnbin::EvalStats|
        cand.accuracy>prior.accuracy+1e-9 || (cand.accuracy+1e-9>=prior.accuracy && cand.loss+1e-5<prior.loss);
    if !improved(&prior_verif,&cand_verif) || !improved(&prior_choices,&cand_choices) {
        let rep = FlywheelCycleReport {
            cycle_id,
            prior_digest,
            candidate_digest: cand_model.digest.clone(),
            train_groups: train_groups.len(),
            dev_groups: dev_audit.len(),
            verification_groups: verif_groups.len(),
            collision_count: 0,
            prior_anchor_acc: prior_anchor.accuracy,
            cand_anchor_acc: cand_anchor.accuracy,
            prior_verif_acc: prior_verif.accuracy,
            cand_verif_acc: cand_verif.accuracy,
            reload_parity_ok: false,
            cas_ok: false,
            outcome: "RetainedConflict".to_string(),
            reason: format!(
                "RETAINED_NO_VERIFICATION_GAIN: acc {:.4}->{:.4}, loss {:.6}->{:.6}, competitive acc {:.4}->{:.4}, loss {:.6}->{:.6}",
                prior_verif.accuracy, cand_verif.accuracy, prior_verif.loss, cand_verif.loss,
                prior_choices.accuracy,cand_choices.accuracy,prior_choices.loss,cand_choices.loss
            ),
        };
        record_cycle(db, started_ms, &rep)?;
        return Ok(rep);
    }

    // Gate 5: Temp file serialization reload parity + CAS check on active model digest
    let tmp_path = model_path.with_extension(format!("nnbin.{}.cand.tmp", std::process::id()));
    if let Some(parent) = tmp_path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("mkdir {}: {}", parent.display(), e))?;
    }
    fs::write(&tmp_path, &cand_bytes)
        .map_err(|e| format!("write temp {}: {}", tmp_path.display(), e))?;
    let reloaded = match load_nnbin(&tmp_path) {
        Ok(m) => m,
        Err(e) => {
            let _ = fs::remove_file(&tmp_path);
            return Err(e);
        }
    };

    let mut parity_ok = reloaded.digest == cand_model.digest;
    if parity_ok {
        for g in &verif_groups {
            for c in &g.candidates {
                let s1 = forward_mlp64(&cand_model, &c.features);
                let s2 = forward_mlp64(&reloaded, &c.features);
                if (s1 - s2).abs() > 1e-9 {
                    parity_ok = false;
                    break;
                }
            }
        }
    }

    let cas_ok = match fs::symlink_metadata(model_path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => embedded,
        Ok(_) if !embedded => load_nnbin(model_path).is_ok_and(|m| m.digest == prior_file_digest),
        _ => false,
    };

    if !parity_ok || !cas_ok {
        let _ = fs::remove_file(&tmp_path);
        let rep = FlywheelCycleReport {
            cycle_id,
            prior_digest,
            candidate_digest: cand_model.digest,
            train_groups: train_groups.len(),
            dev_groups: dev_audit.len(),
            verification_groups: verif_groups.len(),
            collision_count: 0,
            prior_anchor_acc: prior_anchor.accuracy,
            cand_anchor_acc: cand_anchor.accuracy,
            prior_verif_acc: prior_verif.accuracy,
            cand_verif_acc: cand_verif.accuracy,
            reload_parity_ok: parity_ok,
            cas_ok,
            outcome: "RetainedConflict".to_string(),
            reason: format!(
                "RETAINED_PARITY_OR_CAS_FAILURE: parity_ok={}, cas_ok={}",
                parity_ok, cas_ok
            ),
        };
        record_cycle(db, started_ms, &rep)?;
        return Ok(rep);
    }

    if promote_local {
        let pkg_path = model_path.with_extension("package.json");
        let digest = crate::sha256::sha256_hex(&cand_bytes);
        if let Err(error) = save_browser_package_json_atomic(&pkg_path, &reloaded, Some(&digest)) {
            fs::remove_file(&tmp_path).map_err(|e| format!("{error}; cleanup: {e}"))?;
            return Err(error);
        }
        fs::rename(&tmp_path, model_path)
            .map_err(|e| format!("atomic promote rename failed: {}", e))?;
    } else {
        let _ = fs::remove_file(&tmp_path);
    }

    let rep = FlywheelCycleReport {
        cycle_id,
        prior_digest,
        candidate_digest: reloaded.digest.chars().take(24).collect(),
        train_groups: train_groups.len(),
        dev_groups: dev_audit.len(),
        verification_groups: verif_groups.len(),
        collision_count: 0,
        prior_anchor_acc: prior_anchor.accuracy,
        cand_anchor_acc: cand_anchor.accuracy,
        prior_verif_acc: prior_verif.accuracy,
        cand_verif_acc: cand_verif.accuracy,
        reload_parity_ok: true,
        cas_ok: true,
        outcome: "Adopted".to_string(),
        reason: if promote_local {
            "MODEL_PROMOTED_ATOMIC_CAS".to_string()
        } else {
            "CANDIDATE_PASSED_ALL_GATES_DRY_RUN".to_string()
        },
    };
    record_cycle(db, started_ms, &rep)?;
    Ok(rep)
}

pub const DEFAULT_MAX_INCOMPLETE_STEPS: usize = 32;
pub const DEFAULT_MAX_FAILED_EPISODES: usize = 24;
pub const DEFAULT_ELEMENT_TRACE_WINDOW_EPISODES: usize = 32;

#[derive(Clone, Debug, Default)]
pub struct FlywheelCompactionSummary {
    pub max_incomplete_steps: usize,
    pub max_failed_episodes: usize,
    pub incomplete_before: usize,
    pub incomplete_after: usize,
    pub incomplete_pruned: usize,
    pub candidate_blobs_trimmed: usize,
    pub failed_episodes_pruned: usize,
    pub historical_elements_pruned: usize,
    pub memory_files_pruned: usize,
    pub vacuumed: bool,
}

impl FlywheelCompactionSummary {
    pub fn to_json(&self) -> String {
        format!(
            "{{\"ok\":true,\"maxIncompleteSteps\":{},\"maxFailedEpisodes\":{},\"incompleteBefore\":{},\"incompleteAfter\":{},\"incompletePruned\":{},\"candidateBlobsTrimmed\":{},\"failedEpisodesPruned\":{},\"historicalElementsPruned\":{},\"memoryFilesPruned\":{},\"vacuumed\":{}}}",
            self.max_incomplete_steps,
            self.max_failed_episodes,
            self.incomplete_before,
            self.incomplete_after,
            self.incomplete_pruned,
            self.candidate_blobs_trimmed,
            self.failed_episodes_pruned,
            self.historical_elements_pruned,
            self.memory_files_pruned,
            self.vacuumed
        )
    }
}

pub fn resolve_max_incomplete_steps(override_cap: Option<usize>) -> usize {
    override_cap
        .or_else(|| {
            std::env::var("NN_BROWSER_MAX_INCOMPLETE_STEPS")
                .ok()
                .and_then(|s| s.trim().parse::<usize>().ok())
        })
        .unwrap_or(DEFAULT_MAX_INCOMPLETE_STEPS)
        .min(2_000)
}

/// Enforces strict bounded growth on incomplete flywheel steps, failed diagnostic episodes,
/// and historical `viewport_elements` / `candidates_json` blobs while preserving 100% of
/// curriculum anchors (`is_anchor = 1`), verified labeled steps (`label_status = 'labeled'`),
/// and the active episode's full trace.
pub fn compact_flywheel_incomplete_growth(
    db: &BrowserDb,
    db_path: Option<&Path>,
    max_incomplete_override: Option<usize>,
    max_failed_override: Option<usize>,
    protect_run_id: Option<&str>,
    run_vacuum: bool,
) -> Result<FlywheelCompactionSummary, String> {
    let max_inc = resolve_max_incomplete_steps(max_incomplete_override);
    let max_failed = max_failed_override
        .or_else(|| {
            std::env::var("NN_BROWSER_MAX_FAILED_EPISODES")
                .ok()
                .and_then(|s| s.trim().parse::<usize>().ok())
        })
        .unwrap_or(DEFAULT_MAX_FAILED_EPISODES)
        .min(1_000);

    let inc_before = db
        .query_i64(
            "SELECT COUNT(*) FROM decision_steps WHERE label_status = 'incomplete'",
            &[],
        )?
        .max(0) as usize;

    let mut summary = FlywheelCompactionSummary {
        max_incomplete_steps: max_inc,
        max_failed_episodes: max_failed,
        incomplete_before: inc_before,
        ..Default::default()
    };

    // 1. Prune excess historical failed/unachievable/rejected episodes beyond `max_failed`
    //    that carry zero verified labeled steps.
    let failed_eps = db.query(
        "SELECT e.run_id, e.split_bucket FROM episodes e
         WHERE e.stop_reason <> ''
           AND e.status NOT IN ('Achieved', 'PausedHuman', 'Evaluating')
           AND e.goal_kind <> 'curriculum_anchor'
           AND NOT EXISTS (
               SELECT 1 FROM decision_steps d
               WHERE d.run_id = e.run_id AND (d.is_anchor = 1 OR d.label_status = 'labeled')
           )
         ORDER BY e.created_at_ms DESC, e.run_id DESC",
        &[],
    )?;
    let mut kept_failed = 0usize;
    let mut deleted_run_ids: Vec<(String, String)> = Vec::new();
    for row in failed_eps {
        let rid = row[0].as_str().to_string();
        let split = row[1].as_str().to_string();
        if protect_run_id.is_some_and(|p| p == rid) {
            continue;
        }
        if kept_failed < max_failed {
            kept_failed += 1;
            continue;
        }
        db.execute(
            "DELETE FROM viewport_elements WHERE run_id = ?1",
            &[SqlParam::Text(rid.clone())],
        )?;
        db.execute(
            "DELETE FROM receipts WHERE run_id = ?1",
            &[SqlParam::Text(rid.clone())],
        )?;
        db.execute(
            "DELETE FROM decision_steps WHERE run_id = ?1 AND is_anchor = 0 AND label_status <> 'labeled'",
            &[SqlParam::Text(rid.clone())],
        )?;
        db.execute(
            "DELETE FROM viewport_frames WHERE run_id = ?1",
            &[SqlParam::Text(rid.clone())],
        )?;
        db.execute(
            "DELETE FROM goal_ledger WHERE run_id = ?1",
            &[SqlParam::Text(rid.clone())],
        )?;
        db.execute(
            "DELETE FROM extracted_items WHERE run_id = ?1",
            &[SqlParam::Text(rid.clone())],
        )?;
        db.execute(
            "DELETE FROM episodes WHERE run_id = ?1",
            &[SqlParam::Text(rid.clone())],
        )?;
        deleted_run_ids.push((rid, split));
        summary.failed_episodes_pruned += 1;
    }

    // Reconcile orphaned .memory/<split>/*.json files against live SQLite episodes
    if let Some(dbp) = db_path {
        let mut mem_root = dbp.as_os_str().to_owned();
        mem_root.push(".memory");
        let mem_root = std::path::PathBuf::from(mem_root);
        if mem_root.is_dir() {
            let live_keys: HashSet<(String, String)> = db
                .query(
                    "SELECT e.split_bucket,
                            CAST(e.created_at_ms AS TEXT) || '-' || CAST(COALESCE((SELECT MIN(g.cond_row_id) FROM goal_ledger g WHERE g.run_id = e.run_id), 0) AS TEXT) || '.json'
                     FROM episodes e",
                    &[],
                )?
                .into_iter()
                .map(|r| (r[0].as_str().to_string(), r[1].as_str().to_string()))
                .collect();
            for split in ["train", "dev", "verification"] {
                let sdir = mem_root.join(split);
                if let Ok(rd) = fs::read_dir(&sdir) {
                    for entry in rd.flatten() {
                        let fname = entry.file_name().to_string_lossy().to_string();
                        if fname.ends_with(".json")
                            && !live_keys.contains(&(split.to_string(), fname))
                            && fs::remove_file(entry.path()).is_ok()
                        {
                            summary.memory_files_pruned += 1;
                        }
                    }
                }
            }
        }
    }

    // 2. Enforce strict cap on `label_status = 'incomplete'` via FLYWHEEL_INCOMPLETE_RETENTION_RULES.
    //    Order active run first so its trace is preserved up to `max_inc`, then `Achieved` episodes, newest first.
    let active_rid = protect_run_id.unwrap_or("");
    let inc_rows = db.query(
        "SELECT d.decision_id, d.run_id, d.is_anchor, d.label_status,
                COALESCE(e.status, ''), LENGTH(d.candidates_json)
         FROM decision_steps d
         LEFT JOIN episodes e ON e.run_id = d.run_id
         WHERE d.label_status = 'incomplete'
         ORDER BY CASE WHEN ?1 <> '' AND d.run_id = ?1 THEN 0 WHEN e.status = 'Achieved' THEN 1 ELSE 2 END ASC, d.decision_id DESC",
        &[SqlParam::Text(active_rid.to_string())],
    )?;

    let recent_runs: HashSet<String> = db
        .query(
            "SELECT run_id FROM episodes WHERE goal_kind <> 'curriculum_anchor'
             ORDER BY created_at_ms DESC LIMIT 8",
            &[],
        )?
        .into_iter()
        .map(|r| r[0].as_str().to_string())
        .collect();

    let mut budget_used = 0usize;
    for row in inc_rows {
        let dec_id = row[0].as_i64();
        let rid = row[1].as_str();
        let is_protected = row[2].as_i64() != 0 || row[3].as_str() == "labeled";
        let in_active = protect_run_id.is_some_and(|p| p == rid);
        let within_budget = budget_used < max_inc;
        let disp = crate::browser_tables::decide_flywheel_incomplete_retention(
            is_protected,
            in_active,
            within_budget,
        )?;
        match disp {
            crate::browser_tables::FlywheelIncompleteDisposition::RetainProtectedStep => {}
            crate::browser_tables::FlywheelIncompleteDisposition::RetainActiveRunTrace => {
                budget_used = budget_used.saturating_add(1);
            }
            crate::browser_tables::FlywheelIncompleteDisposition::RetainWithinIncompleteBudget => {
                budget_used += 1;
                if !recent_runs.contains(rid) && row[5].as_i64() > 16 {
                    db.execute(
                        "UPDATE decision_steps SET candidates_json = '[]' WHERE decision_id = ?1",
                        &[SqlParam::Int(dec_id)],
                    )?;
                    summary.candidate_blobs_trimmed += 1;
                }
            }
            crate::browser_tables::FlywheelIncompleteDisposition::PruneExcessIncompleteStep => {
                db.execute(
                    "DELETE FROM decision_progress WHERE decision_id = ?1",
                    &[SqlParam::Int(dec_id)],
                )?;
                db.execute(
                    "DELETE FROM decision_steps WHERE decision_id = ?1 AND is_anchor = 0 AND label_status = 'incomplete'",
                    &[SqlParam::Int(dec_id)],
                )?;
                summary.incomplete_pruned += 1;
            }
        }
    }

    // 3. Prune historical `viewport_elements` rows older than the most recent 32 episodes
    //    so multi-hundred-element pages never bloat SQLite indefinitely.
    let elem_pruned = db.query_i64(
        "SELECT COUNT(*) FROM viewport_elements
         WHERE run_id NOT IN (
             SELECT run_id FROM episodes
             WHERE goal_kind = 'curriculum_anchor'
             UNION
             SELECT run_id FROM (
                 SELECT run_id FROM episodes
                 WHERE goal_kind <> 'curriculum_anchor'
                 ORDER BY created_at_ms DESC LIMIT ?1
             )
         )",
        &[SqlParam::Int(DEFAULT_ELEMENT_TRACE_WINDOW_EPISODES as i64)],
    )?.max(0) as usize;
    if elem_pruned > 0 {
        db.execute(
            "DELETE FROM viewport_elements
             WHERE run_id NOT IN (
                 SELECT run_id FROM episodes
                 WHERE goal_kind = 'curriculum_anchor'
                 UNION
                 SELECT run_id FROM (
                     SELECT run_id FROM episodes
                     WHERE goal_kind <> 'curriculum_anchor'
                     ORDER BY created_at_ms DESC LIMIT ?1
                 )
             )",
            &[SqlParam::Int(DEFAULT_ELEMENT_TRACE_WINDOW_EPISODES as i64)],
        )?;
        summary.historical_elements_pruned = elem_pruned;
    }

    if run_vacuum {
        db.exec_batch("VACUUM;")?;
        summary.vacuumed = true;
    }

    summary.incomplete_after = db
        .query_i64(
            "SELECT COUNT(*) FROM decision_steps WHERE label_status = 'incomplete'",
            &[],
        )?
        .max(0) as usize;
    Ok(summary)
}
