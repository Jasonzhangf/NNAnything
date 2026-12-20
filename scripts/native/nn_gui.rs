//! Thin IO edge binary for Computer Use (`nn-gui`).
//!
//! ZERO business policy branches live here: all discrete policy, safety gating,
//! intent routing, perception, extraction, and action-plan formatting delegate
//! directly to `nn_native::gui_tables`, `nn_native::gui_l1_perceive`, and
//! `nn_native::gui_l2_plan`.

use std::collections::BTreeMap;
use std::env;
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use nn_native::chip_registry::CHIP_REGISTRY;
use nn_native::gui_io::{
    self, GuiPaths, ModelBundle, OcrToken, TempScreenshot, VitClient, DEFAULT_VIT_BG,
    DEFAULT_VIT_PAD, VIT_DIM,
};
use nn_native::gui_l1_perceive::{
    self, assign_region_for_bbox, copy_icon_perceive_chain, ext_widgets_state_chain,
    hier_controls_chain, layout_segment_chain, propose_base_cands, propose_copy_icon_cands,
    propose_ext_cands, propose_slider_cands, slider_perceive_chain, BaseCand, CopyIconCtx,
    CopyIconOutput, CopyStage, DataExtractOutput, ExtStage, ExtWidgetsCtx, ExtWidgetsOutput,
    HierControlsCtx, HierControlsOutput, HierStage, LayoutCtx, LayoutStage, RegionInfo,
    RolePrediction, SliderCtx, SliderOutput, SliderStage, WidgetStateInfo,
};
use nn_native::gui_l2_plan::{
    dispatch_intent, format_extract_response, format_plan_response,
    perceive_frame_chain, plan_click_or_role_chain, plan_cross_app_relay_chain,
    plan_slider_set_chain, plan_wechat_ops_chain, ClickPlanCtx, ClickPlanPolicy,
    ClickPlanStage, IntentCircuit, PerceiveFrameCtx, PerceiveFramePolicy, PerceiveFrameStage,
    PlanItemResult, RelayPlanCtx, RelayPlanStage, SliderPlanCtx, SliderPlanStage,
    VerifyCopyInputs, WechatOpsCtx, WechatOpsPolicy, WechatOpsStage,
};
use nn_native::gui_tables::{
    self, EXT_WIDGET_CLASSES, FLAT_BASE_CLASSES, FLAT_WECHAT_ENGINE, FLAT_WECHAT_MODEL,
    HIER_POLICY_V4, RELAY_POLICY_V1, SLIDER_POLICY_V1, WIDGET_STATES,
};
use nn_native::json::escape_json_str;
use nn_native::l0_action::ActionFormatPolicy;
use nn_native::l0_encode::{self, OcrFeat16};
use nn_native::l0_geom::{BBox, Point};
use nn_native::l0_ocr::OcrSpatialPolicy;
use nn_native::l0_pixel::{self, square_pad_png_bytes, LumaStats, OwnedRgbImage, PixelStatsPolicy, RgbImage};
use nn_native::l0_safety::{self, SafetyPolicyTable};
use nn_native::l0_score;
use serde_json::{json, Value};

const BASE_EXTRACT_ROLES: &[&str] = &[
    "search_box",
    "text_input",
    "btn_confirm_agree",
    "btn_cancel",
    "btn_deny_reject",
    "btn_send",
];
const ALL_BASE_ROLES: &[&str] = &[
    "search_box",
    "text_input",
    "btn_confirm_agree",
    "btn_cancel",
    "btn_deny_reject",
    "btn_send",
    "btn_close",
    "list_item",
];
const RELAY_ROLES: &[&str] = &["text_input", "btn_send"];
const MAX_HTTP_BODY_BYTES: usize = 16 * 1024 * 1024;
static SELF_TEST_SEQ: AtomicU64 = AtomicU64::new(0);

// =====================================================================
// Timestamp & Small Pure Helpers
// =====================================================================

fn now_iso_utc() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let days = (secs / 86_400) as i64;
    let sod = secs % 86_400;
    let hour = sod / 3_600;
    let min = (sod % 3_600) / 60;
    let sec = sod % 60;

    // Howard Hinnant civil-from-days algorithm (UTC, zero external deps).
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };
    format!("{year:04}-{m:02}-{d:02}T{hour:02}:{min:02}:{sec:02}Z")
}

fn parse_window_str(raw: &str) -> Result<Option<BBox>, String> {
    let s = raw.trim();
    if s.is_empty() || s.eq_ignore_ascii_case("auto") {
        return Ok(None);
    }
    let parts: Vec<&str> = s.split(',').collect();
    if parts.len() != 4 {
        return Err(format!("invalid --window '{s}': expected auto or x,y,w,h"));
    }
    let vals: Vec<i32> = parts
        .iter()
        .map(|p| p.trim().parse::<i32>())
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("invalid --window integer: {e}"))?;
    Ok(Some(BBox::new(vals[0], vals[1], vals[2], vals[3])))
}

fn parse_window_json(val: Option<&Value>) -> Result<Option<BBox>, String> {
    match val {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => parse_window_str(s),
        Some(Value::Array(arr)) if arr.len() == 4 => {
            let mut v = [0i32; 4];
            for (i, item) in arr.iter().enumerate() {
                v[i] = item
                    .as_i64()
                    .ok_or_else(|| format!("windowFrame[{i}] must be integer"))?
                    as i32;
            }
            Ok(Some(BBox::new(v[0], v[1], v[2], v[3])))
        }
        Some(other) => Err(format!("invalid windowFrame: {other}")),
    }
}

fn parse_bbox_json(val: &Value) -> Result<BBox, String> {
    let arr = val
        .as_array()
        .ok_or_else(|| "bbox must be [x,y,w,h]".to_string())?;
    if arr.len() != 4 {
        return Err("bbox must have 4 integers".to_string());
    }
    let mut v = [0i32; 4];
    for (i, item) in arr.iter().enumerate() {
        v[i] = item
            .as_i64()
            .ok_or_else(|| format!("bbox[{i}] must be integer"))? as i32;
    }
    Ok(BBox::new(v[0], v[1], v[2], v[3]))
}

// =====================================================================
// Engine State (holds loaded models, ViT client, frame sequence, prev extract)
// =====================================================================

struct GuiEngine {
    paths: GuiPaths,
    bundle: ModelBundle,
    vit: VitClient,
    ocr_cache: BTreeMap<String, Vec<OcrToken>>,
    vit_cache_out: Option<PathBuf>,
    offline: bool,
    frame_seq: AtomicU64,
    prev_extractions: BTreeMap<String, DataExtractOutput>,
}

fn load_ocr_cache_file(path: &Path) -> Result<BTreeMap<String, Vec<OcrToken>>, String> {
    let raw = fs::read_to_string(path).map_err(|e| format!("failed to read ocr cache {}: {e}", path.display()))?;
    let val: Value = serde_json::from_str(&raw).map_err(|e| format!("invalid ocr cache JSON: {e}"))?;
    let obj = val.as_object().ok_or("ocr cache JSON must be an object")?;
    let mut map = BTreeMap::new();
    for (k, v) in obj {
        let items_json = v.to_string();
        if let Ok(toks) = gui_io::parse_ocr_json(&items_json) {
            map.insert(k.clone(), toks);
        }
    }
    Ok(map)
}

fn compute_flat_src_flags(cands: &[BaseCand], idx: usize, win: BBox) -> [f64; 8] {
    let bb = cands[idx].bbox;
    let ww = win.w.max(1) as f64;
    let wh = win.h.max(1) as f64;
    let rcx = (bb.x - win.x) as f64 / ww + bb.w as f64 / (2.0 * ww);
    let rcy = (bb.y - win.y) as f64 / wh + bb.h as f64 / (2.0 * wh);
    let is_dialog = if win.w <= 480 && win.h <= 340 { 1.0 } else { 0.0 };
    let (_, bcy) = bb.center_f64();
    let mut sib_left = 0.0;
    let mut sib_right = 0.0;
    let mut strip_below = 0.0;
    for (j, o) in cands.iter().enumerate() {
        if j == idx || o.bbox == bb {
            continue;
        }
        let ob = o.bbox;
        let (ocx, ocy) = ob.center_f64();
        if (ocy - bcy).abs() <= (bb.h as f64 * 0.8).max(18.0)
            && (28..=150).contains(&ob.w)
            && (16..=42).contains(&ob.h)
        {
            if ob.x2() <= bb.x + 12 && bb.x - ob.x2() <= 180 {
                sib_left = 1.0;
            }
            if ob.x >= bb.x2() - 12 && ob.x - bb.x2() <= 180 {
                sib_right = 1.0;
            }
        }
        if ocy >= (bb.y2() - 4) as f64
            && ocy <= (bb.y2() + 44) as f64
            && ocx >= (bb.x - 10) as f64
            && ocx <= (bb.x2() + 10) as f64
            && ob.w <= 120
        {
            strip_below = 1.0;
        }
    }
    [
        is_dialog,
        sib_left,
        sib_right,
        strip_below,
        if rcx > 0.65 && rcy > 0.72 { 1.0 } else { 0.0 },
        if rcy < 0.22 { 1.0 } else { 0.0 },
        if rcy > 0.72 { 1.0 } else { 0.0 },
        if rcx < 0.35 { 1.0 } else { 0.0 },
    ]
}

fn compute_bbox_focus_sig(img: RgbImage<'_>, bb: BBox) -> f64 {
    let iw = img.width as i32;
    let ih = img.height as i32;
    let x1 = bb.x.clamp(0, iw) as usize;
    let y1 = bb.y.clamp(0, ih) as usize;
    let x2 = bb.x2().clamp(0, iw) as usize;
    let y2 = bb.y2().clamp(0, ih) as usize;
    let ch = y2.saturating_sub(y1);
    let cw = x2.saturating_sub(x1);
    if ch < 12 || cw < 12 {
        return 0.0;
    }
    let is_blue = |x: usize, y: usize| -> bool {
        let [r, g, b] = img.pixel(x as u32, y as u32);
        let (h, s, _) = l0_pixel::rgb_to_hsv_opencv(r, g, b);
        (92..=130).contains(&h) && s >= 45
    };
    let mut top = 0usize;
    let mut bot = 0usize;
    for y in 0..4.min(ch) {
        for x in 0..cw {
            if is_blue(x1 + x, y1 + y) { top += 1; }
            if is_blue(x1 + x, y2 - 1 - y) { bot += 1; }
        }
    }
    let mut left = 0usize;
    let mut right = 0usize;
    for y in 0..ch {
        for x in 0..4.min(cw) {
            if is_blue(x1 + x, y1 + y) { left += 1; }
            if is_blue(x2 - 1 - x, y1 + y) { right += 1; }
        }
    }
    let band_h = (4 * cw).max(1) as f64;
    let band_v = (4 * ch).max(1) as f64;
    if (top as f64 / band_h) >= 0.35
        && (bot as f64 / band_h) >= 0.35
        && (left as f64 / band_v) >= 0.25
        && (right as f64 / band_v) >= 0.25
    {
        return 1.0;
    }
    let mut max_col = 0usize;
    let mut inner_hits = 0usize;
    let mut inner_tot = 0usize;
    for x in 2..cw.saturating_sub(2) {
        let mut col = 0usize;
        for y in 2..ch.saturating_sub(2) {
            inner_tot += 1;
            if is_blue(x1 + x, y1 + y) {
                col += 1;
                inner_hits += 1;
            }
        }
        if col > max_col { max_col = col; }
    }
    if inner_tot > 0 && max_col >= 11 && (inner_hits as f64 / inner_tot as f64) <= 0.06 {
        1.0
    } else {
        0.0
    }
}

fn compute_bbox_chk_on(img: RgbImage<'_>, bb: BBox, accent: f64) -> f64 {
    if (12..=56).contains(&bb.w) && (12..=28).contains(&bb.h) {
        return if accent >= 0.25 { 1.0 } else { 0.0 };
    }
    if bb.w >= 120 && bb.h <= 30 {
        let iw = img.width as i32;
        let ih = img.height as i32;
        let x1 = bb.x.clamp(0, iw) as usize;
        let y1 = bb.y.clamp(0, ih) as usize;
        let x2 = bb.x2().clamp(0, iw).min(x1 as i32 + 22) as usize;
        let y2 = bb.y2().clamp(0, ih) as usize;
        let mut dark = 0usize;
        let mut tot = 0usize;
        for y in y1..y2 {
            for x in x1..x2 {
                let [r, g, b] = img.pixel(x as u32, y as u32);
                if l0_pixel::rgb_to_gray_luma(r, g, b) <= 110 { dark += 1; }
                tot += 1;
            }
        }
        let dr = dark as f64 / tot.max(1) as f64;
        if tot > 0 && (0.02..=0.22).contains(&dr) {
            return 0.65;
        }
    }
    0.0
}

fn predict_flat_widget_state(
    img: RgbImage<'_>,
    win_frame: BBox,
    cands: &[BaseCand],
    stats: &[LumaStats],
    ocr_text: &str,
    emb: &[f64; VIT_DIM],
    idx: usize,
    it2: &gui_io::Item2ModelSet,
) -> Result<WidgetStateInfo, String> {
    let bb = cands[idx].bbox;
    let st = stats[idx];
    let (_, bcy) = bb.center_f64();
    let mut sum_l = 0.0f64;
    let mut sum_a = 0.0f64;
    let mut sum_c = 0.0f64;
    let mut cnt = 0usize;
    for (j, o) in cands.iter().enumerate() {
        if j == idx {
            continue;
        }
        let ob = o.bbox;
        let (_, ocy) = ob.center_f64();
        let same_h = (ob.h - bb.h).abs() <= 10;
        let same_w = (ob.w - bb.w).abs() as f64 <= (bb.w as f64 * 0.4).max(24.0);
        let aligned_h = (ocy - bcy).abs() <= 12.0;
        let aligned_v = (ob.x - bb.x).abs() <= 24 && (ocy - bcy).abs() <= 180.0;
        if same_h && (aligned_h || (aligned_v && same_w)) {
            sum_l += stats[j].mean as f64;
            sum_a += stats[j].accent as f64;
            sum_c += stats[j].contrast as f64;
            cnt += 1;
        }
    }
    let (has_peers, dm_l, dm_a, dm_c) = if cnt == 0 {
        (false, 0.0, 0.0, 0.0)
    } else {
        let cf = cnt as f64;
        (
            true,
            st.mean as f64 - sum_l / cf,
            st.accent as f64 - sum_a / cf,
            st.contrast as f64 - sum_c / cf,
        )
    };
    let proj = l0_encode::try_project_pca_20(emb, &it2.pca).map_err(|e| e.to_string())?;
    let ocr_f = OcrFeat16::from_text(ocr_text);
    let focus_sig = compute_bbox_focus_sig(img, bb);
    let chk_on = compute_bbox_chk_on(img, bb, st.accent as f64);
    let state_cues4 = [focus_sig, st.contrast as f64, dm_l + dm_a * 2.0, chk_on];
    let mut geom12 = nn_native::l0_geom::normalize_bbox_rel_f64(bb, win_frame);
    geom12[6] = (bb.w as f64 / bb.h.max(1) as f64).min(16.0) / 16.0;
    let vis8 = [
        st.p10 as f64,
        st.p50 as f64,
        st.p90 as f64,
        st.mean_sat as f64,
        st.accent as f64,
        st.edge as f64,
        st.left_l as f64,
        st.right_l as f64,
    ];
    let ctx8 = [
        (st.mean - st.ring_l) as f64,
        (st.mean_sat - st.ring_s) as f64,
        dm_l,
        dm_a,
        dm_c,
        if has_peers { 1.0 } else { 0.0 },
        if (12..=56).contains(&bb.w) && (12..=28).contains(&bb.h) { 1.0 } else { 0.0 },
        if bb.w >= 100 && bb.h <= 40 { 1.0 } else { 0.0 },
    ];
    let vis_tail6 = [
        if st.p10 >= 0.48 { 1.0 } else { 0.0 },
        if st.p10 <= 0.25 { 1.0 } else { 0.0 },
        if st.accent >= 0.30 && bb.w >= 20 { 1.0 } else { 0.0 },
        if st.mean >= 0.96 && has_peers && dm_l >= 0.06 { 1.0 } else { 0.0 },
        if (0.78..=0.945).contains(&st.mean)
            && ((st.mean - st.ring_l) <= -0.020 || (has_peers && dm_l <= -0.020))
        {
            1.0
        } else {
            0.0
        },
        0.0,
    ];
    let rows: Vec<[f64; 64]> = (0..WIDGET_STATES.len())
        .map(|s_idx| {
            l0_encode::encode_widget_state_64(
                s_idx,
                state_cues4,
                geom12,
                vis8,
                ctx8,
                &ocr_f,
                vis_tail6,
                proj,
            )
        })
        .collect();
    let scores = l0_score::score_batch_64(&it2.widget_state, &rows).map_err(|e| e.to_string())?;
    let mut sc_map = BTreeMap::new();
    let mut flags = [false; 4];
    for (j, &sname) in WIDGET_STATES.iter().enumerate() {
        let sc = scores[j];
        let thr = it2.state_thresholds.get_flat(sname).unwrap_or(0.0);
        flags[j] = sc > thr;
        sc_map.insert(sname.to_string(), (sc * 10000.0).round() / 10000.0);
    }
    Ok(WidgetStateInfo {
        focused: flags[0],
        disabled: flags[1],
        enabled: !flags[1],
        unfocused: !flags[0],
        selected: flags[2],
        unselected: !flags[2],
        checked: flags[3],
        unchecked: !flags[3],
        scores: sc_map,
        model_used: "mac-widget-state-v2.nnbin".to_string(),
    })
}

fn format_parse_err(err: &str) -> String {
    err.to_string()
}

impl GuiEngine {
    fn new(paths: GuiPaths, offline: bool, vit_cache: Option<&Path>) -> Result<Self, String> {
        gui_tables::validate_policies()?;
        let bundle = ModelBundle::load_all(&paths)?;
        let vit = VitClient::new(paths.vit_url.clone());
        if let Some(cache_path) = vit_cache {
            vit.load_cache_json(cache_path)?;
        } else if offline && paths.vit_cache_path.is_file() {
            vit.load_cache_json(&paths.vit_cache_path)?;
        }
        Ok(Self {
            paths,
            bundle,
            vit,
            ocr_cache: BTreeMap::new(),
            vit_cache_out: None,
            offline,
            frame_seq: AtomicU64::new(0),
            prev_extractions: BTreeMap::new(),
        })
    }

    fn load_ocr_cache(&mut self, path: &Path) -> Result<usize, String> {
        let loaded = load_ocr_cache_file(path)?;
        let n = loaded.len();
        self.ocr_cache = loaded;
        Ok(n)
    }

    fn save_vit_cache_if_configured(&self) -> Result<(), String> {
        if let Some(ref out_path) = self.vit_cache_out {
            self.vit.save_cache_json(out_path)?;
        }
        Ok(())
    }

    fn next_frame_seq(&self) -> u64 {
        self.frame_seq.fetch_add(1, Ordering::SeqCst) + 1
    }

    fn load_frame_and_ocr(
        &self,
        image_path: Option<&str>,
    ) -> Result<(OwnedRgbImage, Vec<OcrToken>, Option<TempScreenshot>), String> {
        let temp_shot = if let Some(p) = image_path.filter(|s| !s.trim().is_empty()) {
            let _ = p;
            None
        } else {
            Some(gui_io::capture_desktop_readonly(&self.paths)?)
        };
        let eff_path: PathBuf = match &temp_shot {
            Some(shot) => shot.path().to_path_buf(),
            None => PathBuf::from(image_path.expect("checked Some")),
        };
        let img = gui_io::load_png_rgb(&eff_path)?;
        if !self.ocr_cache.is_empty() {
            let file_bytes = fs::read(&eff_path).map_err(|e| format!("failed to read {}: {e}", eff_path.display()))?;
            let key = nn_native::sha256::sha256_hex(&file_bytes);
            if let Some(cached) = self.ocr_cache.get(&key) {
                return Ok((img, cached.clone(), temp_shot));
            }
        }
        if !self.paths.ocr_bin.is_file() {
            return Err(format!(
                "OCR_BIN_NOT_FOUND: {}",
                self.paths.ocr_bin.display()
            ));
        }
        let ocr = gui_io::run_ocr_frame(&self.paths.ocr_bin, &eff_path)?;
        Ok((img, ocr, temp_shot))
    }

    fn fetch_embeddings(&self, img: RgbImage<'_>, boxes: &[BBox]) -> Result<Vec<[f64; VIT_DIM]>, String> {
        if boxes.is_empty() {
            return Ok(Vec::new());
        }
        if !self.offline {
            return self.vit.batch_embeddings(img, boxes);
        }
        let mut out = Vec::with_capacity(boxes.len());
        for &bb in boxes {
            let (key, _png) = square_pad_png_bytes(img, bb, DEFAULT_VIT_PAD, DEFAULT_VIT_BG)?;
            let emb = self
                .vit
                .fetch_from_cache_only(&key)
                .ok_or_else(|| format!("OFFLINE_VIT_CACHE_MISS: {key}"))?;
            out.push(emb);
        }
        Ok(out)
    }

    fn resolve_window(
        &self,
        img: RgbImage<'_>,
        ocr_items: &[nn_native::l0_ocr::OcrItem<'_>],
        explicit: Option<BBox>,
        app: &str,
        window_index: Option<usize>,
    ) -> Result<(BBox, bool, Vec<RegionInfo>), String> {
        let lctx = LayoutCtx {
            img,
            ocr_items,
            policy: &gui_tables::LAYOUT_POLICY,
        };
        let layout = layout_segment_chain().run(&lctx, LayoutStage::Frame)?;
        if let Some(wf) = explicit {
            if let Some(hit) = layout
                .windows
                .iter()
                .find(|w| nn_native::l0_geom::box_iou(w.win_frame, wf) >= 0.5)
            {
                return Ok((wf, hit.is_modal, hit.regions.clone()));
            }
            return Ok((wf, false, Vec::new()));
        }
        if layout.windows.is_empty() {
            return Ok((BBox::new(0, 0, img.width as i32, img.height as i32), false, Vec::new()));
        }
        let win = if let Some(idx) = window_index {
            layout.windows.get(idx).unwrap_or(&layout.windows[0])
        } else if !app.is_empty() && app != "unknown" {
            let low = app.to_lowercase();
            layout
                .windows
                .iter()
                .find(|w| w.title_hint.to_lowercase().contains(&low))
                .or_else(|| layout.windows.iter().find(|w| w.active))
                .unwrap_or(&layout.windows[0])
        } else {
            layout
                .windows
                .iter()
                .find(|w| w.active)
                .unwrap_or(&layout.windows[0])
        };
        Ok((win.win_frame, win.is_modal, win.regions.clone()))
    }

    fn run_hier(
        &self,
        img: RgbImage<'_>,
        wf: BBox,
        ocr_items: &[nn_native::l0_ocr::OcrItem<'_>],
        regions: &[RegionInfo],
        roles: &[&str],
        failed_bboxes: &[BBox],
    ) -> Result<HierControlsOutput, String> {
        let cands = propose_base_cands(img, wf, ocr_items, 80);
        let boxes: Vec<BBox> = cands.iter().map(|c| c.bbox).collect();
        let embs = self.fetch_embeddings(img, &boxes)?;
        let (st_model, st_pca, st_thr, st_name) = match &self.bundle.item2 {
            Some(it2) => (
                Some(&it2.widget_state),
                Some(&it2.pca),
                Some(&it2.state_thresholds),
                "mac-widget-state-v2.nnbin",
            ),
            None => (None, None, None, ""),
        };
        let ctx = HierControlsCtx {
            img,
            win_frame: wf,
            ocr_items,
            cands: &cands,
            embeddings: &embs,
            pca: &self.bundle.hier_v4.pca,
            coarse_model: &self.bundle.hier_v4.coarse,
            fine_input_model: &self.bundle.hier_v4.fine_input,
            fine_button_model: &self.bundle.hier_v4.fine_button,
            thresholds: &self.bundle.hier_v4.thresholds,
            policy_spec: &HIER_POLICY_V4,
            roles,
            regions,
            failed_bboxes,
            model_label: HIER_POLICY_V4.schema_version,
            state_model: st_model,
            state_pca: st_pca,
            state_thresholds: st_thr,
            state_model_name: st_name,
        };
        hier_controls_chain().run(&ctx, HierStage::Window)
    }

    fn run_flat_roles(
        &self,
        img: RgbImage<'_>,
        wf: BBox,
        ocr_items: &[nn_native::l0_ocr::OcrItem<'_>],
        regions: &[RegionInfo],
        roles: &[&str],
        failed_bboxes: &[BBox],
        app: &str,
        max_input_height_ratio: Option<f64>,
    ) -> Result<HierControlsOutput, String> {
        let override_row = gui_tables::lookup_flat_app_override(app).map_err(format_parse_err)?;
        let (model, model_label, engine_label) = match override_row {
            Some(&(_, path)) => {
                let m = if path == FLAT_WECHAT_MODEL {
                    &self.bundle.flat.wechat
                } else {
                    &self.bundle.flat.universal
                };
                let name = Path::new(path)
                    .file_name()
                    .and_then(|s| s.to_str())
                    .unwrap_or(path);
                (m, name, FLAT_WECHAT_ENGINE)
            }
            None => (
                &self.bundle.flat.universal,
                "mac-base-universal-v2.nnbin",
                "flat-universal-v2",
            ),
        };

        let cands = propose_base_cands(img, wf, ocr_items, 80);
        if cands.is_empty() {
            return Ok(HierControlsOutput {
                engine: engine_label.to_string(),
                model_used: model_label.to_string(),
                roles: BTreeMap::new(),
                candidate_count: 0,
                button_groups_count: 0,
            });
        }
        let boxes: Vec<BBox> = cands.iter().map(|c| c.bbox).collect();
        let embs = self.fetch_embeddings(img, &boxes)?;
        let pca_pol = PixelStatsPolicy::default();
        let ocr_pol = OcrSpatialPolicy::default();

        let mut projs = Vec::with_capacity(cands.len());
        let mut vis8 = Vec::with_capacity(cands.len());
        let mut ocr_feats = Vec::with_capacity(cands.len());
        let mut ocr_texts = Vec::with_capacity(cands.len());
        let mut src_flags = Vec::with_capacity(cands.len());
        let mut geom12 = Vec::with_capacity(cands.len());
        for (i, c) in cands.iter().enumerate() {
            projs.push(l0_encode::try_project_pca_20(&embs[i], &self.bundle.flat.pca).map_err(|e| e.to_string())?);
            vis8.push(l0_pixel::crop_visual_stats8(img, c.bbox, &pca_pol));
            let txt = if c.ocr_text.is_empty() {
                nn_native::l0_ocr::attach_ocr_text(c.bbox, ocr_items, &ocr_pol)
            } else {
                c.ocr_text.clone()
            };
            ocr_feats.push(OcrFeat16::from_text(&txt));
            ocr_texts.push(txt);
            src_flags.push(compute_flat_src_flags(&cands, i, wf));
            geom12.push(nn_native::l0_geom::normalize_bbox_rel_f64(c.bbox, wf));
        }
        let luma_cache: Option<Vec<LumaStats>> = self
            .bundle
            .item2
            .as_ref()
            .map(|_| cands.iter().map(|c| l0_pixel::luma_stats(img, c.bbox)).collect());

        let mut roles_out = BTreeMap::new();
        let wh = wf.h.max(1) as f64;
        for &role in roles {
            let Some(role_idx) = FLAT_BASE_CLASSES.iter().position(|&r| r == role) else {
                continue;
            };
            let thr = self.bundle.flat.thresholds.get_flat(role).unwrap_or(0.0);
            let avail_idxs: Vec<usize> = (0..cands.len())
                .filter(|&i| {
                    if failed_bboxes.contains(&cands[i].bbox) {
                        return false;
                    }
                    if role == "text_input" {
                        if let Some(max_ratio) = max_input_height_ratio {
                            if cands[i].bbox.h as f64 > wh * max_ratio {
                                return false;
                            }
                        }
                    }
                    true
                })
                .collect();
            if avail_idxs.is_empty() {
                roles_out.insert(
                    role.to_string(),
                    RolePrediction {
                        engine: engine_label.to_string(),
                        role: role.to_string(),
                        bbox: None,
                        click_target: None,
                        score: -99.0,
                        threshold: thr,
                        above_threshold: false,
                        model_used: model_label.to_string(),
                        src: None,
                        coarse_family: None,
                        coarse_score: None,
                        fine_score: None,
                        pass_used: 0,
                        status: "FLAT_ABSENT".to_string(),
                        region: "main_content".to_string(),
                        ocr_text: String::new(),
                        state: None,
                    },
                );
                continue;
            }
            let vecs: Vec<[f64; 64]> = avail_idxs
                .iter()
                .map(|&i| {
                    l0_encode::encode_base_64(
                        role_idx,
                        geom12[i],
                        vis8[i],
                        &ocr_feats[i],
                        src_flags[i],
                        projs[i],
                    )
                })
                .collect();
            let hit = l0_score::rank_and_gate(model, &vecs, thr).map_err(|e| e.to_string())?;
            let (orig_idx, best_score, accepted) = match hit {
                Some(h) => (avail_idxs[h.index], h.score, true),
                None => {
                    let scores = l0_score::score_batch_64(model, &vecs).map_err(|e| e.to_string())?;
                    let mut best_pos = 0usize;
                    let mut best_val = f64::NEG_INFINITY;
                    for (pos, &sc) in scores.iter().enumerate() {
                        if sc > best_val {
                            best_val = sc;
                            best_pos = pos;
                        }
                    }
                    (avail_idxs[best_pos], best_val, false)
                }
            };
            let c = &cands[orig_idx];
            let state = match (&self.bundle.item2, &luma_cache) {
                (Some(it2), Some(stats)) => Some(predict_flat_widget_state(
                    img,
                    wf,
                    &cands,
                    stats,
                    &ocr_texts[orig_idx],
                    &embs[orig_idx],
                    orig_idx,
                    it2,
                )?),
                _ => None,
            };
            roles_out.insert(
                role.to_string(),
                RolePrediction {
                    engine: engine_label.to_string(),
                    role: role.to_string(),
                    bbox: Some(c.bbox),
                    click_target: if accepted {
                        Some(nn_native::l0_geom::resolve_click_target(c.bbox))
                    } else {
                        None
                    },
                    score: best_score,
                    threshold: thr,
                    above_threshold: accepted,
                    model_used: model_label.to_string(),
                    src: Some(c.src.to_string()),
                    coarse_family: None,
                    coarse_score: None,
                    fine_score: None,
                    pass_used: 0,
                    status: if accepted {
                        "FLAT_HIT".to_string()
                    } else {
                        "FLAT_BELOW_THRESHOLD".to_string()
                    },
                    region: assign_region_for_bbox(c.bbox, regions).to_string(),
                    ocr_text: ocr_texts[orig_idx].clone(),
                    state,
                },
            );
        }
        Ok(HierControlsOutput {
            engine: engine_label.to_string(),
            model_used: model_label.to_string(),
            roles: roles_out,
            candidate_count: cands.len(),
            button_groups_count: 0,
        })
    }

    fn run_base_roles_for_app(
        &self,
        img: RgbImage<'_>,
        wf: BBox,
        ocr_items: &[nn_native::l0_ocr::OcrItem<'_>],
        regions: &[RegionInfo],
        roles: &[&str],
        failed_bboxes: &[BBox],
        app: &str,
    ) -> Result<HierControlsOutput, String> {
        if gui_tables::is_flat_override_app(app) {
            self.run_flat_roles(img, wf, ocr_items, regions, roles, failed_bboxes, app, None)
        } else {
            self.run_hier(img, wf, ocr_items, regions, roles, failed_bboxes)
        }
    }

    fn run_ext(
        &self,
        img: RgbImage<'_>,
        wf: BBox,
        ocr_items: &[nn_native::l0_ocr::OcrItem<'_>],
        regions: &[RegionInfo],
        types: &[&str],
        failed_bboxes: &[BBox],
    ) -> Result<Option<ExtWidgetsOutput>, String> {
        let Some(ref it2) = self.bundle.item2 else {
            return Ok(None);
        };
        let cands = propose_ext_cands(img, wf, ocr_items);
        let boxes: Vec<BBox> = cands.iter().map(|c| c.bbox).collect();
        let embs = self.fetch_embeddings(img, &boxes)?;
        let ctx = ExtWidgetsCtx {
            img,
            win_frame: wf,
            ocr_items,
            cands: &cands,
            embeddings: &embs,
            pca: &it2.pca,
            ext_model: &it2.ext_widgets,
            ext_thresholds: &it2.ext_thresholds,
            state_model: &it2.widget_state,
            state_thresholds: &it2.state_thresholds,
            types,
            regions,
            failed_bboxes,
            ext_model_name: "mac-ext-widgets-v2.nnbin",
            state_model_name: "mac-widget-state-v2.nnbin",
        };
        Ok(Some(ext_widgets_state_chain().run(&ctx, ExtStage::Window)?))
    }

    fn run_sliders(
        &self,
        img: RgbImage<'_>,
        wf: BBox,
        ocr_items: &[nn_native::l0_ocr::OcrItem<'_>],
        regions: &[RegionInfo],
    ) -> Result<Option<SliderOutput>, String> {
        let Some(ref sl) = self.bundle.slider else {
            return Ok(None);
        };
        let cands = propose_slider_cands(img, wf, ocr_items);
        let boxes: Vec<BBox> = cands.iter().map(|c| c.bbox).collect();
        let embs = self.fetch_embeddings(img, &boxes)?;
        let ctx = SliderCtx {
            img,
            win_frame: wf,
            ocr_items,
            cands: &cands,
            embeddings: &embs,
            pca: &sl.pca,
            model: &sl.model,
            thresholds: &sl.thresholds,
            regions,
            model_name: "mac-slider-v1.nnbin",
        };
        Ok(Some(slider_perceive_chain().run(&ctx, SliderStage::Window)?))
    }

    fn run_copy_icons(
        &self,
        img: RgbImage<'_>,
        wf: BBox,
        ocr_items: &[nn_native::l0_ocr::OcrItem<'_>],
    ) -> Result<Option<CopyIconOutput>, String> {
        let Some(ref cp) = self.bundle.copy_icon else {
            return Ok(None);
        };
        let cands = propose_copy_icon_cands(img, wf, ocr_items);
        let boxes: Vec<BBox> = cands.iter().map(|c| c.bbox).collect();
        let embs = self.fetch_embeddings(img, &boxes)?;
        let ctx = CopyIconCtx {
            img,
            win_frame: wf,
            ocr_items,
            cands: &cands,
            embeddings: &embs,
            pca: &cp.pca,
            model: &cp.model,
            thresholds: &cp.thresholds,
            model_name: "mac-copy-icon-v1.nnbin",
        };
        Ok(Some(copy_icon_perceive_chain().run(&ctx, CopyStage::Window)?))
    }

    fn health_json(&self) -> String {
        format!(
            "{{\"ok\":true,\"status\":\"ok\",\"service\":\"nn-gui\",\"modelsLoaded\":{},\"chipCount\":{},\"actuationsPerformed\":0,\"readOnlyNoActuation\":true,\"calibrated\":false,\"candidateAdoption\":\"not_applied\",\"frameSeq\":{}}}",
            self.bundle.model_count(),
            CHIP_REGISTRY.len(),
            self.frame_seq.load(Ordering::Relaxed)
        )
    }

    fn perceive(
        &self,
        image_path: Option<&str>,
        explicit_window: Option<BBox>,
        app: &str,
        window_index: Option<usize>,
        include_ext: bool,
        include_sliders: bool,
        include_copy_icons: bool,
        redact_private: bool,
    ) -> Result<String, String> {
        let t0 = Instant::now();
        let (owned, ocr_tokens, _shot) = self.load_frame_and_ocr(image_path)?;
        let ocr_items = gui_io::as_items(&ocr_tokens);
        let img = owned.as_view();
        let frame_seq = self.next_frame_seq();
        let (wf, _is_modal, regions) =
            self.resolve_window(img, &ocr_items, explicit_window, app, window_index)?;

        let base_cands = propose_base_cands(img, wf, &ocr_items, 80);
        let base_boxes: Vec<BBox> = base_cands.iter().map(|c| c.bbox).collect();
        let base_embs = self.fetch_embeddings(img, &base_boxes)?;
        let (st_model, st_pca, st_thr, st_name) = match &self.bundle.item2 {
            Some(it2) => (
                Some(&it2.widget_state),
                Some(&it2.pca),
                Some(&it2.state_thresholds),
                "mac-widget-state-v2.nnbin",
            ),
            None => (None, None, None, ""),
        };
        let hctx = HierControlsCtx {
            img,
            win_frame: wf,
            ocr_items: &ocr_items,
            cands: &base_cands,
            embeddings: &base_embs,
            pca: &self.bundle.hier_v4.pca,
            coarse_model: &self.bundle.hier_v4.coarse,
            fine_input_model: &self.bundle.hier_v4.fine_input,
            fine_button_model: &self.bundle.hier_v4.fine_button,
            thresholds: &self.bundle.hier_v4.thresholds,
            policy_spec: &HIER_POLICY_V4,
            roles: BASE_EXTRACT_ROLES,
            regions: &regions,
            failed_bboxes: &[],
            model_label: "hierarchical-v4",
            state_model: st_model,
            state_pca: st_pca,
            state_thresholds: st_thr,
            state_model_name: st_name,
        };

        let ext_cands;
        let ext_embs;
        let ectx_opt = if include_ext {
            if let Some(ref it2) = self.bundle.item2 {
                ext_cands = propose_ext_cands(img, wf, &ocr_items);
                let boxes: Vec<BBox> = ext_cands.iter().map(|c| c.bbox).collect();
                ext_embs = self.fetch_embeddings(img, &boxes)?;
                Some(ExtWidgetsCtx {
                    img,
                    win_frame: wf,
                    ocr_items: &ocr_items,
                    cands: &ext_cands,
                    embeddings: &ext_embs,
                    pca: &it2.pca,
                    ext_model: &it2.ext_widgets,
                    ext_thresholds: &it2.ext_thresholds,
                    state_model: &it2.widget_state,
                    state_thresholds: &it2.state_thresholds,
                    types: EXT_WIDGET_CLASSES,
                    regions: &regions,
                    failed_bboxes: &[],
                    ext_model_name: "mac-ext-widgets-v2.nnbin",
                    state_model_name: "mac-widget-state-v2.nnbin",
                })
            } else {
                None
            }
        } else {
            None
        };

        let sliders_out = if include_sliders {
            self.run_sliders(img, wf, &ocr_items, &regions)?
        } else {
            None
        };
        let copy_out = if include_copy_icons {
            self.run_copy_icons(img, wf, &ocr_items)?
        } else {
            None
        };

        let pol = PerceiveFramePolicy {
            include_ext,
            include_extract: true,
            ..PerceiveFramePolicy::DEFAULT
        };
        let pctx = PerceiveFrameCtx {
            img,
            ocr_items: &ocr_items,
            app,
            explicit_window: Some(wf),
            window_index,
            redact_private,
            policy: &pol,
            hier_ctx: Some(&hctx),
            ext_ctx: ectx_opt.as_ref(),
            sliders: sliders_out.as_ref(),
            copy_icons: copy_out.as_ref(),
            prev_extraction: None,
        };
        let out = perceive_frame_chain().run(&pctx, PerceiveFrameStage::Frame)?;
        let total_ms = t0.elapsed().as_secs_f64() * 1000.0;
        Ok(format!(
            "{{\"ok\":true,\"frameSeq\":{},\"ts\":{},\"actuationsPerformed\":0,\"totalMs\":{:.1},\"perception\":{}}}",
            frame_seq,
            escape_json_str(&now_iso_utc()),
            total_ms,
            out.to_json()
        ))
    }

    fn extract(&mut self, body: &Value) -> Result<String, String> {
        let t0 = Instant::now();
        let image_path = body.get("imagePath").and_then(Value::as_str);
        let reqs: Vec<Value> = if let Some(arr) = body.get("requests").and_then(Value::as_array) {
            arr.clone()
        } else {
            vec![body.clone()]
        };
        let (owned, ocr_tokens, _shot) = self.load_frame_and_ocr(image_path)?;
        let ocr_items = gui_io::as_items(&ocr_tokens);
        let img = owned.as_view();
        let frame_seq = self.next_frame_seq();

        let mut entries: Vec<(String, String, String)> = Vec::with_capacity(reqs.len());
        let mut first_ext: Option<DataExtractOutput> = None;

        for (idx, req) in reqs.iter().enumerate() {
            let req_id = req
                .get("reqId")
                .and_then(Value::as_str)
                .map(str::to_string)
                .unwrap_or_else(|| format!("ext_{idx}"));
            let app = req
                .get("app")
                .and_then(Value::as_str)
                .unwrap_or("unknown");
            let explicit_win = parse_window_json(req.get("windowFrame"))?;
            let win_idx = req.get("windowIndex").and_then(Value::as_u64).map(|v| v as usize);
            let redact = req
                .get("redactPrivate")
                .and_then(Value::as_bool)
                .unwrap_or(gui_tables::SERVICE_DEFAULTS.default_redact_private);
            let (wf, _is_modal, regions) =
                self.resolve_window(img, &ocr_items, explicit_win, app, win_idx)?;
            let bc = self.run_base_roles_for_app(
                img,
                wf,
                &ocr_items,
                &regions,
                BASE_EXTRACT_ROLES,
                &[],
                app,
            )?;
            let ew = self.run_ext(img, wf, &ocr_items, &regions, EXT_WIDGET_CLASSES, &[])?;
            let sl = self.run_sliders(img, wf, &ocr_items, &regions)?;
            let prev = self.prev_extractions.get(&req_id);
            let dctx = gui_l1_perceive::DataExtractCtx {
                img,
                win_frame: wf,
                regions: &regions,
                ocr_items: &ocr_items,
                base_controls: Some(&bc),
                ext_widgets: ew.as_ref(),
                sliders: sl.as_ref(),
                app,
                redact_private: redact,
                prev_extraction: prev,
            };
            let ext = gui_l1_perceive::data_extract_chain()
                .run(&dctx, gui_l1_perceive::ExtractStage::Perceived)?;
            let ext_json = ext.to_json();
            if first_ext.is_none() {
                first_ext = Some(ext.clone());
            }
            self.prev_extractions.insert(req_id.clone(), ext);
            entries.push((req_id, app.to_string(), ext_json));
        }

        let total_ms = t0.elapsed().as_secs_f64() * 1000.0;
        let base_json = format_extract_response(frame_seq, &now_iso_utc(), total_ms, &entries);
        if let Some(first) = first_ext {
            // Surface top-level convenience fields (`extracted`, `coverage`, `fingerprint`, `diff`).
            if let Some(pos) = base_json.rfind('}') {
                let mut out = String::from(&base_json[..pos]);
                out.push_str(&format!(
                    ",\"extracted\":{},\"coverage\":{},\"fingerprint\":{},\"diff\":{}}}",
                    first.to_json(),
                    first.coverage.to_json(),
                    escape_json_str(&first.fingerprint),
                    first.diff.to_json(),
                ));
                return Ok(out);
            }
        }
        Ok(base_json)
    }

    fn plan(&self, body: &Value) -> Result<String, String> {
        let t0 = Instant::now();
        let image_path = body.get("imagePath").and_then(Value::as_str);
        let reqs = body
            .get("requests")
            .and_then(Value::as_array)
            .ok_or_else(|| "PLAN_MISSING_REQUESTS_ARRAY".to_string())?;
        let (owned, ocr_tokens, _shot) = self.load_frame_and_ocr(image_path)?;
        let ocr_items = gui_io::as_items(&ocr_tokens);
        let img = owned.as_view();
        let frame_seq = self.next_frame_seq();

        let mut results = Vec::with_capacity(reqs.len());
        for (idx, req) in reqs.iter().enumerate() {
            let req_id = req
                .get("reqId")
                .and_then(Value::as_str)
                .map(str::to_string)
                .unwrap_or_else(|| format!("req_{idx}"));
            let app = req
                .get("app")
                .and_then(Value::as_str)
                .unwrap_or("unknown");
            let intent = req
                .get("intent")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            let explicit_win = parse_window_json(req.get("windowFrame"))?;
            let win_idx = req.get("windowIndex").and_then(Value::as_u64).map(|v| v as usize);
            let (wf, _is_modal, regions) =
                self.resolve_window(img, &ocr_items, explicit_win, app, win_idx)?;

            let Ok((row, circuit)) = dispatch_intent(intent) else {
                results.push(PlanItemResult::err(&req_id, app, intent, "UNKNOWN_INTENT"));
                continue;
            };

            let item = match circuit {
                IntentCircuit::ClickOrRole => {
                    let button = req.get("button").and_then(Value::as_str).unwrap_or("left");
                    let clicks = req.get("clicks").and_then(Value::as_u64).unwrap_or(1) as u32;
                    let xy = match (req.get("x").and_then(Value::as_i64), req.get("y").and_then(Value::as_i64)) {
                        (Some(x), Some(y)) => Some(Point::new(x as i32, y as i32)),
                        _ => None,
                    };
                    let failed: Vec<BBox> = req
                        .get("failedBboxes")
                        .and_then(Value::as_array)
                        .map(|a| a.iter().filter_map(|v| parse_bbox_json(v).ok()).collect())
                        .unwrap_or_default();
                    let role = req.get("role").and_then(Value::as_str);
                    let base_out = if row.fact == "click_role" {
                        Some(self.run_base_roles_for_app(
                            img,
                            wf,
                            &ocr_items,
                            &regions,
                            ALL_BASE_ROLES,
                            &failed,
                            app,
                        )?)
                    } else {
                        None
                    };
                    let ext_out = if row.fact == "click_role" {
                        self.run_ext(img, wf, &ocr_items, &regions, EXT_WIDGET_CLASSES, &failed)?
                    } else {
                        None
                    };
                    let cctx = ClickPlanCtx {
                        req_id: &req_id,
                        app,
                        intent,
                        frame_seq,
                        win_frame: wf,
                        button,
                        clicks,
                        xy,
                        text_query: req.get("text").and_then(Value::as_str),
                        role,
                        match_text: req.get("matchText").and_then(Value::as_str),
                        index: req.get("index").and_then(Value::as_u64).unwrap_or(0) as usize,
                        failed_bboxes: &failed,
                        ocr_items: &ocr_items,
                        base_output: base_out.as_ref(),
                        ext_output: ext_out.as_ref(),
                        policy: &ClickPlanPolicy::DEFAULT,
                    };
                    plan_click_or_role_chain().run(&cctx, ClickPlanStage::Request)?
                }
                IntentCircuit::SliderSet => {
                    let sl_out = self.run_sliders(img, wf, &ocr_items, &regions)?;
                    let target_range = req.get("targetRange").and_then(Value::as_array).and_then(|a| {
                        if a.len() == 2 {
                            Some([a[0].as_f64()?, a[1].as_f64()?])
                        } else {
                            None
                        }
                    });
                    let sctx = SliderPlanCtx {
                        req_id: &req_id,
                        app,
                        intent,
                        frame_seq,
                        win_frame: wf,
                        label: req.get("label").or_else(|| req.get("matchText")).and_then(Value::as_str),
                        index: req.get("index").and_then(Value::as_u64).map(|v| v as usize),
                        target_endpoint: req.get("targetEndpoint").and_then(Value::as_str),
                        target_tick_index: req.get("targetTickIndex").and_then(Value::as_i64),
                        tick_count: req.get("tickCount").and_then(Value::as_i64),
                        target_ratio: req.get("targetRatio").and_then(Value::as_f64),
                        target_range,
                        steps: req.get("steps").and_then(Value::as_u64).map(|v| v as u32),
                        slider_ctx: None,
                        precomputed: sl_out.as_ref(),
                        policy: &SLIDER_POLICY_V1,
                        safety: &SafetyPolicyTable::DEFAULT,
                        action: &ActionFormatPolicy::DEFAULT,
                    };
                    plan_slider_set_chain().run(&sctx, SliderPlanStage::Request)?
                }
                IntentCircuit::CrossAppRelay => {
                    let icon_bbox = req.get("iconBbox").and_then(|v| parse_bbox_json(v).ok());
                    let cp_out = if row.fact == "relay.click_copy" {
                        self.run_copy_icons(img, wf, &ocr_items)?
                    } else {
                        None
                    };
                    let verify_cands;
                    let verify_emb;
                    let verify_inputs = if row.fact == "relay.verify_copy_success" {
                        if let (Some(ib), Some(ref cp)) = (icon_bbox, &self.bundle.copy_icon) {
                            verify_cands = propose_copy_icon_cands(img, wf, &ocr_items);
                            verify_emb = self.fetch_embeddings(img, &[ib])?;
                            Some(VerifyCopyInputs {
                                img,
                                ocr_items: &ocr_items,
                                cands: &verify_cands,
                                target_embedding: &verify_emb[0],
                                pca: &cp.pca,
                                model: &cp.model,
                                thresholds: &cp.thresholds,
                                model_name: "mac-copy-icon-v1.nnbin",
                            })
                        } else {
                            None
                        }
                    } else {
                        None
                    };
                    let chat_title = req.get("chatTitle").and_then(Value::as_str).unwrap_or("");
                    let writable = req.get("writable").and_then(Value::as_bool).unwrap_or(false);
                    let copied_text = req.get("copiedText").and_then(Value::as_str).unwrap_or("");
                    let wechat_blocked = gui_tables::is_redacted_app(app)
                        && !l0_safety::check_wechat_write(
                            chat_title,
                            writable,
                            &SafetyPolicyTable::DEFAULT,
                        )
                        .allowed;
                    let text_empty = !l0_safety::check_relay_text(
                        copied_text,
                        &SafetyPolicyTable::DEFAULT,
                    )
                    .allowed;
                    let (prim, fb) = if row.fact == "relay.compose_and_send"
                        && !wechat_blocked
                        && !text_empty
                    {
                        if gui_tables::is_flat_override_app(app) {
                            let flat = self.run_flat_roles(
                                img,
                                wf,
                                &ocr_items,
                                &regions,
                                RELAY_ROLES,
                                &[],
                                app,
                                None,
                            )?;
                            (Some(flat), None)
                        } else {
                            let primary = self.run_hier(
                                img,
                                wf,
                                &ocr_items,
                                &regions,
                                RELAY_ROLES,
                                &[],
                            )?;
                            let primary_ti = primary
                                .roles
                                .get("text_input")
                                .filter(|r| r.above_threshold && r.bbox.is_some());
                            let height_ratio = primary_ti
                                .and_then(|r| r.bbox)
                                .map_or(f64::INFINITY, |b| b.h as f64 / wf.h.max(1) as f64);
                            let need_fallback = gui_tables::eval_composer_routing_with_table(
                                gui_tables::COMPOSER_ROUTING_DECISIONS,
                                primary_ti.is_some(),
                                height_ratio,
                                RELAY_POLICY_V1.max_input_height_ratio,
                            )
                            .map(|d| d.op == "FALLBACK_FLAT_WECHAT_V2")
                            .unwrap_or(false);
                            let fallback = if need_fallback {
                                Some(self.run_flat_roles(
                                    img,
                                    wf,
                                    &ocr_items,
                                    &regions,
                                    RELAY_ROLES,
                                    &[],
                                    gui_tables::WECHAT_DISPLAY_NAME,
                                    Some(RELAY_POLICY_V1.max_input_height_ratio),
                                )?)
                            } else {
                                None
                            };
                            (Some(primary), fallback)
                        }
                    } else {
                        (None, None)
                    };
                    let rctx = RelayPlanCtx {
                        req_id: &req_id,
                        app,
                        intent,
                        frame_seq,
                        win_frame: wf,
                        which: req.get("which").and_then(Value::as_str).unwrap_or("latest"),
                        index: req.get("index").and_then(Value::as_u64).unwrap_or(0) as usize,
                        icon_bbox,
                        prefix: req.get("prefix").and_then(Value::as_str).unwrap_or(""),
                        copied_text: req.get("copiedText").and_then(Value::as_str).unwrap_or(""),
                        separator: req.get("separator").and_then(Value::as_str),
                        quote_mode: req.get("quoteMode").and_then(Value::as_str).unwrap_or("inline"),
                        space_after_sep: req.get("spaceAfterSep").and_then(Value::as_bool),
                        wechat_chat_title: req.get("chatTitle").and_then(Value::as_str).unwrap_or(""),
                        wechat_writable: req.get("writable").and_then(Value::as_bool).unwrap_or(false),
                        wechat_chat_mode: req.get("chatMode").and_then(Value::as_str).unwrap_or("unknown"),
                        copy_ctx: None,
                        precomputed_copy: cp_out.as_ref(),
                        verify_inputs: verify_inputs.as_ref(),
                        primary_controls: prim.as_ref(),
                        fallback_controls: fb.as_ref(),
                        policy: &RELAY_POLICY_V1,
                        safety: &SafetyPolicyTable::DEFAULT,
                        geom: ClickPlanPolicy::DEFAULT.geom,
                        action: &ActionFormatPolicy::DEFAULT,
                    };
                    plan_cross_app_relay_chain().run(&rctx, RelayPlanStage::Request)?
                }
                IntentCircuit::WechatOps => {
                    let chat_title = req.get("chatTitle").and_then(Value::as_str).unwrap_or("");
                    let header_writable = req.get("writable").and_then(Value::as_bool).unwrap_or(false);
                    let reply_allowed = l0_safety::check_wechat_write(
                        chat_title,
                        header_writable,
                        &SafetyPolicyTable::DEFAULT,
                    )
                    .allowed;
                    let ctrls = if row.fact == "wechat.reply_message" && reply_allowed {
                        Some(self.run_flat_roles(
                            img,
                            wf,
                            &ocr_items,
                            &regions,
                            RELAY_ROLES,
                            &[],
                            gui_tables::WECHAT_DISPLAY_NAME,
                            None,
                        )?)
                    } else {
                        None
                    };
                    let wctx = WechatOpsCtx {
                        req_id: &req_id,
                        app,
                        intent,
                        frame_seq,
                        win_frame: wf,
                        ocr_items: &ocr_items,
                        ui_state: req.get("uiState").and_then(Value::as_str),
                        click_login: req.get("clickLogin").and_then(Value::as_bool).unwrap_or(false),
                        chat_title: req.get("chatTitle").and_then(Value::as_str).unwrap_or(""),
                        header_writable: req.get("writable").and_then(Value::as_bool).unwrap_or(false),
                        chat_mode: req.get("chatMode").and_then(Value::as_str).unwrap_or("unknown"),
                        reply_text: req.get("text").and_then(Value::as_str).unwrap_or(""),
                        match_title: req.get("matchTitle").and_then(Value::as_str),
                        section: req.get("section").and_then(Value::as_str),
                        index: req.get("index").and_then(Value::as_u64).map(|v| v as usize),
                        exclude_web_search: req.get("excludeWebSearch").and_then(Value::as_bool).unwrap_or(true),
                        redact_private: req.get("redactPrivate").and_then(Value::as_bool).unwrap_or(true),
                        dropdown_open: req.get("dropdownOpen").and_then(Value::as_bool).unwrap_or(true),
                        controls: ctrls.as_ref(),
                        bubble_bbox: req.get("bubbleBbox").and_then(|v| parse_bbox_json(v).ok()),
                        policy: &WechatOpsPolicy::DEFAULT,
                    };
                    plan_wechat_ops_chain().run(&wctx, WechatOpsStage::Request)?
                }
            };
            results.push(item);
        }

        let total_ms = t0.elapsed().as_secs_f64() * 1000.0;
        Ok(format_plan_response(frame_seq, &now_iso_utc(), total_ms, &results))
    }
}

// =====================================================================
// Minimal HTTP/1.1 Server (matches `nn_infer.rs` style, zero policy branches)
// =====================================================================

fn write_http_response(stream: &mut TcpStream, status: &str, body: &str) {
    let resp = format!(
        "HTTP/1.1 {status}\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = stream.write_all(resp.as_bytes());
    let _ = stream.flush();
}

fn handle_connection(
    mut stream: TcpStream,
    engine: &mut GuiEngine,
    stop_flag: &AtomicBool,
) {
    let cloned = match stream.try_clone() {
        Ok(s) => s,
        Err(_) => return,
    };
    let mut reader = BufReader::new(cloned);
    let mut request_line = String::new();
    if reader.read_line(&mut request_line).unwrap_or(0) == 0 {
        return;
    }
    let parts: Vec<&str> = request_line.trim_end().split_whitespace().collect();
    if parts.len() < 2 {
        write_http_response(&mut stream, "400 Bad Request", "{\"ok\":false,\"error\":\"bad_request\"}");
        return;
    }
    let method = parts[0];
    let path = parts[1].split('?').next().unwrap_or(parts[1]);

    let mut content_length: usize = 0;
    loop {
        let mut line = String::new();
        if reader.read_line(&mut line).unwrap_or(0) == 0 {
            break;
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            break;
        }
        if let Some((k, v)) = trimmed.split_once(':') {
            if k.trim().eq_ignore_ascii_case("content-length") {
                content_length = v.trim().parse::<usize>().unwrap_or(0);
            }
        }
    }
    if content_length > MAX_HTTP_BODY_BYTES {
        write_http_response(&mut stream, "413 Payload Too Large", "{\"ok\":false,\"error\":\"body_too_large\"}");
        return;
    }
    let mut body_buf = vec![0u8; content_length];
    if content_length > 0 && reader.read_exact(&mut body_buf).is_err() {
        write_http_response(&mut stream, "400 Bad Request", "{\"ok\":false,\"error\":\"incomplete_body\"}");
        return;
    }
    let body_str = String::from_utf8_lossy(&body_buf);

    if method == "POST" && path == "/v1/stop" {
        stop_flag.store(true, Ordering::SeqCst);
        write_http_response(&mut stream, "200 OK", "{\"ok\":true,\"stopping\":true,\"actuationsPerformed\":0}");
        return;
    }

    let wire_key = format!("{method} {path}");
    let route = match gui_tables::lookup_http_route(&wire_key) {
        Ok(Some(r)) => r.op,
        _ => {
            write_http_response(&mut stream, "404 Not Found", "{\"ok\":false,\"error\":\"not_found\"}");
            return;
        }
    };

    let parse_body = || -> Result<Value, String> {
        if body_str.trim().is_empty() {
            Ok(json!({}))
        } else {
            serde_json::from_str(&body_str).map_err(|e| format!("invalid_json: {e}"))
        }
    };

    let res = match route {
        "service.health" => Ok(engine.health_json()),
        "service.perceive" => parse_body().and_then(|v| {
            let wf = parse_window_json(v.get("windowFrame"))?;
            let app = v.get("app").and_then(Value::as_str).unwrap_or("unknown");
            let widx = v.get("windowIndex").and_then(Value::as_u64).map(|x| x as usize);
            let inc_ext = v.get("includeExt").and_then(Value::as_bool).unwrap_or(true);
            let inc_sl = v.get("includeSliders").and_then(Value::as_bool).unwrap_or(false);
            let inc_cp = v.get("includeCopyIcons").and_then(Value::as_bool).unwrap_or(false);
            let redact = v
                .get("redactPrivate")
                .and_then(Value::as_bool)
                .unwrap_or(gui_tables::SERVICE_DEFAULTS.default_redact_private);
            engine.perceive(
                v.get("imagePath").and_then(Value::as_str),
                wf,
                app,
                widx,
                inc_ext,
                inc_sl,
                inc_cp,
                redact,
            )
        }),
        "service.extract" => parse_body().and_then(|v| engine.extract(&v)),
        "service.plan" => parse_body().and_then(|v| engine.plan(&v)),
        _ => {
            write_http_response(&mut stream, "404 Not Found", "{\"ok\":false,\"error\":\"route_not_served\"}");
            return;
        }
    };

    match res {
        Ok(payload) => write_http_response(&mut stream, "200 OK", &payload),
        Err(err) => {
            let msg = format!("{{\"ok\":false,\"error\":{},\"actuationsPerformed\":0}}", escape_json_str(&err));
            write_http_response(&mut stream, "500 Internal Server Error", &msg);
        }
    }
}

fn serve_loop(listener: TcpListener, engine: &mut GuiEngine, stop_flag: &AtomicBool) {
    for incoming in listener.incoming() {
        match incoming {
            Ok(stream) => {
                handle_connection(stream, engine, stop_flag);
                if stop_flag.load(Ordering::SeqCst) {
                    break;
                }
            }
            Err(_) => {
                if stop_flag.load(Ordering::SeqCst) {
                    break;
                }
            }
        }
    }
}

// =====================================================================
// Self-Test (ephemeral 127.0.0.1:0 loopback + RAII synthetic PNG + clean close)
// =====================================================================

fn write_synthetic_png(dir: &Path, w: u32, h: u32) -> Result<TempScreenshot, String> {
    fs::create_dir_all(dir).map_err(|e| format!("mkdir {}: {e}", dir.display()))?;
    let seq = SELF_TEST_SEQ.fetch_add(1, Ordering::Relaxed);
    let path = dir.join(format!("nn-gui-selftest-{}-{seq}.png", process::id()));
    let file = fs::File::create(&path).map_err(|e| format!("create {}: {e}", path.display()))?;
    let mut enc = png::Encoder::new(std::io::BufWriter::new(file), w, h);
    enc.set_color(png::ColorType::Rgb);
    enc.set_depth(png::BitDepth::Eight);
    let mut writer = enc
        .write_header()
        .map_err(|e| format!("png write_header: {e}"))?;
    let pixels = vec![245u8; (w * h * 3) as usize];
    writer
        .write_image_data(&pixels)
        .map_err(|e| format!("png write_image_data: {e}"))?;
    Ok(TempScreenshot::from_path(path))
}

fn http_call(addr: std::net::SocketAddr, method: &str, path: &str, body: Option<&str>) -> Result<(u16, String), String> {
    let mut stream = TcpStream::connect_timeout(&addr, Duration::from_secs(5))
        .map_err(|e| format!("connect {addr}: {e}"))?;
    let _ = stream.set_read_timeout(Some(Duration::from_secs(15)));
    let payload = body.unwrap_or("");
    let req = format!(
        "{method} {path} HTTP/1.1\r\nHost: {addr}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{payload}",
        payload.len()
    );
    stream.write_all(req.as_bytes()).map_err(|e| e.to_string())?;
    stream.flush().map_err(|e| e.to_string())?;
    let mut raw = String::new();
    stream.read_to_string(&mut raw).map_err(|e| e.to_string())?;
    let (hdr, body_out) = raw
        .split_once("\r\n\r\n")
        .ok_or_else(|| "malformed HTTP response".to_string())?;
    let status = hdr
        .lines()
        .next()
        .and_then(|l| l.split_whitespace().nth(1))
        .and_then(|s| s.parse::<u16>().ok())
        .ok_or_else(|| "missing HTTP status".to_string())?;
    Ok((status, body_out.to_string()))
}

fn run_self_test(paths: GuiPaths) -> Result<String, String> {
    let shot = write_synthetic_png(&paths.tmp_dir, 320, 240)?;
    let img_path = shot.path().to_string_lossy().to_string();
    let mut engine = GuiEngine::new(paths, true, None)?;
    let listener = TcpListener::bind("127.0.0.1:0").map_err(|e| e.to_string())?;
    let addr = listener.local_addr().map_err(|e| e.to_string())?;
    let stop_flag = AtomicBool::new(false);

    let handle = std::thread::spawn(move || {
        serve_loop(listener, &mut engine, &stop_flag);
    });

    let (st_h, body_h) = http_call(addr, "GET", "/health", None)?;
    let v_h: Value = serde_json::from_str(&body_h).map_err(|e| e.to_string())?;
    if st_h != 200 || v_h["actuationsPerformed"] != 0 || v_h["ok"] != true {
        return Err(format!("self-test /health failed ({st_h}): {body_h}"));
    }

    let p_req = json!({
        "imagePath": img_path,
        "app": "self-test",
        "windowFrame": [0, 0, 320, 240],
        "includeExt": true,
        "includeSliders": true,
        "includeCopyIcons": true
    })
    .to_string();
    let (st_p, body_p) = http_call(addr, "POST", "/v1/perceive", Some(&p_req))?;
    let v_p: Value = serde_json::from_str(&body_p).map_err(|e| e.to_string())?;
    if st_p != 200 || v_p["actuationsPerformed"] != 0 || v_p["ok"] != true {
        return Err(format!("self-test /v1/perceive failed ({st_p}): {body_p}"));
    }

    let e_req = json!({
        "imagePath": img_path,
        "requests": [{
            "reqId": "st_ext",
            "app": "self-test",
            "windowFrame": [0, 0, 320, 240]
        }]
    })
    .to_string();
    let (st_e, body_e) = http_call(addr, "POST", "/v1/extract", Some(&e_req))?;
    let v_e: Value = serde_json::from_str(&body_e).map_err(|e| e.to_string())?;
    if st_e != 200 || v_e["actuationsPerformed"] != 0 || v_e["ok"] != true {
        return Err(format!("self-test /v1/extract failed ({st_e}): {body_e}"));
    }

    let pl_req = json!({
        "imagePath": img_path,
        "requests": [
            {
                "reqId": "st_xy",
                "app": "self-test",
                "windowFrame": [0, 0, 320, 240],
                "intent": "click_xy",
                "x": 120,
                "y": 80
            },
            {
                "reqId": "st_blk",
                "app": "微信",
                "windowFrame": [0, 0, 320, 240],
                "intent": "wechat.reply_message",
                "chatTitle": "某私聊",
                "writable": true,
                "text": "blocked"
            }
        ]
    })
    .to_string();
    let (st_pl, body_pl) = http_call(addr, "POST", "/v1/plan", Some(&pl_req))?;
    let v_pl: Value = serde_json::from_str(&body_pl).map_err(|e| e.to_string())?;
    if st_pl != 200 || v_pl["actuationsPerformed"] != 0 {
        return Err(format!("self-test /v1/plan failed ({st_pl}): {body_pl}"));
    }
    let res_arr = v_pl["results"].as_array().ok_or("missing results array")?;
    if res_arr.len() != 2 || res_arr[0]["ok"] != true || res_arr[1]["code"] != "BLOCKED_READ_ONLY_CHAT" {
        return Err(format!("unexpected /v1/plan results: {body_pl}"));
    }

    let (st_stop, _) = http_call(addr, "POST", "/v1/stop", None)?;
    if st_stop != 200 {
        return Err(format!("self-test /v1/stop failed ({st_stop})"));
    }
    handle.join().map_err(|_| "server thread panicked".to_string())?;
    let port_closed = TcpStream::connect_timeout(&addr, Duration::from_millis(200)).is_err();
    if !port_closed {
        return Err(format!("port {addr} still open after /v1/stop"));
    }

    Ok(json!({
        "ok": true,
        "addr": addr.to_string(),
        "portClosed": port_closed,
        "actuationsPerformed": 0,
        "chipCount": CHIP_REGISTRY.len(),
        "modelsLoaded": v_h["modelsLoaded"],
        "healthOk": v_h["ok"],
        "perceiveOk": v_p["ok"],
        "extractOk": v_e["ok"],
        "planClickOk": res_arr[0]["ok"],
        "planWechatBlockCode": res_arr[1]["code"],
        "calibrated": false,
        "candidateAdoption": "not_applied"
    })
    .to_string())
}

// =====================================================================
// CLI Argument Parsing
// =====================================================================

fn next_flag_val(args: &[String], i: &mut usize, flag: &str) -> Result<String, String> {
    *i += 1;
    args.get(*i)
        .cloned()
        .ok_or_else(|| format!("missing value for {flag}"))
}

fn load_json_or_at_file(arg: &str) -> Result<Value, String> {
    let raw = if let Some(path) = arg.strip_prefix('@') {
        fs::read_to_string(path).map_err(|e| format!("failed to read {path}: {e}"))?
    } else {
        arg.to_string()
    };
    serde_json::from_str(&raw).map_err(|e| format!("invalid requests JSON: {e}"))
}

fn print_usage() {
    eprintln!(
        "Usage:\n  \
         nn-gui serve [--host 127.0.0.1] [--port 8799] [--vit-cache <path>] [--offline]\n  \
         nn-gui perceive --image <png> [--window auto|x,y,w,h] [--app <name>] [--include-ext] [--include-sliders] [--include-copy-icons] [--offline] [--vit-cache <path>]\n  \
         nn-gui extract --image <png> [--window auto|x,y,w,h] [--app <name>] [--offline] [--vit-cache <path>]\n  \
         nn-gui plan --image <png> --requests <json-or-@file> [--offline] [--vit-cache <path>]\n  \
         nn-gui self-test\n  \
         nn-gui info"
    );
}

fn run_cli() -> Result<(), String> {
    let args: Vec<String> = env::args().collect();
    let Some(cmd) = args.get(1).map(String::as_str) else {
        print_usage();
        return Err("missing subcommand".to_string());
    };
    let paths = GuiPaths::from_env();

    match cmd {
        "info" => {
            let bundle = ModelBundle::load_all(&paths)?;
            let out = format!(
                "{{\"service\":\"nn-gui\",\"chipCount\":{},\"calibrated\":false,\"candidateAdoption\":\"not_applied\",\"models\":{}}}",
                CHIP_REGISTRY.len(),
                bundle.summary_json()
            );
            println!("{out}");
            Ok(())
        }
        "self-test" => {
            let summary = run_self_test(paths)?;
            println!("{summary}");
            Ok(())
        }
        "serve" => {
            let mut host = gui_tables::SERVICE_DEFAULTS.host.to_string();
            let mut port: u16 = 8799;
            let mut vit_cache: Option<PathBuf> = None;
            let mut vit_cache_out: Option<PathBuf> = None;
            let mut ocr_cache: Option<PathBuf> = None;
            let mut offline = false;
            let mut i = 2;
            while i < args.len() {
                match args[i].as_str() {
                    "--host" => host = next_flag_val(&args, &mut i, "--host")?,
                    "--port" => {
                        let p = next_flag_val(&args, &mut i, "--port")?;
                        port = p.parse::<u16>().map_err(|e| format!("invalid --port: {e}"))?;
                    }
                    "--vit-cache" => vit_cache = Some(PathBuf::from(next_flag_val(&args, &mut i, "--vit-cache")?)),
                    "--vit-cache-out" => vit_cache_out = Some(PathBuf::from(next_flag_val(&args, &mut i, "--vit-cache-out")?)),
                    "--ocr-cache" => ocr_cache = Some(PathBuf::from(next_flag_val(&args, &mut i, "--ocr-cache")?)),
                    "--offline" => offline = true,
                    other => return Err(format!("unknown flag: {other}")),
                }
                i += 1;
            }
            let mut engine = GuiEngine::new(paths, offline, vit_cache.as_deref())?;
            if let Some(oc) = ocr_cache.as_deref() {
                engine.load_ocr_cache(oc)?;
            }
            engine.vit_cache_out = vit_cache_out;
            let bind_addr = format!("{host}:{port}");
            let listener = TcpListener::bind(&bind_addr)
                .map_err(|e| format!("failed to bind {bind_addr}: {e}"))?;
            let local_addr = listener.local_addr().map_err(|e| e.to_string())?;
            println!("LISTENING http://{local_addr}");
            let _ = std::io::stdout().flush();
            let stop_flag = AtomicBool::new(false);
            serve_loop(listener, &mut engine, &stop_flag);
            engine.save_vit_cache_if_configured()?;
            Ok(())
        }
        "perceive" => {
            let mut image: Option<String> = None;
            let mut window = None;
            let mut app = "unknown".to_string();
            let mut include_ext = false;
            let mut include_sliders = false;
            let mut include_copy_icons = false;
            let mut offline = false;
            let mut vit_cache: Option<PathBuf> = None;
            let mut i = 2;
            while i < args.len() {
                match args[i].as_str() {
                    "--image" => image = Some(next_flag_val(&args, &mut i, "--image")?),
                    "--window" => window = parse_window_str(&next_flag_val(&args, &mut i, "--window")?)?,
                    "--app" => app = next_flag_val(&args, &mut i, "--app")?,
                    "--include-ext" => include_ext = true,
                    "--include-sliders" => include_sliders = true,
                    "--include-copy-icons" => include_copy_icons = true,
                    "--offline" => offline = true,
                    "--vit-cache" => vit_cache = Some(PathBuf::from(next_flag_val(&args, &mut i, "--vit-cache")?)),
                    other => return Err(format!("unknown flag: {other}")),
                }
                i += 1;
            }
            let engine = GuiEngine::new(paths, offline, vit_cache.as_deref())?;
            let out = engine.perceive(
                image.as_deref(),
                window,
                &app,
                None,
                include_ext,
                include_sliders,
                include_copy_icons,
                gui_tables::SERVICE_DEFAULTS.default_redact_private,
            )?;
            println!("{out}");
            Ok(())
        }
        "extract" => {
            let mut image: Option<String> = None;
            let mut window = "auto".to_string();
            let mut app = "unknown".to_string();
            let mut offline = false;
            let mut vit_cache: Option<PathBuf> = None;
            let mut i = 2;
            while i < args.len() {
                match args[i].as_str() {
                    "--image" => image = Some(next_flag_val(&args, &mut i, "--image")?),
                    "--window" => window = next_flag_val(&args, &mut i, "--window")?,
                    "--app" => app = next_flag_val(&args, &mut i, "--app")?,
                    "--offline" => offline = true,
                    "--vit-cache" => vit_cache = Some(PathBuf::from(next_flag_val(&args, &mut i, "--vit-cache")?)),
                    other => return Err(format!("unknown flag: {other}")),
                }
                i += 1;
            }
            let mut engine = GuiEngine::new(paths, offline, vit_cache.as_deref())?;
            let mut req = json!({
                "reqId": "cli_ext_0",
                "app": app,
                "windowFrame": window
            });
            if let Some(img) = image {
                req["imagePath"] = Value::String(img);
            }
            let out = engine.extract(&req)?;
            println!("{out}");
            Ok(())
        }
        "plan" => {
            let mut image: Option<String> = None;
            let mut requests_arg: Option<String> = None;
            let mut offline = false;
            let mut vit_cache: Option<PathBuf> = None;
            let mut i = 2;
            while i < args.len() {
                match args[i].as_str() {
                    "--image" => image = Some(next_flag_val(&args, &mut i, "--image")?),
                    "--requests" => requests_arg = Some(next_flag_val(&args, &mut i, "--requests")?),
                    "--offline" => offline = true,
                    "--vit-cache" => vit_cache = Some(PathBuf::from(next_flag_val(&args, &mut i, "--vit-cache")?)),
                    other => return Err(format!("unknown flag: {other}")),
                }
                i += 1;
            }
            let req_val = load_json_or_at_file(
                requests_arg
                    .as_deref()
                    .ok_or_else(|| "missing --requests".to_string())?,
            )?;
            let reqs_arr = if req_val.is_array() {
                req_val
            } else if let Some(arr) = req_val.get("requests") {
                arr.clone()
            } else {
                Value::Array(vec![req_val])
            };
            let mut body = json!({ "requests": reqs_arr });
            if let Some(img) = image {
                body["imagePath"] = Value::String(img);
            }
            let engine = GuiEngine::new(paths, offline, vit_cache.as_deref())?;
            let out = engine.plan(&body)?;
            println!("{out}");
            Ok(())
        }
        _ => {
            print_usage();
            Err(format!("unknown subcommand: {cmd}"))
        }
    }
}

fn main() {
    if let Err(err) = run_cli() {
        eprintln!("{err}");
        process::exit(1);
    }
}
