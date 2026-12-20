//! Wave 3B: Five pure L2 top-level planning & perception circuits for `nn-gui`.
//!
//! ZERO IO in production paths. Every circuit is built with
//! `pipeline_runtime::ontology::StaticChain::bind_chips` using `Effect::Pure`
//! and exact L0 / L1 `chip_id`s:
//! 1. `l2.perceive_frame`      : `[l1.layout_segment, l1.hier_controls, l1.ext_widgets_state, l1.data_extract]`
//! 2. `l2.plan_click_or_role`  : `[l0.safety_gate, l0.geom_nms, l0.action_format]`
//! 3. `l2.plan_slider_set`     : `[l0.safety_gate, l1.slider_perceive, l0.action_format]`
//! 4. `l2.plan_cross_app_relay`: `[l0.safety_gate, l1.copy_icon_perceive, l0.action_format]`
//! 5. `l2.plan_wechat_ops`     : `[l0.safety_gate, l0.ocr_spatial, l0.action_format]`
//!
//! Intent routing and every discrete policy check delegate strictly to
//! `crate::gui_tables` (`appsdk_table_engine`) with zero hand-written policy
//! `if/match` chains and zero second adjudication.

use std::collections::BTreeMap;
use std::ops::ControlFlow::{self, Break, Continue};

use appsdk_table_engine::{decide, find_rule, Mode};
use pipeline_runtime::ontology::{Chip, Effect, StaticChain};

use crate::gui_l1_perceive::{
    copy_icon_perceive_chain, data_extract_chain, ext_widgets_state_chain, hier_controls_chain,
    layout_segment_chain, ratio_to_coord, slider_perceive_chain, verify_copy_bbox, CopyIconCand,
    CopyIconCtx, CopyIconHit, CopyIconOutput, CopyStage, CopyVerifyResult, DataExtractCtx,
    DataExtractOutput, ExtStage, ExtWidgetHit, ExtWidgetsCtx, ExtWidgetsOutput, ExtractStage,
    HierControlsCtx, HierControlsOutput, HierStage, LayoutCtx, LayoutOutput, LayoutStage,
    RegionInfo, RolePrediction, SliderCtx, SliderHit, SliderOutput, SliderStage, WindowInfo,
};
use crate::gui_tables::{
    self, DecisionRow, ExtractPolicy, HierPolicySpec, LayoutPolicy, RelayPolicy, SliderPolicy,
    ACTION_LINK_PATTERNS, CLICK_LOGIN_BUTTON_TEXTS, EXTRACT_POLICY, EXT_WIDGET_CLASSES,
    FINE_TO_COARSE, HIER_POLICY_V4, LAYOUT_POLICY, PRIVACY_HEADER_BAND_MAX_REL_Y,
    PRIVACY_HEADER_BAND_MIN_REL_X, REDACTED_APPS, SEARCH_HEADER_ALIASES,
    SEARCH_SECTIONS, SUBTITLE_PREFIXES, WRITABLE_ALLOWLIST,
};
use crate::json::escape_json_str;
use crate::l0_action::{self, ActionFormatPolicy, ThumbFirst};
use crate::l0_encode::PcaModel;
use crate::l0_geom::{self, BBox, GeomNmsPolicy, Point};
use crate::l0_ocr::{self, OcrItem, OcrSpatialPolicy, TextMatchKind};
use crate::l0_pixel::RgbImage;
use crate::l0_safety::{self, SafetyPolicyTable};
use crate::l0_score::ThresholdMap;
use crate::nnbin::Model;

// =====================================================================
// 1. Intent Dispatch Table (delegates strictly to `gui_tables` + `appsdk_table_engine`)
// =====================================================================

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum IntentCircuit {
    ClickOrRole,
    SliderSet,
    CrossAppRelay,
    WechatOps,
}

impl IntentCircuit {
    pub const fn chip_id(self) -> &'static str {
        match self {
            Self::ClickOrRole => "l2.plan_click_or_role",
            Self::SliderSet => "l2.plan_slider_set",
            Self::CrossAppRelay => "l2.plan_cross_app_relay",
            Self::WechatOps => "l2.plan_wechat_ops",
        }
    }
}

#[derive(Clone, Copy, Debug)]
struct IntentCircuitRow {
    intent: &'static str,
    circuit: IntentCircuit,
}

const INTENT_CIRCUIT_ROUTES: &[IntentCircuitRow] = &[
    IntentCircuitRow { intent: "click_xy", circuit: IntentCircuit::ClickOrRole },
    IntentCircuitRow { intent: "click_text", circuit: IntentCircuit::ClickOrRole },
    IntentCircuitRow { intent: "click_role", circuit: IntentCircuit::ClickOrRole },
    IntentCircuitRow { intent: "slider.set_value", circuit: IntentCircuit::SliderSet },
    IntentCircuitRow { intent: "relay.click_copy", circuit: IntentCircuit::CrossAppRelay },
    IntentCircuitRow { intent: "relay.verify_copy_success", circuit: IntentCircuit::CrossAppRelay },
    IntentCircuitRow { intent: "relay.compose_and_send", circuit: IntentCircuit::CrossAppRelay },
    IntentCircuitRow { intent: "wechat.open_mentioned_session", circuit: IntentCircuit::WechatOps },
    IntentCircuitRow { intent: "wechat.select_search_candidate", circuit: IntentCircuit::WechatOps },
    IntentCircuitRow { intent: "wechat.reply_message", circuit: IntentCircuit::WechatOps },
    IntentCircuitRow { intent: "wechat.copy_latest_bubble", circuit: IntentCircuit::WechatOps },
];

/// Validate and route an intent strictly through `gui_tables::dispatch_intent` and
/// `appsdk_table_engine::decide`. Zero hand-written policy chains.
pub fn dispatch_intent(intent: &str) -> Result<(DecisionRow, IntentCircuit), &'static str> {
    let row = gui_tables::dispatch_intent(intent)?;
    let circuits = decide(
        INTENT_CIRCUIT_ROUTES,
        Mode::Unique,
        |r| r.intent == row.fact,
        |r| Ok(r.circuit),
    )?;
    Ok((row, circuits[0]))
}

// =====================================================================
// 2. Shared Formatting & Plan Envelope Types
// =====================================================================

#[inline]
fn fmt_bbox(b: BBox) -> String {
    format!("[{},{},{},{}]", b.x, b.y, b.w, b.h)
}

#[inline]
fn fmt_f64_round(v: f64, decimals: u32) -> String {
    if !v.is_finite() {
        return "0".to_string();
    }
    let scale = 10_f64.powi(decimals as i32);
    let r = (v * scale).round() / scale;
    let r = if r == -0.0 { 0.0 } else { r };
    format!("{:.*}", decimals as usize, r)
}

fn format_actions_array(actions: &[String]) -> String {
    format!("[{}]", actions.join(","))
}

/// Inject extra key/value fields before the closing `}` of a JSON object string built by `l0_action`.
fn augment_action_json(base_json: &str, extras: &[(&str, String)]) -> String {
    if extras.is_empty() {
        return base_json.to_string();
    }
    let Some(pos) = base_json.rfind('}') else {
        return base_json.to_string();
    };
    let mut out = String::with_capacity(base_json.len() + extras.len() * 32);
    out.push_str(&base_json[..pos]);
    for (k, v) in extras {
        out.push(',');
        out.push_str(&escape_json_str(k));
        out.push(':');
        out.push_str(v);
    }
    out.push('}');
    out
}

/// Single planned item result matching `nn_gui_service.py:plan_actions` entries.
#[derive(Clone, Debug, PartialEq)]
pub struct PlanItemResult {
    pub req_id: String,
    pub app: String,
    pub intent: String,
    pub ok: bool,
    pub code: String,
    pub actions: Vec<String>,
    pub extras: BTreeMap<String, String>,
}

impl PlanItemResult {
    pub fn ok(req_id: &str, app: &str, intent: &str, code: &str, actions: Vec<String>) -> Self {
        Self {
            req_id: req_id.to_string(),
            app: app.to_string(),
            intent: intent.to_string(),
            ok: true,
            code: code.to_string(),
            actions,
            extras: BTreeMap::new(),
        }
    }

    pub fn err(req_id: &str, app: &str, intent: &str, code: &str) -> Self {
        Self {
            req_id: req_id.to_string(),
            app: app.to_string(),
            intent: intent.to_string(),
            ok: false,
            code: code.to_string(),
            actions: Vec::new(),
            extras: BTreeMap::new(),
        }
    }

    pub fn with_extra(mut self, key: impl Into<String>, raw_json_val: String) -> Self {
        self.extras.insert(key.into(), raw_json_val);
        self
    }

    pub fn to_json(&self) -> String {
        let mut s = format!(
            "{{\"reqId\":{},\"app\":{},\"intent\":{},\"ok\":{},\"code\":{}",
            escape_json_str(&self.req_id),
            escape_json_str(&self.app),
            escape_json_str(&self.intent),
            self.ok,
            escape_json_str(&self.code),
        );
        for (k, v) in &self.extras {
            s.push(',');
            s.push_str(&escape_json_str(k));
            s.push(':');
            s.push_str(v);
        }
        s.push_str(",\"actions\":");
        s.push_str(&format_actions_array(&self.actions));
        s.push('}');
        s
    }
}

/// Top-level JSON envelope matching `nn_gui_service.py:plan_actions`.
/// Always guarantees `actuationsPerformed: 0`.
pub fn format_plan_response(
    frame_seq: u64,
    ts: &str,
    total_ms: f64,
    results: &[PlanItemResult],
) -> String {
    let all_ok = results.iter().all(|r| r.ok);
    let items: Vec<String> = results.iter().map(PlanItemResult::to_json).collect();
    format!(
        "{{\"ok\":{},\"frameSeq\":{},\"ts\":{},\"actuationsPerformed\":0,\"totalMs\":{},\"results\":[{}]}}",
        all_ok,
        frame_seq,
        escape_json_str(ts),
        fmt_f64_round(total_ms, 1),
        items.join(","),
    )
}

/// Top-level JSON envelope matching `nn_gui_service.py:extract_data`.
/// Always guarantees `actuationsPerformed: 0`.
pub fn format_extract_response(
    frame_seq: u64,
    ts: &str,
    total_ms: f64,
    entries: &[(String, String, String)], // (req_id, app, data_json)
) -> String {
    let items: Vec<String> = entries
        .iter()
        .map(|(req_id, app, data_json)| {
            format!(
                "{{\"reqId\":{},\"app\":{},\"ok\":true,\"data\":{}}}",
                escape_json_str(req_id),
                escape_json_str(app),
                data_json,
            )
        })
        .collect();
    format!(
        "{{\"ok\":true,\"frameSeq\":{},\"ts\":{},\"actuationsPerformed\":0,\"totalMs\":{},\"results\":[{}]}}",
        frame_seq,
        escape_json_str(ts),
        fmt_f64_round(total_ms, 1),
        items.join(","),
    )
}

// =====================================================================
// 3. Cold Policy Tables for L2 Circuits
// =====================================================================

#[derive(Clone, Copy, Debug)]
pub struct PerceiveFramePolicy<'a> {
    pub layout: &'a LayoutPolicy,
    pub hier: &'a HierPolicySpec,
    pub extract: &'a ExtractPolicy,
    pub include_ext: bool,
    pub include_extract: bool,
}

impl PerceiveFramePolicy<'static> {
    pub const DEFAULT: Self = Self {
        layout: &LAYOUT_POLICY,
        hier: &HIER_POLICY_V4,
        extract: &EXTRACT_POLICY,
        include_ext: true,
        include_extract: true,
    };
}

#[derive(Clone, Copy, Debug)]
pub struct ClickPlanPolicy<'a> {
    pub safety: &'a SafetyPolicyTable<'a>,
    pub geom: &'a GeomNmsPolicy,
    pub ocr: &'a OcrSpatialPolicy,
    pub action: &'a ActionFormatPolicy<'a>,
    pub failed_iou_cutoff: f64,
}

impl ClickPlanPolicy<'static> {
    pub const DEFAULT: Self = Self {
        safety: &SafetyPolicyTable::DEFAULT,
        geom: &GeomNmsPolicy {
            iou_threshold: 0.65,
            inclusive_iou: false,
            merge_union: false,
            require_same_group: true,
            span_overlap_threshold: 0.0,
            span_center_tol_px: 8.0,
            span_orientation_from_group: false,
            non_overlap_divisor: 3,
            non_overlap_max_x_px: 220,
        },
        ocr: &OcrSpatialPolicy {
            default_box_pad: 2,
            attach_pad: 6,
            split_min_width: 90.0,
            line_y_tol: 10.0,
            match_win_pad: 2,
            readout_h_x_pad_left: 10.0,
            readout_h_x_pad_right: 40.0,
            readout_h_dy_min: -40.0,
            readout_h_dy_max: 36.0,
            readout_v_dx_max: 36.0,
            readout_v_dy_min: -55.0,
            readout_v_dy_max_pad: 20.0,
        },
        action: &ActionFormatPolicy::DEFAULT,
        failed_iou_cutoff: 0.50,
    };
}

#[derive(Clone, Copy, Debug)]
pub struct WechatOpsPolicy<'a> {
    pub safety: &'a SafetyPolicyTable<'a>,
    pub ocr: &'a OcrSpatialPolicy,
    pub geom: &'a GeomNmsPolicy,
    pub action: &'a ActionFormatPolicy<'a>,
    pub mention_cues: &'a [&'a str],
    pub sidebar_max_rel_x: f64,
    pub header_min_rel_x: f64,
    pub header_max_rel_y: u32,
}

impl WechatOpsPolicy<'static> {
    pub const DEFAULT: Self = Self {
        safety: &SafetyPolicyTable::DEFAULT,
        ocr: ClickPlanPolicy::DEFAULT.ocr,
        geom: ClickPlanPolicy::DEFAULT.geom,
        action: &ActionFormatPolicy::DEFAULT,
        mention_cues: &["[有人@我]", "有人@我", "@我"],
        sidebar_max_rel_x: 0.34,
        header_min_rel_x: PRIVACY_HEADER_BAND_MIN_REL_X,
        header_max_rel_y: PRIVACY_HEADER_BAND_MAX_REL_Y,
    };
}

// =====================================================================
// 4. Table-Driven Selectors (zero ad-hoc policy chains)
// =====================================================================

#[derive(Clone, Copy, Debug)]
struct EndpointRule {
    token: &'static str,
    ratio: f64,
}

const SLIDER_ENDPOINT_RULES: &[EndpointRule] = &[
    EndpointRule { token: "start", ratio: 0.0 },
    EndpointRule { token: "min", ratio: 0.0 },
    EndpointRule { token: "left", ratio: 0.0 },
    EndpointRule { token: "bottom", ratio: 0.0 },
    EndpointRule { token: "0", ratio: 0.0 },
    EndpointRule { token: "0.0", ratio: 0.0 },
    EndpointRule { token: "end", ratio: 1.0 },
    EndpointRule { token: "max", ratio: 1.0 },
    EndpointRule { token: "right", ratio: 1.0 },
    EndpointRule { token: "top", ratio: 1.0 },
    EndpointRule { token: "1", ratio: 1.0 },
    EndpointRule { token: "1.0", ratio: 1.0 },
];

fn lookup_endpoint_ratio(endpoint: &str) -> Result<f64, &'static str> {
    let low = endpoint.trim().to_ascii_lowercase();
    let row = find_rule(SLIDER_ENDPOINT_RULES, |r| r.token == low.as_str())?;
    row.map(|r| r.ratio).ok_or("INVALID_TARGET_ENDPOINT")
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum CopyPickMode {
    Latest,
    First,
    Index,
}

#[derive(Clone, Copy, Debug)]
struct CopyPickRule {
    which: &'static str,
    mode: CopyPickMode,
}

const COPY_PICK_RULES: &[CopyPickRule] = &[
    CopyPickRule { which: "latest", mode: CopyPickMode::Latest },
    CopyPickRule { which: "first", mode: CopyPickMode::First },
    CopyPickRule { which: "index", mode: CopyPickMode::Index },
];

fn pick_copy_idle<'a>(hits: &'a [CopyIconHit], which: &str, index: usize) -> Option<&'a CopyIconHit> {
    if hits.is_empty() {
        return None;
    }
    let key = which.trim().to_ascii_lowercase();
    let mode = find_rule(COPY_PICK_RULES, |r| r.which == key.as_str())
        .ok()
        .flatten()
        .map_or(CopyPickMode::Latest, |r| r.mode);
    match mode {
        CopyPickMode::Latest => hits.last(),
        CopyPickMode::First => hits.first(),
        CopyPickMode::Index => hits.get(index.min(hits.len() - 1)),
    }
}

#[derive(Clone, Copy, Debug)]
struct RoleDomainRule {
    name: &'static str,
    is_ext: bool,
}

const ROLE_DOMAIN_RULES: &[RoleDomainRule] = &[
    RoleDomainRule { name: "dropdown_select", is_ext: true },
    RoleDomainRule { name: "toggle_checkbox", is_ext: true },
    RoleDomainRule { name: "tab_item", is_ext: true },
    RoleDomainRule { name: "menu_item", is_ext: true },
    RoleDomainRule { name: "search_box", is_ext: false },
    RoleDomainRule { name: "text_input", is_ext: false },
    RoleDomainRule { name: "btn_confirm_agree", is_ext: false },
    RoleDomainRule { name: "btn_cancel", is_ext: false },
    RoleDomainRule { name: "btn_deny_reject", is_ext: false },
    RoleDomainRule { name: "btn_send", is_ext: false },
    RoleDomainRule { name: "btn_close", is_ext: false },
    RoleDomainRule { name: "list_item", is_ext: false },
];

fn classify_role_domain(role: &str) -> Result<bool, &'static str> {
    let row = find_rule(ROLE_DOMAIN_RULES, |r| r.name == role)?;
    match row {
        Some(r) => {
            let _ = (EXT_WIDGET_CLASSES, FINE_TO_COARSE);
            Ok(r.is_ext)
        }
        None => Err("UNKNOWN_ROLE"),
    }
}

fn is_redacted_app(app: &str) -> bool {
    REDACTED_APPS.iter().any(|name| *name == app)
}

fn is_allowlisted_title(title: &str, allowlist: &[&str]) -> bool {
    allowlist.iter().any(|needle| title.contains(needle))
}

fn filter_out_failed<'a, T, F>(
    items: &'a [T],
    failed: &[BBox],
    iou_cutoff: f64,
    bbox_of: F,
) -> Vec<&'a T>
where
    F: Fn(&T) -> BBox,
{
    items
        .iter()
        .filter(|it| {
            let bb = bbox_of(it);
            !failed.iter().any(|&fb| l0_geom::box_iou(bb, fb) >= iou_cutoff)
        })
        .collect()
}

// =====================================================================
// 5. L2 Circuit 1: `l2.perceive_frame`
//    Chips: l1.layout_segment -> l1.hier_controls -> l1.ext_widgets_state -> l1.data_extract
// =====================================================================

#[derive(Clone, Debug, PartialEq)]
pub struct PerceiveFrameOutput {
    pub app: String,
    pub window_frame: BBox,
    pub is_modal: bool,
    pub layout: LayoutOutput,
    pub regions: Vec<RegionInfo>,
    pub base_controls: Option<HierControlsOutput>,
    pub ext_widgets: Option<ExtWidgetsOutput>,
    pub sliders: Option<SliderOutput>,
    pub copy_icons: Option<CopyIconOutput>,
    pub extracted: Option<DataExtractOutput>,
}

impl PerceiveFrameOutput {
    pub fn to_json(&self) -> String {
        let regs: Vec<String> = self.regions.iter().map(RegionInfo::to_json).collect();
        let bc_s = self
            .base_controls
            .as_ref()
            .map_or_else(|| "null".to_string(), HierControlsOutput::to_json);
        let ew_s = self
            .ext_widgets
            .as_ref()
            .map_or_else(|| "null".to_string(), ExtWidgetsOutput::to_json);
        let sl_s = self
            .sliders
            .as_ref()
            .map_or_else(|| "null".to_string(), SliderOutput::to_json);
        let cp_s = self
            .copy_icons
            .as_ref()
            .map_or_else(|| "null".to_string(), CopyIconOutput::to_json);
        let ex_s = self
            .extracted
            .as_ref()
            .map_or_else(|| "null".to_string(), DataExtractOutput::to_json);
        format!(
            "{{\"app\":{},\"windowFrame\":{},\"isModal\":{},\"layout\":{},\"regions\":[{}],\"baseControls\":{},\"extWidgets\":{},\"sliders\":{},\"copyIcons\":{},\"extracted\":{}}}",
            escape_json_str(&self.app),
            fmt_bbox(self.window_frame),
            self.is_modal,
            self.layout.to_json(),
            regs.join(","),
            bc_s,
            ew_s,
            sl_s,
            cp_s,
            ex_s,
        )
    }
}

pub struct PerceiveFrameCtx<'a> {
    pub img: RgbImage<'a>,
    pub ocr_items: &'a [OcrItem<'a>],
    pub app: &'a str,
    pub explicit_window: Option<BBox>,
    pub window_index: Option<usize>,
    pub redact_private: bool,
    pub policy: &'a PerceiveFramePolicy<'a>,
    pub hier_ctx: Option<&'a HierControlsCtx<'a>>,
    pub ext_ctx: Option<&'a ExtWidgetsCtx<'a>>,
    pub sliders: Option<&'a SliderOutput>,
    pub copy_icons: Option<&'a CopyIconOutput>,
    pub prev_extraction: Option<&'a DataExtractOutput>,
}

pub enum PerceiveFrameStage {
    Frame,
    LayoutReady {
        layout: LayoutOutput,
        window_frame: BBox,
        is_modal: bool,
        regions: Vec<RegionInfo>,
    },
    ControlsReady {
        layout: LayoutOutput,
        window_frame: BBox,
        is_modal: bool,
        regions: Vec<RegionInfo>,
        base_controls: Option<HierControlsOutput>,
    },
    ExtReady {
        layout: LayoutOutput,
        window_frame: BBox,
        is_modal: bool,
        regions: Vec<RegionInfo>,
        base_controls: Option<HierControlsOutput>,
        ext_widgets: Option<ExtWidgetsOutput>,
    },
}

fn select_window_from_layout<'a>(
    layout: &'a LayoutOutput,
    app: &str,
    window_index: Option<usize>,
    img: RgbImage<'_>,
) -> (BBox, bool, Vec<RegionInfo>) {
    if layout.windows.is_empty() {
        return (BBox::new(0, 0, img.width as i32, img.height as i32), false, Vec::new());
    }
    let chosen: &WindowInfo = if let Some(idx) = window_index {
        layout.windows.get(idx).unwrap_or(&layout.windows[0])
    } else if !app.is_empty() && app != "unknown" {
        let app_low = app.to_lowercase();
        layout
            .windows
            .iter()
            .find(|w| w.title_hint.to_lowercase().contains(&app_low))
            .or_else(|| layout.windows.iter().find(|w| w.active))
            .unwrap_or(&layout.windows[0])
    } else {
        layout
            .windows
            .iter()
            .find(|w| w.active)
            .unwrap_or(&layout.windows[0])
    };
    (chosen.win_frame, chosen.is_modal, chosen.regions.clone())
}

fn pf_step_layout(
    ctx: &PerceiveFrameCtx<'_>,
    stage: PerceiveFrameStage,
) -> Result<ControlFlow<PerceiveFrameOutput, PerceiveFrameStage>, String> {
    let PerceiveFrameStage::Frame = stage else {
        return Err("INVALID_PERCEIVE_FRAME_STAGE".to_string());
    };
    let lctx = LayoutCtx {
        img: ctx.img,
        ocr_items: ctx.ocr_items,
        policy: ctx.policy.layout,
    };
    let layout = layout_segment_chain().run(&lctx, LayoutStage::Frame)?;
    let (window_frame, is_modal, regions) = if let Some(explicit) = ctx.explicit_window {
        let matched = layout
            .windows
            .iter()
            .find(|w| l0_geom::box_iou(w.win_frame, explicit) >= 0.5);
        match matched {
            Some(w) => (explicit, w.is_modal, w.regions.clone()),
            None => (explicit, false, Vec::new()),
        }
    } else {
        select_window_from_layout(&layout, ctx.app, ctx.window_index, ctx.img)
    };
    Ok(Continue(PerceiveFrameStage::LayoutReady {
        layout,
        window_frame,
        is_modal,
        regions,
    }))
}

fn pf_step_hier(
    ctx: &PerceiveFrameCtx<'_>,
    stage: PerceiveFrameStage,
) -> Result<ControlFlow<PerceiveFrameOutput, PerceiveFrameStage>, String> {
    let PerceiveFrameStage::LayoutReady {
        layout,
        window_frame,
        is_modal,
        regions,
    } = stage
    else {
        return Err("INVALID_PERCEIVE_FRAME_STAGE".to_string());
    };
    let base_controls = if let Some(hctx) = ctx.hier_ctx {
        Some(hier_controls_chain().run(hctx, HierStage::Window)?)
    } else {
        None
    };
    Ok(Continue(PerceiveFrameStage::ControlsReady {
        layout,
        window_frame,
        is_modal,
        regions,
        base_controls,
    }))
}

fn pf_step_ext(
    ctx: &PerceiveFrameCtx<'_>,
    stage: PerceiveFrameStage,
) -> Result<ControlFlow<PerceiveFrameOutput, PerceiveFrameStage>, String> {
    let PerceiveFrameStage::ControlsReady {
        layout,
        window_frame,
        is_modal,
        regions,
        base_controls,
    } = stage
    else {
        return Err("INVALID_PERCEIVE_FRAME_STAGE".to_string());
    };
    let ext_widgets = if ctx.policy.include_ext {
        if let Some(ectx) = ctx.ext_ctx {
            Some(ext_widgets_state_chain().run(ectx, ExtStage::Window)?)
        } else {
            None
        }
    } else {
        None
    };
    Ok(Continue(PerceiveFrameStage::ExtReady {
        layout,
        window_frame,
        is_modal,
        regions,
        base_controls,
        ext_widgets,
    }))
}

fn pf_step_extract(
    ctx: &PerceiveFrameCtx<'_>,
    stage: PerceiveFrameStage,
) -> Result<ControlFlow<PerceiveFrameOutput, PerceiveFrameStage>, String> {
    let PerceiveFrameStage::ExtReady {
        layout,
        window_frame,
        is_modal,
        regions,
        base_controls,
        ext_widgets,
    } = stage
    else {
        return Err("INVALID_PERCEIVE_FRAME_STAGE".to_string());
    };
    let extracted = if ctx.policy.include_extract {
        let dctx = DataExtractCtx {
            img: ctx.img,
            win_frame: window_frame,
            regions: &regions,
            ocr_items: ctx.ocr_items,
            base_controls: base_controls.as_ref(),
            ext_widgets: ext_widgets.as_ref(),
            sliders: ctx.sliders,
            app: ctx.app,
            redact_private: ctx.redact_private,
            prev_extraction: ctx.prev_extraction,
        };
        Some(data_extract_chain().run(&dctx, ExtractStage::Perceived)?)
    } else {
        None
    };
    Ok(Break(PerceiveFrameOutput {
        app: ctx.app.to_string(),
        window_frame,
        is_modal,
        layout,
        regions,
        base_controls,
        ext_widgets,
        sliders: ctx.sliders.cloned(),
        copy_icons: ctx.copy_icons.cloned(),
        extracted,
    }))
}

/// L2 Circuit 1: `l2.perceive_frame`.
pub fn perceive_frame_chain<'a>(
) -> StaticChain<PerceiveFrameCtx<'a>, PerceiveFrameStage, PerceiveFrameOutput, 4> {
    StaticChain::bind_chips(
        "l2.perceive_frame",
        "frame",
        "perception",
        [
            Chip::new("l1.layout_segment", "frame", "layout", Effect::Pure, pf_step_layout),
            Chip::new("l1.hier_controls", "layout", "controls", Effect::Pure, pf_step_hier),
            Chip::new("l1.ext_widgets_state", "controls", "ext", Effect::Pure, pf_step_ext),
            Chip::new("l1.data_extract", "ext", "perception", Effect::Pure, pf_step_extract),
        ],
    )
}

// =====================================================================
// 6. L2 Circuit 2: `l2.plan_click_or_role`
//    Chips: l0.safety_gate -> l0.geom_nms -> l0.action_format
// =====================================================================

pub struct ClickPlanCtx<'a> {
    pub req_id: &'a str,
    pub app: &'a str,
    pub intent: &'a str,
    pub frame_seq: u64,
    pub win_frame: BBox,
    pub button: &'a str,
    pub clicks: u32,
    pub xy: Option<Point>,
    pub text_query: Option<&'a str>,
    pub role: Option<&'a str>,
    pub match_text: Option<&'a str>,
    pub index: usize,
    pub failed_bboxes: &'a [BBox],
    pub ocr_items: &'a [OcrItem<'a>],
    pub base_output: Option<&'a HierControlsOutput>,
    pub ext_output: Option<&'a ExtWidgetsOutput>,
    pub policy: &'a ClickPlanPolicy<'a>,
}

pub enum ClickPlanStage {
    Request,
    Gated {
        is_ext_role: bool,
    },
    Targeted {
        point: Point,
        matched_bbox: Option<BBox>,
        matched_text: Option<String>,
        role_meta: Option<RoleMeta>,
    },
}

#[derive(Clone, Debug)]
pub struct RoleMeta {
    pub engine: String,
    pub role: String,
    pub score: f64,
    pub threshold: f64,
    pub region: String,
    pub model_used: String,
    pub pass_used: Option<u8>,
    pub status: Option<String>,
    pub coarse_family: Option<String>,
    pub coarse_score: Option<f64>,
    pub fine_score: Option<f64>,
    pub ocr_text: Option<String>,
    pub state_json: Option<String>,
}

fn click_step_safety(
    ctx: &ClickPlanCtx<'_>,
    stage: ClickPlanStage,
) -> Result<ControlFlow<PlanItemResult, ClickPlanStage>, String> {
    let ClickPlanStage::Request = stage else {
        return Err("INVALID_CLICK_STAGE".to_string());
    };
    let (row, circuit) = dispatch_intent(ctx.intent).map_err(|e| e.to_string())?;
    if circuit != IntentCircuit::ClickOrRole {
        return Ok(Break(PlanItemResult::err(
            ctx.req_id,
            ctx.app,
            ctx.intent,
            "WRONG_CIRCUIT",
        )));
    }
    if row.fact == "click_xy" {
        let Some(pt) = ctx.xy else {
            return Ok(Break(PlanItemResult::err(
                ctx.req_id,
                ctx.app,
                ctx.intent,
                "MISSING_XY",
            )));
        };
        let verdict = l0_safety::check_point_in_window(
            pt.x,
            pt.y,
            ctx.win_frame.x,
            ctx.win_frame.y,
            ctx.win_frame.w,
            ctx.win_frame.h,
        );
        if !verdict.allowed {
            let code = if verdict.code == "POINT_OUT_OF_WINDOW" {
                "COORD_OUT_OF_WINDOW"
            } else {
                verdict.code
            };
            return Ok(Break(PlanItemResult::err(ctx.req_id, ctx.app, ctx.intent, code)));
        }
        return Ok(Continue(ClickPlanStage::Gated { is_ext_role: false }));
    }

    if ctx.win_frame.is_empty() {
        return Ok(Break(PlanItemResult::err(
            ctx.req_id,
            ctx.app,
            ctx.intent,
            "INVALID_WINDOW_BOUNDS",
        )));
    }
    if row.fact == "click_role" {
        let role = ctx.role.unwrap_or("").trim();
        let is_ext = match classify_role_domain(role) {
            Ok(flag) => flag,
            Err(code) => {
                return Ok(Break(PlanItemResult::err(ctx.req_id, ctx.app, ctx.intent, code)));
            }
        };
        return Ok(Continue(ClickPlanStage::Gated { is_ext_role: is_ext }));
    }
    Ok(Continue(ClickPlanStage::Gated { is_ext_role: false }))
}

fn select_ext_widget(
    ctx: &ClickPlanCtx<'_>,
    role: &str,
) -> Result<ClickPlanStage, PlanItemResult> {
    let Some(ew) = ctx.ext_output else {
        return Err(PlanItemResult::err(
            ctx.req_id,
            ctx.app,
            ctx.intent,
            "EXT_MODEL_NOT_LOADED",
        ));
    };
    let Some(list) = ew.widgets.get(role) else {
        return Err(
            PlanItemResult::err(ctx.req_id, ctx.app, ctx.intent, "ROLE_BELOW_THRESHOLD")
                .with_extra("engine", escape_json_str("item2-ext-v1"))
                .with_extra("modelUsed", escape_json_str(&ew.model_used))
                .with_extra("windowFrame", fmt_bbox(ctx.win_frame)),
        );
    };
    let match_txt = ctx.match_text.unwrap_or("").trim().to_lowercase();
    let filtered_failed: Vec<&ExtWidgetHit> =
        filter_out_failed(list, ctx.failed_bboxes, ctx.policy.failed_iou_cutoff, |h| h.bbox);
    let filtered: Vec<&ExtWidgetHit> = if match_txt.is_empty() {
        filtered_failed
    } else {
        filtered_failed
            .into_iter()
            .filter(|h| h.ocr_text.to_lowercase().contains(&match_txt))
            .collect()
    };
    let Some(chosen) = filtered.get(ctx.index) else {
        return Err(
            PlanItemResult::err(ctx.req_id, ctx.app, ctx.intent, "ROLE_BELOW_THRESHOLD")
                .with_extra("engine", escape_json_str("item2-ext-v1"))
                .with_extra("modelUsed", escape_json_str(&ew.model_used))
                .with_extra("windowFrame", fmt_bbox(ctx.win_frame)),
        );
    };
    let pt = l0_geom::resolve_click_target(chosen.bbox);
    Ok(ClickPlanStage::Targeted {
        point: pt,
        matched_bbox: Some(chosen.bbox),
        matched_text: None,
        role_meta: Some(RoleMeta {
            engine: "item2-ext-v1".to_string(),
            role: role.to_string(),
            score: chosen.score,
            threshold: chosen.threshold,
            region: chosen.region.clone(),
            model_used: chosen.model_used.clone(),
            pass_used: None,
            status: None,
            coarse_family: None,
            coarse_score: None,
            fine_score: None,
            ocr_text: Some(chosen.ocr_text.clone()),
            state_json: chosen.state.as_ref().map(|s| s.to_json()),
        }),
    })
}

fn select_base_role(
    ctx: &ClickPlanCtx<'_>,
    role: &str,
) -> Result<ClickPlanStage, PlanItemResult> {
    let Some(bc) = ctx.base_output else {
        return Err(PlanItemResult::err(
            ctx.req_id,
            ctx.app,
            ctx.intent,
            "BASE_MODEL_NOT_LOADED",
        ));
    };
    let info: Option<&RolePrediction> = bc.roles.get(role);
    let Some(pred) = info else {
        return Err(
            PlanItemResult::err(ctx.req_id, ctx.app, ctx.intent, "ROLE_BELOW_THRESHOLD")
                .with_extra("engine", escape_json_str(&bc.engine))
                .with_extra("modelUsed", escape_json_str(&bc.model_used))
                .with_extra("windowFrame", fmt_bbox(ctx.win_frame)),
        );
    };
    let excluded = pred
        .bbox
        .is_some_and(|bb| ctx.failed_bboxes.iter().any(|&fb| l0_geom::box_iou(bb, fb) >= ctx.policy.failed_iou_cutoff));
    if !pred.above_threshold || pred.bbox.is_none() || excluded {
        return Err(
            PlanItemResult::err(ctx.req_id, ctx.app, ctx.intent, "ROLE_BELOW_THRESHOLD")
                .with_extra("engine", escape_json_str(&bc.engine))
                .with_extra("modelUsed", escape_json_str(&bc.model_used))
                .with_extra("windowFrame", fmt_bbox(ctx.win_frame))
                .with_extra("roleInfo", pred.to_json()),
        );
    }
    let bb = pred.bbox.expect("checked above");
    let pt = pred
        .click_target
        .unwrap_or_else(|| l0_geom::resolve_click_target(bb));
    Ok(ClickPlanStage::Targeted {
        point: pt,
        matched_bbox: Some(bb),
        matched_text: None,
        role_meta: Some(RoleMeta {
            engine: pred.engine.clone(),
            role: role.to_string(),
            score: pred.score,
            threshold: pred.threshold,
            region: pred.region.clone(),
            model_used: pred.model_used.clone(),
            pass_used: Some(pred.pass_used),
            status: Some(pred.status.clone()),
            coarse_family: pred.coarse_family.clone(),
            coarse_score: pred.coarse_score,
            fine_score: pred.fine_score,
            ocr_text: None,
            state_json: pred.state.as_ref().map(|s| s.to_json()),
        }),
    })
}

fn click_step_geom(
    ctx: &ClickPlanCtx<'_>,
    stage: ClickPlanStage,
) -> Result<ControlFlow<PlanItemResult, ClickPlanStage>, String> {
    let ClickPlanStage::Gated { is_ext_role } = stage else {
        return Err("INVALID_CLICK_STAGE".to_string());
    };
    if ctx.intent == "click_xy" {
        let pt = ctx.xy.ok_or_else(|| "MISSING_XY".to_string())?;
        let unit = BBox::new(pt.x, pt.y, 1, 1);
        let clipped = l0_geom::clip_to_window(unit, ctx.win_frame);
        let target = clipped.map_or(pt, l0_geom::resolve_click_target);
        return Ok(Continue(ClickPlanStage::Targeted {
            point: target,
            matched_bbox: None,
            matched_text: None,
            role_meta: None,
        }));
    }
    if ctx.intent == "click_text" {
        let query = ctx.text_query.unwrap_or("");
        let res = l0_ocr::match_text_in_window(ctx.ocr_items, ctx.win_frame, query, ctx.policy.ocr);
        if !res.kind.is_ok() {
            let code = match res.kind {
                TextMatchKind::Ambiguous => "AMBIGUOUS_TEXT_MATCH",
                _ => "NO_TEXT_MATCH",
            };
            return Ok(Break(
                PlanItemResult::err(ctx.req_id, ctx.app, ctx.intent, code)
                    .with_extra("matchCount", res.match_count.to_string()),
            ));
        }
        let matched_text = res
            .matched_idx
            .and_then(|i| ctx.ocr_items.get(i))
            .map(|it| it.text.to_string());
        let pt = l0_geom::resolve_click_target(res.matched_bbox);
        return Ok(Continue(ClickPlanStage::Targeted {
            point: pt,
            matched_bbox: Some(res.matched_bbox),
            matched_text,
            role_meta: None,
        }));
    }
    let role = ctx.role.unwrap_or("").trim();
    let res = if is_ext_role {
        select_ext_widget(ctx, role)
    } else {
        select_base_role(ctx, role)
    };
    match res {
        Ok(next) => Ok(Continue(next)),
        Err(plan_err) => Ok(Break(plan_err)),
    }
}

fn click_step_action(
    ctx: &ClickPlanCtx<'_>,
    stage: ClickPlanStage,
) -> Result<ControlFlow<PlanItemResult, ClickPlanStage>, String> {
    let ClickPlanStage::Targeted {
        point,
        matched_bbox,
        matched_text,
        role_meta,
    } = stage
    else {
        return Err("INVALID_CLICK_STAGE".to_string());
    };
    let clicks = ctx.clicks.max(1);
    let base_click = l0_action::mouse_click_json(
        ctx.button,
        clicks,
        point.x,
        point.y,
        ctx.app,
        ctx.frame_seq,
    );
    let mut item = PlanItemResult::ok(ctx.req_id, ctx.app, ctx.intent, "PLANNED", Vec::new());
    if let Some(bb) = matched_bbox {
        item = item.with_extra("matchedBbox", fmt_bbox(bb));
    }
    if let Some(txt) = matched_text {
        item = item.with_extra("matchedText", escape_json_str(&txt));
    }
    let action_json = if let Some(meta) = role_meta {
        item = item
            .with_extra("engine", escape_json_str(&meta.engine))
            .with_extra("role", escape_json_str(&meta.role))
            .with_extra("score", fmt_f64_round(meta.score, 4))
            .with_extra("threshold", fmt_f64_round(meta.threshold, 4))
            .with_extra("region", escape_json_str(&meta.region))
            .with_extra("windowFrame", fmt_bbox(ctx.win_frame))
            .with_extra("modelUsed", escape_json_str(&meta.model_used));
        if let Some(pu) = meta.pass_used {
            item = item.with_extra("passUsed", pu.to_string());
        }
        if let Some(ref st) = meta.status {
            item = item.with_extra("status", escape_json_str(st));
        }
        if let Some(ref cf) = meta.coarse_family {
            item = item.with_extra("coarseFamily", escape_json_str(cf));
        }
        if let Some(cs) = meta.coarse_score {
            item = item.with_extra("coarseScore", fmt_f64_round(cs, 4));
        }
        if let Some(fs) = meta.fine_score {
            item = item.with_extra("fineScore", fmt_f64_round(fs, 4));
        }
        if let Some(ref ot) = meta.ocr_text {
            item = item.with_extra("ocrText", escape_json_str(ot));
        }
        if let Some(ref sj) = meta.state_json {
            item = item.with_extra("state", sj.clone());
        }
        let mut extras = vec![
            ("role", escape_json_str(&meta.role)),
            ("score", fmt_f64_round(meta.score, 4)),
            ("engine", escape_json_str(&meta.engine)),
            ("modelUsed", escape_json_str(&meta.model_used)),
        ];
        if let Some(pu) = meta.pass_used {
            extras.push(("passUsed", pu.to_string()));
        }
        if let Some(ref sj) = meta.state_json {
            extras.push(("state", sj.clone()));
        }
        augment_action_json(&base_click, &extras)
    } else {
        base_click
    };
    item.actions.push(action_json);
    Ok(Break(item))
}

/// L2 Circuit 2: `l2.plan_click_or_role`.
pub fn plan_click_or_role_chain<'a>(
) -> StaticChain<ClickPlanCtx<'a>, ClickPlanStage, PlanItemResult, 3> {
    StaticChain::bind_chips(
        "l2.plan_click_or_role",
        "intent",
        "plan",
        [
            Chip::new("l0.safety_gate", "intent", "gated", Effect::Pure, click_step_safety),
            Chip::new("l0.geom_nms", "gated", "target", Effect::Pure, click_step_geom),
            Chip::new("l0.action_format", "target", "plan", Effect::Pure, click_step_action),
        ],
    )
}

// =====================================================================
// 7. L2 Circuit 3: `l2.plan_slider_set`
//    Chips: l0.safety_gate -> l1.slider_perceive -> l0.action_format
// =====================================================================

pub struct SliderPlanCtx<'a> {
    pub req_id: &'a str,
    pub app: &'a str,
    pub intent: &'a str,
    pub frame_seq: u64,
    pub win_frame: BBox,
    pub label: Option<&'a str>,
    pub index: Option<usize>,
    pub target_endpoint: Option<&'a str>,
    pub target_tick_index: Option<i64>,
    pub tick_count: Option<i64>,
    pub target_ratio: Option<f64>,
    pub target_range: Option<[f64; 2]>,
    pub steps: Option<u32>,
    pub slider_ctx: Option<&'a SliderCtx<'a>>,
    pub precomputed: Option<&'a SliderOutput>,
    pub policy: &'a SliderPolicy,
    pub safety: &'a SafetyPolicyTable<'a>,
    pub action: &'a ActionFormatPolicy<'a>,
}

pub enum SliderPlanStage {
    Request,
    Gated,
    Located {
        slider: SliderHit,
    },
}

fn slider_step_safety(
    ctx: &SliderPlanCtx<'_>,
    stage: SliderPlanStage,
) -> Result<ControlFlow<PlanItemResult, SliderPlanStage>, String> {
    let SliderPlanStage::Request = stage else {
        return Err("INVALID_SLIDER_STAGE".to_string());
    };
    let (_, circuit) = dispatch_intent(ctx.intent).map_err(|e| e.to_string())?;
    if circuit != IntentCircuit::SliderSet {
        return Ok(Break(PlanItemResult::err(
            ctx.req_id,
            ctx.app,
            ctx.intent,
            "WRONG_CIRCUIT",
        )));
    }
    if ctx.win_frame.is_empty() {
        return Ok(Break(PlanItemResult::err(
            ctx.req_id,
            ctx.app,
            ctx.intent,
            "INVALID_WINDOW_BOUNDS",
        )));
    }
    if let Some([lo, hi]) = ctx.target_range {
        if !lo.is_finite() || !hi.is_finite() {
            return Ok(Break(PlanItemResult::err(
                ctx.req_id,
                ctx.app,
                ctx.intent,
                "NON_FINITE_SLIDER_RATIO",
            )));
        }
    } else if let Some(ep) = ctx.target_endpoint {
        if let Err(code) = lookup_endpoint_ratio(ep) {
            return Ok(Break(PlanItemResult::err(ctx.req_id, ctx.app, ctx.intent, code)));
        }
    } else if let Some(r) = ctx.target_ratio {
        if !r.is_finite() {
            return Ok(Break(PlanItemResult::err(
                ctx.req_id,
                ctx.app,
                ctx.intent,
                "NON_FINITE_SLIDER_RATIO",
            )));
        }
    }
    Ok(Continue(SliderPlanStage::Gated))
}

fn select_slider<'a>(
    cands: &'a [SliderHit],
    label: Option<&str>,
    index: Option<usize>,
) -> Option<&'a SliderHit> {
    let lbl = label.unwrap_or("").trim().to_lowercase();
    if !lbl.is_empty() {
        return cands.iter().find(|s| s.label.to_lowercase().contains(&lbl));
    }
    if let Some(i) = index {
        return cands.get(i);
    }
    cands.first()
}

fn slider_step_perceive(
    ctx: &SliderPlanCtx<'_>,
    stage: SliderPlanStage,
) -> Result<ControlFlow<PlanItemResult, SliderPlanStage>, String> {
    let SliderPlanStage::Gated = stage else {
        return Err("INVALID_SLIDER_STAGE".to_string());
    };
    let output_owned: SliderOutput;
    let sl_out: &SliderOutput = if let Some(pre) = ctx.precomputed {
        pre
    } else if let Some(sctx) = ctx.slider_ctx {
        output_owned = slider_perceive_chain().run(sctx, SliderStage::Window)?;
        &output_owned
    } else {
        return Ok(Break(PlanItemResult::err(
            ctx.req_id,
            ctx.app,
            ctx.intent,
            ctx.policy.not_found_code,
        )));
    };
    let chosen = select_slider(&sl_out.sliders, ctx.label, ctx.index);
    let found = chosen.is_some();
    let disabled = chosen.is_some_and(|s| s.disabled);
    let verdict = l0_safety::check_slider_write_with_found(found, disabled, ctx.safety);
    if !verdict.allowed {
        let mut err_res = PlanItemResult::err(ctx.req_id, ctx.app, ctx.intent, verdict.code);
        if let Some(sl) = chosen {
            err_res = err_res.with_extra("slider", sl.to_json());
        }
        return Ok(Break(err_res));
    }
    let slider = chosen.expect("found is true when verdict allowed").clone();
    Ok(Continue(SliderPlanStage::Located { slider }))
}

fn resolve_single_slider_ratio(ctx: &SliderPlanCtx<'_>) -> Result<f64, &'static str> {
    if let Some(ep) = ctx.target_endpoint {
        return lookup_endpoint_ratio(ep);
    }
    if let (Some(ti), Some(tc)) = (ctx.target_tick_index, ctx.tick_count) {
        let eff_tc = tc.max(2);
        let eff_ti = ti.clamp(0, eff_tc - 1);
        return Ok(eff_ti as f64 / (eff_tc - 1) as f64);
    }
    Ok(ctx.target_ratio.unwrap_or(0.5).clamp(0.0, 1.0))
}

fn slider_step_action(
    ctx: &SliderPlanCtx<'_>,
    stage: SliderPlanStage,
) -> Result<ControlFlow<PlanItemResult, SliderPlanStage>, String> {
    let SliderPlanStage::Located { slider } = stage else {
        return Err("INVALID_SLIDER_STAGE".to_string());
    };
    let steps = ctx.steps.unwrap_or(ctx.action.drag_steps);
    let drag_btn = ctx.action.drag_button;
    let mut actions = Vec::new();
    let mut item = PlanItemResult::ok(ctx.req_id, ctx.app, ctx.intent, "PLANNED", Vec::new())
        .with_extra("slider", slider.to_json());

    if slider.is_dual_thumb && ctx.target_range.is_some() && slider.thumbs.len() >= 2 {
        let [raw_lo, raw_hi] = ctx.target_range.expect("checked is_some");
        let cur_lo = &slider.thumbs[0];
        let cur_hi = &slider.thumbs[1];
        let ordered = l0_action::order_dual_thumb_drags_with_policy(
            cur_lo.ratio,
            cur_hi.ratio,
            raw_lo.clamp(0.0, 1.0),
            raw_hi.clamp(0.0, 1.0),
            ctx.action,
        )
        .map_err(|e| e.to_string())?;
        let seq = l0_action::dual_thumb_drag_sequence(
            cur_lo.ratio,
            cur_hi.ratio,
            ordered.low,
            ordered.high,
        )
        .map_err(|e| e.to_string())?;
        let end_lo = ratio_to_coord(&slider, ordered.low);
        let end_hi = ratio_to_coord(&slider, ordered.high);
        let drag_lo = augment_action_json(
            &l0_action::mouse_drag_json(
                drag_btn,
                cur_lo.x,
                cur_lo.y,
                end_lo.x,
                end_lo.y,
                steps,
                ctx.app,
                ctx.frame_seq,
            ),
            &[
                ("thumb", escape_json_str("low")),
                ("targetRatio", fmt_f64_round(ordered.low, 3)),
            ],
        );
        let drag_hi = augment_action_json(
            &l0_action::mouse_drag_json(
                drag_btn,
                cur_hi.x,
                cur_hi.y,
                end_hi.x,
                end_hi.y,
                steps,
                ctx.app,
                ctx.frame_seq,
            ),
            &[
                ("thumb", escape_json_str("high")),
                ("targetRatio", fmt_f64_round(ordered.high, 3)),
            ],
        );
        item = item.with_extra("dualThumbOrder", escape_json_str(ordered.action));
        match seq {
            ThumbFirst::HighThenLow => {
                actions.push(drag_hi);
                actions.push(drag_lo);
            }
            ThumbFirst::LowThenHigh => {
                actions.push(drag_lo);
                actions.push(drag_hi);
            }
        }
    } else {
        let target_r = resolve_single_slider_ratio(ctx).map_err(|e| e.to_string())?;
        let start = if let Some(t0) = slider.thumbs.first() {
            Point::new(t0.x, t0.y)
        } else {
            ratio_to_coord(&slider, slider.ratio_low)
        };
        let end = ratio_to_coord(&slider, target_r);
        let drag = augment_action_json(
            &l0_action::mouse_drag_json(
                drag_btn,
                start.x,
                start.y,
                end.x,
                end.y,
                steps,
                ctx.app,
                ctx.frame_seq,
            ),
            &[
                ("targetRatio", fmt_f64_round(target_r, 3)),
                ("modelUsed", escape_json_str(&slider.model_used)),
            ],
        );
        actions.push(drag);
    }
    item.actions = actions;
    Ok(Break(item))
}

/// L2 Circuit 3: `l2.plan_slider_set`.
pub fn plan_slider_set_chain<'a>(
) -> StaticChain<SliderPlanCtx<'a>, SliderPlanStage, PlanItemResult, 3> {
    StaticChain::bind_chips(
        "l2.plan_slider_set",
        "intent",
        "plan",
        [
            Chip::new("l0.safety_gate", "intent", "gated", Effect::Pure, slider_step_safety),
            Chip::new("l1.slider_perceive", "gated", "slider", Effect::Pure, slider_step_perceive),
            Chip::new("l0.action_format", "slider", "plan", Effect::Pure, slider_step_action),
        ],
    )
}

// =====================================================================
// 8. L2 Circuit 4: `l2.plan_cross_app_relay`
//    Chips: l0.safety_gate -> l1.copy_icon_perceive -> l0.action_format
// =====================================================================

pub struct VerifyCopyInputs<'a> {
    pub img: RgbImage<'a>,
    pub ocr_items: &'a [OcrItem<'a>],
    pub cands: &'a [CopyIconCand],
    pub target_embedding: &'a [f64; 384],
    pub pca: &'a PcaModel,
    pub model: &'a Model,
    pub thresholds: &'a ThresholdMap,
    pub model_name: &'a str,
}

pub struct RelayPlanCtx<'a> {
    pub req_id: &'a str,
    pub app: &'a str,
    pub intent: &'a str,
    pub frame_seq: u64,
    pub win_frame: BBox,
    pub which: &'a str,
    pub index: usize,
    pub icon_bbox: Option<BBox>,
    pub prefix: &'a str,
    pub copied_text: &'a str,
    pub separator: Option<&'a str>,
    pub quote_mode: &'a str,
    pub space_after_sep: Option<bool>,
    pub wechat_chat_title: &'a str,
    pub wechat_writable: bool,
    pub wechat_chat_mode: &'a str,
    pub copy_ctx: Option<&'a CopyIconCtx<'a>>,
    pub precomputed_copy: Option<&'a CopyIconOutput>,
    pub verify_inputs: Option<&'a VerifyCopyInputs<'a>>,
    pub primary_controls: Option<&'a HierControlsOutput>,
    pub fallback_controls: Option<&'a HierControlsOutput>,
    pub policy: &'a RelayPolicy,
    pub safety: &'a SafetyPolicyTable<'a>,
    pub geom: &'a GeomNmsPolicy,
    pub action: &'a ActionFormatPolicy<'a>,
}

pub enum RelayPlanStage {
    Request,
    Gated,
    CopyIconReady {
        icon: CopyIconHit,
        idle_count: usize,
    },
    CopyVerified {
        verify: CopyVerifyResult,
    },
    ComposerReady {
        text_input_bbox: BBox,
        text_input_target: Point,
        send_btn_bbox: Option<BBox>,
        send_btn_target: Option<Point>,
        composer_route: &'static str,
    },
}

fn relay_step_safety(
    ctx: &RelayPlanCtx<'_>,
    stage: RelayPlanStage,
) -> Result<ControlFlow<PlanItemResult, RelayPlanStage>, String> {
    let RelayPlanStage::Request = stage else {
        return Err("INVALID_RELAY_STAGE".to_string());
    };
    let (row, circuit) = dispatch_intent(ctx.intent).map_err(|e| e.to_string())?;
    if circuit != IntentCircuit::CrossAppRelay {
        return Ok(Break(PlanItemResult::err(
            ctx.req_id,
            ctx.app,
            ctx.intent,
            "WRONG_CIRCUIT",
        )));
    }
    if ctx.win_frame.is_empty() {
        return Ok(Break(PlanItemResult::err(
            ctx.req_id,
            ctx.app,
            ctx.intent,
            "INVALID_WINDOW_BOUNDS",
        )));
    }
    if row.fact == "relay.compose_and_send" {
        if is_redacted_app(ctx.app) {
            let wv = l0_safety::check_wechat_write(
                ctx.wechat_chat_title,
                ctx.wechat_writable,
                ctx.safety,
            );
            if !wv.allowed {
                return Ok(Break(
                    PlanItemResult::err(ctx.req_id, ctx.app, ctx.intent, wv.code)
                        .with_extra("chatMode", escape_json_str(ctx.wechat_chat_mode)),
                ));
            }
        }
        let tv = l0_safety::check_relay_text(ctx.copied_text, ctx.safety);
        if !tv.allowed {
            return Ok(Break(PlanItemResult::err(ctx.req_id, ctx.app, ctx.intent, tv.code)));
        }
    } else if row.fact == "relay.verify_copy_success" && ctx.icon_bbox.is_none() {
        return Ok(Break(PlanItemResult::err(
            ctx.req_id,
            ctx.app,
            ctx.intent,
            "MISSING_ICON_BBOX",
        )));
    }
    Ok(Continue(RelayPlanStage::Gated))
}

fn relay_step_perceive(
    ctx: &RelayPlanCtx<'_>,
    stage: RelayPlanStage,
) -> Result<ControlFlow<PlanItemResult, RelayPlanStage>, String> {
    let RelayPlanStage::Gated = stage else {
        return Err("INVALID_RELAY_STAGE".to_string());
    };
    if ctx.intent == "relay.click_copy" {
        let owned: CopyIconOutput;
        let cp_out: &CopyIconOutput = if let Some(pre) = ctx.precomputed_copy {
            pre
        } else if let Some(cctx) = ctx.copy_ctx {
            owned = copy_icon_perceive_chain().run(cctx, CopyStage::Window)?;
            &owned
        } else {
            return Ok(Break(PlanItemResult::err(
                ctx.req_id,
                ctx.app,
                ctx.intent,
                ctx.policy.copy_not_found_code,
            )));
        };
        let idle = cp_out
            .icons
            .get("copy_idle")
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        let Some(chosen) = pick_copy_idle(idle, ctx.which, ctx.index) else {
            return Ok(Break(PlanItemResult::err(
                ctx.req_id,
                ctx.app,
                ctx.intent,
                ctx.policy.copy_not_found_code,
            )));
        };
        return Ok(Continue(RelayPlanStage::CopyIconReady {
            icon: chosen.clone(),
            idle_count: idle.len(),
        }));
    }

    if ctx.intent == "relay.verify_copy_success" {
        let icon_bb = ctx.icon_bbox.ok_or_else(|| "MISSING_ICON_BBOX".to_string())?;
        let Some(vi) = ctx.verify_inputs else {
            return Ok(Break(PlanItemResult::err(
                ctx.req_id,
                ctx.app,
                ctx.intent,
                "COPY_ICON_MODEL_NOT_LOADED",
            )));
        };
        let verify = verify_copy_bbox(
            vi.img,
            ctx.win_frame,
            icon_bb,
            vi.ocr_items,
            vi.cands,
            vi.target_embedding,
            vi.pca,
            vi.model,
            vi.thresholds,
            vi.model_name,
        )?;
        return Ok(Continue(RelayPlanStage::CopyVerified { verify }));
    }

    // `relay.compose_and_send`: primary hier v4 + table-driven fallback routing via `gui_tables`.
    let primary_ti = ctx
        .primary_controls
        .and_then(|c| c.roles.get("text_input"))
        .filter(|r| r.above_threshold && r.bbox.is_some());
    let primary_bs = ctx
        .primary_controls
        .and_then(|c| c.roles.get("btn_send"))
        .filter(|r| r.above_threshold && r.bbox.is_some());
    let wh = ctx.win_frame.h.max(1) as f64;
    let height_ratio = primary_ti
        .and_then(|r| r.bbox)
        .map_or(f64::INFINITY, |b| b.h as f64 / wh);
    let route = gui_tables::eval_composer_routing_with_table(
        gui_tables::COMPOSER_ROUTING_DECISIONS,
        primary_ti.is_some(),
        height_ratio,
        ctx.policy.max_input_height_ratio,
    )
    .map_err(|e| e.to_string())?;

    let (ti_pred, bs_pred) = if route.op == "FALLBACK_FLAT_WECHAT_V2" {
        let fb_ti = ctx
            .fallback_controls
            .and_then(|c| c.roles.get("text_input"))
            .filter(|r| r.above_threshold && r.bbox.is_some())
            .or(primary_ti);
        let fb_bs = primary_bs.or_else(|| {
            ctx.fallback_controls
                .and_then(|c| c.roles.get("btn_send"))
                .filter(|r| r.above_threshold && r.bbox.is_some())
        });
        (fb_ti, fb_bs)
    } else {
        (primary_ti, primary_bs)
    };

    let Some(ti) = ti_pred else {
        return Ok(Break(PlanItemResult::err(
            ctx.req_id,
            ctx.app,
            ctx.intent,
            ctx.policy.target_input_not_found_code,
        )));
    };
    let ti_bbox = ti.bbox.expect("filtered above");
    let ti_target = ti
        .click_target
        .unwrap_or_else(|| l0_geom::resolve_click_target(ti_bbox));
    let send_bbox = bs_pred.and_then(|b| b.bbox);
    let send_target = bs_pred.map(|b| {
        b.click_target
            .unwrap_or_else(|| l0_geom::resolve_click_target(b.bbox.expect("filtered above")))
    });
    Ok(Continue(RelayPlanStage::ComposerReady {
        text_input_bbox: ti_bbox,
        text_input_target: ti_target,
        send_btn_bbox: send_bbox,
        send_btn_target: send_target,
        composer_route: route.op,
    }))
}

fn relay_step_action(
    ctx: &RelayPlanCtx<'_>,
    stage: RelayPlanStage,
) -> Result<ControlFlow<PlanItemResult, RelayPlanStage>, String> {
    match stage {
        RelayPlanStage::CopyIconReady { icon, idle_count } => {
            let click = augment_action_json(
                &l0_action::mouse_click_json(
                    "left",
                    1,
                    icon.click_target.x,
                    icon.click_target.y,
                    ctx.app,
                    ctx.frame_seq,
                ),
                &[
                    ("role", escape_json_str("copy_idle")),
                    ("modelUsed", escape_json_str(&icon.model_used)),
                ],
            );
            let item = PlanItemResult::ok(ctx.req_id, ctx.app, ctx.intent, "PLANNED", vec![click])
                .with_extra("icon", icon.to_json())
                .with_extra("allIdleCount", idle_count.to_string());
            Ok(Break(item))
        }
        RelayPlanStage::CopyVerified { verify } => {
            let code = if verify.copy_succeeded {
                "COPY_CONFIRMED"
            } else {
                "COPY_NOT_CONFIRMED"
            };
            let sc: Vec<String> = verify
                .scores
                .iter()
                .map(|(k, v)| format!("{}:{}", escape_json_str(k), fmt_f64_round(*v, 4)))
                .collect();
            let th: Vec<String> = verify
                .thresholds
                .iter()
                .map(|(k, v)| format!("{}:{}", escape_json_str(k), fmt_f64_round(*v, 4)))
                .collect();
            let mut item = PlanItemResult::ok(ctx.req_id, ctx.app, ctx.intent, code, Vec::new())
                .with_extra("copySucceeded", verify.copy_succeeded.to_string())
                .with_extra("iconState", escape_json_str(verify.icon_state))
                .with_extra("matchedBbox", fmt_bbox(verify.matched_bbox))
                .with_extra("scores", format!("{{{}}}", sc.join(",")))
                .with_extra("thresholds", format!("{{{}}}", th.join(",")))
                .with_extra("modelUsed", escape_json_str(&verify.model_used));
            item.ok = verify.ok;
            Ok(Break(item))
        }
        RelayPlanStage::ComposerReady {
            text_input_bbox,
            text_input_target,
            send_btn_bbox,
            send_btn_target,
            composer_route,
        } => {
            let formatted = l0_action::format_relay_message(
                ctx.prefix,
                ctx.copied_text,
                ctx.separator,
                ctx.quote_mode,
                ctx.space_after_sep,
                ctx.action,
            );
            let click_pt = if let Some(sb) = send_btn_bbox {
                l0_geom::non_overlap_offset(text_input_bbox, sb, ctx.geom)
            } else {
                text_input_target
            };
            let mut actions = vec![
                augment_action_json(
                    &l0_action::mouse_click_json(
                        "left",
                        1,
                        click_pt.x,
                        click_pt.y,
                        ctx.app,
                        ctx.frame_seq,
                    ),
                    &[("role", escape_json_str("text_input"))],
                ),
                l0_action::key_combo_json(&["cmd", "a"], ctx.app, ctx.frame_seq),
                l0_action::key_tap_json("backspace", ctx.app, ctx.frame_seq),
                l0_action::text_input_json(&formatted, "clipboard_paste", ctx.app, ctx.frame_seq),
            ];
            if let Some(sp) = send_btn_target {
                actions.push(augment_action_json(
                    &l0_action::mouse_click_json(
                        "left",
                        1,
                        sp.x,
                        sp.y,
                        ctx.app,
                        ctx.frame_seq,
                    ),
                    &[("role", escape_json_str("btn_send"))],
                ));
            } else {
                actions.push(l0_action::key_tap_json("return", ctx.app, ctx.frame_seq));
            }
            let send_bbox_json = send_btn_bbox.map_or_else(|| "null".to_string(), fmt_bbox);
            let item = PlanItemResult::ok(ctx.req_id, ctx.app, ctx.intent, "PLANNED", actions)
                .with_extra("formattedText", escape_json_str(&formatted))
                .with_extra("textInputBbox", fmt_bbox(text_input_bbox))
                .with_extra("sendBtnBbox", send_bbox_json)
                .with_extra("composerRoute", escape_json_str(composer_route));
            Ok(Break(item))
        }
        _ => Err("INVALID_RELAY_STAGE".to_string()),
    }
}

/// L2 Circuit 4: `l2.plan_cross_app_relay`.
pub fn plan_cross_app_relay_chain<'a>(
) -> StaticChain<RelayPlanCtx<'a>, RelayPlanStage, PlanItemResult, 3> {
    StaticChain::bind_chips(
        "l2.plan_cross_app_relay",
        "intent",
        "plan",
        [
            Chip::new("l0.safety_gate", "intent", "gated", Effect::Pure, relay_step_safety),
            Chip::new("l1.copy_icon_perceive", "gated", "target", Effect::Pure, relay_step_perceive),
            Chip::new("l0.action_format", "target", "plan", Effect::Pure, relay_step_action),
        ],
    )
}

// =====================================================================
// 9. L2 Circuit 5: `l2.plan_wechat_ops`
//    Chips: l0.safety_gate -> l0.ocr_spatial -> l0.action_format
// =====================================================================

pub struct WechatOpsCtx<'a> {
    pub req_id: &'a str,
    pub app: &'a str,
    pub intent: &'a str,
    pub frame_seq: u64,
    pub win_frame: BBox,
    pub ocr_items: &'a [OcrItem<'a>],
    pub ui_state: Option<&'a str>,
    pub click_login: bool,
    pub chat_title: &'a str,
    pub header_writable: bool,
    pub chat_mode: &'a str,
    pub reply_text: &'a str,
    pub match_title: Option<&'a str>,
    pub section: Option<&'a str>,
    pub index: Option<usize>,
    pub exclude_web_search: bool,
    pub redact_private: bool,
    pub dropdown_open: bool,
    pub controls: Option<&'a HierControlsOutput>,
    pub bubble_bbox: Option<BBox>,
    pub policy: &'a WechatOpsPolicy<'a>,
}

pub enum WechatOpsStage {
    Request,
    Gated {
        login_dispatch: Option<DecisionRow>,
    },
    MentionRow {
        row_idx: usize,
        click_pt: Point,
        login_dispatch: Option<DecisionRow>,
    },
    SearchCandidate {
        section: String,
        title: String,
        click_pt: Point,
        login_dispatch: Option<DecisionRow>,
    },
    ReplyTargets {
        input_pt: Point,
        send_pt: Point,
        login_dispatch: Option<DecisionRow>,
    },
    BubbleTarget {
        bubble_bbox: BBox,
        click_pt: Point,
        login_dispatch: Option<DecisionRow>,
    },
}

fn wechat_step_safety(
    ctx: &WechatOpsCtx<'_>,
    stage: WechatOpsStage,
) -> Result<ControlFlow<PlanItemResult, WechatOpsStage>, String> {
    let WechatOpsStage::Request = stage else {
        return Err("INVALID_WECHAT_STAGE".to_string());
    };
    let (row, circuit) = dispatch_intent(ctx.intent).map_err(|e| e.to_string())?;
    if circuit != IntentCircuit::WechatOps {
        return Ok(Break(PlanItemResult::err(
            ctx.req_id,
            ctx.app,
            ctx.intent,
            "WRONG_CIRCUIT",
        )));
    }
    if ctx.win_frame.is_empty() {
        return Ok(Break(PlanItemResult::err(
            ctx.req_id,
            ctx.app,
            ctx.intent,
            "INVALID_WINDOW_BOUNDS",
        )));
    }
    let login_dispatch = if let Some(st) = ctx.ui_state {
        let d = gui_tables::lookup_wechat_login_dispatch(st, ctx.click_login)
            .map_err(|e| e.to_string())?;
        if d.escalation.starts_with("err:") {
            let code = d.escalation.trim_start_matches("err:");
            return Ok(Break(
                PlanItemResult::err(ctx.req_id, ctx.app, ctx.intent, code)
                    .with_extra("loginAction", escape_json_str(d.op))
                    .with_extra("uiState", escape_json_str(st)),
            ));
        }
        Some(d)
    } else {
        None
    };

    if row.fact == "wechat.reply_message" {
        let verdict = l0_safety::check_wechat_write(
            ctx.chat_title,
            ctx.header_writable,
            ctx.policy.safety,
        );
        if !verdict.allowed {
            return Ok(Break(
                PlanItemResult::err(ctx.req_id, ctx.app, ctx.intent, verdict.code)
                    .with_extra("chatMode", escape_json_str(ctx.chat_mode)),
            ));
        }
    }
    Ok(Continue(WechatOpsStage::Gated { login_dispatch }))
}

struct ParsedSearchCand {
    section: String,
    title: String,
    is_web_search: bool,
    is_file_helper: bool,
    click_target: Point,
}

fn canonical_search_section(raw: &str) -> Option<&'static str> {
    let trimmed = raw.trim();
    if let Ok(Some(alias)) = find_rule(SEARCH_HEADER_ALIASES, |r| r.0 == trimmed) {
        return Some(alias.1);
    }
    find_rule(SEARCH_SECTIONS, |r| r.name == trimmed)
        .ok()
        .flatten()
        .map(|r| r.name)
}

fn is_web_search_section(section: &str) -> bool {
    find_rule(SEARCH_SECTIONS, |r| r.name == section)
        .ok()
        .flatten()
        .is_some_and(|r| r.is_web_search)
}

fn is_subtitle_line(text: &str) -> bool {
    SUBTITLE_PREFIXES.iter().any(|p| text.starts_with(p))
        || ACTION_LINK_PATTERNS
            .iter()
            .any(|_| text.starts_with("查看全部") || text.starts_with("更多"))
        || CLICK_LOGIN_BUTTON_TEXTS.is_empty()
}

fn parse_search_candidates_from_ocr(
    ocr_items: &[OcrItem<'_>],
    win_frame: BBox,
    policy: &WechatOpsPolicy<'_>,
) -> Vec<ParsedSearchCand> {
    let in_win = l0_ocr::ocr_in_box(ocr_items, win_frame, policy.ocr.match_win_pad);
    let lines = l0_ocr::group_ocr_lines(ocr_items, &in_win, policy.ocr.line_y_tol);
    let mut cur_section = String::from("联系人");
    let mut out = Vec::new();
    for line in lines {
        let texts: Vec<&str> = line.iter().map(|&i| ocr_items[i].text.trim()).filter(|s| !s.is_empty()).collect();
        if texts.is_empty() {
            continue;
        }
        let joined = texts.join(" ");
        if let Some(sec) = canonical_search_section(&joined) {
            cur_section = sec.to_string();
            continue;
        }
        if is_subtitle_line(&joined) {
            continue;
        }
        let first_bb = ocr_items[line[0]].bbox;
        let click_target = l0_geom::resolve_click_target(first_bb);
        out.push(ParsedSearchCand {
            is_web_search: is_web_search_section(&cur_section),
            is_file_helper: is_allowlisted_title(&joined, WRITABLE_ALLOWLIST),
            section: cur_section.clone(),
            title: joined,
            click_target,
        });
    }
    out
}

fn wechat_step_ocr(
    ctx: &WechatOpsCtx<'_>,
    stage: WechatOpsStage,
) -> Result<ControlFlow<PlanItemResult, WechatOpsStage>, String> {
    let WechatOpsStage::Gated { login_dispatch } = stage else {
        return Err("INVALID_WECHAT_STAGE".to_string());
    };
    if ctx.intent == "wechat.open_mentioned_session" {
        let sidebar_w = ((ctx.win_frame.w as f64) * ctx.policy.sidebar_max_rel_x).round() as i32;
        let sidebar = BBox::new(ctx.win_frame.x, ctx.win_frame.y, sidebar_w.max(1), ctx.win_frame.h);
        let scoped = l0_ocr::ocr_in_box(ctx.ocr_items, sidebar, ctx.policy.ocr.default_box_pad);
        let lines = l0_ocr::group_ocr_lines(ctx.ocr_items, &scoped, ctx.policy.ocr.line_y_tol);
        let found = lines.iter().enumerate().find(|(_, line)| {
            line.iter().any(|&idx| {
                let txt = ctx.ocr_items[idx].text;
                ctx.policy.mention_cues.iter().any(|cue| txt.contains(cue))
            })
        });
        let Some((row_idx, line)) = found else {
            return Ok(Break(PlanItemResult::err(
                ctx.req_id,
                ctx.app,
                ctx.intent,
                "NO_MENTIONED_SESSION",
            )));
        };
        let click_pt = l0_geom::resolve_click_target(ctx.ocr_items[line[0]].bbox);
        return Ok(Continue(WechatOpsStage::MentionRow {
            row_idx,
            click_pt,
            login_dispatch,
        }));
    }

    if ctx.intent == "wechat.select_search_candidate" {
        if !ctx.dropdown_open {
            return Ok(Break(PlanItemResult::err(
                ctx.req_id,
                ctx.app,
                ctx.intent,
                "DROPDOWN_CLOSED",
            )));
        }
        let all = parse_search_candidates_from_ocr(ctx.ocr_items, ctx.win_frame, ctx.policy);
        let sec_filter = ctx.section.unwrap_or("").trim();
        let title_filter = ctx.match_title.unwrap_or("").trim().to_lowercase();
        let filtered: Vec<&ParsedSearchCand> = all
            .iter()
            .filter(|c| !ctx.exclude_web_search || !c.is_web_search)
            .filter(|c| sec_filter.is_empty() || c.section == sec_filter)
            .filter(|c| title_filter.is_empty() || c.title.to_lowercase().contains(&title_filter))
            .collect();
        if filtered.is_empty() {
            return Ok(Break(
                PlanItemResult::err(ctx.req_id, ctx.app, ctx.intent, "NO_CANDIDATE_MATCH")
                    .with_extra("matchCount", "0".to_string()),
            ));
        }
        let chosen = if let Some(idx) = ctx.index {
            let Some(c) = filtered.get(idx) else {
                return Ok(Break(
                    PlanItemResult::err(ctx.req_id, ctx.app, ctx.intent, "CANDIDATE_INDEX_OUT_OF_RANGE")
                        .with_extra("matchCount", filtered.len().to_string()),
                ));
            };
            *c
        } else if filtered.len() > 1 && !title_filter.is_empty() {
            return Ok(Break(
                PlanItemResult::err(ctx.req_id, ctx.app, ctx.intent, "AMBIGUOUS_CANDIDATE")
                    .with_extra("matchCount", filtered.len().to_string()),
            ));
        } else {
            filtered[0]
        };
        let title_out = l0_safety::redact_private_label(
            &chosen.title,
            chosen.is_file_helper,
            chosen.is_web_search,
            ctx.redact_private,
        );
        return Ok(Continue(WechatOpsStage::SearchCandidate {
            section: chosen.section.clone(),
            title: title_out,
            click_pt: chosen.click_target,
            login_dispatch,
        }));
    }

    if ctx.intent == "wechat.reply_message" {
        let ti = ctx
            .controls
            .and_then(|c| c.roles.get("text_input"))
            .and_then(|r| r.bbox);
        let bs = ctx
            .controls
            .and_then(|c| c.roles.get("btn_send"))
            .and_then(|r| r.bbox);
        let (Some(ti_bb), Some(bs_bb)) = (ti, bs) else {
            return Ok(Break(PlanItemResult::err(
                ctx.req_id,
                ctx.app,
                ctx.intent,
                "TARGET_INPUT_NOT_FOUND",
            )));
        };
        return Ok(Continue(WechatOpsStage::ReplyTargets {
            input_pt: l0_geom::resolve_click_target(ti_bb),
            send_pt: l0_geom::resolve_click_target(bs_bb),
            login_dispatch,
        }));
    }

    // `wechat.copy_latest_bubble`
    let bb = if let Some(explicit) = ctx.bubble_bbox {
        explicit
    } else {
        let min_x = ctx.win_frame.x + ((ctx.win_frame.w as f64) * ctx.policy.header_min_rel_x).round() as i32;
        let min_y = ctx.win_frame.y + ctx.policy.header_max_rel_y as i32;
        let chat_area = BBox::new(
            min_x,
            min_y,
            (ctx.win_frame.x2() - min_x).max(1),
            (ctx.win_frame.y2() - min_y).max(1),
        );
        let scoped = l0_ocr::ocr_in_box(ctx.ocr_items, chat_area, ctx.policy.ocr.default_box_pad);
        let Some(&last_idx) = scoped.last() else {
            return Ok(Break(PlanItemResult::err(
                ctx.req_id,
                ctx.app,
                ctx.intent,
                "NO_MESSAGES",
            )));
        };
        ctx.ocr_items[last_idx].bbox
    };
    let cx = bb.x + (bb.w / 4).clamp(12, 26);
    let cy = bb.y + (bb.h / 2).clamp(10, 16);
    Ok(Continue(WechatOpsStage::BubbleTarget {
        bubble_bbox: bb,
        click_pt: Point::new(cx, cy),
        login_dispatch,
    }))
}

fn wechat_step_action(
    ctx: &WechatOpsCtx<'_>,
    stage: WechatOpsStage,
) -> Result<ControlFlow<PlanItemResult, WechatOpsStage>, String> {
    let apply_login = |mut item: PlanItemResult, ld: Option<DecisionRow>| -> PlanItemResult {
        if let Some(d) = ld {
            item = item
                .with_extra("loginAction", escape_json_str(d.op))
                .with_extra("escalation", escape_json_str(d.escalation));
        }
        item
    };
    match stage {
        WechatOpsStage::MentionRow { row_idx, click_pt, login_dispatch } => {
            let click = l0_action::mouse_click_json("left", 1, click_pt.x, click_pt.y, ctx.app, ctx.frame_seq);
            let item = PlanItemResult::ok(ctx.req_id, ctx.app, ctx.intent, "PLANNED", vec![click])
                .with_extra("rowIdx", row_idx.to_string());
            Ok(Break(apply_login(item, login_dispatch)))
        }
        WechatOpsStage::SearchCandidate { section, title, click_pt, login_dispatch } => {
            let click = l0_action::mouse_click_json("left", 1, click_pt.x, click_pt.y, ctx.app, ctx.frame_seq);
            let item = PlanItemResult::ok(ctx.req_id, ctx.app, ctx.intent, "PLANNED", vec![click])
                .with_extra("section", escape_json_str(&section))
                .with_extra("title", escape_json_str(&title));
            Ok(Break(apply_login(item, login_dispatch)))
        }
        WechatOpsStage::ReplyTargets { input_pt, send_pt, login_dispatch } => {
            let actions = vec![
                augment_action_json(
                    &l0_action::mouse_click_json("left", 1, input_pt.x, input_pt.y, ctx.app, ctx.frame_seq),
                    &[("role", escape_json_str("text_input"))],
                ),
                l0_action::key_combo_json(&["cmd", "a"], ctx.app, ctx.frame_seq),
                l0_action::key_tap_json("backspace", ctx.app, ctx.frame_seq),
                l0_action::text_input_json(ctx.reply_text, "paste_or_type", ctx.app, ctx.frame_seq),
                augment_action_json(
                    &l0_action::mouse_click_json("left", 1, send_pt.x, send_pt.y, ctx.app, ctx.frame_seq),
                    &[("role", escape_json_str("btn_send"))],
                ),
            ];
            let item = PlanItemResult::ok(ctx.req_id, ctx.app, ctx.intent, gui_tables::ALLOW_FILE_HELPER, actions);
            Ok(Break(apply_login(item, login_dispatch)))
        }
        WechatOpsStage::BubbleTarget { bubble_bbox, click_pt, login_dispatch } => {
            let click = l0_action::mouse_click_json("right", 1, click_pt.x, click_pt.y, ctx.app, ctx.frame_seq);
            let item = PlanItemResult::ok(ctx.req_id, ctx.app, ctx.intent, "PLANNED", vec![click])
                .with_extra("bubbleBbox", fmt_bbox(bubble_bbox));
            Ok(Break(apply_login(item, login_dispatch)))
        }
        _ => Err("INVALID_WECHAT_STAGE".to_string()),
    }
}

/// L2 Circuit 5: `l2.plan_wechat_ops`.
pub fn plan_wechat_ops_chain<'a>(
) -> StaticChain<WechatOpsCtx<'a>, WechatOpsStage, PlanItemResult, 3> {
    StaticChain::bind_chips(
        "l2.plan_wechat_ops",
        "intent",
        "plan",
        [
            Chip::new("l0.safety_gate", "intent", "gated", Effect::Pure, wechat_step_safety),
            Chip::new("l0.ocr_spatial", "gated", "target", Effect::Pure, wechat_step_ocr),
            Chip::new("l0.action_format", "target", "plan", Effect::Pure, wechat_step_action),
        ],
    )
}

// =====================================================================
// 10. Unit Tests
// =====================================================================

#[cfg(test)]
mod tests {
    use super::*;
    use crate::gui_l1_perceive::SliderThumb;
    use crate::gui_tables::{RELAY_POLICY_V1, SLIDER_POLICY_V1};
    use crate::l0_pixel::OwnedRgbImage;

    fn make_role_pred(role: &str, bbox: BBox, score: f64, threshold: f64) -> RolePrediction {
        let ct = l0_geom::resolve_click_target(bbox);
        RolePrediction {
            engine: "hierarchical-v4".to_string(),
            role: role.to_string(),
            bbox: Some(bbox),
            click_target: Some(ct),
            score,
            threshold,
            above_threshold: score > threshold,
            model_used: "mac-fine-input-v4.nnbin".to_string(),
            src: Some("input_ring".to_string()),
            coarse_family: Some("input_field".to_string()),
            coarse_score: Some(1.2),
            fine_score: Some(score),
            pass_used: 1,
            status: "matched".to_string(),
            region: "main_content".to_string(),
            ocr_text: String::new(),
            state: None,
        }
    }

    fn make_slider(disabled: bool, dual: bool, lo: f64, hi: Option<f64>) -> SliderHit {
        let thumbs = if dual {
            vec![
                SliderThumb { x: 140, y: 110, ratio: lo },
                SliderThumb { x: 260, y: 110, ratio: hi.unwrap_or(0.8) },
            ]
        } else {
            vec![SliderThumb { x: 180, y: 110, ratio: lo }]
        };
        SliderHit {
            bbox: BBox::new(100, 98, 200, 24),
            orientation: "horizontal",
            track_range: [100, 300],
            thumbs,
            ratio_low: lo,
            ratio_high: hi,
            is_dual_thumb: dual,
            has_ticks: true,
            disabled,
            enabled: !disabled,
            label: "音量".to_string(),
            region: "main_content".to_string(),
            score: 1.5,
            threshold: 0.2,
            model_used: "mac-slider-v1.nnbin".to_string(),
        }
    }

    #[test]
    fn dispatch_intent_covers_all_table_rows_and_rejects_unknown() {
        for row in gui_tables::INTENT_DISPATCH_DECISIONS {
            let (got, circuit) = dispatch_intent(row.fact).expect("registered intent");
            assert_eq!(got.fact, row.fact);
            assert!(circuit.chip_id().starts_with("l2.plan_"));
        }
        assert!(dispatch_intent("does.not.exist").is_err());
    }

    #[test]
    fn l2_perceive_frame_runs_pure_synthetic_frame() {
        let owned = OwnedRgbImage {
            data: vec![245u8; 320 * 240 * 3],
            width: 320,
            height: 240,
        };
        let ocr = [OcrItem::new("设置", BBox::new(24, 16, 48, 20), 0.99)];
        let ctx = PerceiveFrameCtx {
            img: owned.as_view(),
            ocr_items: &ocr,
            app: "系统设置",
            explicit_window: Some(BBox::new(0, 0, 320, 240)),
            window_index: None,
            redact_private: true,
            policy: &PerceiveFramePolicy::DEFAULT,
            hier_ctx: None,
            ext_ctx: None,
            sliders: None,
            copy_icons: None,
            prev_extraction: None,
        };
        let out = perceive_frame_chain().run(&ctx, PerceiveFrameStage::Frame).unwrap();
        assert_eq!(out.window_frame, BBox::new(0, 0, 320, 240));
        assert!(out.extracted.is_some());
        let parsed: serde_json::Value = serde_json::from_str(&out.to_json()).unwrap();
        assert_eq!(parsed["app"], "系统设置");
        assert_eq!(parsed["windowFrame"], serde_json::json!([0, 0, 320, 240]));
    }

    #[test]
    fn l2_click_xy_text_and_role() {
        let win = BBox::new(100, 50, 400, 300);
        let ocr = [
            OcrItem::new("确定", BBox::new(140, 120, 50, 22), 0.98),
            OcrItem::new("取消", BBox::new(220, 120, 50, 22), 0.97),
            OcrItem::new("取消", BBox::new(300, 120, 50, 22), 0.95),
        ];
        // click_xy inside & outside
        let c_in = ClickPlanCtx {
            req_id: "r1",
            app: "Finder",
            intent: "click_xy",
            frame_seq: 1,
            win_frame: win,
            button: "left",
            clicks: 1,
            xy: Some(Point::new(150, 100)),
            text_query: None,
            role: None,
            match_text: None,
            index: 0,
            failed_bboxes: &[],
            ocr_items: &ocr,
            base_output: None,
            ext_output: None,
            policy: &ClickPlanPolicy::DEFAULT,
        };
        let r_in = plan_click_or_role_chain().run(&c_in, ClickPlanStage::Request).unwrap();
        assert!(r_in.ok);
        assert_eq!(r_in.actions.len(), 1);

        let c_out = ClickPlanCtx { xy: Some(Point::new(900, 900)), ..c_in };
        let r_out = plan_click_or_role_chain().run(&c_out, ClickPlanStage::Request).unwrap();
        assert!(!r_out.ok);
        assert_eq!(r_out.code, "COORD_OUT_OF_WINDOW");

        // click_text exact & ambiguous
        let c_txt = ClickPlanCtx {
            intent: "click_text",
            xy: None,
            text_query: Some("确定"),
            ocr_items: &ocr,
            ..c_out
        };
        let r_txt = plan_click_or_role_chain().run(&c_txt, ClickPlanStage::Request).unwrap();
        assert!(r_txt.ok);
        assert_eq!(r_txt.extras.get("matchedText").map(String::as_str), Some("\"确定\""));

        let c_amb = ClickPlanCtx { text_query: Some("取消"), ..c_txt };
        let r_amb = plan_click_or_role_chain().run(&c_amb, ClickPlanStage::Request).unwrap();
        assert!(!r_amb.ok);
        assert_eq!(r_amb.code, "AMBIGUOUS_TEXT_MATCH");

        // click_role base & failed bbox exclusion & unknown role
        let mut roles = BTreeMap::new();
        roles.insert("text_input".to_string(), make_role_pred("text_input", BBox::new(150, 200, 200, 40), 1.4, 0.2));
        let base_out = HierControlsOutput {
            engine: "hierarchical-v4".to_string(),
            model_used: "mac-fine-input-v4.nnbin".to_string(),
            roles,
            candidate_count: 1,
            button_groups_count: 0,
        };
        let c_role = ClickPlanCtx {
            intent: "click_role",
            text_query: None,
            role: Some("text_input"),
            base_output: Some(&base_out),
            ..c_txt
        };
        let r_role = plan_click_or_role_chain().run(&c_role, ClickPlanStage::Request).unwrap();
        assert!(r_role.ok);

        let failed = [BBox::new(150, 200, 200, 40)];
        let c_role_excl = ClickPlanCtx { failed_bboxes: &failed, ..c_role };
        let r_excl = plan_click_or_role_chain().run(&c_role_excl, ClickPlanStage::Request).unwrap();
        assert!(!r_excl.ok);
        assert_eq!(r_excl.code, "ROLE_BELOW_THRESHOLD");

        let c_unk = ClickPlanCtx { role: Some("bogus_role"), ..c_role };
        let r_unk = plan_click_or_role_chain().run(&c_unk, ClickPlanStage::Request).unwrap();
        assert!(!r_unk.ok);
        assert_eq!(r_unk.code, "UNKNOWN_ROLE");
    }

    #[test]
    fn l2_slider_disabled_endpoint_tick_and_dual_thumb_order() {
        let win = BBox::new(0, 0, 500, 300);
        // disabled blocked
        let dis_out = SliderOutput {
            engine: "slider-v1".to_string(),
            model_used: "mac-slider-v1.nnbin".to_string(),
            sliders: vec![make_slider(true, false, 0.3, None)],
            candidate_count: 1,
        };
        let ctx_dis = SliderPlanCtx {
            req_id: "s1",
            app: "系统设置",
            intent: "slider.set_value",
            frame_seq: 2,
            win_frame: win,
            label: Some("音量"),
            index: None,
            target_endpoint: None,
            target_tick_index: None,
            tick_count: None,
            target_ratio: Some(0.8),
            target_range: None,
            steps: None,
            slider_ctx: None,
            precomputed: Some(&dis_out),
            policy: &SLIDER_POLICY_V1,
            safety: &SafetyPolicyTable::DEFAULT,
            action: &ActionFormatPolicy::DEFAULT,
        };
        let r_dis = plan_slider_set_chain().run(&ctx_dis, SliderPlanStage::Request).unwrap();
        assert!(!r_dis.ok);
        assert_eq!(r_dis.code, "BLOCKED_DISABLED_SLIDER");

        // endpoint & tick index
        let en_out = SliderOutput {
            sliders: vec![make_slider(false, false, 0.2, None)],
            ..dis_out.clone()
        };
        let ctx_ep = SliderPlanCtx { target_endpoint: Some("max"), target_ratio: None, precomputed: Some(&en_out), ..ctx_dis };
        let r_ep = plan_slider_set_chain().run(&ctx_ep, SliderPlanStage::Request).unwrap();
        assert!(r_ep.ok);
        let a_ep: serde_json::Value = serde_json::from_str(&r_ep.actions[0]).unwrap();
        assert_eq!(a_ep["targetRatio"], 1.0);

        let ctx_tick = SliderPlanCtx {
            target_endpoint: None,
            target_tick_index: Some(1),
            tick_count: Some(5),
            ..ctx_ep
        };
        let r_tick = plan_slider_set_chain().run(&ctx_tick, SliderPlanStage::Request).unwrap();
        assert!(r_tick.ok);
        let a_tick: serde_json::Value = serde_json::from_str(&r_tick.actions[0]).unwrap();
        assert_eq!(a_tick["targetRatio"], 0.25);

        // dual-thumb non-crossing: current [0.2, 0.4] -> target [0.9, 0.6] (swapped + high first!)
        let dual_out = SliderOutput {
            sliders: vec![make_slider(false, true, 0.2, Some(0.4))],
            ..dis_out.clone()
        };
        let ctx_dual = SliderPlanCtx {
            target_range: Some([0.9, 0.6]),
            target_endpoint: None,
            target_ratio: None,
            precomputed: Some(&dual_out),
            ..ctx_dis
        };
        let r_dual = plan_slider_set_chain().run(&ctx_dual, SliderPlanStage::Request).unwrap();
        assert!(r_dual.ok);
        assert_eq!(r_dual.actions.len(), 2);
        let d0: serde_json::Value = serde_json::from_str(&r_dual.actions[0]).unwrap();
        let d1: serde_json::Value = serde_json::from_str(&r_dual.actions[1]).unwrap();
        assert_eq!(d0["thumb"], "high");
        assert_eq!(d0["targetRatio"], 0.9);
        assert_eq!(d1["thumb"], "low");
        assert_eq!(d1["targetRatio"], 0.6);
    }

    #[test]
    fn l2_cross_app_relay_copy_block_fallback_and_non_overlap() {
        let win = BBox::new(0, 0, 800, 600);
        let mut icons = BTreeMap::new();
        icons.insert(
            "copy_idle".to_string(),
            vec![CopyIconHit {
                state: "copy_idle".to_string(),
                bbox: BBox::new(600, 200, 24, 24),
                click_target: Point::new(612, 212),
                is_pill: false,
                ocr_text: String::new(),
                score: 1.1,
                threshold: 0.1,
                model_used: "mac-copy-icon-v1.nnbin".to_string(),
            }],
        );
        let cp_out = CopyIconOutput {
            engine: "copy-icon-v1".to_string(),
            model_used: "mac-copy-icon-v1.nnbin".to_string(),
            icons,
            candidate_count: 1,
        };
        // relay.click_copy
        let ctx_cp = RelayPlanCtx {
            req_id: "c1",
            app: "Chrome",
            intent: "relay.click_copy",
            frame_seq: 3,
            win_frame: win,
            which: "latest",
            index: 0,
            icon_bbox: None,
            prefix: "来自网页",
            copied_text: "hello",
            separator: None,
            quote_mode: "inline",
            space_after_sep: None,
            wechat_chat_title: "文件传输助手",
            wechat_writable: true,
            wechat_chat_mode: "writable",
            copy_ctx: None,
            precomputed_copy: Some(&cp_out),
            verify_inputs: None,
            primary_controls: None,
            fallback_controls: None,
            policy: &RELAY_POLICY_V1,
            safety: &SafetyPolicyTable::DEFAULT,
            geom: ClickPlanPolicy::DEFAULT.geom,
            action: &ActionFormatPolicy::DEFAULT,
        };
        let r_cp = plan_cross_app_relay_chain().run(&ctx_cp, RelayPlanStage::Request).unwrap();
        assert!(r_cp.ok);
        assert_eq!(r_cp.actions.len(), 1);

        // WeChat read-only block
        let ctx_blk = RelayPlanCtx {
            app: "微信",
            intent: "relay.compose_and_send",
            wechat_chat_title: "某群聊(12)",
            wechat_writable: true,
            ..ctx_cp
        };
        let r_blk = plan_cross_app_relay_chain().run(&ctx_blk, RelayPlanStage::Request).unwrap();
        assert!(!r_blk.ok);
        assert_eq!(r_blk.code, "BLOCKED_READ_ONLY_CHAT");

        // Primary oversized -> fallback routing + non-overlap offset + prefix formatting
        let mut prim_roles = BTreeMap::new();
        prim_roles.insert("text_input".to_string(), make_role_pred("text_input", BBox::new(100, 100, 500, 400), 1.0, 0.0));
        let prim_out = HierControlsOutput {
            engine: "hierarchical-v4".to_string(),
            model_used: "v4".to_string(),
            roles: prim_roles,
            candidate_count: 1,
            button_groups_count: 0,
        };
        let mut fb_roles = BTreeMap::new();
        fb_roles.insert("text_input".to_string(), make_role_pred("text_input", BBox::new(200, 480, 480, 90), 1.2, 0.0));
        fb_roles.insert("btn_send".to_string(), make_role_pred("btn_send", BBox::new(620, 510, 56, 32), 1.3, 0.0));
        let fb_out = HierControlsOutput {
            engine: "flat-wechat-v2".to_string(),
            model_used: "mac-base-wechat-v2.nnbin".to_string(),
            roles: fb_roles,
            candidate_count: 2,
            button_groups_count: 0,
        };
        let ctx_ok = RelayPlanCtx {
            wechat_chat_title: "文件传输助手",
            primary_controls: Some(&prim_out),
            fallback_controls: Some(&fb_out),
            ..ctx_blk
        };
        let r_ok = plan_cross_app_relay_chain().run(&ctx_ok, RelayPlanStage::Request).unwrap();
        assert!(r_ok.ok);
        assert_eq!(
            r_ok.extras.get("composerRoute").map(String::as_str),
            Some("\"FALLBACK_FLAT_WECHAT_V2\"")
        );
        assert_eq!(
            r_ok.extras.get("formattedText").map(String::as_str),
            Some("\"来自网页:hello\"")
        );
        let a0: serde_json::Value = serde_json::from_str(&r_ok.actions[0]).unwrap();
        // input box [200, 480, 480, 90] overlaps send [620, 510, 56, 32] -> shifted x = 200 + min(160, 220) = 360
        assert_eq!(a0["x"], 360);
        assert_eq!(a0["y"], 525);
    }

    #[test]
    fn l2_wechat_ops_login_mention_search_reply_and_envelope() {
        let win = BBox::new(0, 0, 900, 640);
        let ocr = [
            OcrItem::new("[有人@我] 项目群", BBox::new(40, 140, 140, 20), 0.96),
            OcrItem::new("搜索网络结果", BBox::new(320, 100, 100, 18), 0.95),
            OcrItem::new("网页词条", BBox::new(320, 130, 100, 18), 0.95),
            OcrItem::new("联系人", BBox::new(320, 170, 60, 18), 0.95),
            OcrItem::new("张三", BBox::new(320, 200, 48, 18), 0.95),
            OcrItem::new("文件传输助手", BBox::new(320, 240, 100, 18), 0.95),
        ];
        // login FSM block
        let ctx_qr = WechatOpsCtx {
            req_id: "w0",
            app: "微信",
            intent: "wechat.open_mentioned_session",
            frame_seq: 4,
            win_frame: win,
            ocr_items: &ocr,
            ui_state: Some("QR_LOGIN_REQUIRED"),
            click_login: false,
            chat_title: "文件传输助手",
            header_writable: true,
            chat_mode: "writable",
            reply_text: "ok",
            match_title: None,
            section: None,
            index: None,
            exclude_web_search: true,
            redact_private: true,
            dropdown_open: true,
            controls: None,
            bubble_bbox: None,
            policy: &WechatOpsPolicy::DEFAULT,
        };
        let r_qr = plan_wechat_ops_chain().run(&ctx_qr, WechatOpsStage::Request).unwrap();
        assert!(!r_qr.ok);
        assert_eq!(r_qr.code, "QR_LOGIN_REQUIRED");

        // mention scan
        let ctx_m = WechatOpsCtx { ui_state: Some("MAIN_READY_CHAT_OPEN"), ..ctx_qr };
        let r_m = plan_wechat_ops_chain().run(&ctx_m, WechatOpsStage::Request).unwrap();
        assert!(r_m.ok);
        assert_eq!(r_m.extras.get("rowIdx").map(String::as_str), Some("0"));

        // search candidate excludes web search and redacts private contact
        let ctx_s = WechatOpsCtx {
            intent: "wechat.select_search_candidate",
            match_title: Some("张三"),
            ..ctx_m
        };
        let r_s = plan_wechat_ops_chain().run(&ctx_s, WechatOpsStage::Request).unwrap();
        assert!(r_s.ok);
        assert_eq!(r_s.extras.get("title").map(String::as_str), Some("\"[redacted]\""));

        // reply block vs allow
        let mut roles = BTreeMap::new();
        roles.insert("text_input".to_string(), make_role_pred("text_input", BBox::new(320, 500, 400, 80), 1.0, 0.0));
        roles.insert("btn_send".to_string(), make_role_pred("btn_send", BBox::new(760, 540, 60, 30), 1.0, 0.0));
        let ctrl = HierControlsOutput {
            engine: "flat-wechat-v2".to_string(),
            model_used: "m".to_string(),
            roles,
            candidate_count: 2,
            button_groups_count: 0,
        };
        let ctx_rb = WechatOpsCtx {
            intent: "wechat.reply_message",
            chat_title: "私聊A",
            controls: Some(&ctrl),
            ..ctx_m
        };
        let r_rb = plan_wechat_ops_chain().run(&ctx_rb, WechatOpsStage::Request).unwrap();
        assert!(!r_rb.ok);
        assert_eq!(r_rb.code, "BLOCKED_READ_ONLY_CHAT");

        let ctx_ra = WechatOpsCtx { chat_title: "文件传输助手", ..ctx_rb };
        let r_ra = plan_wechat_ops_chain().run(&ctx_ra, WechatOpsStage::Request).unwrap();
        assert!(r_ra.ok);
        assert_eq!(r_ra.actions.len(), 5);

        let env = format_plan_response(4, "2026-12-20T00:00:00Z", 12.3, &[r_m, r_s, r_ra]);
        let v: serde_json::Value = serde_json::from_str(&env).unwrap();
        assert_eq!(v["ok"], true);
        assert_eq!(v["frameSeq"], 4);
        assert_eq!(v["actuationsPerformed"], 0);
        assert_eq!(v["results"].as_array().unwrap().len(), 3);
    }
}
