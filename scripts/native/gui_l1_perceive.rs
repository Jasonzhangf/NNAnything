//! Wave 3A: Six pure L1 perception & extraction circuits composed from the 7 L0 chips.
//!
//! ZERO IO in production paths. Every circuit is built with `pipeline_runtime::ontology::StaticChain::bind_chips`
//! using `Effect::Pure` and exact L0 `chip_id`s so `chip-netlist` records full L0 -> L1 fan-in:
//! 1. `l1.layout_segment`     : `[l0.pixel_stats, l0.geom_nms, l0.ocr_spatial]`
//! 2. `l1.hier_controls`      : `[l0.pixel_stats, l0.ocr_spatial, l0.pca_encode64, l0.nnbin_score]`
//! 3. `l1.ext_widgets_state`  : `[l0.pixel_stats, l0.ocr_spatial, l0.pca_encode64, l0.nnbin_score]`
//! 4. `l1.slider_perceive`    : `[l0.pixel_stats, l0.ocr_spatial, l0.pca_encode64, l0.nnbin_score]`
//! 5. `l1.copy_icon_perceive` : `[l0.pixel_stats, l0.ocr_spatial, l0.pca_encode64, l0.nnbin_score]`
//! 6. `l1.data_extract`       : `[l0.geom_nms, l0.ocr_spatial, l0.safety_gate]`

use std::collections::{BTreeMap, BTreeSet, HashMap, VecDeque};
use std::ops::ControlFlow::{self, Break, Continue};

use pipeline_runtime::ontology::{Chip, Effect, StaticChain};

use crate::gui_tables::{
    self, COPY_ICON_CLASSES, EXTRACT_KV_REGIONS, EXTRACT_POLICY, EXT_WIDGET_CLASSES,
    HIER_POLICY_V4, LayoutPolicy, MENU_SHORTCUT_SYMBOLS,
    PRIVACY_HEADER_BAND_MAX_REL_Y, PRIVACY_HEADER_BAND_MIN_REL_X, REDACTED_APPS,
    WIDGET_STATES, WRITABLE_ALLOWLIST, HierPolicySpec,
};
use crate::json::escape_json_str;
use crate::l0_encode::{
    self, OcrFeat16, PcaModel, KW_AGREE, KW_CANCEL, KW_DENY, KW_SEARCH, KW_SEND,
};
use crate::l0_geom::{
    self, BBox, GeomCand, GeomNmsPolicy, Point,
};
use crate::l0_ocr::{self, OcrItem, OcrSpatialPolicy};
use crate::l0_pixel::{
    self, LumaStats, PixelStatsPolicy, RgbImage, TrafficLightTriplet,
};
use crate::l0_safety;
use crate::l0_score::{self, HierDecision, HierScorePolicy, HierStatus, ThresholdMap};
use crate::nnbin::Model;
use crate::sha256::sha256_hex;

// ---------------------------------------------------------------------------
// Small pure formatting helpers (match Python /v1/perceive & /v1/extract JSON)
// ---------------------------------------------------------------------------

#[inline]
fn fmt_bbox_json(b: BBox) -> String {
    format!("[{},{},{},{}]", b.x, b.y, b.w, b.h)
}

#[inline]
fn fmt_point_json(p: Point) -> String {
    format!("[{},{}]", p.x, p.y)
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

#[inline]
fn fmt_str_slice_json(items: &[String]) -> String {
    let mut s = String::from("[");
    for (i, item) in items.iter().enumerate() {
        if i > 0 {
            s.push(',');
        }
        s.push_str(&escape_json_str(item));
    }
    s.push(']');
    s
}

#[inline]
fn fmt_opt_str_json(v: Option<&str>) -> String {
    match v {
        Some(s) => escape_json_str(s),
        None => "null".to_string(),
    }
}

#[inline]
fn median_f32(vals: &mut [f32]) -> f32 {
    if vals.is_empty() {
        return 0.0;
    }
    vals.sort_by(|a, b| a.total_cmp(b));
    let mid = vals.len() / 2;
    if vals.len() % 2 == 1 {
        vals[mid]
    } else {
        0.5 * (vals[mid - 1] + vals[mid])
    }
}

#[inline]
fn percentile_f32(vals: &mut [f32], q: f64) -> f32 {
    if vals.is_empty() {
        return 0.0;
    }
    vals.sort_by(|a, b| a.total_cmp(b));
    let n = vals.len();
    if n == 1 {
        return vals[0];
    }
    let pos = (q.clamp(0.0, 100.0) / 100.0) * (n - 1) as f64;
    let lo = pos.floor() as usize;
    let hi = (lo + 1).min(n - 1);
    let frac = (pos - lo as f64) as f32;
    vals[lo] + (vals[hi] - vals[lo]) * frac
}

#[inline]
fn median_u8(vals: &[u8]) -> f64 {
    if vals.is_empty() {
        return 0.0;
    }
    let mut hist = [0usize; 256];
    for &v in vals {
        hist[v as usize] += 1;
    }
    let n = vals.len();
    let target1 = (n - 1) / 2;
    let target2 = n / 2;
    let mut cum = 0usize;
    let mut v1 = 0u8;
    let mut v2 = 0u8;
    let mut got1 = false;
    for (val, &cnt) in hist.iter().enumerate() {
        if cnt == 0 {
            continue;
        }
        cum += cnt;
        if !got1 && cum > target1 {
            v1 = val as u8;
            got1 = true;
        }
        if cum > target2 {
            v2 = val as u8;
            break;
        }
    }
    0.5 * (v1 as f64 + v2 as f64)
}

#[inline]
fn mean_u8(vals: &[u8]) -> f64 {
    if vals.is_empty() {
        return 0.0;
    }
    let sum: u64 = vals.iter().map(|&v| v as u64).sum();
    sum as f64 / vals.len() as f64
}

#[inline]
fn std_u8(vals: &[u8]) -> f64 {
    if vals.is_empty() {
        return 0.0;
    }
    let m = mean_u8(vals);
    let var: f64 = vals.iter().map(|&v| { let d = v as f64 - m; d * d }).sum::<f64>() / vals.len() as f64;
    var.sqrt()
}

// ---------------------------------------------------------------------------
// Pure-Rust image geometry helpers (zero OpenCV / zero IO)
// ---------------------------------------------------------------------------

struct GrayHsvPlanes {
    w: usize,
    h: usize,
    gray: Vec<u8>,
    hsv_h: Vec<u8>,
    hsv_s: Vec<u8>,
    hsv_v: Vec<u8>,
}

impl GrayHsvPlanes {
    fn from_roi(img: RgbImage<'_>, x1: usize, y1: usize, x2: usize, y2: usize) -> Self {
        let w = x2.saturating_sub(x1);
        let h = y2.saturating_sub(y1);
        let n = w * h;
        let mut gray = Vec::with_capacity(n);
        let mut hsv_h = Vec::with_capacity(n);
        let mut hsv_s = Vec::with_capacity(n);
        let mut hsv_v = Vec::with_capacity(n);
        let stride = img.width as usize;
        for y in y1..y2 {
            for x in x1..x2 {
                let p = (y * stride + x) * 3;
                let (r, g, b) = (img.data[p], img.data[p + 1], img.data[p + 2]);
                gray.push(l0_pixel::rgb_to_gray_luma(r, g, b));
                let (hh, ss, vv) = l0_pixel::rgb_to_hsv_opencv(r, g, b);
                hsv_h.push(hh);
                hsv_s.push(ss);
                hsv_v.push(vv);
            }
        }
        Self { w, h, gray, hsv_h, hsv_s, hsv_v }
    }

    fn from_image(img: RgbImage<'_>) -> Self {
        Self::from_roi(img, 0, 0, img.width as usize, img.height as usize)
    }
}

fn clamp_bbox_usize(img: RgbImage<'_>, b: BBox) -> Option<(usize, usize, usize, usize)> {
    if !img.is_valid() || img.width == 0 || img.height == 0 {
        return None;
    }
    let iw = img.width as i64;
    let ih = img.height as i64;
    let x1 = (b.x as i64).clamp(0, iw);
    let y1 = (b.y as i64).clamp(0, ih);
    let x2 = (b.x2() as i64).clamp(0, iw);
    let y2 = (b.y2() as i64).clamp(0, ih);
    if x2 <= x1 || y2 <= y1 {
        None
    } else {
        Some((x1 as usize, y1 as usize, x2 as usize, y2 as usize))
    }
}

fn clamp_box_to_img(x: i32, y: i32, w: i32, h: i32, iw: i32, ih: i32, min_sz: i32) -> BBox {
    let cx = x.clamp(0, (iw - min_sz).max(0));
    let cy = y.clamp(0, (ih - min_sz).max(0));
    let cw = w.clamp(min_sz, (iw - cx).max(min_sz));
    let ch = h.clamp(min_sz, (ih - cy).max(min_sz));
    BBox::new(cx, cy, cw, ch)
}

/// Absolute Sobel 3x3 gradient magnitudes divided by 4.0, matching `np.abs(cv2.Sobel(...)) / 4.0`.
fn sobel_abs_xy(gray: &[u8], w: usize, h: usize) -> (Vec<f32>, Vec<f32>) {
    let n = w * h;
    let mut gx = vec![0.0f32; n];
    let mut gy = vec![0.0f32; n];
    if w < 3 || h < 3 {
        return (gx, gy);
    }
    for y in 0..h {
        let ym = y.saturating_sub(1);
        let yp = (y + 1).min(h - 1);
        for x in 0..w {
            let xm = x.saturating_sub(1);
            let xp = (x + 1).min(w - 1);
            let tl = gray[ym * w + xm] as f32;
            let tc = gray[ym * w + x] as f32;
            let tr = gray[ym * w + xp] as f32;
            let ml = gray[y * w + xm] as f32;
            let mr = gray[y * w + xp] as f32;
            let bl = gray[yp * w + xm] as f32;
            let bc = gray[yp * w + x] as f32;
            let br = gray[yp * w + xp] as f32;
            let sx = (-tl + tr - 2.0 * ml + 2.0 * mr - bl + br).abs() * 0.25;
            let sy = (-tl - 2.0 * tc - tr + bl + 2.0 * bc + br).abs() * 0.25;
            gx[y * w + x] = sx;
            gy[y * w + x] = sy;
        }
    }
    (gx, gy)
}

/// Connected component bounding boxes `(x, y, w, h, area)` on binary mask (8-connected).
fn connected_components(mask: &[u8], w: usize, h: usize) -> Vec<(usize, usize, usize, usize, usize)> {
    let n = w * h;
    let mut visited = vec![0u8; n];
    let mut queue = VecDeque::new();
    let mut out = Vec::new();
    for y in 0..h {
        for x in 0..w {
            let start = y * w + x;
            if mask[start] == 0 || visited[start] != 0 {
                continue;
            }
            visited[start] = 1;
            queue.clear();
            queue.push_back((x, y));
            let (mut x1, mut y1, mut x2, mut y2) = (x, y, x, y);
            let mut area = 0usize;
            while let Some((cx, cy)) = queue.pop_front() {
                area += 1;
                if cx < x1 { x1 = cx; }
                if cy < y1 { y1 = cy; }
                if cx > x2 { x2 = cx; }
                if cy > y2 { y2 = cy; }
                let ny_lo = cy.saturating_sub(1);
                let ny_hi = (cy + 1).min(h - 1);
                let nx_lo = cx.saturating_sub(1);
                let nx_hi = (cx + 1).min(w - 1);
                for ny in ny_lo..=ny_hi {
                    let row = ny * w;
                    for nx in nx_lo..=nx_hi {
                        let ni = row + nx;
                        if mask[ni] != 0 && visited[ni] == 0 {
                            visited[ni] = 1;
                            queue.push_back((nx, ny));
                        }
                    }
                }
            }
            out.push((x1, y1, x2 - x1 + 1, y2 - y1 + 1, area));
        }
    }
    out
}

/// Extract enclosed 4-connected background-hole bounding boxes (mirroring OpenCV
/// `cv2.findContours(..., RETR_LIST)` inner contours on a binary edge mask).
/// Each hole bbox is expanded by 1px on each side to include its surrounding ring.
fn connected_hole_components(mask: &[u8], w: usize, h: usize) -> Vec<(usize, usize, usize, usize, usize)> {
    let n = w * h;
    if w < 3 || h < 3 {
        return Vec::new();
    }
    let mut visited = vec![0u8; n];
    let mut queue = VecDeque::new();
    let mut out = Vec::new();
    for y in 0..h {
        for x in 0..w {
            let start = y * w + x;
            if mask[start] != 0 || visited[start] != 0 {
                continue;
            }
            visited[start] = 1;
            queue.clear();
            queue.push_back((x, y));
            let (mut x1, mut y1, mut x2, mut y2) = (x, y, x, y);
            let mut touches_border = false;
            let mut area = 0usize;
            while let Some((cx, cy)) = queue.pop_front() {
                area += 1;
                if cx == 0 || cy == 0 || cx + 1 == w || cy + 1 == h {
                    touches_border = true;
                }
                if cx < x1 { x1 = cx; }
                if cy < y1 { y1 = cy; }
                if cx > x2 { x2 = cx; }
                if cy > y2 { y2 = cy; }
                if cx > 0 {
                    let ni = cy * w + (cx - 1);
                    if mask[ni] == 0 && visited[ni] == 0 {
                        visited[ni] = 1;
                        queue.push_back((cx - 1, cy));
                    }
                }
                if cx + 1 < w {
                    let ni = cy * w + (cx + 1);
                    if mask[ni] == 0 && visited[ni] == 0 {
                        visited[ni] = 1;
                        queue.push_back((cx + 1, cy));
                    }
                }
                if cy > 0 {
                    let ni = (cy - 1) * w + cx;
                    if mask[ni] == 0 && visited[ni] == 0 {
                        visited[ni] = 1;
                        queue.push_back((cx, cy - 1));
                    }
                }
                if cy + 1 < h {
                    let ni = (cy + 1) * w + cx;
                    if mask[ni] == 0 && visited[ni] == 0 {
                        visited[ni] = 1;
                        queue.push_back((cx, cy + 1));
                    }
                }
            }
            if !touches_border {
                let bx1 = x1.saturating_sub(1);
                let by1 = y1.saturating_sub(1);
                let bx2 = (x2 + 1).min(w - 1);
                let by2 = (y2 + 1).min(h - 1);
                out.push((bx1, by1, bx2 - bx1 + 1, by2 - by1 + 1, area));
            }
        }
    }
    out
}

/// Fast separable rectangular dilation (`is_max = true`) or erosion (`is_max = false`) on `u8` plane.
fn morph_1d_h(src: &[u8], w: usize, h: usize, kw: usize, is_max: bool) -> Vec<u8> {
    if kw <= 1 || w == 0 || h == 0 {
        return src.to_vec();
    }
    let rad_l = kw / 2;
    let rad_r = kw - 1 - rad_l;
    let mut dst = vec![0u8; w * h];
    for y in 0..h {
        let row = &src[y * w..(y + 1) * w];
        let out = &mut dst[y * w..(y + 1) * w];
        for x in 0..w {
            let lo = x.saturating_sub(rad_l);
            let hi = (x + rad_r).min(w - 1);
            let mut acc = row[lo];
            if is_max {
                for &v in &row[lo + 1..=hi] {
                    if v > acc { acc = v; }
                }
            } else {
                for &v in &row[lo + 1..=hi] {
                    if v < acc { acc = v; }
                }
            }
            out[x] = acc;
        }
    }
    dst
}

fn morph_1d_v(src: &[u8], w: usize, h: usize, kh: usize, is_max: bool) -> Vec<u8> {
    if kh <= 1 || w == 0 || h == 0 {
        return src.to_vec();
    }
    let rad_t = kh / 2;
    let rad_b = kh - 1 - rad_t;
    let mut dst = vec![0u8; w * h];
    for y in 0..h {
        let lo = y.saturating_sub(rad_t);
        let hi = (y + rad_b).min(h - 1);
        for x in 0..w {
            let mut acc = src[lo * w + x];
            if is_max {
                for ny in lo + 1..=hi {
                    let v = src[ny * w + x];
                    if v > acc { acc = v; }
                }
            } else {
                for ny in lo + 1..=hi {
                    let v = src[ny * w + x];
                    if v < acc { acc = v; }
                }
            }
            dst[y * w + x] = acc;
        }
    }
    dst
}

fn morph_rect(src: &[u8], w: usize, h: usize, kw: usize, kh: usize, is_max: bool) -> Vec<u8> {
    let tmp = morph_1d_h(src, w, h, kw, is_max);
    morph_1d_v(&tmp, w, h, kh, is_max)
}

fn morph_open(src: &[u8], w: usize, h: usize, kw: usize, kh: usize) -> Vec<u8> {
    let er = morph_rect(src, w, h, kw, kh, false);
    morph_rect(&er, w, h, kw, kh, true)
}

fn morph_close(src: &[u8], w: usize, h: usize, kw: usize, kh: usize) -> Vec<u8> {
    let dl = morph_rect(src, w, h, kw, kh, true);
    morph_rect(&dl, w, h, kw, kh, false)
}

fn morph_tophat_blackhat(src: &[u8], w: usize, h: usize, kw: usize, kh: usize) -> (Vec<u8>, Vec<u8>) {
    let opened = morph_open(src, w, h, kw, kh);
    let closed = morph_close(src, w, h, kw, kh);
    let n = src.len();
    let mut top = vec![0u8; n];
    let mut blk = vec![0u8; n];
    for i in 0..n {
        top[i] = src[i].saturating_sub(opened[i]);
        blk[i] = closed[i].saturating_sub(src[i]);
    }
    (top, blk)
}

/// Fast sliding-window median approximation for local background estimation (256-bin histogram per row).
fn local_median_bg(gray: &[u8], w: usize, h: usize, rad: usize) -> Vec<u8> {
    if w == 0 || h == 0 {
        return Vec::new();
    }
    // Use stride-2 subsampling inside the window to keep pure-Rust median fast on 2K+ screenshots.
    let step = 2usize;
    let mut out = vec![0u8; w * h];
    let mut buf = Vec::with_capacity(((2 * rad / step) + 2).pow(2));
    for y in (0..h).step_by(step) {
        let y_lo = y.saturating_sub(rad);
        let y_hi = (y + rad).min(h - 1);
        for x in (0..w).step_by(step) {
            let x_lo = x.saturating_sub(rad);
            let x_hi = (x + rad).min(w - 1);
            buf.clear();
            let mut ny = y_lo;
            while ny <= y_hi {
                let row = ny * w;
                let mut nx = x_lo;
                while nx <= x_hi {
                    buf.push(gray[row + nx]);
                    nx += 4;
                }
                ny += 4;
            }
            let med = median_u8(&buf).round() as u8;
            let ey = (y + step).min(h);
            let ex = (x + step).min(w);
            for yy in y..ey {
                for xx in x..ex {
                    out[yy * w + xx] = med;
                }
            }
        }
    }
    out
}

fn mask_fill_ratio(mask: &[u8], mw: usize, x: usize, y: usize, w: usize, h: usize) -> f64 {
    if w == 0 || h == 0 {
        return 0.0;
    }
    let mut hits = 0usize;
    for yy in y..y + h {
        let row = yy * mw;
        for xx in x..x + w {
            if mask[row + xx] != 0 {
                hits += 1;
            }
        }
    }
    hits as f64 / (w * h) as f64
}

fn ring_mean_gray(gray: &[u8], gw: usize, gh: usize, x: usize, y: usize, w: usize, h: usize, pad: usize) -> Option<f64> {
    let ox1 = x.saturating_sub(pad);
    let oy1 = y.saturating_sub(pad);
    let ox2 = (x + w + pad).min(gw);
    let oy2 = (y + h + pad).min(gh);
    let mut sum = 0u64;
    let mut cnt = 0u64;
    for yy in oy1..oy2 {
        let in_y = yy >= y && yy < y + h;
        let row = yy * gw;
        for xx in ox1..ox2 {
            if in_y && xx >= x && xx < x + w {
                continue;
            }
            sum += gray[row + xx] as u64;
            cnt += 1;
        }
    }
    if cnt == 0 { None } else { Some(sum as f64 / cnt as f64) }
}

// ===========================================================================
// 1. L1 Circuit: `l1.layout_segment`
//    Chips: l0.pixel_stats -> l0.geom_nms -> l0.ocr_spatial
// ===========================================================================

#[derive(Clone, Debug, PartialEq)]
pub struct RegionInfo {
    pub region_id: String,
    pub region_type: &'static str,
    pub bbox: BBox,
    pub parent_region: Option<String>,
}

impl RegionInfo {
    pub fn to_json(&self) -> String {
        let mut s = format!(
            "{{\"regionId\":{},\"type\":{},\"bbox\":{}",
            escape_json_str(&self.region_id),
            escape_json_str(self.region_type),
            fmt_bbox_json(self.bbox),
        );
        if let Some(ref p) = self.parent_region {
            s.push_str(&format!(",\"parentRegion\":{}", escape_json_str(p)));
        }
        s.push('}');
        s
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct WindowInfo {
    pub window_id: String,
    pub z_index: usize,
    pub win_frame: BBox,
    pub active: bool,
    pub is_modal: bool,
    pub occluded_by: Vec<String>,
    pub visible_area_ratio: f64,
    pub title_hint: String,
    pub detection_method: &'static str,
    pub regions: Vec<RegionInfo>,
}

impl WindowInfo {
    pub fn to_json(&self) -> String {
        let regs: Vec<String> = self.regions.iter().map(RegionInfo::to_json).collect();
        format!(
            "{{\"windowId\":{},\"zIndex\":{},\"winFrame\":{},\"active\":{},\"isModal\":{},\"occludedBy\":{},\"visibleAreaRatio\":{},\"titleHint\":{},\"detectionMethod\":{},\"regions\":[{}]}}",
            escape_json_str(&self.window_id),
            self.z_index,
            fmt_bbox_json(self.win_frame),
            self.active,
            self.is_modal,
            fmt_str_slice_json(&self.occluded_by),
            fmt_f64_round(self.visible_area_ratio, 3),
            escape_json_str(&self.title_hint),
            escape_json_str(self.detection_method),
            regs.join(","),
        )
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct LayoutOutput {
    pub windows: Vec<WindowInfo>,
}

impl LayoutOutput {
    pub fn to_json(&self) -> String {
        let wins: Vec<String> = self.windows.iter().map(WindowInfo::to_json).collect();
        format!("{{\"windows\":[{}]}}", wins.join(","))
    }
}

pub struct LayoutCtx<'a> {
    pub img: RgbImage<'a>,
    pub ocr_items: &'a [OcrItem<'a>],
    pub policy: &'a LayoutPolicy,
}

#[derive(Clone, Debug)]
pub struct RawWinCand {
    win_frame: BBox,
    active: bool,
    is_modal: bool,
    anchor: Point,
    detection_method: &'static str,
}

pub enum LayoutStage {
    Frame,
    Anchors {
        triplets: Vec<TrafficLightTriplet>,
    },
    Windows {
        windows: Vec<RawWinCand>,
    },
}

/// Helper matching `gui_layout.py:assign_region_for_bbox`.
pub fn assign_region_for_bbox(bbox: BBox, regions: &[RegionInfo]) -> &'static str {
    if regions.is_empty() {
        return "main_content";
    }
    let (cx, cy) = bbox.center_f64();
    let prio = |t: &str| -> i32 {
        match t {
            "modal_sheet" => 5,
            "tab_bar" => 4,
            "toolbar" => 3,
            "sidebar" => 2,
            "main_content" => 1,
            "scroll_area" => 0,
            _ => 0,
        }
    };
    let mut best: Option<(&'static str, i32)> = None;
    for r in regions {
        let rb = r.bbox;
        if cx >= rb.x as f64 && cx <= rb.x2() as f64 && cy >= rb.y as f64 && cy <= rb.y2() as f64 {
            let p = prio(r.region_type);
            if best.map_or(true, |(_, bp)| p > bp) {
                best = Some((r.region_type, p));
            }
        }
    }
    best.map_or("main_content", |(t, _)| t)
}

/// Helper for callers wishing to pre-enumerate candidate window frames before running downstream stages.
pub fn enumerate_layout_cands(
    img: RgbImage<'_>,
    ocr_items: &[OcrItem<'_>],
    policy: &LayoutPolicy,
) -> Result<Vec<BBox>, String> {
    let ctx = LayoutCtx { img, ocr_items, policy };
    let out = layout_segment_chain().run(&ctx, LayoutStage::Frame)?;
    Ok(out.windows.into_iter().map(|w| w.win_frame).collect())
}

fn score_vertical_edge(
    grad_x: &[f32],
    gray: &[u8],
    w: usize,
    h: usize,
    x: i32,
    y1: i32,
    y2: i32,
    out_dir: i32,
) -> f64 {
    if x < 2 || x >= (w as i32 - 2) || y2 - y1 < 30 {
        return 0.0;
    }
    let y1u = y1.max(0) as usize;
    let y2u = (y2.max(0) as usize).min(h);
    if y2u <= y1u {
        return 0.0;
    }
    let x_lo = (x - 1).max(0) as usize;
    let x_hi = (x + 2).min(w as i32) as usize;
    let len = y2u - y1u;
    let mut sum_g = 0.0f64;
    let mut strong = 0usize;
    let mut hair = 0usize;
    let mut best_run = 0usize;
    let mut cur = 0usize;
    let in_x = (x - out_dir * 4).clamp(0, w as i32 - 1) as usize;
    let out_x = (x + out_dir * 3).clamp(0, w as i32 - 1) as usize;
    let mut in_band = Vec::with_capacity(len);
    let mut out_band = Vec::with_capacity(len);

    for yy in y1u..y2u {
        let row = yy * w;
        let mut mx = 0.0f32;
        for xx in x_lo..x_hi {
            let v = grad_x[row + xx];
            if v > mx { mx = v; }
        }
        sum_g += mx as f64;
        if mx >= 8.0 { strong += 1; }
        if mx >= 2.0 { hair += 1; }
        if mx >= 1.8 {
            cur += 1;
            if cur > best_run { best_run = cur; }
        } else {
            cur = 0;
        }
        in_band.push(gray[row + in_x]);
        out_band.push(gray[row + out_x]);
    }
    let denom = len.max(1) as f64;
    let mean_g = sum_g / denom;
    let cov_strong = strong as f64 / denom;
    let cov_hair = hair as f64 / denom;
    let tone_diff = median_u8(&in_band) - median_u8(&out_band);
    let run_frac = best_run as f64 / denom;
    mean_g * 0.35 + (cov_strong * 2.2 + cov_hair * 0.9) * 3.0 + (tone_diff * 0.08).clamp(0.0, 6.0) + run_frac * 5.0
}

fn score_horizontal_edge(
    grad_y: &[f32],
    gray: &[u8],
    w: usize,
    h: usize,
    y: i32,
    x1: i32,
    x2: i32,
    out_dir: i32,
) -> f64 {
    if y < 2 || y >= (h as i32 - 2) || x2 - x1 < 30 {
        return 0.0;
    }
    let x1u = x1.max(0) as usize;
    let x2u = (x2.max(0) as usize).min(w);
    if x2u <= x1u {
        return 0.0;
    }
    let y_lo = (y - 1).max(0) as usize;
    let y_hi = (y + 2).min(h as i32) as usize;
    let len = x2u - x1u;
    let mut sum_g = 0.0f64;
    let mut strong = 0usize;
    let mut hair = 0usize;
    let mut best_run = 0usize;
    let mut cur = 0usize;
    let in_y = (y - out_dir * 4).clamp(0, h as i32 - 1) as usize;
    let out_y = (y + out_dir * 3).clamp(0, h as i32 - 1) as usize;
    let mut in_band = Vec::with_capacity(len);
    let mut out_band = Vec::with_capacity(len);

    for xx in x1u..x2u {
        let mut mx = 0.0f32;
        for yy in y_lo..y_hi {
            let v = grad_y[yy * w + xx];
            if v > mx { mx = v; }
        }
        sum_g += mx as f64;
        if mx >= 8.0 { strong += 1; }
        if mx >= 2.0 { hair += 1; }
        if mx >= 1.8 {
            cur += 1;
            if cur > best_run { best_run = cur; }
        } else {
            cur = 0;
        }
        in_band.push(gray[in_y * w + xx]);
        out_band.push(gray[out_y * w + xx]);
    }
    let denom = len.max(1) as f64;
    let mean_g = sum_g / denom;
    let cov_strong = strong as f64 / denom;
    let cov_hair = hair as f64 / denom;
    let tone_diff = median_u8(&in_band) - median_u8(&out_band);
    let run_frac = best_run as f64 / denom;
    mean_g * 0.35 + (cov_strong * 2.2 + cov_hair * 0.9) * 3.0 + (tone_diff * 0.08).clamp(0.0, 6.0) + run_frac * 5.0
}

fn pick_outer_edge_1d(scores: &[(i32, f64)], min_score: f64) -> Option<i32> {
    let &(best_pos, best_val) = scores.iter().max_by(|a, b| a.1.total_cmp(&b.1))?;
    if best_val < min_score { None } else { Some(best_pos) }
}

fn trace_top_corner_right(grad_y: &[f32], w: usize, h: usize, wy1: i32, wx1: i32, min_w: i32) -> Option<i32> {
    let y_lo = (wy1 - 2).max(0) as usize;
    let y_hi = (wy1 + 3).min(h as i32) as usize;
    let mut sig = vec![0.0f32; w];
    for x in 0..w {
        let mut mx = 0.0f32;
        for y in y_lo..y_hi {
            let v = grad_y[y * w + x];
            if v > mx { mx = v; }
        }
        sig[x] = mx;
    }
    let start = (wx1 + 28).clamp(0, w.saturating_sub(10) as i32) as usize;
    let base_end = (start + 140).min(w);
    if base_end <= start + 20 {
        return None;
    }
    let base_hits = sig[start..base_end].iter().filter(|&&v| v >= 1.5).count();
    if (base_hits as f64 / (base_end - start) as f64) < 0.55 {
        return None;
    }
    let mut gap = 0usize;
    let mut last_on = start;
    let mut end_x = base_end.min(w.saturating_sub(2));
    let mut broke = false;
    for x in start..w.saturating_sub(2) {
        if sig[x] >= 1.5 {
            last_on = x;
            gap = 0;
        } else {
            gap += 1;
            if gap > 18 && x as i32 >= wx1 + min_w {
                end_x = last_on;
                broke = true;
                break;
            }
        }
    }
    if !broke {
        end_x = last_on;
    }
    if end_x as i32 >= wx1 + min_w - 16 {
        Some((end_x as i32 + 8).min(w as i32 - 2))
    } else {
        None
    }
}

fn trace_left_corner_bottom(grad_x: &[f32], w: usize, h: usize, wx1: i32, wy1: i32, min_h: i32) -> Option<i32> {
    let dock_lim = h.saturating_sub(36);
    if dock_lim <= 20 {
        return None;
    }
    let x_lo = (wx1 - 2).max(0) as usize;
    let x_hi = (wx1 + 3).min(w as i32) as usize;
    let mut sig = vec![0.0f32; h];
    for y in 0..h {
        let mut mx = 0.0f32;
        for x in x_lo..x_hi {
            let v = grad_x[y * w + x];
            if v > mx { mx = v; }
        }
        sig[y] = mx;
    }
    let start = (wy1 + 28).clamp(0, dock_lim.saturating_sub(20) as i32) as usize;
    let base_end = (start + 110).min(dock_lim);
    if base_end <= start + 20 {
        return None;
    }
    let base_hits = sig[start..base_end].iter().filter(|&&v| v >= 1.5).count();
    if (base_hits as f64 / (base_end - start) as f64) < 0.55 {
        return None;
    }
    let mut gap = 0usize;
    let mut last_on = start;
    for y in start..dock_lim {
        if sig[y] >= 1.5 {
            last_on = y;
            gap = 0;
        } else {
            gap += 1;
            if gap > 16 && y as i32 >= wy1 + min_h {
                break;
            }
        }
    }
    if last_on as i32 >= wy1 + min_h - 14 {
        Some((last_on as i32 + 8).min(dock_lim as i32))
    } else {
        None
    }
}

fn col_median_u8(plane: &[u8], w: usize, y1: usize, y2: usize, x: usize) -> f64 {
    let mut buf = Vec::with_capacity(y2.saturating_sub(y1));
    for y in y1..y2 {
        buf.push(plane[y * w + x]);
    }
    median_u8(&buf)
}

fn row_median_u8(plane: &[u8], w: usize, y: usize, x1: usize, x2: usize) -> f64 {
    if x2 <= x1 {
        return 0.0;
    }
    median_u8(&plane[y * w + x1..y * w + x2])
}

fn trace_window_bounds(
    triplet: &TrafficLightTriplet,
    planes: &GrayHsvPlanes,
    grad_x: &[f32],
    grad_y: &[f32],
    policy: &LayoutPolicy,
) -> BBox {
    let w = planes.w as i32;
    let h = planes.h as i32;
    let ax = triplet.anchor.x;
    let ay = triplet.anchor.y;
    let spacing = triplet.spacing.max(12) as f64;
    let mb_h = policy.menu_bar_height as i32;
    let dock_exc = policy.dock_exclusion_bottom as i32;
    let min_w = policy.win_min_width as i32;
    let min_h = policy.win_min_height as i32;

    // 1. Left edge
    let lo_l = (ax - policy.win_left_offset_max as i32).max(1);
    let hi_l = (ax - policy.win_left_offset_min as i32).max(lo_l + 2);
    let py1 = (ay + 16).min(h - 50).max(0);
    let py2 = (ay + 240).min(h - dock_exc).max(py1);
    let left_scores: Vec<(i32, f64)> = (lo_l..=hi_l)
        .map(|x| (x, score_vertical_edge(grad_x, &planes.gray, planes.w, planes.h, x, py1, py2, -1)))
        .collect();
    let wx1 = pick_outer_edge_1d(&left_scores, 1.8)
        .unwrap_or_else(|| (ax - (spacing * 1.15).round() as i32).max(0));

    // 2. Top edge
    let lo_t = (ay - policy.win_top_offset_max as i32).max(mb_h);
    let hi_t = (ay - policy.win_top_offset_min as i32).max(lo_t + 2);
    let px1 = (wx1 + 12).max(ax - 4).clamp(0, w - 1);
    let px2 = (wx1 + 280).min(w - 8).max(px1);
    let top_scores: Vec<(i32, f64)> = (lo_t..=hi_t)
        .map(|y| {
            let s = score_horizontal_edge(grad_y, &planes.gray, planes.w, planes.h, y, px1, px2, -1)
                - (hi_t - y).max(0) as f64 * 0.08;
            (y, s)
        })
        .collect();
    let wy1 = pick_outer_edge_1d(&top_scores, 1.4)
        .unwrap_or_else(|| (ay - (spacing * 1.1).round() as i32).max(mb_h));

    // 3. Right edge
    let top_corner_x = trace_top_corner_right(grad_y, planes.w, planes.h, wy1, wx1, min_w);
    let top_y1 = (wy1 + 16).clamp(0, h - 1);
    let top_y2 = (wy1 + 220).min(h - dock_exc).max(top_y1);
    let full_y2 = (wy1 + 480).min(h - dock_exc).max((wy1 + 20).min(h));
    let search_x_lo = top_corner_x.map_or(wx1 + min_w, |tc| (tc - 48).max(wx1 + min_w));
    let search_x_hi = top_corner_x.map_or(w - 2, |tc| (tc + 48).min(w - 2));

    let find_best_right_in = |x_lo: i32, x_hi: i32| -> Option<i32> {
        let mut best_x = None;
        let mut best_s = -1e9_f64;
        let start = x_lo.min(w - 2).max(0);
        let end = x_hi.min(w - 1).max(start);
        let t_len = (top_y2 - top_y1).max(1) as f64;
        for x in start..end {
            let xu = x as usize;
            let mut h15 = 0usize;
            let mut h60 = 0usize;
            for yy in top_y1 as usize..top_y2 as usize {
                let g = grad_x[yy * planes.w + xu];
                if g >= 1.5 { h15 += 1; }
                if g >= 6.0 { h60 += 1; }
            }
            if (h15 as f64 / t_len) < 0.25 && (h60 as f64 / t_len) < 0.12 {
                continue;
            }
            let sc_u = score_vertical_edge(grad_x, &planes.gray, planes.w, planes.h, x, top_y1, top_y2, 1);
            let sc_f = score_vertical_edge(grad_x, &planes.gray, planes.w, planes.h, x, (wy1 + 20).min(h), full_y2, 1);
            let in_med = col_median_u8(&planes.gray, planes.w, top_y1 as usize, top_y2 as usize, (x - 5).max(0) as usize);
            let out_med = col_median_u8(&planes.gray, planes.w, top_y1 as usize, top_y2 as usize, (x + 5).min(w - 1) as usize);
            let out_sat = col_median_u8(&planes.hsv_s, planes.w, top_y1 as usize, top_y2 as usize, (x + 5).min(w - 1) as usize);
            let px_l = (x - 18).max(0) as usize;
            let px_r = (x + 14).min(w - 1) as usize;
            let same_white = col_median_u8(&planes.gray, planes.w, top_y1 as usize, top_y2 as usize, px_l) >= 235.0
                && col_median_u8(&planes.gray, planes.w, top_y1 as usize, top_y2 as usize, px_r) >= 235.0
                && col_median_u8(&planes.hsv_s, planes.w, top_y1 as usize, top_y2 as usize, px_r) < 14.0;
            let mut bonus = 0.0;
            if (in_med >= 210.0 && out_med <= 198.0) || out_sat >= 20.0 || (in_med - out_med).abs() >= 22.0 {
                bonus += 9.0;
            } else if in_med - col_median_u8(&planes.gray, planes.w, top_y1 as usize, top_y2 as usize, (x + 1).min(w - 1) as usize) >= 2.5 {
                bonus += 5.0;
            }
            if same_white {
                bonus -= 10.0;
            }
            if let Some(tc) = top_corner_x {
                bonus -= (x - tc).abs() as f64 * 0.12;
            }
            let sc = sc_u * 0.45 + sc_f * 0.55 + bonus;
            if sc > best_s {
                best_s = sc;
                best_x = Some(x);
            }
        }
        best_x
    };

    let cand_x = find_best_right_in(search_x_lo, search_x_hi);
    let wx2 = if let Some(cx) = cand_x {
        if top_corner_x.map_or(true, |tc| (cx - tc).abs() <= 45) {
            cx + 1
        } else {
            top_corner_x.unwrap() + 1
        }
    } else if let Some(tc) = top_corner_x {
        tc + 1
    } else if let Some(fb) = find_best_right_in(wx1 + min_w, w - 2) {
        fb + 1
    } else {
        w - 8
    };

    // 4. Bottom edge
    let left_corner_y = trace_left_corner_bottom(grad_x, planes.w, planes.h, wx1, wy1, min_h);
    let bx1 = (wx1 + 20).clamp(0, w - 1);
    let bx2 = (wx2 - 20).max(bx1 + 60).min(w - 10).max(bx1);
    let lx2 = (wx1 + (wx2 - wx1 - 20).clamp(80, 300)).min(bx2);
    let y_lo_b = left_corner_y.map_or(wy1 + min_h, |lc| (lc - 45).max(wy1 + min_h));
    let y_hi_b = left_corner_y.map_or(h - 10, |lc| (lc + 45).min(h - 10));
    let mut best_y = None;
    let mut best_ys = -1e9_f64;
    let y_start = y_lo_b.min(h - 12).max(0);
    let y_end = y_hi_b.min(h - 10).max(y_start);
    let f_len = (bx2 - bx1).max(1) as f64;
    let l_len = (lx2 - bx1).max(1) as f64;
    for y in y_start..y_end {
        let row = y as usize * planes.w;
        let f_hits = grad_y[row + bx1 as usize..row + bx2 as usize].iter().filter(|&&v| v >= 1.5).count();
        let l_hits = grad_y[row + bx1 as usize..row + lx2 as usize].iter().filter(|&&v| v >= 1.5).count();
        if (f_hits as f64 / f_len).max(l_hits as f64 / l_len) < 0.25 {
            continue;
        }
        let sc_f = score_horizontal_edge(grad_y, &planes.gray, planes.w, planes.h, y, bx1, bx2, 1);
        let sc_l = score_horizontal_edge(grad_y, &planes.gray, planes.w, planes.h, y, bx1, lx2, 1);
        let mut sc = sc_f.max(sc_l * 0.94);
        let in_m = row_median_u8(&planes.gray, planes.w, (y - 5).max(0) as usize, bx1 as usize, bx2 as usize);
        let out_m = row_median_u8(&planes.gray, planes.w, (y + 5).min(h - 1) as usize, bx1 as usize, bx2 as usize);
        let out_sat = row_median_u8(&planes.hsv_s, planes.w, (y + 5).min(h - 1) as usize, bx1 as usize, bx2 as usize);
        if in_m >= 240.0 && out_m >= 240.0 && out_sat < 12.0 {
            sc -= 12.0;
        } else if (in_m >= 210.0 && out_m <= 200.0) || out_sat >= 24.0 || (in_m - out_m).abs() >= 20.0 {
            sc += 8.0;
        }
        if y > h - dock_exc + 12 {
            sc -= 8.0;
        }
        if let Some(lc) = left_corner_y {
            sc -= (y - lc).abs() as f64 * 0.14;
        }
        if sc > best_ys {
            best_ys = sc;
            best_y = Some(y);
        }
    }
    let wy2 = if let Some(by) = best_y {
        by + 1
    } else if let Some(lc) = left_corner_y {
        lc + 1
    } else {
        (wy1 + 560).min(h - dock_exc)
    };

    let fx1 = wx1.clamp(0, (w - 40).max(0));
    let fy1 = wy1.clamp(mb_h.min(h - 1), (h - 40).max(0));
    let fw = (wx2 - fx1).clamp(min_w.min(w - fx1).max(1), (w - fx1).max(1));
    let fh = (wy2 - fy1).clamp(min_h.min(h - fy1).max(1), (h - fy1).max(1));
    BBox::new(fx1, fy1, fw, fh)
}

fn detect_modal_sheets(
    planes: &GrayHsvPlanes,
    grad_x: &[f32],
    grad_y: &[f32],
    parent_windows: &[RawWinCand],
    policy: &LayoutPolicy,
) -> Vec<RawWinCand> {
    let w = planes.w;
    let h = planes.h;
    let wi = w as i32;
    let hi = h as i32;
    let min_w = policy.modal_min_width as usize;
    let max_w = policy.modal_max_width as usize;
    let min_h = policy.modal_min_height as usize;
    let max_h = policy.modal_max_height as usize;
    let c_min = policy.modal_min_center_x_ratio;
    let c_max = policy.modal_max_center_x_ratio;
    let mut found: Vec<RawWinCand> = Vec::new();

    // Candidate 1: bright elevated white sheet inside a dimmed parent window
    let n = w * h;
    let mut bright = vec![0u8; n];
    for i in 0..n {
        if planes.gray[i] >= 244 && planes.hsv_s[i] <= 14 {
            bright[i] = 255;
        }
    }
    let closed = morph_close(&bright, w, h, 11, 11);
    for (x, y, bw, bh, _) in connected_components(&closed, w, h) {
        if bw < min_w || bw > max_w || bh < min_h || bh > max_h {
            continue;
        }
        let cx_r = (x as f64 + bw as f64 * 0.5) / w.max(1) as f64;
        if cx_r < c_min || cx_r > c_max {
            continue;
        }
        if mask_fill_ratio(&closed, w, x, y, bw, bh) < policy.modal_min_white_ratio {
            continue;
        }
        let area_m = (bw * bh) as f64;
        let parent = parent_windows.iter().find(|pw| {
            let pf = pw.win_frame;
            pf.x + 15 <= x as i32
                && pf.y + 10 <= y as i32
                && (x + bw) as i32 <= pf.x2() - 15
                && (y + bh) as i32 <= pf.y2() - 10
                && area_m < 0.72 * pf.area() as f64
        });
        let Some(parent) = parent else { continue };
        let ox1 = x.saturating_sub(12);
        let oy1 = y.saturating_sub(12);
        let ox2 = (x + bw + 12).min(w);
        let oy2 = (y + bh + 12).min(h);
        let mut ring = Vec::new();
        for yy in oy1..y.saturating_sub(2).max(oy1) {
            ring.extend_from_slice(&planes.gray[yy * w + x..yy * w + x + bw]);
        }
        for yy in (y + bh + 2).min(h.saturating_sub(1))..oy2 {
            ring.extend_from_slice(&planes.gray[yy * w + x..yy * w + x + bw]);
        }
        for yy in y..y + bh {
            ring.extend_from_slice(&planes.gray[yy * w + ox1..yy * w + x.saturating_sub(2).max(ox1)]);
            ring.extend_from_slice(&planes.gray[yy * w + (x + bw + 2).min(w.saturating_sub(1))..yy * w + ox2]);
        }
        let mut inner = Vec::with_capacity(bw * bh);
        for yy in y..y + bh {
            inner.extend_from_slice(&planes.gray[yy * w + x..yy * w + x + bw]);
        }
        if ring.is_empty() || median_u8(&inner) - median_u8(&ring) < 16.0 {
            continue;
        }
        // Walk upward along left & right vertical edges to recover top gray half
        let py_top = (parent.win_frame.y + 12).max(0) as usize;
        let mut y_top = y;
        let mut miss = 0usize;
        let limit_top = y.saturating_sub(340).max(py_top);
        let mut yy = y;
        while yy > limit_top {
            yy -= 1;
            let row = yy * w;
            let mut l_mx = 0.0f32;
            for xx in x.saturating_sub(3)..(x + 4).min(w) {
                if grad_x[row + xx] > l_mx { l_mx = grad_x[row + xx]; }
            }
            let mut r_mx = 0.0f32;
            for xx in (x + bw).saturating_sub(4)..(x + bw + 3).min(w) {
                if grad_x[row + xx] > r_mx { r_mx = grad_x[row + xx]; }
            }
            if l_mx >= 2.0 && r_mx >= 2.0 {
                y_top = yy;
                miss = 0;
            } else if l_mx >= 2.0 || r_mx >= 2.0 {
                y_top = yy;
                miss += 1;
            } else {
                miss += 1;
                if miss > 12 { break; }
            }
        }
        let t_lo = y_top.saturating_sub(16).max(py_top) as i32;
        let t_hi = (y_top + 8).min(y) as i32;
        let t_cand: Vec<(i32, f64)> = (t_lo..t_hi)
            .map(|ty| (ty, score_horizontal_edge(grad_y, &planes.gray, w, h, ty, x as i32 + 16, (x + bw) as i32 - 16, -1)))
            .collect();
        if let Some(th) = pick_outer_edge_1d(&t_cand, 1.4) {
            if (th as usize) < y {
                y_top = th as usize;
            }
        }
        let wf = BBox::new(x as i32, y_top as i32, bw as i32, (y + bh - y_top) as i32);
        found.push(RawWinCand {
            win_frame: wf,
            active: true,
            is_modal: true,
            anchor: Point::new(wf.x, wf.y),
            detection_method: "bright_modal_sheet",
        });
    }

    // Candidate 2: Centered Tahoe translucent NSAlert containing a prominent wide blue default button pill
    let mut blue = vec![0u8; n];
    for i in 0..n {
        if (95..=125).contains(&planes.hsv_h[i]) && planes.hsv_s[i] >= 130 && planes.hsv_v[i] >= 140 {
            blue[i] = 255;
        }
    }
    for (bx, by, bw, bh, _) in connected_components(&blue, w, h) {
        if !(130..=320).contains(&bw) || !(22..=44).contains(&bh) {
            continue;
        }
        let bcx = bx as f64 + bw as f64 * 0.5;
        if bcx < c_min * w as f64 || bcx > c_max * w as f64 {
            continue;
        }
        let in_left_sidebar = parent_windows.iter().any(|pw| {
            let pf = pw.win_frame;
            bcx >= pf.x as f64
                && bcx <= pf.x as f64 + pf.w as f64 * 0.35
                && by as i32 >= pf.y
                && by as i32 <= pf.y2()
        });
        if in_left_sidebar {
            continue;
        }
        if mask_fill_ratio(&blue, w, bx, by, bw, bh) < 0.65 {
            continue;
        }
        if found.iter().any(|m| {
            let mf = m.win_frame;
            bcx >= mf.x as f64 && bcx <= mf.x2() as f64 && by as i32 >= mf.y && by as i32 <= mf.y2()
        }) {
            continue;
        }
        let parent_top_guard = parent_windows
            .iter()
            .filter(|pw| {
                let pf = pw.win_frame;
                bcx >= pf.x as f64 && bcx <= pf.x2() as f64 && by as i32 >= pf.y && by as i32 <= pf.y2()
            })
            .map(|pw| pw.win_frame.y + 44)
            .max()
            .unwrap_or(36);
        let bxi = bx as i32;
        let byi = by as i32;
        let bwi = bw as i32;
        let bhi = bh as i32;
        let vy1 = (byi - 120).max(parent_top_guard);
        let vy2 = (byi + 120).min(hi - 60);
        let l_sc: Vec<(i32, f64)> = ((bxi - 36).max(4)..(bxi - 6).max(6))
            .map(|x| (x, score_vertical_edge(grad_x, &planes.gray, w, h, x, vy1, vy2, -1)))
            .collect();
        let r_sc: Vec<(i32, f64)> = ((bxi + bwi + 6).min(wi - 6)..(bxi + bwi + 36).min(wi - 4))
            .map(|x| (x, score_vertical_edge(grad_x, &planes.gray, w, h, x, vy1, vy2, 1)))
            .collect();
        let mut ax1 = pick_outer_edge_1d(&l_sc, 1.4).unwrap_or((bxi - 22).max(0));
        let mut ax2 = pick_outer_edge_1d(&r_sc, 1.4).map_or((bxi + bwi + 22).min(wi - 1), |v| v + 1);
        let half_w = ((bcx - ax1 as f64) as i32)
            .max((ax2 as f64 - bcx) as i32)
            .min(145)
            .max(bwi / 2 + 16);
        ax1 = (bcx as i32 - half_w).max(0);
        ax2 = (bcx as i32 + half_w).min(wi);

        let t_lo = (byi - 180).max(parent_top_guard);
        let t_hi = (byi - 70).max(t_lo + 4);
        let t_sc: Vec<(i32, f64)> = (t_lo..t_hi)
            .map(|y| (y, score_horizontal_edge(grad_y, &planes.gray, w, h, y, ax1 + 14, ax2 - 14, -1)))
            .collect();
        let ay1 = pick_outer_edge_1d(&t_sc, 1.2).unwrap_or((byi - 155).max(parent_top_guard));

        let mut bot_anchor = byi + bhi;
        let mut probe_y = byi + bhi + 4;
        let probe_lim = (byi + bhi + 120).min(hi - 60);
        while probe_y < probe_lim {
            let py_end = (probe_y + 12).min(hi);
            let px1 = (bxi + 6).clamp(0, wi) as usize;
            let px2 = (bxi + bwi - 6).clamp(px1 as i32, wi) as usize;
            let mut patch = Vec::new();
            for yy in probe_y as usize..py_end as usize {
                patch.extend_from_slice(&planes.gray[yy * w + px1..yy * w + px2]);
            }
            if patch.is_empty() {
                break;
            }
            let mp = median_u8(&patch);
            if (205.0..=238.0).contains(&mp) {
                bot_anchor = probe_y + 22;
            }
            probe_y += 6;
        }
        let b_lo = (byi + bhi + 20).max(bot_anchor - 4).min(hi - 62);
        let b_hi = (bot_anchor + 48).min(hi - 45).max(b_lo + 4);
        let b_sc: Vec<(i32, f64)> = (b_lo..b_hi)
            .map(|y| (y, score_horizontal_edge(grad_y, &planes.gray, w, h, y, ax1 + 14, ax2 - 14, 1)))
            .collect();
        let ay2 = pick_outer_edge_1d(&b_sc, 1.2)
            .map_or((bot_anchor + 16).min(hi - 58), |v| v + 1);
        if ay2 <= ay1 || ax2 <= ax1 {
            continue;
        }
        let mut card_g = Vec::with_capacity(((ay2 - ay1) * (ax2 - ax1)) as usize);
        for yy in ay1 as usize..ay2 as usize {
            card_g.extend_from_slice(&planes.gray[yy * w + ax1 as usize..yy * w + ax2 as usize]);
        }
        if card_g.is_empty() || median_u8(&card_g) < 215.0 {
            continue;
        }
        let wf = BBox::new(ax1, ay1, ax2 - ax1, ay2 - ay1);
        found.push(RawWinCand {
            win_frame: wf,
            active: true,
            is_modal: true,
            anchor: Point::new(wf.x, wf.y),
            detection_method: "accent_alert_modal",
        });
    }
    found
}

fn infer_title_hint(win_frame: BBox, active: bool, is_modal: bool, ocr_items: &[OcrItem<'_>]) -> String {
    if ocr_items.is_empty() {
        return String::new();
    }
    if active && !is_modal {
        let mut mb_hits: Vec<&OcrItem<'_>> = ocr_items
            .iter()
            .filter(|it| it.bbox.x >= 22 && it.bbox.x <= 160 && it.cy <= 26.0)
            .collect();
        if !mb_hits.is_empty() {
            mb_hits.sort_by(|a, b| a.bbox.x.cmp(&b.bbox.x));
            return mb_hits[0].text.trim().to_string();
        }
    }
    let top_max = win_frame.y as f64 + if is_modal { 140.0 } else { 62.0 };
    let mut hits: Vec<&OcrItem<'_>> = ocr_items
        .iter()
        .filter(|it| {
            it.cx >= (win_frame.x + 12) as f64
                && it.cx <= (win_frame.x2() - 12) as f64
                && it.cy >= (win_frame.y + 6) as f64
                && it.cy <= top_max
        })
        .collect();
    if hits.is_empty() {
        return String::new();
    }
    hits.sort_by(|a, b| a.bbox.y.cmp(&b.bbox.y).then_with(|| a.bbox.x.cmp(&b.bbox.x)));
    hits[0].text.trim().chars().take(32).collect()
}

fn segment_regions_for_window(
    img: RgbImage<'_>,
    win_frame: BBox,
    ocr_items: &[OcrItem<'_>],
    is_modal: bool,
    policy: &LayoutPolicy,
) -> Vec<RegionInfo> {
    let Some((x1, y1, x2, y2)) = clamp_bbox_usize(img, win_frame) else {
        return Vec::new();
    };
    let cw = x2 - x1;
    let ch = y2 - y1;
    let mut regions = Vec::new();
    if is_modal || (cw <= 420 && ch <= 460) {
        regions.push(RegionInfo {
            region_id: "reg_modal_0".to_string(),
            region_type: "modal_sheet",
            bbox: BBox::new(x1 as i32, y1 as i32, cw as i32, ch as i32),
            parent_region: None,
        });
        return regions;
    }

    let planes = GrayHsvPlanes::from_roi(img, x1, y1, x2, y2);
    // Horizontal & vertical 1-step abs diffs matching np.abs(np.diff(gray))
    let mut diff_x = vec![0.0f32; cw * ch];
    for y in 0..ch {
        let row = y * cw;
        for x in 0..cw.saturating_sub(1) {
            diff_x[row + x] = (planes.gray[row + x + 1] as f32 - planes.gray[row + x] as f32).abs();
        }
    }
    let mut diff_y = vec![0.0f32; cw * ch];
    for y in 0..ch.saturating_sub(1) {
        let row = y * cw;
        let next = (y + 1) * cw;
        for x in 0..cw {
            diff_y[row + x] = (planes.gray[next + x] as f32 - planes.gray[row + x] as f32).abs();
        }
    }

    let sx_lo = (cw as f64 * policy.sidebar_scan_min_ratio) as usize;
    let sx_hi = ((cw as f64 * policy.sidebar_scan_max_ratio) as usize).max(sx_lo + 1).min(cw.saturating_sub(1));
    let sy1 = (ch as f64 * 0.12) as usize;
    let sy2 = (ch as f64 * 0.90) as usize;
    let py1 = (ch as f64 * 0.18) as usize;
    let py2 = (ch as f64 * 0.85) as usize;
    let mut sidebar_x: Option<usize> = None;
    let mut best_sb_score = -1.0_f64;

    for sx in sx_lo..sx_hi {
        if sy2 <= sy1 || py2 <= py1 {
            break;
        }
        let mut sum_g = 0.0f64;
        let mut cov_cnt = 0usize;
        for y in sy1..sy2 {
            let v = diff_x[y * cw + sx];
            sum_g += v as f64;
            if v >= 1.2 { cov_cnt += 1; }
        }
        let len_s = (sy2 - sy1) as f64;
        let mean_g = sum_g / len_s;
        let cov_g = cov_cnt as f64 / len_s;

        let lx1 = sx.saturating_sub(28);
        let lx2 = sx.saturating_sub(4).max(1).min(cw);
        let rx1 = (sx + 4).min(cw.saturating_sub(1));
        let rx2 = (sx + 28).min(cw);
        if lx2 <= lx1 || rx2 <= rx1 {
            continue;
        }
        let mut lg = Vec::new();
        let mut rg = Vec::new();
        let mut ls = Vec::new();
        let mut rs = Vec::new();
        for y in py1..py2 {
            let row = y * cw;
            lg.extend_from_slice(&planes.gray[row + lx1..row + lx2]);
            rg.extend_from_slice(&planes.gray[row + rx1..row + rx2]);
            ls.extend_from_slice(&planes.hsv_s[row + lx1..row + lx2]);
            rs.extend_from_slice(&planes.hsv_s[row + rx1..row + rx2]);
        }
        let tone_diff = (median_u8(&lg) - median_u8(&rg)).abs() + (median_u8(&ls) - median_u8(&rs)).abs() * 0.4;
        let cond_a = mean_g >= policy.sidebar_min_vert_grad && cov_g >= policy.sidebar_min_coverage;
        let cond_b = tone_diff >= policy.sidebar_min_tone_diff && mean_g >= 0.7 && cov_g >= 0.25;
        if cond_a || cond_b {
            let sc = mean_g * 1.4 + cov_g * 4.0 + tone_diff.min(30.0) * 0.25;
            if sc > best_sb_score {
                best_sb_score = sc;
                sidebar_x = Some(sx);
            }
        }
    }

    let tb_min = policy.toolbar_height_min as usize;
    let tb_max = (policy.toolbar_height_max as usize).min((ch / 4).max(tb_min + 2)).min(ch.saturating_sub(1));
    let tx_start = sidebar_x.map_or(12, |sx| sx + 4).min(cw.saturating_sub(1));
    let tx_end = cw.saturating_sub(12).max((tx_start + 20).min(cw));
    let mut best_tb_y = 48usize;
    let mut best_tb_sc = -1.0_f64;
    for ty in tb_min..tb_max {
        if tx_end <= tx_start {
            break;
        }
        let row = ty * cw;
        let mut sum = 0.0f64;
        let mut cov = 0usize;
        for x in tx_start..tx_end {
            let v = diff_y[row + x];
            sum += v as f64;
            if v >= 1.2 { cov += 1; }
        }
        let n_t = (tx_end - tx_start) as f64;
        let sc = (sum / n_t) + (cov as f64 / n_t) * 2.5;
        if sc > best_tb_sc {
            best_tb_sc = sc;
            best_tb_y = ty;
        }
    }
    if best_tb_sc < 0.8 {
        best_tb_y = (ch / 14).clamp(36, 50);
    }
    regions.push(RegionInfo {
        region_id: "reg_toolbar_0".to_string(),
        region_type: "toolbar",
        bbox: BBox::new(x1 as i32, y1 as i32, cw as i32, best_tb_y as i32),
        parent_region: None,
    });

    let mut body_top = best_tb_y;
    if !ocr_items.is_empty() {
        let mut strip_items: Vec<&OcrItem<'_>> = ocr_items
            .iter()
            .filter(|it| {
                it.cx >= (x1 + tx_start) as f64
                    && it.cx <= (x2.saturating_sub(8)) as f64
                    && it.cy >= (y1 + best_tb_y + 4) as f64
                    && it.cy <= (y1 + best_tb_y + policy.tab_bar_height_max as usize) as f64
                    && it.text.trim().chars().count() <= 18
            })
            .collect();
        strip_items.sort_by(|a, b| a.cy.total_cmp(&b.cy));
        if strip_items.len() >= policy.tab_bar_min_peers as usize {
            let mut cys: Vec<f32> = strip_items.iter().map(|it| it.cy as f32).collect();
            let y_med = median_f32(&mut cys) as f64;
            let mut peers: Vec<&OcrItem<'_>> = strip_items
                .into_iter()
                .filter(|it| (it.cy - y_med).abs() <= 6.0)
                .collect();
            if peers.len() >= 2 {
                peers.sort_by(|a, b| a.cx.total_cmp(&b.cx));
                let span = peers.last().unwrap().cx - peers.first().unwrap().cx;
                if span >= 80.0 {
                    let tb_h = ((y_med - (y1 + best_tb_y) as f64) as i32 + 16)
                        .clamp(policy.tab_bar_height_min as i32, policy.tab_bar_height_max as i32)
                        as usize;
                    let check_y = (best_tb_y + tb_h).min(ch.saturating_sub(2));
                    let ry_lo = check_y.saturating_sub(2);
                    let ry_hi = (check_y + 3).min(ch.saturating_sub(1));
                    let x_end_r = cw.saturating_sub(8);
                    let mut rule_hits = 0usize;
                    let rule_len = x_end_r.saturating_sub(tx_start).max(1);
                    for x in tx_start..x_end_r {
                        let hit = (ry_lo..ry_hi).any(|yy| diff_y[yy * cw + x] >= 2.0);
                        if hit { rule_hits += 1; }
                    }
                    let has_full_rule = rule_hits as f64 / rule_len as f64 >= 0.55;
                    let vx1 = ((peers[0].cx - x1 as f64) as usize + 8).max(tx_start);
                    let vx2 = ((peers[1].cx - x1 as f64) as usize).saturating_sub(8).min(cw.saturating_sub(8));
                    let has_vsep = if vx2 > vx1 + 4 && check_y > best_tb_y {
                        let mut mx = 0.0f64;
                        let vy_len = (check_y - best_tb_y) as f64;
                        for x in vx1..vx2 {
                            let s: f64 = (best_tb_y..check_y).map(|yy| diff_x[yy * cw + x] as f64).sum();
                            mx = mx.max(s / vy_len);
                        }
                        mx >= 3.0
                    } else {
                        false
                    };
                    let is_col_hdr = peers.iter().any(|it| {
                        let t = it.text;
                        t.contains("修改日期") || t.contains("大小") || t.contains("种类") || t.contains("Date")
                    });
                    if has_full_rule && has_vsep && !is_col_hdr {
                        regions.push(RegionInfo {
                            region_id: "reg_tab_bar_0".to_string(),
                            region_type: "tab_bar",
                            bbox: BBox::new(x1 as i32, (y1 + best_tb_y) as i32, cw as i32, tb_h as i32),
                            parent_region: None,
                        });
                        body_top = best_tb_y + tb_h;
                    }
                }
            }
        }
    }

    if let Some(sbx) = sidebar_x.filter(|_| cw >= 420) {
        let bh = ch.saturating_sub(body_top) as i32;
        regions.push(RegionInfo {
            region_id: "reg_sidebar_0".to_string(),
            region_type: "sidebar",
            bbox: BBox::new(x1 as i32, (y1 + body_top) as i32, sbx as i32, bh),
            parent_region: None,
        });
        regions.push(RegionInfo {
            region_id: "reg_main_content_0".to_string(),
            region_type: "main_content",
            bbox: BBox::new((x1 + sbx) as i32, (y1 + body_top) as i32, (cw - sbx) as i32, bh),
            parent_region: None,
        });
    } else {
        regions.push(RegionInfo {
            region_id: "reg_main_content_0".to_string(),
            region_type: "main_content",
            bbox: BBox::new(x1 as i32, (y1 + body_top) as i32, cw as i32, ch.saturating_sub(body_top) as i32),
            parent_region: None,
        });
    }

    let sb_w = policy.scroll_bar_right_width as usize;
    let base_len = regions.len();
    for i in 0..base_len {
        let rtype = regions[i].region_type;
        if rtype != "sidebar" && rtype != "main_content" {
            continue;
        }
        let rb = regions[i].bbox;
        if rb.h < policy.scroll_area_min_height as i32 || rb.w < 80 {
            continue;
        }
        let lx1 = (rb.x - x1 as i32).max(0) as usize;
        let ly1 = (rb.y - y1 as i32).max(0) as usize;
        let lx2 = ((rb.x2() - x1 as i32) as usize).min(cw);
        let ly2 = ((rb.y2() - y1 as i32) as usize).min(ch);
        let sx1 = lx2.saturating_sub(sb_w).max(lx1);
        if lx2 <= sx1 || ly2 <= ly1 {
            continue;
        }
        let mut hits = 0usize;
        let mut tot = 0usize;
        for y in ly1..ly2 {
            let row = y * cw;
            for x in sx1..lx2 {
                let g = planes.gray[row + x];
                if (115..=205).contains(&g) {
                    hits += 1;
                }
                tot += 1;
            }
        }
        let thumb_ratio = hits as f64 / tot.max(1) as f64;
        if (0.08..=0.72).contains(&thumb_ratio) {
            let parent_id = regions[i].region_id.clone();
            regions.push(RegionInfo {
                region_id: format!("reg_scroll_{rtype}"),
                region_type: "scroll_area",
                bbox: rb,
                parent_region: Some(parent_id),
            });
        }
    }
    regions
}

fn layout_chip_pixel(
    ctx: &LayoutCtx<'_>,
    state: LayoutStage,
) -> Result<ControlFlow<LayoutOutput, LayoutStage>, String> {
    let LayoutStage::Frame = state else {
        return Err("LAYOUT_EXPECTED_FRAME".into());
    };
    if !ctx.img.is_valid() {
        return Err("LAYOUT_INVALID_IMAGE".into());
    }
    let triplets = l0_pixel::detect_traffic_lights(ctx.img, ctx.policy);
    Ok(Continue(LayoutStage::Anchors { triplets }))
}

fn layout_chip_geom(
    ctx: &LayoutCtx<'_>,
    state: LayoutStage,
) -> Result<ControlFlow<LayoutOutput, LayoutStage>, String> {
    let LayoutStage::Anchors { triplets } = state else {
        return Err("LAYOUT_EXPECTED_ANCHORS".into());
    };
    let planes = GrayHsvPlanes::from_image(ctx.img);
    let (grad_x, grad_y) = sobel_abs_xy(&planes.gray, planes.w, planes.h);

    let mut raw_wins: Vec<RawWinCand> = triplets
        .iter()
        .map(|t| RawWinCand {
            win_frame: trace_window_bounds(t, &planes, &grad_x, &grad_y, ctx.policy),
            active: t.active,
            is_modal: false,
            anchor: t.anchor,
            detection_method: if t.active {
                "active_traffic_light"
            } else {
                "inactive_traffic_light"
            },
        })
        .collect();

    // Sort active first, then larger area
    raw_wins.sort_by(|a, b| {
        (!a.active)
            .cmp(&(!b.active))
            .then_with(|| b.win_frame.area().cmp(&a.win_frame.area()))
    });

    // Deduplicate overlapping detections while preserving distinct traffic-light anchors (> min_anchor_sep_px)
    let min_sep = ctx.policy.win_min_anchor_sep_px as f64;
    let mut wins: Vec<RawWinCand> = Vec::new();
    for w in raw_wins {
        let dup = wins.iter().any(|k| {
            let d = ((w.anchor.x - k.anchor.x) as f64).hypot((w.anchor.y - k.anchor.y) as f64);
            d <= min_sep
                || (l0_geom::box_iou(w.win_frame, k.win_frame) >= ctx.policy.win_dedup_iou_threshold
                    && d <= min_sep)
        });
        if !dup {
            wins.push(w);
        }
    }

    // Elevated modal sheets / native alerts
    let mut modals = detect_modal_sheets(&planes, &grad_x, &grad_y, &wins, ctx.policy);
    modals.sort_by(|a, b| b.win_frame.area().cmp(&a.win_frame.area()));
    let mut dedup_modals: Vec<RawWinCand> = Vec::new();
    for m in modals {
        if dedup_modals
            .iter()
            .any(|km| l0_geom::box_iou(m.win_frame, km.win_frame) >= 0.55)
        {
            continue;
        }
        dedup_modals.push(m);
    }

    let mut all_wins = dedup_modals;
    all_wins.extend(wins);
    if all_wins.is_empty() {
        let mb = ctx.policy.menu_bar_height as i32;
        let dock = ctx.policy.dock_exclusion_bottom as i32;
        let fw = ctx.img.width as i32;
        let fh = (ctx.img.height as i32 - mb - dock).max(1);
        all_wins.push(RawWinCand {
            win_frame: BBox::new(0, mb.min(ctx.img.height as i32 - 1), fw, fh),
            active: true,
            is_modal: false,
            anchor: Point::new(0, mb),
            detection_method: "fullscreen_fallback",
        });
    }

    all_wins.sort_by(|a, b| {
        let rank = |w: &RawWinCand| if w.is_modal { 0 } else if w.active { 1 } else { 2 };
        rank(a)
            .cmp(&rank(b))
            .then_with(|| (b.win_frame.x + b.win_frame.y).cmp(&(a.win_frame.x + a.win_frame.y)))
    });
    Ok(Continue(LayoutStage::Windows { windows: all_wins }))
}

fn layout_chip_ocr(
    ctx: &LayoutCtx<'_>,
    state: LayoutStage,
) -> Result<ControlFlow<LayoutOutput, LayoutStage>, String> {
    let LayoutStage::Windows { windows } = state else {
        return Err("LAYOUT_EXPECTED_WINDOWS".into());
    };
    let mut out = Vec::with_capacity(windows.len());
    for (zi, w) in windows.iter().enumerate() {
        let wf = w.win_frame;
        let mut occluded_by = Vec::new();
        let fw = wf.w.max(1) as usize;
        let fh = wf.h.max(1) as usize;
        let mut occ_area_mask = vec![0u8; fw * fh];
        let mut occ_count = 0usize;
        for (j, front) in windows.iter().take(zi).enumerate() {
            let ff = front.win_frame;
            let ix1 = wf.x.max(ff.x);
            let iy1 = wf.y.max(ff.y);
            let ix2 = wf.x2().min(ff.x2());
            let iy2 = wf.y2().min(ff.y2());
            if ix2 > ix1 && iy2 > iy1 {
                occluded_by.push(format!("win_{j}"));
                let lx1 = (ix1 - wf.x).max(0) as usize;
                let ly1 = (iy1 - wf.y).max(0) as usize;
                let lx2 = (ix2 - wf.x).min(fw as i32) as usize;
                let ly2 = (iy2 - wf.y).min(fh as i32) as usize;
                for yy in ly1..ly2 {
                    let row = yy * fw;
                    for xx in lx1..lx2 {
                        if occ_area_mask[row + xx] == 0 {
                            occ_area_mask[row + xx] = 1;
                            occ_count += 1;
                        }
                    }
                }
            }
        }
        let vis_ratio = ((1.0 - occ_count as f64 / (fw * fh) as f64) * 1000.0).round() / 1000.0;
        let title_hint = infer_title_hint(wf, w.active, w.is_modal, ctx.ocr_items);
        let regions = segment_regions_for_window(ctx.img, wf, ctx.ocr_items, w.is_modal, ctx.policy);
        out.push(WindowInfo {
            window_id: format!("win_{zi}"),
            z_index: zi,
            win_frame: wf,
            active: w.active,
            is_modal: w.is_modal,
            occluded_by,
            visible_area_ratio: vis_ratio,
            title_hint,
            detection_method: w.detection_method,
            regions,
        });
    }
    Ok(Break(LayoutOutput { windows: out }))
}

/// Circuit 1: `l1.layout_segment` (`l0.pixel_stats -> l0.geom_nms -> l0.ocr_spatial`).
pub fn layout_segment_chain<'a>() -> StaticChain<LayoutCtx<'a>, LayoutStage, LayoutOutput, 3> {
    StaticChain::bind_chips(
        "l1.layout_segment",
        "frame",
        "layout",
        [
            Chip::new("l0.pixel_stats", "frame", "anchors", Effect::Pure, layout_chip_pixel),
            Chip::new("l0.geom_nms", "anchors", "windows", Effect::Pure, layout_chip_geom),
            Chip::new("l0.ocr_spatial", "windows", "layout", Effect::Pure, layout_chip_ocr),
        ],
    )
}

// ===========================================================================
// 2. L1 Circuit: `l1.hier_controls`
//    Chips: l0.pixel_stats -> l0.ocr_spatial -> l0.pca_encode64 -> l0.nnbin_score
// ===========================================================================

#[derive(Clone, Debug, PartialEq)]
pub struct BaseCand {
    pub bbox: BBox,
    pub src: &'static str,
    pub ocr_text: String,
}

fn base_src_priority(src: &str) -> i32 {
    match src {
        "red_dot" => 5,
        "btn_fill" | "input_ring" => 4,
        "ocr_search" | "ocr_btn" => 3,
        "card_box" | "ocr_row" => 2,
        "contour" => 1,
        _ => 0,
    }
}

/// Pure candidate proposer mirroring `gui_pipeline.py:propose_candidates`.
pub fn propose_base_cands(
    img: RgbImage<'_>,
    win_frame: BBox,
    ocr_items: &[OcrItem<'_>],
    max_cands: usize,
) -> Vec<BaseCand> {
    if !img.is_valid() || img.width == 0 || img.height == 0 {
        return Vec::new();
    }
    let iw = img.width as i32;
    let ih = img.height as i32;
    let wx1 = (win_frame.x - 4).max(0) as usize;
    let wy1 = (win_frame.y - 4).max(0) as usize;
    let wx2 = (win_frame.x2() + 4).min(iw) as usize;
    let wy2 = (win_frame.y2() + 4).min(ih) as usize;
    if wx2 <= wx1 || wy2 <= wy1 {
        return Vec::new();
    }
    let ww = win_frame.w.max(1);
    let wh = win_frame.h.max(1);
    let planes = GrayHsvPlanes::from_roi(img, wx1, wy1, wx2, wy2);
    let (gw, gh) = (planes.w, planes.h);
    let n = gw * gh;
    let mut raw: Vec<BaseCand> = Vec::new();
    let mut push_box = |x: i32, y: i32, w: i32, h: i32, src: &'static str| {
        raw.push(BaseCand {
            bbox: clamp_box_to_img(x, y, w, h, iw, ih, 8),
            src,
            ocr_text: String::new(),
        });
    };

    // 1. Top-left red close dot
    let mut red_m = vec![0u8; n];
    for i in 0..n {
        let hh = planes.hsv_h[i];
        if (hh <= 10 || hh >= 170) && planes.hsv_s[i] >= 140 && planes.hsv_v[i] >= 150 {
            red_m[i] = 255;
        }
    }
    for (x, y, bw, bh, area) in connected_components(&red_m, gw, gh) {
        if (8..=20).contains(&bw) && (8..=20).contains(&bh) && area >= 50 {
            let asp = bw as f64 / bh.max(1) as f64;
            if (0.7..=1.4).contains(&asp)
                && (x as f64) < ww as f64 * 0.25
                && (y as f64) < wh as f64 * 0.20
            {
                push_box(wx1 as i32 + x as i32, wy1 as i32 + y as i32, bw as i32, bh as i32, "red_dot");
            }
        }
    }

    // 2. Solid blue / green / purple buttons
    let mut blue_m = vec![0u8; n];
    let mut green_m = vec![0u8; n];
    let mut purple_m = vec![0u8; n];
    let mut blue_ring = vec![0u8; n];
    let mut dark_m = vec![0u8; n];
    let mut gray_pill = vec![0u8; n];
    let mut white_pill = vec![0u8; n];
    for i in 0..n {
        let (hh, ss, vv) = (planes.hsv_h[i], planes.hsv_s[i], planes.hsv_v[i]);
        let g = planes.gray[i];
        if (88..=128).contains(&hh) && ss >= 120 && vv >= 130 { blue_m[i] = 255; }
        if (50..=88).contains(&hh) && ss >= 90 && vv >= 110 { green_m[i] = 255; }
        if (118..=158).contains(&hh) && ss >= 90 && vv >= 110 { purple_m[i] = 255; }
        if (95..=132).contains(&hh) && ss >= 35 && vv >= 145 { blue_ring[i] = 255; }
        if g <= 55 { dark_m[i] = 255; }
        if (210..=247).contains(&g) { gray_pill[i] = 255; }
        if g >= 248 { white_pill[i] = 255; }
    }
    for mask in [&blue_m, &green_m, &purple_m] {
        for (x, y, bw, bh, _) in connected_components(mask, gw, gh) {
            if (40..=480).contains(&bw) && (18..=52).contains(&bh) && mask_fill_ratio(mask, gw, x, y, bw, bh) > 0.50 {
                push_box(wx1 as i32 + x as i32, wy1 as i32 + y as i32, bw as i32, bh as i32, "btn_fill");
            }
        }
    }
    // Dark CTA pill on light background
    for (x, y, bw, bh, _) in connected_components(&dark_m, gw, gh) {
        if (60..=460).contains(&bw) && (26..=56).contains(&bh) && mask_fill_ratio(&dark_m, gw, x, y, bw, bh) >= 0.65 {
            if ring_mean_gray(&planes.gray, gw, gh, x, y, bw, bh, 4).map_or(false, |m| m >= 180.0) {
                push_box(wx1 as i32 + x as i32, wy1 as i32 + y as i32, bw as i32, bh as i32, "btn_fill");
            }
        }
    }
    // Blue input ring
    for (x, y, bw, bh, _) in connected_components(&blue_ring, gw, gh) {
        if bw >= 160 && (16..=50).contains(&bh) && bw as f64 <= ww as f64 * 0.96 {
            push_box(wx1 as i32 + x as i32, wy1 as i32 + y as i32, bw as i32, bh as i32, "input_ring");
        }
    }
    // 3. Light-gray pills
    for (x, y, bw, bh, _) in connected_components(&gray_pill, gw, gh) {
        if (38..=560).contains(&bw) && (16..=46).contains(&bh) {
            let asp = bw as f64 / bh.max(1) as f64;
            if (1.1..=20.0).contains(&asp) {
                push_box(wx1 as i32 + x as i32, wy1 as i32 + y as i32, bw as i32, bh as i32, "card_box");
            }
        }
    }
    // 3b. Borderless white rounded pill on tinted background
    for (x, y, bw, bh, _) in connected_components(&white_pill, gw, gh) {
        if (100..=520).contains(&bw) && (24..=52).contains(&bh) && mask_fill_ratio(&white_pill, gw, x, y, bw, bh) >= 0.70 {
            if ring_mean_gray(&planes.gray, gw, gh, x, y, bw, bh, 4).map_or(false, |m| m <= 244.0) {
                push_box(wx1 as i32 + x as i32, wy1 as i32 + y as i32, bw as i32, bh as i32, "card_box");
            }
        }
    }
    // 4. Canny edges for blank cards (outer foreground + inner hole contours, matching OpenCV RETR_LIST)
    let edges = l0_pixel::canny_edges(&planes.gray, gw, gh, 20, 80);
    let dil = morph_rect(&edges, gw, gh, 3, 3, true);
    let win_area = (ww as i64 * wh as i64) as f64;
    let mut contours = connected_components(&dil, gw, gh);
    contours.extend(connected_hole_components(&dil, gw, gh));
    for (x, y, bw, bh, _) in contours {
        let area = (bw * bh) as f64;
        if area < 900.0 || area > win_area * 0.85 {
            continue;
        }
        if (42..=(ww as f64 * 0.95) as usize).contains(&bw) && (18..=(wh as f64 * 0.92) as usize).contains(&bh) {
            if bw as f64 / bh.max(1) as f64 > 36.0 || bh as f64 / bw.max(1) as f64 > 10.0 {
                continue;
            }
            push_box(wx1 as i32 + x as i32, wy1 as i32 + y as i32, bw as i32, bh as i32, "contour");
        }
    }
    // 5. Structural horizontal splitter for bottom-pane blank text inputs
    if ww >= 700 && wh >= 480 && gw > 20 && gh > 20 {
        let rx1 = ((ww as f64 * 0.34) as usize).min(gw.saturating_sub(2));
        let rw = gw - rx1;
        let mx1 = (rw as f64 * 0.1) as usize;
        let mx2 = (rw as f64 * 0.9) as usize;
        let y_lo = (wh as f64 * 0.72) as usize;
        let y_hi = ((wh as f64 * 0.86) as usize).min(gh.saturating_sub(1));
        let mut best_y = None;
        let mut best_sc = -1.0_f64;
        for y in y_lo..y_hi {
            let row = y * gw;
            let next = (y + 1) * gw;
            let mut sum = 0.0f64;
            for x in rx1..gw {
                sum += (planes.gray[next + x] as f32 - planes.gray[row + x] as f32).abs() as f64;
            }
            let r_diff = sum / rw.max(1) as f64;
            if r_diff <= 1.2 || mx2 <= mx1 {
                continue;
            }
            let mut cov = 0usize;
            for x in (rx1 + mx1)..(rx1 + mx2).min(gw) {
                if (planes.gray[next + x] as i32 - planes.gray[row + x] as i32).abs() > 0 {
                    cov += 1;
                }
            }
            let sc = (cov as f64 / (mx2 - mx1) as f64) * r_diff;
            if sc > best_sc {
                best_sc = sc;
                best_y = Some(y);
            }
        }
        if let Some(by) = best_y {
            let bh = (wh - by as i32 - 44).clamp(8, 110);
            push_box(wx1 as i32 + rx1 as i32 + 12, wy1 as i32 + by as i32 + 4, ww - rx1 as i32 - 28, bh, "card_box");
        }
    }
    // 6. OCR-derived proposals
    for it in ocr_items {
        if it.cx < wx1 as f64 || it.cx > wx2 as f64 || it.cy < wy1 as f64 || it.cy > wy2 as f64 {
            continue;
        }
        let txt = it.text.trim();
        let low = txt.to_lowercase();
        let (ix, iy, bwi, bhi) = (it.bbox.x, it.bbox.y, it.bbox.w, it.bbox.h);
        let char_len = txt.chars().count();
        if char_len <= 14 {
            push_box(ix - 16, iy - 6, (bwi + 32).max(48), (bhi + 12).max(24), "ocr_btn");
        }
        if KW_SEARCH.iter().any(|k| low.contains(k)) {
            if bwi >= 110 && txt.contains(' ') {
                let hit_byte = KW_SEARCH.iter().filter_map(|k| low.find(k)).min().unwrap_or(0);
                let hit_chars = low[..hit_byte].chars().count();
                let tot_chars = low.chars().count().max(1);
                let tx = ix + (bwi as f64 * (hit_chars as f64 / tot_chars as f64)).round() as i32;
                let sw = (ix + bwi - tx + 90).clamp(160, 240);
                push_box(tx - 10, iy - 7, sw, (bhi + 12).max(28), "ocr_search");
            } else {
                push_box(ix - 16, iy - 7, (bwi + 120).clamp(160, 240), (bhi + 12).max(28), "ocr_search");
            }
        }
        let is_short_dialog_btn = char_len <= 4
            && (KW_AGREE.iter().any(|k| low.contains(k))
                || KW_CANCEL.iter().any(|k| low.contains(k))
                || KW_DENY.iter().any(|k| low.contains(k))
                || KW_SEND.iter().any(|k| low.contains(k)));
        if bwi <= 280 && bhi <= 26 && iy > wy1 as i32 + 45 && !is_short_dialog_btn {
            let rx = (ix - 22).max(wx1 as i32 + 6);
            push_box(rx, iy - 7, (bwi + 110).clamp(150, 250), (bhi + 14).max(28), "ocr_row");
        }
    }

    // 7. NMS via L0 geom_nms
    let mut gcands: Vec<GeomCand> = raw
        .iter()
        .enumerate()
        .map(|(i, c)| {
            let grp = if c.src == "red_dot" { 1 } else { 0 };
            GeomCand::new(c.bbox, base_src_priority(c.src), 0.0, i as u32, grp)
        })
        .collect();
    let kept_idxs = l0_geom::nms_merge_boxes(&mut gcands, &GeomNmsPolicy::default());
    let mut must = Vec::new();
    let mut rest = Vec::new();
    for idx in kept_idxs {
        let c = raw[idx].clone();
        if matches!(c.src, "red_dot" | "btn_fill" | "input_ring" | "ocr_search") {
            must.push(c);
        } else {
            rest.push(c);
        }
    }
    rest.sort_by(|a, b| {
        let pa = if matches!(a.src, "ocr_btn" | "card_box" | "ocr_row") { 0 } else { 1 };
        let pb = if matches!(b.src, "ocr_btn" | "card_box" | "ocr_row") { 0 } else { 1 };
        pa.cmp(&pb).then_with(|| a.bbox.area().cmp(&b.bbox.area()))
    });
    must.extend(rest);
    must.truncate(max_cands);

    let ocr_pol = OcrSpatialPolicy::default();
    for c in &mut must {
        c.ocr_text = l0_ocr::attach_ocr_text(c.bbox, ocr_items, &ocr_pol);
    }
    must
}

#[derive(Clone, Debug, PartialEq)]
pub struct WidgetStateInfo {
    pub focused: bool,
    pub disabled: bool,
    pub enabled: bool,
    pub unfocused: bool,
    pub selected: bool,
    pub unselected: bool,
    pub checked: bool,
    pub unchecked: bool,
    pub scores: BTreeMap<String, f64>,
    pub model_used: String,
}

impl WidgetStateInfo {
    pub fn to_json(&self) -> String {
        let sc: Vec<String> = self
            .scores
            .iter()
            .map(|(k, v)| format!("{}:{}", escape_json_str(k), fmt_f64_round(*v, 4)))
            .collect();
        format!(
            "{{\"focused\":{},\"disabled\":{},\"enabled\":{},\"unfocused\":{},\"selected\":{},\"unselected\":{},\"checked\":{},\"unchecked\":{},\"scores\":{{{}}},\"modelUsed\":{}}}",
            self.focused,
            self.disabled,
            self.enabled,
            self.unfocused,
            self.selected,
            self.unselected,
            self.checked,
            self.unchecked,
            sc.join(","),
            escape_json_str(&self.model_used),
        )
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct RolePrediction {
    pub engine: String,
    pub role: String,
    pub bbox: Option<BBox>,
    pub click_target: Option<Point>,
    pub score: f64,
    pub threshold: f64,
    pub above_threshold: bool,
    pub model_used: String,
    pub src: Option<String>,
    pub coarse_family: Option<String>,
    pub coarse_score: Option<f64>,
    pub fine_score: Option<f64>,
    pub pass_used: u8,
    pub status: String,
    pub region: String,
    pub ocr_text: String,
    pub state: Option<WidgetStateInfo>,
}

impl RolePrediction {
    pub fn to_json(&self) -> String {
        let bbox_s = self.bbox.map_or_else(|| "null".to_string(), fmt_bbox_json);
        let ct_s = self.click_target.map_or_else(|| "null".to_string(), fmt_point_json);
        let cs_s = self.coarse_score.map_or_else(|| "null".to_string(), |v| fmt_f64_round(v, 4));
        let fs_s = self.fine_score.map_or_else(|| "null".to_string(), |v| fmt_f64_round(v, 4));
        let st_s = self.state.as_ref().map_or_else(|| "null".to_string(), WidgetStateInfo::to_json);
        format!(
            "{{\"engine\":{},\"role\":{},\"bbox\":{},\"clickTarget\":{},\"score\":{},\"threshold\":{},\"aboveThreshold\":{},\"modelUsed\":{},\"src\":{},\"coarseFamily\":{},\"coarseScore\":{},\"fineScore\":{},\"passUsed\":{},\"status\":{},\"region\":{},\"ocrText\":{},\"state\":{}}}",
            escape_json_str(&self.engine),
            escape_json_str(&self.role),
            bbox_s,
            ct_s,
            fmt_f64_round(self.score, 4),
            fmt_f64_round(self.threshold, 4),
            self.above_threshold,
            escape_json_str(&self.model_used),
            fmt_opt_str_json(self.src.as_deref()),
            fmt_opt_str_json(self.coarse_family.as_deref()),
            cs_s,
            fs_s,
            self.pass_used,
            escape_json_str(&self.status),
            escape_json_str(&self.region),
            escape_json_str(&self.ocr_text),
            st_s,
        )
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct HierControlsOutput {
    pub engine: String,
    pub model_used: String,
    pub roles: BTreeMap<String, RolePrediction>,
    pub candidate_count: usize,
    pub button_groups_count: usize,
}

impl HierControlsOutput {
    pub fn to_json(&self) -> String {
        let entries: Vec<String> = self
            .roles
            .iter()
            .map(|(k, v)| format!("{}:{}", escape_json_str(k), v.to_json()))
            .collect();
        format!(
            "{{\"engine\":{},\"modelUsed\":{},\"roles\":{{{}}},\"candidateCount\":{},\"buttonGroupsCount\":{}}}",
            escape_json_str(&self.engine),
            escape_json_str(&self.model_used),
            entries.join(","),
            self.candidate_count,
            self.button_groups_count,
        )
    }
}

pub struct HierControlsCtx<'a> {
    pub img: RgbImage<'a>,
    pub win_frame: BBox,
    pub ocr_items: &'a [OcrItem<'a>],
    pub cands: &'a [BaseCand],
    pub embeddings: &'a [[f64; 384]],
    pub pca: &'a PcaModel,
    pub coarse_model: &'a Model,
    pub fine_input_model: &'a Model,
    pub fine_button_model: &'a Model,
    pub thresholds: &'a ThresholdMap,
    pub policy_spec: &'a HierPolicySpec,
    pub roles: &'a [&'a str],
    pub regions: &'a [RegionInfo],
    pub failed_bboxes: &'a [BBox],
    pub model_label: &'a str,
    pub state_model: Option<&'a Model>,
    pub state_pca: Option<&'a PcaModel>,
    pub state_thresholds: Option<&'a ThresholdMap>,
    pub state_model_name: &'a str,
}

pub struct HierButtonGroup {
    pub orientation: &'static str,
    pub member_indices: Vec<usize>,
    pub accents: Vec<f64>,
}

pub enum HierStage {
    Window,
    PixelStats {
        vis8: Vec<[f64; 8]>,
        accents: Vec<f64>,
        has_btn_box: Vec<bool>,
    },
    OcrCtx {
        vis8: Vec<[f64; 8]>,
        accents: Vec<f64>,
        has_btn_box: Vec<bool>,
        ocr_feats: Vec<OcrFeat16>,
        ocr_texts: Vec<String>,
        src_flags: Vec<[f64; 8]>,
        geom12: Vec<[f64; 12]>,
    },
    Encoded {
        projs: Vec<[f64; 20]>,
        vis8: Vec<[f64; 8]>,
        accents: Vec<f64>,
        has_btn_box: Vec<bool>,
        ocr_feats: Vec<OcrFeat16>,
        ocr_texts: Vec<String>,
        src_flags: Vec<[f64; 8]>,
        geom12: Vec<[f64; 12]>,
    },
}

fn compute_src_flags(cands: &[BaseCand], idx: usize, win: BBox) -> [f64; 8] {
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

fn cluster_button_groups(
    cands: &[BaseCand],
    button_indices: &[usize],
    accents: &[f64],
    has_btn_box: &[bool],
) -> Vec<HierButtonGroup> {
    let mut rect_idxs = Vec::new();
    for &i in button_indices {
        let bb = cands[i].bbox;
        if (bb.w <= 24 && bb.h <= 24) || !(36..=480).contains(&bb.w) || !(18..=58).contains(&bb.h) {
            continue;
        }
        if matches!(cands[i].src, "btn_fill" | "card_box" | "contour" | "gt" | "gt_other") || has_btn_box[i] {
            rect_idxs.push(i);
        }
    }
    if rect_idxs.len() < 2 {
        return Vec::new();
    }
    rect_idxs.sort_by(|&a, &b| {
        let pa = if cands[a].src == "btn_fill" { 0 } else { 1 };
        let pb = if cands[b].src == "btn_fill" { 0 } else { 1 };
        pa.cmp(&pb).then_with(|| cands[b].bbox.area().cmp(&cands[a].bbox.area()))
    });
    let mut kept: Vec<usize> = Vec::new();
    for i in rect_idxs {
        if kept.iter().any(|&j| l0_geom::box_iou(cands[i].bbox, cands[j].bbox) >= 0.45) {
            continue;
        }
        kept.push(i);
    }
    if kept.len() < 2 {
        return Vec::new();
    }
    let n = kept.len();
    let mut parent: Vec<usize> = (0..n).collect();
    let find = |p: &mut [usize], mut a: usize| -> usize {
        while p[a] != a {
            p[a] = p[p[a]];
            a = p[a];
        }
        a
    };
    for a in 0..n {
        let ba = cands[kept[a]].bbox;
        let (acx, acy) = ba.center_f64();
        for b in (a + 1)..n {
            let bb = cands[kept[b]].bbox;
            let (bcx, bcy) = bb.center_f64();
            let hgap = (ba.x.max(bb.x) - ba.x2().min(bb.x2())).max(0) as f64;
            let vgap = (ba.y.max(bb.y) - ba.y2().min(bb.y2())).max(0) as f64;
            if ((acy - bcy).abs() <= 20.0 && hgap <= 180.0)
                || ((acx - bcx).abs() <= 40.0 && vgap <= 75.0)
            {
                let ra = find(&mut parent, a);
                let rb = find(&mut parent, b);
                if ra != rb {
                    parent[ra] = rb;
                }
            }
        }
    }
    let mut comps: BTreeMap<usize, Vec<usize>> = BTreeMap::new();
    for pos in 0..n {
        let r = find(&mut parent, pos);
        comps.entry(r).or_default().push(kept[pos]);
    }
    let mut groups = Vec::new();
    for mut members in comps.into_values() {
        if members.len() < 2 {
            continue;
        }
        let mut min_x = i32::MAX;
        let mut max_x = i32::MIN;
        let mut min_y = i32::MAX;
        let mut max_y = i32::MIN;
        for &m in &members {
            let (cx, cy) = cands[m].bbox.center_f64();
            min_x = min_x.min(cx as i32);
            max_x = max_x.max(cx as i32);
            min_y = min_y.min(cy as i32);
            max_y = max_y.max(cy as i32);
        }
        let orient = if (max_x - min_x) >= (max_y - min_y) {
            members.sort_by_key(|&m| cands[m].bbox.x);
            "horizontal"
        } else {
            members.sort_by_key(|&m| cands[m].bbox.y);
            "vertical"
        };
        let grp_acc: Vec<f64> = members.iter().map(|&m| accents[m]).collect();
        groups.push(HierButtonGroup {
            orientation: orient,
            member_indices: members,
            accents: grp_acc,
        });
    }
    groups
}

fn compute_button_relational(cands: &[BaseCand], groups: &[HierButtonGroup]) -> Vec<(f64, f64, f64)> {
    let mut feats = vec![(0.0_f64, 0.0_f64, 0.5_f64); cands.len()];
    for grp in groups {
        let k = grp.member_indices.len();
        let size_norm = (k.saturating_sub(1).min(3) as f64) / 3.0;
        for (rank, &m) in grp.member_indices.iter().enumerate() {
            let mean_other = if k > 1 {
                let sum: f64 = grp
                    .accents
                    .iter()
                    .enumerate()
                    .filter(|&(j, _)| j != rank)
                    .map(|(_, &v)| v)
                    .sum();
                sum / (k - 1) as f64
            } else {
                0.0
            };
            let rel_acc = (grp.accents[rank] - mean_other).clamp(-1.0, 1.0);
            let rel_pos = if k <= 1 {
                0.5
            } else if grp.orientation == "horizontal" {
                rank as f64 / (k - 1) as f64
            } else {
                1.0 - (rank as f64 / (k - 1) as f64)
            };
            feats[m] = (size_norm, rel_acc, rel_pos);
            let bm = cands[m].bbox;
            for (ci, c) in cands.iter().enumerate() {
                if ci == m || (c.bbox.w <= 24 && c.bbox.h <= 24) {
                    continue;
                }
                let (ccx, ccy) = c.bbox.center_f64();
                if ccx >= (bm.x - 4) as f64
                    && ccx <= (bm.x2() + 4) as f64
                    && ccy >= (bm.y - 4) as f64
                    && ccy <= (bm.y2() + 4) as f64
                    && feats[ci].0 == 0.0
                {
                    feats[ci] = (size_norm, rel_acc, rel_pos);
                }
            }
        }
    }
    feats
}

fn hier_chip_pixel(
    ctx: &HierControlsCtx<'_>,
    state: HierStage,
) -> Result<ControlFlow<HierControlsOutput, HierStage>, String> {
    let HierStage::Window = state else {
        return Err("HIER_EXPECTED_WINDOW".into());
    };
    if ctx.cands.len() != ctx.embeddings.len() {
        return Err(format!(
            "HIER_EMBEDDINGS_LEN_MISMATCH: cands={} embs={}",
            ctx.cands.len(),
            ctx.embeddings.len()
        ));
    }
    let pol = PixelStatsPolicy::default();
    let mut vis8 = Vec::with_capacity(ctx.cands.len());
    let mut accents = Vec::with_capacity(ctx.cands.len());
    let mut has_btn_box = Vec::with_capacity(ctx.cands.len());
    for c in ctx.cands {
        vis8.push(l0_pixel::crop_visual_stats8(ctx.img, c.bbox, &pol));
        accents.push(l0_pixel::button_accent_score(ctx.img, c.bbox, &pol));
        has_btn_box.push(l0_pixel::has_visual_button_box(ctx.img, c.bbox, &pol));
    }
    Ok(Continue(HierStage::PixelStats {
        vis8,
        accents,
        has_btn_box,
    }))
}

fn hier_chip_ocr(
    ctx: &HierControlsCtx<'_>,
    state: HierStage,
) -> Result<ControlFlow<HierControlsOutput, HierStage>, String> {
    let HierStage::PixelStats {
        vis8,
        accents,
        has_btn_box,
    } = state
    else {
        return Err("HIER_EXPECTED_PIXEL_STATS".into());
    };
    let ocr_pol = OcrSpatialPolicy::default();
    let mut ocr_feats = Vec::with_capacity(ctx.cands.len());
    let mut ocr_texts = Vec::with_capacity(ctx.cands.len());
    let mut src_flags = Vec::with_capacity(ctx.cands.len());
    let mut geom12 = Vec::with_capacity(ctx.cands.len());
    for (i, c) in ctx.cands.iter().enumerate() {
        let txt = if c.ocr_text.is_empty() {
            l0_ocr::attach_ocr_text(c.bbox, ctx.ocr_items, &ocr_pol)
        } else {
            c.ocr_text.clone()
        };
        ocr_feats.push(OcrFeat16::from_text(&txt));
        ocr_texts.push(txt);
        src_flags.push(compute_src_flags(ctx.cands, i, ctx.win_frame));
        geom12.push(l0_geom::normalize_bbox_rel_f64(c.bbox, ctx.win_frame));
    }
    Ok(Continue(HierStage::OcrCtx {
        vis8,
        accents,
        has_btn_box,
        ocr_feats,
        ocr_texts,
        src_flags,
        geom12,
    }))
}

fn hier_chip_encode(
    ctx: &HierControlsCtx<'_>,
    state: HierStage,
) -> Result<ControlFlow<HierControlsOutput, HierStage>, String> {
    let HierStage::OcrCtx {
        vis8,
        accents,
        has_btn_box,
        ocr_feats,
        ocr_texts,
        src_flags,
        geom12,
    } = state
    else {
        return Err("HIER_EXPECTED_OCR_CTX".into());
    };
    let mut projs = Vec::with_capacity(ctx.embeddings.len());
    for emb in ctx.embeddings {
        let p = l0_encode::try_project_pca_20(emb, ctx.pca).map_err(|e| e.to_string())?;
        projs.push(p);
    }
    Ok(Continue(HierStage::Encoded {
        projs,
        vis8,
        accents,
        has_btn_box,
        ocr_feats,
        ocr_texts,
        src_flags,
        geom12,
    }))
}

fn predict_states_for_boxes(
    img: RgbImage<'_>,
    win_frame: BBox,
    cands: &[BBox],
    ocr_texts: &[String],
    in_popover: &[bool],
    embeddings: &[[f64; 384]],
    state_model: &Model,
    state_pca: &PcaModel,
    state_thresholds: &ThresholdMap,
    model_name: &str,
) -> Result<Vec<WidgetStateInfo>, String> {
    let n = cands.len();
    if n == 0 {
        return Ok(Vec::new());
    }
    let planes = GrayHsvPlanes::from_image(img);
    let stats: Vec<LumaStats> = cands.iter().map(|&b| l0_pixel::luma_stats(img, b)).collect();
    let projs: Vec<[f64; 20]> = embeddings
        .iter()
        .map(|e| l0_encode::try_project_pca_20(e, state_pca).map_err(|er| er.to_string()))
        .collect::<Result<_, _>>()?;
    let k = WIDGET_STATES.len();
    let mut rows = Vec::with_capacity(n * k);
    for i in 0..n {
        let bb = cands[i];
        let st = stats[i];
        let ocr_f = OcrFeat16::from_text(&ocr_texts[i]);
        let focus_sig = compute_focus_sig(&planes, bb);
        let (has_peers, dm_l, dm_a, dm_c) = peer_luma_deltas(cands, &stats, i);
        let chk_on = compute_chk_on(&planes, bb, st.accent as f64);
        let state_cues4 = [focus_sig, st.contrast as f64, dm_l + dm_a * 2.0, chk_on];
        let geom12 = normalize_bbox_aspect_div(bb, win_frame, 16.0, false);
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
            if in_popover[i] { 1.0 } else { 0.0 },
        ];
        for s_idx in 0..k {
            rows.push(l0_encode::encode_widget_state_64(
                s_idx,
                state_cues4,
                geom12,
                vis8,
                ctx8,
                &ocr_f,
                vis_tail6,
                projs[i],
            ));
        }
    }
    let scores = l0_score::score_batch_64(state_model, &rows).map_err(|e| e.to_string())?;
    let mut out = Vec::with_capacity(n);
    for i in 0..n {
        let mut sc_map = BTreeMap::new();
        let mut flags = [false; 4];
        for (j, &sname) in WIDGET_STATES.iter().enumerate() {
            let sc = scores[i * k + j];
            let thr = state_thresholds.get_flat(sname).unwrap_or(0.0);
            flags[j] = sc > thr;
            sc_map.insert(sname.to_string(), (sc * 10000.0).round() / 10000.0);
        }
        out.push(WidgetStateInfo {
            focused: flags[0],
            disabled: flags[1],
            enabled: !flags[1],
            unfocused: !flags[0],
            selected: flags[2],
            unselected: !flags[2],
            checked: flags[3],
            unchecked: !flags[3],
            scores: sc_map,
            model_used: model_name.to_string(),
        });
    }
    Ok(out)
}

fn hier_chip_score(
    ctx: &HierControlsCtx<'_>,
    state: HierStage,
) -> Result<ControlFlow<HierControlsOutput, HierStage>, String> {
    let HierStage::Encoded {
        projs,
        vis8,
        accents,
        has_btn_box,
        ocr_feats,
        ocr_texts,
        src_flags,
        geom12,
    } = state
    else {
        return Err("HIER_EXPECTED_ENCODED".into());
    };
    let n = ctx.cands.len();
    if n == 0 {
        return Ok(Break(HierControlsOutput {
            engine: ctx.policy_spec.schema_version.to_string(),
            model_used: ctx.model_label.to_string(),
            roles: BTreeMap::new(),
            candidate_count: 0,
            button_groups_count: 0,
        }));
    }

    // 1. Coarse family scores for all candidates
    let coarse_classes = gui_tables::COARSE_CLASSES;
    let mut coarse_scores = vec![[0.0f64; 4]; n];
    for (ci, _) in coarse_classes.iter().enumerate() {
        let vecs: Vec<[f64; 64]> = (0..n)
            .map(|i| l0_encode::encode_base_64(ci, geom12[i], vis8[i], &ocr_feats[i], src_flags[i], projs[i]))
            .collect();
        let sc = l0_score::score_batch_64(ctx.coarse_model, &vecs).map_err(|e| e.to_string())?;
        for i in 0..n {
            coarse_scores[i][ci] = sc[i];
        }
    }

    // 2. Stage-1 predicted button groups -> relational slots 5..=7
    let btn_ci = coarse_classes.iter().position(|&c| c == "button").unwrap_or(1);
    let groups = if ctx.policy_spec.button_group_relational {
        let pool: Vec<usize> = (0..n)
            .filter(|&i| coarse_scores[i][btn_ci] > ctx.policy_spec.button_group_coarse_thr)
            .collect();
        cluster_button_groups(ctx.cands, &pool, &accents, &has_btn_box)
    } else {
        Vec::new()
    };
    let btn_rel = compute_button_relational(ctx.cands, &groups);

    // 3. Fine scores per target role family
    let input_roles = ["search_box", "text_input"];
    let button_roles = ["btn_confirm_agree", "btn_cancel", "btn_deny_reject", "btn_send", "btn_close"];
    let mut fine_map: HashMap<&'static str, Vec<f64>> = HashMap::new();
    for (fi, &rname) in input_roles.iter().enumerate() {
        let vecs: Vec<[f64; 64]> = (0..n)
            .map(|i| l0_encode::encode_base_64(fi, geom12[i], vis8[i], &ocr_feats[i], src_flags[i], projs[i]))
            .collect();
        fine_map.insert(rname, l0_score::score_batch_64(ctx.fine_input_model, &vecs).map_err(|e| e.to_string())?);
    }
    for (fi, &rname) in button_roles.iter().enumerate() {
        let vecs: Vec<[f64; 64]> = (0..n)
            .map(|i| {
                let base = l0_encode::encode_base_64(fi, geom12[i], vis8[i], &ocr_feats[i], src_flags[i], projs[i]);
                l0_encode::encode_with_button_rel(base, btn_rel[i].0, btn_rel[i].1, btn_rel[i].2)
            })
            .collect();
        fine_map.insert(rname, l0_score::score_batch_64(ctx.fine_button_model, &vecs).map_err(|e| e.to_string())?);
    }
    let list_ci = coarse_classes.iter().position(|&c| c == "list_item").unwrap_or(2);
    fine_map.insert("list_item", (0..n).map(|i| coarse_scores[i][list_ci]).collect());

    // Optional widget state annotation
    let cand_states = if let (Some(sm), Some(sp), Some(st)) = (ctx.state_model, ctx.state_pca, ctx.state_thresholds) {
        let boxes: Vec<BBox> = ctx.cands.iter().map(|c| c.bbox).collect();
        let in_pop = vec![false; n];
        Some(predict_states_for_boxes(
            ctx.img,
            ctx.win_frame,
            &boxes,
            &ocr_texts,
            &in_pop,
            ctx.embeddings,
            sm,
            sp,
            st,
            ctx.state_model_name,
        )?)
    } else {
        None
    };

    // Build exclusion mask for failed_bboxes
    let avail_idxs: Vec<usize> = (0..n)
        .filter(|&i| !ctx.failed_bboxes.contains(&ctx.cands[i].bbox))
        .collect();
    let f_coarse: Vec<[f64; 4]> = avail_idxs.iter().map(|&i| coarse_scores[i]).collect();

    let mut roles_out = BTreeMap::new();
    for &role in ctx.roles {
        let Some(&(_, coarse_name)) = gui_tables::FINE_TO_COARSE.iter().find(|&&(f, _)| f == role) else {
            continue;
        };
        let Some(&target_ci) = coarse_classes.iter().position(|&c| c == coarse_name).as_ref() else {
            continue;
        };
        let Some((cs, cr, fs, fb)) = ctx.thresholds.hier_thresholds(coarse_name, role) else {
            return Err(format!("HIER_MISSING_THRESHOLD: coarse={coarse_name} fine={role}"));
        };
        let fine_all = fine_map.get(role).ok_or_else(|| format!("HIER_MISSING_FINE_SCORES: {role}"))?;
        let f_fine: Vec<f64> = avail_idxs.iter().map(|&i| fine_all[i]).collect();
        let hpol = HierScorePolicy::from_spec(ctx.policy_spec, target_ci, cs, cr, fs, fb);
        let mut dec: HierDecision = l0_score::eval_hier_backtrack(&f_coarse, &f_fine, &hpol)
            .map_err(|e| e.to_string())?;

        // Horizontal button-partner backtrack recovery matching hier_infer.py:452-472
        if !dec.accepted
            && ctx.policy_spec.button_partner_backtrack
            && coarse_name == "button"
            && dec.trigger == "PASS1_FINE_REJECTED"
            && dec.index < avail_idxs.len()
        {
            let orig_rejected = avail_idxs[dec.index];
            let bb0 = ctx.cands[orig_rejected].bbox;
            let cy0 = bb0.center_f64().1;
            let mut best_partner: Option<(usize, f64, f64)> = None;
            for (ai, &ci) in avail_idxs.iter().enumerate() {
                if ci == orig_rejected {
                    continue;
                }
                let bc = ctx.cands[ci].bbox;
                if (bc.w <= 24 && bc.h <= 24) || !(36..=480).contains(&bc.w) || !(18..=58).contains(&bc.h) {
                    continue;
                }
                let cy1 = bc.center_f64().1;
                let hgap = (bb0.x.max(bc.x) - bb0.x2().min(bc.x2())).max(0) as f64;
                let hr = bc.h as f64 / bb0.h.max(1) as f64;
                if (cy0 - cy1).abs() <= 16.0 && hgap <= 80.0 && (0.6..=1.6).contains(&hr) && coarse_scores[ci][btn_ci] > -2.5 {
                    let fsc = fine_all[ci];
                    let csc = coarse_scores[ci][btn_ci];
                    if fsc > fb && (csc + fsc) >= ctx.policy_spec.joint_backtrack_min_sum {
                        if best_partner.map_or(true, |(_, bf, _)| fsc > bf) {
                            best_partner = Some((ai, fsc, csc));
                        }
                    }
                }
            }
            if let Some((ai, fsc, csc)) = best_partner {
                dec = HierDecision {
                    status: HierStatus::Pass2BacktrackRecovered,
                    accepted: true,
                    pass_used: 2,
                    index: ai,
                    coarse_score: csc,
                    fine_score: fsc,
                    trigger: "BUTTON_PARTNER_BACKTRACK",
                };
            }
        }

        let status_str = match dec.status {
            HierStatus::Pass1Hit => "PASS1_HIT",
            HierStatus::Pass2BacktrackRecovered => "PASS2_BACKTRACK_RECOVERED",
            HierStatus::RejectedAbsent => "REJECTED_ABSENT",
        };
        let thr = if dec.pass_used <= 1 { fs } else { fb };
        if dec.index < avail_idxs.len() {
            let orig_idx = avail_idxs[dec.index];
            let c = &ctx.cands[orig_idx];
            let ct = if dec.accepted { Some(l0_geom::resolve_click_target(c.bbox)) } else { None };
            let st = cand_states.as_ref().and_then(|v| v.get(orig_idx).cloned());
            roles_out.insert(
                role.to_string(),
                RolePrediction {
                    engine: ctx.policy_spec.schema_version.to_string(),
                    role: role.to_string(),
                    bbox: Some(c.bbox),
                    click_target: ct,
                    score: dec.fine_score,
                    threshold: thr,
                    above_threshold: dec.accepted,
                    model_used: ctx.model_label.to_string(),
                    src: Some(c.src.to_string()),
                    coarse_family: Some(coarse_name.to_string()),
                    coarse_score: Some(dec.coarse_score),
                    fine_score: Some(dec.fine_score),
                    pass_used: dec.pass_used,
                    status: status_str.to_string(),
                    region: assign_region_for_bbox(c.bbox, ctx.regions).to_string(),
                    ocr_text: ocr_texts[orig_idx].clone(),
                    state: st,
                },
            );
        } else {
            roles_out.insert(
                role.to_string(),
                RolePrediction {
                    engine: ctx.policy_spec.schema_version.to_string(),
                    role: role.to_string(),
                    bbox: None,
                    click_target: None,
                    score: -99.0,
                    threshold: thr,
                    above_threshold: false,
                    model_used: ctx.model_label.to_string(),
                    src: None,
                    coarse_family: Some(coarse_name.to_string()),
                    coarse_score: None,
                    fine_score: None,
                    pass_used: 0,
                    status: "REJECTED_ABSENT".to_string(),
                    region: "main_content".to_string(),
                    ocr_text: String::new(),
                    state: None,
                },
            );
        }
    }

    Ok(Break(HierControlsOutput {
        engine: ctx.policy_spec.schema_version.to_string(),
        model_used: ctx.model_label.to_string(),
        roles: roles_out,
        candidate_count: n,
        button_groups_count: groups.len(),
    }))
}

/// Circuit 2: `l1.hier_controls` (`l0.pixel_stats -> l0.ocr_spatial -> l0.pca_encode64 -> l0.nnbin_score`).
pub fn hier_controls_chain<'a>() -> StaticChain<HierControlsCtx<'a>, HierStage, HierControlsOutput, 4> {
    StaticChain::bind_chips(
        "l1.hier_controls",
        "window",
        "controls",
        [
            Chip::new("l0.pixel_stats", "window", "pixel", Effect::Pure, hier_chip_pixel),
            Chip::new("l0.ocr_spatial", "pixel", "ocr", Effect::Pure, hier_chip_ocr),
            Chip::new("l0.pca_encode64", "ocr", "encoded", Effect::Pure, hier_chip_encode),
            Chip::new("l0.nnbin_score", "encoded", "controls", Effect::Pure, hier_chip_score),
        ],
    )
}

/// Helper for callers needing default hierarchical-v4 policy spec.
#[inline]
pub fn default_hier_policy() -> &'static HierPolicySpec {
    &HIER_POLICY_V4
}

// ===========================================================================
// 3. L1 Circuit: `l1.ext_widgets_state`
//    Chips: l0.pixel_stats -> l0.ocr_spatial -> l0.pca_encode64 -> l0.nnbin_score
// ===========================================================================

#[derive(Clone, Debug, PartialEq)]
pub struct ExtCand {
    pub bbox: BBox,
    pub hint: &'static str,
    pub ocr_text: String,
    pub in_popover: bool,
    pub tab_peers: u8,
}

fn ext_hint_priority(h: &str) -> i32 {
    match h {
        "menu_item" | "toggle_checkbox" | "checkbox" => 4,
        "dropdown_select" | "tab_item" => 3,
        _ => 0,
    }
}

fn detect_menu_popover(
    planes: &GrayHsvPlanes,
    ocr_items: &[OcrItem<'_>],
) -> Option<(BBox, Vec<usize>)> {
    let (w, h) = (planes.w, planes.h);
    if h <= 420 || w <= 160 {
        return None;
    }
    let menu_ocr: Vec<usize> = ocr_items
        .iter()
        .enumerate()
        .filter(|(_, it)| it.cy >= 34.0 && it.cy <= 620.0 && it.bbox.w <= 240)
        .map(|(i, _)| i)
        .collect();
    if menu_ocr.len() < 5 {
        return None;
    }
    let y_start = 50usize;
    let y_end = 420usize.min(h);
    let band_h = (y_end - y_start) as f64;
    let mut col_mean = vec![0.0f64; w.saturating_sub(1)];
    let mut col_cov = vec![0.0f64; w.saturating_sub(1)];
    for x in 0..w.saturating_sub(1) {
        let mut s = 0.0f64;
        let mut c = 0usize;
        for y in y_start..y_end {
            let d = (planes.gray[y * w + x + 1] as i32 - planes.gray[y * w + x] as i32).abs() as f64;
            s += d;
            if d >= 1.5 { c += 1; }
        }
        col_mean[x] = s / band_h;
        col_cov[x] = c as f64 / band_h;
    }
    let mut groups: Vec<usize> = Vec::new();
    for x in 10..w.saturating_sub(10) {
        if col_mean[x] >= 2.2 && col_cov[x] >= 0.72 {
            if let Some(last) = groups.last_mut() {
                if x - *last <= 6 {
                    if col_mean[x] > col_mean[*last] {
                        *last = x;
                    }
                    continue;
                }
            }
            groups.push(x);
        }
    }
    if groups.len() < 2 {
        return None;
    }
    let mut best: Option<(f64, BBox, Vec<usize>)> = None;
    for (gi, &lx) in groups.iter().enumerate() {
        let lm_end = (lx + 7).min(w.saturating_sub(1));
        let l_margin: f64 = ((lx + 3).min(lm_end)..lm_end).map(|x| col_mean[x]).sum::<f64>()
            / lm_end.saturating_sub((lx + 3).min(lm_end)).max(1) as f64;
        if l_margin > 2.5 {
            continue;
        }
        for &rx in &groups[gi + 1..] {
            let pw = rx - lx;
            if !(140..=420).contains(&pw) {
                continue;
            }
            let rm_lo = rx.saturating_sub(6);
            let rm_hi = rx.saturating_sub(2).max(rm_lo + 1).min(w.saturating_sub(1));
            let r_margin: f64 = (rm_lo..rm_hi).map(|x| col_mean[x]).sum::<f64>()
                / rm_hi.saturating_sub(rm_lo).max(1) as f64;
            if r_margin > 2.5 {
                continue;
            }
            let mut top_patch = Vec::new();
            for y in 34..140usize.min(h) {
                top_patch.extend_from_slice(&planes.gray[y * w + lx + 4..y * w + rx - 4]);
            }
            if top_patch.is_empty() || median_u8(&top_patch) < 222.0 {
                continue;
            }
            let inside: Vec<usize> = menu_ocr
                .iter()
                .copied()
                .filter(|&i| {
                    let it = &ocr_items[i];
                    it.cx >= (lx + 2) as f64 && it.cx <= (rx - 2) as f64
                })
                .collect();
            if inside.len() < 6 {
                continue;
            }
            let mut ys: Vec<f64> = inside.iter().map(|&i| ocr_items[i].cy).collect();
            ys.sort_by(|a, b| a.total_cmp(b));
            let mut y_rows: Vec<(f64, usize)> = Vec::new();
            for yv in &ys {
                if let Some((sum, cnt)) = y_rows.last_mut() {
                    if (yv - *sum / *cnt as f64).abs() <= 9.0 {
                        *sum += yv;
                        *cnt += 1;
                        continue;
                    }
                }
                y_rows.push((*yv, 1));
            }
            if ys[0] <= 62.0 {
                let y_bot = (ys.last().copied().unwrap_or(62.0) + 22.0).min(h.saturating_sub(40) as f64) as i32;
                let sc = y_rows.len() as f64 * 3.0 - pw as f64 * 0.05 + 18.0;
                if best.as_ref().map_or(true, |(bs, _, _)| sc > *bs) {
                    best = Some((sc, BBox::new(lx as i32, 29, pw as i32, (y_bot - 29).max(20)), inside));
                }
            }
        }
    }
    best.map(|(_, b, inside)| (b, inside))
}

/// Pure extended widget proposer mirroring `item2_pipeline.py:propose_ext_widgets`.
pub fn propose_ext_cands(
    img: RgbImage<'_>,
    win_frame: BBox,
    ocr_items: &[OcrItem<'_>],
) -> Vec<ExtCand> {
    if !img.is_valid() || img.width == 0 || img.height == 0 {
        return Vec::new();
    }
    let iw = img.width as i32;
    let ih = img.height as i32;
    let Some((wx1, wy1, wx2, wy2)) = clamp_bbox_usize(img, win_frame) else {
        return Vec::new();
    };
    let ww = (wx2 - wx1) as i32;
    let wh = (wy2 - wy1) as i32;
    let full = GrayHsvPlanes::from_image(img);
    let pol = PixelStatsPolicy::default();
    let mut raw: Vec<ExtCand> = Vec::new();
    macro_rules! push {
        ($x:expr, $y:expr, $w:expr, $h:expr, $hint:expr, $text:expr, $in_pop:expr, $peers:expr) => {
            raw.push(ExtCand {
                bbox: clamp_box_to_img($x, $y, $w, $h, iw, ih, 10),
                hint: $hint,
                ocr_text: $text,
                in_popover: $in_pop,
                tab_peers: $peers,
            });
        };
    }

    // 1. Native floating menu popover & menu_item rows
    if let Some((pbox, inside)) = detect_menu_popover(&full, ocr_items) {
        let mut sorted = inside;
        sorted.sort_by(|&a, &b| ocr_items[a].cy.total_cmp(&ocr_items[b].cy));
        let mut rows: Vec<(f64, Vec<usize>)> = Vec::new();
        for idx in sorted {
            let icy = ocr_items[idx].cy;
            if let Some((sum, r)) = rows.last_mut() {
                if (icy - *sum / r.len() as f64).abs() <= 9.0 {
                    *sum += icy;
                    r.push(idx);
                    continue;
                }
            }
            rows.push((icy, vec![idx]));
        }
        let n_rows = rows.len().min(u8::MAX as usize) as u8;
        for (sum, mut r) in rows {
            let cy = (sum / r.len() as f64).round() as i32;
            r.sort_by_key(|&i| ocr_items[i].bbox.x);
            let txt = r
                .iter()
                .map(|&i| ocr_items[i].text.trim())
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
                .join(" ");
            let y1 = (cy - 11).max(pbox.y + 4);
            push!(pbox.x + 6, y1, pbox.w - 12, 22, "menu_item", txt, true, n_rows);
        }
    }

    // Window ROI masks
    let cw = wx2 - wx1;
    let ch = wy2 - wy1;
    let cn = cw * ch;
    let mut crop_g = Vec::with_capacity(cn);
    let mut m_on = vec![0u8; cn];
    let mut m_off = vec![0u8; cn];
    let mut m_pill = vec![0u8; cn];
    let mut m_chev = vec![0u8; cn];
    let mut m_sel = vec![0u8; cn];
    let mut m_seg = vec![0u8; cn];
    for y in 0..ch {
        let fy = wy1 + y;
        for x in 0..cw {
            let fx = wx1 + x;
            let fi = fy * full.w + fx;
            let li = y * cw + x;
            let g = full.gray[fi];
            let hh = full.hsv_h[fi];
            let ss = full.hsv_s[fi];
            let vv = full.hsv_v[fi];
            crop_g.push(g);
            if ((95..=128).contains(&hh) && ss >= 120 && vv >= 130)
                || ((48..=88).contains(&hh) && ss >= 100 && vv >= 110)
            {
                m_on[li] = 255;
            }
            if (202..=235).contains(&g) && ss <= 18 { m_off[li] = 255; }
            if (208..=238).contains(&g) && ss <= 18 { m_pill[li] = 255; }
            if (210..=244).contains(&g) && ss <= 18 { m_chev[li] = 255; }
            if (95..=125).contains(&hh) && ss >= 110 && vv >= 130 { m_sel[li] = 255; }
            if (214..=250).contains(&g) && ss <= 18 { m_seg[li] = 255; }
        }
    }

    // 2. Toggle switches & square checkboxes
    for (x, y, w, h, _) in connected_components(&m_on, cw, ch) {
        let asp = w as f64 / h.max(1) as f64;
        if (28..=56).contains(&w) && (14..=28).contains(&h) && (1.4..=2.8).contains(&asp) {
            push!(wx1 as i32 + x as i32, wy1 as i32 + y as i32, w as i32, h as i32, "toggle_checkbox", String::new(), false, 0);
        }
        if (13..=23).contains(&w) && (13..=23).contains(&h) && (0.78..=1.28).contains(&asp) {
            if mask_fill_ratio(&m_on, cw, x, y, w, h) >= 0.55 {
                let mut white = 0usize;
                let mut tot = 0usize;
                for yy in (y + 3)..(y + h.saturating_sub(3)).max(y + 4).min(ch) {
                    for xx in (x + 3)..(x + w.saturating_sub(3)).max(x + 4).min(cw) {
                        if crop_g[yy * cw + xx] >= 210 { white += 1; }
                        tot += 1;
                    }
                }
                let wr = white as f64 / tot.max(1) as f64;
                if tot > 0 && (0.08..=0.45).contains(&wr) {
                    push!(wx1 as i32 + x as i32, wy1 as i32 + y as i32, w as i32, h as i32, "toggle_checkbox", String::new(), false, 0);
                }
            }
        }
    }
    for (x, y, w, h, _) in connected_components(&m_off, cw, ch) {
        let asp = w as f64 / h.max(1) as f64;
        if (28..=56).contains(&w) && (14..=28).contains(&h) && (1.4..=2.8).contains(&asp) {
            let bb = BBox::new(wx1 as i32 + x as i32, wy1 as i32 + y as i32, w as i32, h as i32);
            if l0_pixel::toggle_thumb_score(img, bb, &pol) >= 0.5 {
                push!(bb.x, bb.y, bb.w, bb.h, "toggle_checkbox", String::new(), false, 0);
            }
        }
    }
    // Unchecked gray square checkboxes aligned vertically with checked checkboxes (14..18px)
    let mut checked_xs: Vec<i32> = raw
        .iter()
        .filter(|c| c.hint == "toggle_checkbox" && c.bbox.w <= 24)
        .map(|c| c.bbox.x)
        .collect();
    checked_xs.sort_unstable();
    checked_xs.dedup();
    for ref_x in checked_xs {
        if ref_x < 0 {
            continue;
        }
        let rx_u = ref_x as usize;
        let y_start = wy1 + 10;
        let y_end = wy2.saturating_sub(20);
        for yy in (y_start..y_end).step_by(2) {
            let mut matched_sz: Option<usize> = None;
            for sz in [14usize, 16, 18] {
                if yy + sz >= full.h || rx_u + sz >= full.w {
                    continue;
                }
                let mut hits = 0usize;
                for dy in 0..sz {
                    let row = (yy + dy) * full.w;
                    for dx in 0..sz {
                        let idx = row + rx_u + dx;
                        let g = full.gray[idx];
                        let s = full.hsv_s[idx];
                        if (204..=238).contains(&g) && s < 18 {
                            hits += 1;
                        }
                    }
                }
                if hits as f64 / (sz * sz) as f64 >= 0.58 {
                    let lx = ref_x.saturating_sub(5) as usize;
                    let rx_bg = (rx_u + sz + 4).min(full.w.saturating_sub(1));
                    let l_bg = col_median_u8(&full.gray, full.w, yy + 2, yy + sz - 2, lx);
                    let r_bg = col_median_u8(&full.gray, full.w, yy + 2, yy + sz - 2, rx_bg);
                    if l_bg >= 236.0 && r_bg >= 236.0 {
                        matched_sz = Some(sz);
                        break;
                    }
                }
            }
            if let Some(sz) = matched_sz {
                let yy_i = yy as i32;
                if !raw
                    .iter()
                    .any(|c| (c.bbox.x - ref_x).abs() <= 6 && (c.bbox.y - yy_i).abs() <= 10)
                {
                    push!(ref_x, yy_i, sz as i32, sz as i32, "toggle_checkbox", String::new(), false, 0);
                }
            }
        }
    }
    // Standalone pale gray square checkboxes immediately left of short OCR labels
    for it in ocr_items {
        let txt = it.text.trim();
        let clen = txt.chars().count();
        if !(1..=8).contains(&clen) {
            continue;
        }
        let ix = it.bbox.x;
        let icy = it.cy.round() as i32;
        if ix < wx1 as i32 + 30 || ix > wx2 as i32 || icy < wy1 as i32 + 40 || icy > wy2 as i32 - 12 {
            continue;
        }
        let cx1 = ix - 22;
        let cy1 = icy - 9;
        if cx1 < wx1 as i32 || cy1 < wy1 as i32 || cy1 + 18 >= ih {
            continue;
        }
        let mut hits = 0usize;
        let mut pvals = Vec::with_capacity(324);
        for yy in cy1 as usize..(cy1 + 18) as usize {
            for xx in cx1 as usize..(cx1 + 18) as usize {
                let g = full.gray[yy * full.w + xx];
                let s = full.hsv_s[yy * full.w + xx];
                pvals.push(g);
                if (218..=246).contains(&g) && s < 14 {
                    hits += 1;
                }
            }
        }
        if hits as f64 / 324.0 >= 0.72 {
            let lx = (cx1 - 6).max(0) as usize;
            let l_bg = col_median_u8(&full.gray, full.w, (cy1 + 3) as usize, (cy1 + 15) as usize, lx);
            if l_bg - median_u8(&pvals) >= 5.0
                && !raw.iter().any(|c| (c.bbox.x - cx1).abs() <= 8 && (c.bbox.y - cy1).abs() <= 8)
            {
                push!(cx1, cy1, 18, 18, "toggle_checkbox", txt.to_string(), false, 0);
            }
        }
    }

    // 3. Dropdown selects
    let ocr_pol = OcrSpatialPolicy::default();
    for it in ocr_items {
        if it.cx < wx1 as f64 || it.cx > wx2 as f64 || it.cy < wy1 as f64 || it.cy > wy2 as f64 {
            continue;
        }
        let txt = it.text.trim();
        if txt.chars().count() > 18 || it.bbox.h > 24 {
            continue;
        }
        let bx1 = (it.bbox.x - 8).max(wx1 as i32);
        let bx2 = (it.bbox.x2() + 26).min(wx2 as i32);
        let by1 = (it.cy as i32 - 12).max(wy1 as i32);
        let by2 = (it.cy as i32 + 12).min(wy2 as i32);
        let bb = BBox::new(bx1, by1, bx2 - bx1, by2 - by1);
        if (40..=190).contains(&bb.w) && l0_pixel::right_chevron_score(img, bb, &pol) >= 0.15 {
            if it.cx > wx1 as f64 + ww as f64 * 0.30 || (ww <= 650 && it.cy <= wy1 as f64 + 70.0) {
                push!(bb.x, bb.y, bb.w, bb.h, "dropdown_select", txt.to_string(), false, 0);
            }
        }
    }
    for (x, y, w, h, _) in connected_components(&m_pill, cw, ch) {
        if (40..=340).contains(&w) && (18..=36).contains(&h) {
            let bb = BBox::new(wx1 as i32 + x as i32, wy1 as i32 + y as i32, w as i32, h as i32);
            if l0_pixel::right_chevron_score(img, bb, &pol) >= 0.12 {
                let txt = l0_ocr::attach_ocr_text(bb, ocr_items, &OcrSpatialPolicy { attach_pad: 4, ..ocr_pol });
                push!(bb.x, bb.y, bb.w, bb.h, "dropdown_select", txt, false, 0);
            }
        }
    }
    for (x, y, w, h, _) in connected_components(&m_chev, cw, ch) {
        let asp = w as f64 / h.max(1) as f64;
        if (16..=26).contains(&w) && (16..=26).contains(&h) && (0.78..=1.28).contains(&asp) {
            if x as f64 >= ww as f64 * 0.72 && (wy1 + y) >= wy1 + 40 && (wy1 + y) <= wy2.saturating_sub(14) {
                let mut dark = 0usize;
                let mut tot = 0usize;
                for yy in (y + 3)..(y + h.saturating_sub(3)).min(ch) {
                    for xx in (x + 3)..(x + w.saturating_sub(3)).min(cw) {
                        if crop_g[yy * cw + xx] <= 135 { dark += 1; }
                        tot += 1;
                    }
                }
                let dr = dark as f64 / tot.max(1) as f64;
                if tot > 0 && (0.03..=0.35).contains(&dr) {
                    let bx = (wx1 as i32 + x as i32 - 62).max(wx1 as i32 + (ww as f64 * 0.55) as i32);
                    push!(bx, wy1 as i32 + y as i32 - 2, wx1 as i32 + (x + w) as i32 + 2 - bx, h as i32 + 4, "dropdown_select", String::new(), false, 0);
                }
            }
        }
    }
    let tb_h = ch.min(110);
    let edges_tb = l0_pixel::canny_edges(&crop_g[..cw * tb_h], cw, tb_h, 10, 40);
    let dil_tb = morph_rect(&edges_tb, cw, tb_h, 2, 2, true);
    for (x, y, w, h, _) in connected_components(&dil_tb, cw, tb_h) {
        let asp = w as f64 / h.max(1) as f64;
        if (42..=96).contains(&w) && (20..=42).contains(&h) && (1.25..=3.1).contains(&asp) {
            let bb = BBox::new(wx1 as i32 + x as i32, wy1 as i32 + y as i32, w as i32, h as i32);
            if l0_pixel::right_chevron_score(img, bb, &pol) >= 0.08 {
                push!(bb.x, bb.y, bb.w, bb.h, "dropdown_select", String::new(), false, 0);
            }
        }
    }

    // 4. Tab items & segmented controls (OCR strips)
    let mut y_bins: BTreeMap<i32, Vec<usize>> = BTreeMap::new();
    for (i, it) in ocr_items.iter().enumerate() {
        if it.cx < wx1 as f64 || it.cx > wx2 as f64 || it.cy < wy1 as f64 || it.cy > wy1 as f64 + wh as f64 * 0.78 {
            continue;
        }
        let t = it.text.trim();
        if t.is_empty() || t.chars().count() > 16 || matches!(t, "+" | "＋" | "-" | "×" | "x" | "<" | ">" | "＜" | "＞") {
            continue;
        }
        let yk = (it.cy / 8.0).round() as i32;
        if let Some(&hit_k) = y_bins.keys().find(|&&k| (k - yk).abs() <= 1) {
            y_bins.get_mut(&hit_k).unwrap().push(i);
        } else {
            y_bins.insert(yk, vec![i]);
        }
    }
    for mut idxs in y_bins.into_values() {
        if !(2..=5).contains(&idxs.len()) {
            continue;
        }
        idxs.sort_by(|&a, &b| ocr_items[a].cx.total_cmp(&ocr_items[b].cx));
        let xs: Vec<f64> = idxs.iter().map(|&i| ocr_items[i].cx).collect();
        if xs.last().unwrap() - xs.first().unwrap() < 100.0 {
            continue;
        }
        let mut cys: Vec<f32> = idxs.iter().map(|&i| ocr_items[i].cy as f32).collect();
        let y_mid = median_f32(&mut cys).round() as i32;
        let k = idxs.len();
        if k == 2 && (xs[1] - xs[0]) >= 140.0 {
            let half = (((ww as f64 * 0.45).min(xs[1] - xs[0])) * 0.5) as i32;
            for i in idxs {
                let cx = ocr_items[i].cx.round() as i32;
                push!(cx - half, y_mid - 13, half * 2, 26, "tab_item", ocr_items[i].text.trim().to_string(), false, 2);
            }
        } else if k >= 3 {
            let mut gaps: Vec<f32> = (0..k - 1).map(|j| (xs[j + 1] - xs[j]) as f32).collect();
            let min_g = gaps.iter().copied().fold(f32::INFINITY, f32::min);
            let max_g = gaps.iter().copied().fold(0.0_f32, f32::max);
            if max_g <= min_g * 1.35 && min_g >= 90.0 {
                let seg_w = median_f32(&mut gaps).round() as i32;
                for i in idxs {
                    let cx = ocr_items[i].cx.round() as i32;
                    let tx = (cx - seg_w / 2).max(wx1 as i32 + 6);
                    let tw = seg_w.min(wx2 as i32 - tx - 6).max(10);
                    push!(tx, y_mid - 14, tw, 28, "tab_item", ocr_items[i].text.trim().to_string(), false, k as u8);
                }
            }
        }
    }

    // Visual segmented controls
    for (x, y, w, h, _) in connected_components(&m_sel, cw, ch) {
        if (42..=96).contains(&w) && (32..=62).contains(&h) {
            push!(wx1 as i32 + x as i32, wy1 as i32 + y as i32, w as i32, h as i32, "tab_item", String::new(), false, 3);
            for dx in [-(w as i32) - 10, w as i32 + 10] {
                let nx = wx1 as i32 + x as i32 + dx;
                if nx >= wx1 as i32 + 180 && nx <= wx2 as i32 - w as i32 {
                    push!(nx, wy1 as i32 + y as i32, w as i32, h as i32, "tab_item", String::new(), false, 3);
                }
            }
        }
        if (64..=280).contains(&w) && (18..=34).contains(&h) && y as f64 <= wh as f64 * 0.72 {
            let bx = wx1 as i32 + x as i32;
            let by = wy1 as i32 + y as i32;
            push!(bx, by, w as i32, h as i32, "tab_item", String::new(), false, 2);
            if bx + 2 * w as i32 <= wx2 as i32 + 12 {
                push!(bx + w as i32, by, w as i32, h as i32, "tab_item", String::new(), false, 2);
            }
            if bx - w as i32 >= wx1 as i32 {
                push!(bx - w as i32, by, w as i32, h as i32, "tab_item", String::new(), false, 2);
            }
        }
        let asp = w as f64 / h.max(1) as f64;
        if (16..=30).contains(&w) && (16..=28).contains(&h) && (0.68..=1.35).contains(&asp) && y <= 150 && x as f64 >= ww as f64 * 0.35 {
            for gi in 0..4i32 {
                let nx = wx1 as i32 + x as i32 + gi * w as i32;
                if nx + w as i32 <= wx2 as i32 {
                    push!(nx, wy1 as i32 + y as i32, w as i32, h as i32, "tab_item", String::new(), false, 4);
                }
            }
        }
    }
    for (src, src_h) in [(&m_seg[..], ch), (&dil_tb[..], tb_h)] {
        for (x, y, w, h, _) in connected_components(src, cw, src_h) {
            let asp = w as f64 / h.max(1) as f64;
            if (74..=175).contains(&w) && (18..=44).contains(&h) && (2.6..=6.5).contains(&asp) && y <= 160 {
                let sw = (w / 4) as i32;
                for gi in 0..4i32 {
                    push!(wx1 as i32 + x as i32 + gi * sw, wy1 as i32 + y as i32, sw, h as i32, "tab_item", String::new(), false, 4);
                }
            }
        }
    }

    // Deduplicate via l0_geom::nms_merge_boxes item2 preset (iou >= 0.52)
    let mut gcands: Vec<GeomCand> = raw
        .iter()
        .enumerate()
        .map(|(i, c)| GeomCand::new(c.bbox, ext_hint_priority(c.hint), 0.0, i as u32, 0))
        .collect();
    let kept = l0_geom::nms_merge_boxes(&mut gcands, &GeomNmsPolicy::item2());
    kept.into_iter().map(|i| raw[i].clone()).collect()
}

fn normalize_bbox_aspect_div(b: BBox, win: BBox, aspect_cap: f64, use_max_dim_aspect: bool) -> [f64; 12] {
    let mut g = l0_geom::normalize_bbox_rel_f64(b, win);
    let raw_asp = if use_max_dim_aspect {
        b.w.max(b.h) as f64 / b.w.min(b.h).max(1) as f64
    } else {
        b.w as f64 / b.h.max(1) as f64
    };
    g[6] = raw_asp.min(aspect_cap) / aspect_cap;
    g
}

fn compute_focus_sig(planes: &GrayHsvPlanes, bb: BBox) -> f64 {
    let iw = planes.w as i32;
    let ih = planes.h as i32;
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
        let i = y * planes.w + x;
        (92..=130).contains(&planes.hsv_h[i]) && planes.hsv_s[i] >= 45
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
    // Check crisp vertical caret inside inner crop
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

fn peer_luma_deltas(boxes: &[BBox], stats: &[LumaStats], idx: usize) -> (bool, f64, f64, f64) {
    let bb = boxes[idx];
    let (_, bcy) = bb.center_f64();
    let mut sum_l = 0.0f64;
    let mut sum_a = 0.0f64;
    let mut sum_c = 0.0f64;
    let mut cnt = 0usize;
    for (j, &ob) in boxes.iter().enumerate() {
        if j == idx {
            continue;
        }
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
    if cnt == 0 {
        (false, 0.0, 0.0, 0.0)
    } else {
        let cf = cnt as f64;
        (
            true,
            stats[idx].mean as f64 - sum_l / cf,
            stats[idx].accent as f64 - sum_a / cf,
            stats[idx].contrast as f64 - sum_c / cf,
        )
    }
}

fn compute_chk_on(planes: &GrayHsvPlanes, bb: BBox, accent: f64) -> f64 {
    if (12..=56).contains(&bb.w) && (12..=28).contains(&bb.h) {
        return if accent >= 0.25 { 1.0 } else { 0.0 };
    }
    if bb.w >= 120 && bb.h <= 30 {
        let iw = planes.w as i32;
        let ih = planes.h as i32;
        let x1 = bb.x.clamp(0, iw) as usize;
        let y1 = bb.y.clamp(0, ih) as usize;
        let x2 = bb.x2().clamp(0, iw).min(x1 as i32 + 22) as usize;
        let y2 = bb.y2().clamp(0, ih) as usize;
        let mut dark = 0usize;
        let mut tot = 0usize;
        for y in y1..y2 {
            for x in x1..x2 {
                if planes.gray[y * planes.w + x] <= 110 { dark += 1; }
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

#[derive(Clone, Debug, PartialEq)]
pub struct ExtWidgetHit {
    pub widget_type: String,
    pub bbox: BBox,
    pub click_target: Point,
    pub score: f64,
    pub threshold: f64,
    pub ocr_text: String,
    pub region: String,
    pub state: Option<WidgetStateInfo>,
    pub model_used: String,
}

impl ExtWidgetHit {
    pub fn to_json(&self) -> String {
        let st_s = self.state.as_ref().map_or_else(|| "null".to_string(), WidgetStateInfo::to_json);
        format!(
            "{{\"type\":{},\"bbox\":{},\"clickTarget\":{},\"score\":{},\"threshold\":{},\"ocrText\":{},\"region\":{},\"state\":{},\"modelUsed\":{}}}",
            escape_json_str(&self.widget_type),
            fmt_bbox_json(self.bbox),
            fmt_point_json(self.click_target),
            fmt_f64_round(self.score, 4),
            fmt_f64_round(self.threshold, 4),
            escape_json_str(&self.ocr_text),
            escape_json_str(&self.region),
            st_s,
            escape_json_str(&self.model_used),
        )
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct ExtWidgetsOutput {
    pub engine: String,
    pub model_used: String,
    pub state_model_used: String,
    pub widgets: BTreeMap<String, Vec<ExtWidgetHit>>,
    pub candidate_count: usize,
}

impl ExtWidgetsOutput {
    pub fn to_json(&self) -> String {
        let mut entries = Vec::new();
        for (k, list) in &self.widgets {
            let items: Vec<String> = list.iter().map(ExtWidgetHit::to_json).collect();
            entries.push(format!("{}:[{}]", escape_json_str(k), items.join(",")));
        }
        format!(
            "{{\"engine\":{},\"modelUsed\":{},\"stateModelUsed\":{},\"widgets\":{{{}}},\"candidateCount\":{}}}",
            escape_json_str(&self.engine),
            escape_json_str(&self.model_used),
            escape_json_str(&self.state_model_used),
            entries.join(","),
            self.candidate_count,
        )
    }
}

pub struct ExtWidgetsCtx<'a> {
    pub img: RgbImage<'a>,
    pub win_frame: BBox,
    pub ocr_items: &'a [OcrItem<'a>],
    pub cands: &'a [ExtCand],
    pub embeddings: &'a [[f64; 384]],
    pub pca: &'a PcaModel,
    pub ext_model: &'a Model,
    pub ext_thresholds: &'a ThresholdMap,
    pub state_model: &'a Model,
    pub state_thresholds: &'a ThresholdMap,
    pub types: &'a [&'a str],
    pub regions: &'a [RegionInfo],
    pub failed_bboxes: &'a [BBox],
    pub ext_model_name: &'a str,
    pub state_model_name: &'a str,
}

pub enum ExtStage {
    Window,
    Pixel {
        stats: Vec<LumaStats>,
        chev: Vec<f64>,
        thumb: Vec<f64>,
    },
    Ocr {
        stats: Vec<LumaStats>,
        chev: Vec<f64>,
        thumb: Vec<f64>,
        ocr_feats: Vec<OcrFeat16>,
        ocr_texts: Vec<String>,
    },
    Encoded {
        stats: Vec<LumaStats>,
        chev: Vec<f64>,
        thumb: Vec<f64>,
        ocr_feats: Vec<OcrFeat16>,
        ocr_texts: Vec<String>,
        projs: Vec<[f64; 20]>,
    },
}

fn ext_chip_pixel(
    ctx: &ExtWidgetsCtx<'_>,
    state: ExtStage,
) -> Result<ControlFlow<ExtWidgetsOutput, ExtStage>, String> {
    let ExtStage::Window = state else {
        return Err("EXT_EXPECTED_WINDOW".into());
    };
    if ctx.cands.len() != ctx.embeddings.len() {
        return Err("EXT_EMBEDDINGS_LEN_MISMATCH".into());
    }
    let pol = PixelStatsPolicy::default();
    let mut stats = Vec::with_capacity(ctx.cands.len());
    let mut chev = Vec::with_capacity(ctx.cands.len());
    let mut thumb = Vec::with_capacity(ctx.cands.len());
    for c in ctx.cands {
        stats.push(l0_pixel::luma_stats(ctx.img, c.bbox));
        chev.push(l0_pixel::right_chevron_score(ctx.img, c.bbox, &pol));
        thumb.push(l0_pixel::toggle_thumb_score(ctx.img, c.bbox, &pol));
    }
    Ok(Continue(ExtStage::Pixel { stats, chev, thumb }))
}

fn ext_chip_ocr(
    ctx: &ExtWidgetsCtx<'_>,
    state: ExtStage,
) -> Result<ControlFlow<ExtWidgetsOutput, ExtStage>, String> {
    let ExtStage::Pixel { stats, chev, thumb } = state else {
        return Err("EXT_EXPECTED_PIXEL".into());
    };
    let pol = OcrSpatialPolicy::default();
    let mut ocr_feats = Vec::with_capacity(ctx.cands.len());
    let mut ocr_texts = Vec::with_capacity(ctx.cands.len());
    for c in ctx.cands {
        let t = if c.ocr_text.is_empty() {
            l0_ocr::attach_ocr_text(c.bbox, ctx.ocr_items, &pol)
        } else {
            c.ocr_text.clone()
        };
        ocr_feats.push(OcrFeat16::from_text(&t));
        ocr_texts.push(t);
    }
    Ok(Continue(ExtStage::Ocr { stats, chev, thumb, ocr_feats, ocr_texts }))
}

fn ext_chip_encode(
    ctx: &ExtWidgetsCtx<'_>,
    state: ExtStage,
) -> Result<ControlFlow<ExtWidgetsOutput, ExtStage>, String> {
    let ExtStage::Ocr { stats, chev, thumb, ocr_feats, ocr_texts } = state else {
        return Err("EXT_EXPECTED_OCR".into());
    };
    let mut projs = Vec::with_capacity(ctx.embeddings.len());
    for emb in ctx.embeddings {
        projs.push(l0_encode::try_project_pca_20(emb, ctx.pca).map_err(|e| e.to_string())?);
    }
    Ok(Continue(ExtStage::Encoded { stats, chev, thumb, ocr_feats, ocr_texts, projs }))
}

fn ext_chip_score(
    ctx: &ExtWidgetsCtx<'_>,
    state: ExtStage,
) -> Result<ControlFlow<ExtWidgetsOutput, ExtStage>, String> {
    let ExtStage::Encoded { stats, chev, thumb, ocr_feats, ocr_texts, projs } = state else {
        return Err("EXT_EXPECTED_ENCODED".into());
    };
    let n = ctx.cands.len();
    let target_types: Vec<&str> = ctx
        .types
        .iter()
        .copied()
        .filter(|t| EXT_WIDGET_CLASSES.contains(t))
        .collect();
    if n == 0 {
        let mut widgets = BTreeMap::new();
        for t in target_types {
            widgets.insert(t.to_string(), Vec::new());
        }
        return Ok(Break(ExtWidgetsOutput {
            engine: "item2-ext-v1".to_string(),
            model_used: ctx.ext_model_name.to_string(),
            state_model_used: ctx.state_model_name.to_string(),
            widgets,
            candidate_count: 0,
        }));
    }

    let boxes: Vec<BBox> = ctx.cands.iter().map(|c| c.bbox).collect();
    let in_pop: Vec<bool> = ctx.cands.iter().map(|c| c.in_popover).collect();
    let states = predict_states_for_boxes(
        ctx.img,
        ctx.win_frame,
        &boxes,
        &ocr_texts,
        &in_pop,
        ctx.embeddings,
        ctx.state_model,
        ctx.state_pca_ref(),
        ctx.state_thresholds,
        ctx.state_model_name,
    )?;

    let mut widgets_out = BTreeMap::new();
    for cls_name in target_types {
        let ci = EXT_WIDGET_CLASSES.iter().position(|&c| c == cls_name).unwrap();
        let mut rows = Vec::with_capacity(n);
        for i in 0..n {
            let c = &ctx.cands[i];
            let bb = c.bbox;
            let (bcx, bcy) = bb.center_f64();
            let mut h_peers = 0usize;
            let mut v_peers = 0usize;
            for (j, o) in ctx.cands.iter().enumerate() {
                if j == i {
                    continue;
                }
                let ob = o.bbox;
                let (_, ocy) = ob.center_f64();
                if (ocy - bcy).abs() <= 12.0 && (ob.x - bb.x).abs() <= 450 { h_peers += 1; }
                if (ob.x - bb.x).abs() <= 20 && (ocy - bcy).abs() <= 45.0 { v_peers += 1; }
            }
            let geom12 = normalize_bbox_aspect_div(bb, ctx.win_frame, 16.0, false);
            let st = stats[i];
            let shape4 = [
                chev[i],
                thumb[i],
                (c.tab_peers as f64).min(6.0) / 6.0,
                if c.in_popover { 1.0 } else { 0.0 },
            ];
            let vis8 = [
                st.mean as f64,
                st.mean_sat as f64,
                st.accent as f64,
                st.edge as f64,
                (st.left_l - st.right_l) as f64,
                st.contrast as f64,
                st.p10 as f64,
                st.p90 as f64,
            ];
            let ctx8 = [
                (h_peers.min(5) as f64) / 5.0,
                (v_peers.min(5) as f64) / 5.0,
                if (12..=24).contains(&bb.w) && (12..=24).contains(&bb.h) { 1.0 } else { 0.0 },
                if (28..=56).contains(&bb.w) && (14..=28).contains(&bb.h) { 1.0 } else { 0.0 },
                if (140..=350).contains(&bb.w) && (16..=28).contains(&bb.h) { 1.0 } else { 0.0 },
                if geom12[4] >= 0.65 { 1.0 } else { 0.0 },
                if geom12[5] <= 0.45 { 1.0 } else { 0.0 },
                if geom12[4] <= 0.35 { 1.0 } else { 0.0 },
            ];
            let _ = bcx;
            rows.push(l0_encode::encode_item2_ext_64(
                ci,
                shape4,
                geom12,
                vis8,
                ctx8,
                &ocr_feats[i],
                geom12[4],
                projs[i],
            ));
        }
        let sc = l0_score::score_batch_64(ctx.ext_model, &rows).map_err(|e| e.to_string())?;
        let thr = ctx.ext_thresholds.get_flat(cls_name).unwrap_or(0.0);
        let mut hits = Vec::new();
        for i in 0..n {
            let bb = ctx.cands[i].bbox;
            if ctx.failed_bboxes.contains(&bb) {
                continue;
            }
            if sc[i] > thr {
                hits.push(ExtWidgetHit {
                    widget_type: cls_name.to_string(),
                    bbox: bb,
                    click_target: l0_geom::resolve_click_target(bb),
                    score: sc[i],
                    threshold: thr,
                    ocr_text: ocr_texts[i].clone(),
                    region: assign_region_for_bbox(bb, ctx.regions).to_string(),
                    state: states.get(i).cloned(),
                    model_used: ctx.ext_model_name.to_string(),
                });
            }
        }
        hits.sort_by(|a, b| b.score.total_cmp(&a.score));
        widgets_out.insert(cls_name.to_string(), hits);
    }

    Ok(Break(ExtWidgetsOutput {
        engine: "item2-ext-v1".to_string(),
        model_used: ctx.ext_model_name.to_string(),
        state_model_used: ctx.state_model_name.to_string(),
        widgets: widgets_out,
        candidate_count: n,
    }))
}

impl<'a> ExtWidgetsCtx<'a> {
    #[inline]
    fn state_pca_ref(&self) -> &'a PcaModel {
        self.pca
    }
}

/// Circuit 3: `l1.ext_widgets_state` (`l0.pixel_stats -> l0.ocr_spatial -> l0.pca_encode64 -> l0.nnbin_score`).
pub fn ext_widgets_state_chain<'a>() -> StaticChain<ExtWidgetsCtx<'a>, ExtStage, ExtWidgetsOutput, 4> {
    StaticChain::bind_chips(
        "l1.ext_widgets_state",
        "window",
        "widgets",
        [
            Chip::new("l0.pixel_stats", "window", "pixel", Effect::Pure, ext_chip_pixel),
            Chip::new("l0.ocr_spatial", "pixel", "ocr", Effect::Pure, ext_chip_ocr),
            Chip::new("l0.pca_encode64", "ocr", "encoded", Effect::Pure, ext_chip_encode),
            Chip::new("l0.nnbin_score", "encoded", "widgets", Effect::Pure, ext_chip_score),
        ],
    )
}

// ===========================================================================
// 4. L1 Circuit: `l1.slider_perceive`
//    Chips: l0.pixel_stats -> l0.ocr_spatial -> l0.pca_encode64 -> l0.nnbin_score
// ===========================================================================

#[derive(Clone, Debug, PartialEq)]
pub struct SliderThumb {
    pub x: i32,
    pub y: i32,
    pub ratio: f64,
}

impl SliderThumb {
    pub fn to_json(&self) -> String {
        format!("{{\"x\":{},\"y\":{},\"ratio\":{}}}", self.x, self.y, fmt_f64_round(self.ratio, 3))
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct SliderGeom {
    pub orientation: &'static str,
    pub track_range: [i32; 2],
    pub thumbs: Vec<SliderThumb>,
    pub ratio_low: f64,
    pub ratio_high: Option<f64>,
    pub is_dual_thumb: bool,
    pub has_ticks: bool,
    pub disabled_cue: bool,
}

#[derive(Clone, Debug, PartialEq)]
pub struct SliderCand {
    pub bbox: BBox,
    pub orientation: &'static str,
    pub has_thumb_cue: bool,
    pub score_hint: f64,
    pub geom: SliderGeom,
    pub label: String,
    pub has_readout_near: bool,
    pub near_edge_scrollbar: bool,
}

#[derive(Clone, Debug, PartialEq)]
pub struct SliderHit {
    pub bbox: BBox,
    pub orientation: &'static str,
    pub track_range: [i32; 2],
    pub thumbs: Vec<SliderThumb>,
    pub ratio_low: f64,
    pub ratio_high: Option<f64>,
    pub is_dual_thumb: bool,
    pub has_ticks: bool,
    pub disabled: bool,
    pub enabled: bool,
    pub label: String,
    pub region: String,
    pub score: f64,
    pub threshold: f64,
    pub model_used: String,
}

impl SliderHit {
    pub fn to_json(&self) -> String {
        let thumbs_s: Vec<String> = self.thumbs.iter().map(SliderThumb::to_json).collect();
        let ratio_s = if let Some(rh) = self.ratio_high {
            format!("[{},{}]", fmt_f64_round(self.ratio_low, 3), fmt_f64_round(rh, 3))
        } else {
            fmt_f64_round(self.ratio_low, 3)
        };
        format!(
            "{{\"bbox\":{},\"orientation\":{},\"trackRange\":[{},{}],\"thumbs\":[{}],\"ratio\":{},\"isDualThumb\":{},\"hasTicks\":{},\"disabled\":{},\"enabled\":{},\"label\":{},\"region\":{},\"score\":{},\"threshold\":{},\"modelUsed\":{}}}",
            fmt_bbox_json(self.bbox),
            escape_json_str(self.orientation),
            self.track_range[0],
            self.track_range[1],
            thumbs_s.join(","),
            ratio_s,
            self.is_dual_thumb,
            self.has_ticks,
            self.disabled,
            self.enabled,
            escape_json_str(&self.label),
            escape_json_str(&self.region),
            fmt_f64_round(self.score, 4),
            fmt_f64_round(self.threshold, 4),
            escape_json_str(&self.model_used),
        )
    }
}

/// Map normalized ratio `[0..1]` onto linear track coordinates (vertical: bottom=0, top=1).
pub fn ratio_to_coord(slider: &SliderHit, target_ratio: f64) -> Point {
    let r = target_ratio.clamp(0.0, 1.0);
    let [t_start, t_end] = slider.track_range;
    if slider.orientation == "horizontal" {
        let pad = if t_end - t_start >= 150 { 9 } else { 8 };
        let lo = t_start + pad;
        let hi = t_end - pad;
        Point::new(
            (lo as f64 + r * (hi - lo).max(1) as f64).round() as i32,
            (slider.bbox.y as f64 + slider.bbox.h as f64 * 0.5).round() as i32,
        )
    } else {
        let pad = 10;
        let lo = t_start + pad;
        let hi = t_end - pad;
        Point::new(
            (slider.bbox.x as f64 + slider.bbox.w as f64 * 0.5).round() as i32,
            (hi as f64 - r * (hi - lo).max(1) as f64).round() as i32,
        )
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct SliderOutput {
    pub engine: String,
    pub model_used: String,
    pub sliders: Vec<SliderHit>,
    pub candidate_count: usize,
}

impl SliderOutput {
    pub fn to_json(&self) -> String {
        let items: Vec<String> = self.sliders.iter().map(SliderHit::to_json).collect();
        format!(
            "{{\"engine\":{},\"modelUsed\":{},\"sliders\":[{}],\"candidateCount\":{}}}",
            escape_json_str(&self.engine),
            escape_json_str(&self.model_used),
            items.join(","),
            self.candidate_count,
        )
    }
}

fn find_thumbs_1d(planes: &GrayHsvPlanes, bbox: BBox, orientation: &'static str) -> Vec<(SliderThumb, f32)> {
    let iw = planes.w as i32;
    let ih = planes.h as i32;
    let x1 = bbox.x.clamp(0, iw) as usize;
    let y1 = bbox.y.clamp(0, ih) as usize;
    let x2 = bbox.x2().clamp(0, iw) as usize;
    let y2 = bbox.y2().clamp(0, ih) as usize;
    let cw = x2.saturating_sub(x1);
    let ch = y2.saturating_sub(y1);
    if cw < 8 || ch < 8 {
        return Vec::new();
    }
    let mut crop_g = Vec::with_capacity(cw * ch);
    for y in y1..y2 {
        crop_g.extend_from_slice(&planes.gray[y * planes.w + x1..y * planes.w + x2]);
    }
    // Precompute |dx|+|dy| edge mag
    let mut emag = vec![0.0f32; cw * ch];
    for y in 0..ch {
        for x in 0..cw {
            let dx = if x + 1 < cw {
                (crop_g[y * cw + x + 1] as f32 - crop_g[y * cw + x] as f32).abs()
            } else {
                0.0
            };
            let dy = if y + 1 < ch {
                (crop_g[(y + 1) * cw + x] as f32 - crop_g[y * cw + x] as f32).abs()
            } else {
                0.0
            };
            emag[y * cw + x] = dx + dy;
        }
    }

    if orientation == "horizontal" {
        let cy_loc = ch / 2;
        let mut bg_s = Vec::with_capacity(cw * 4);
        for r in [0usize, 1, ch.saturating_sub(2), ch.saturating_sub(1)] {
            bg_s.extend_from_slice(&crop_g[r * cw..(r + 1) * cw]);
        }
        let bg = median_u8(&bg_s) as f32;
        let is_dark = bg < 120.0;
        let d_thr = if is_dark { 45.0 } else { 5.0 };
        let e_thr = if is_dark { 40.0 } else { 10.0 };
        let above: Vec<usize> = (0..ch).filter(|&r| { let d = r.abs_diff(cy_loc); r < cy_loc && (5..=10).contains(&d) }).collect();
        let below: Vec<usize> = (0..ch).filter(|&r| { let d = r.abs_diff(cy_loc); r > cy_loc && (5..=10).contains(&d) }).collect();
        if above.is_empty() || below.is_empty() {
            return Vec::new();
        }
        let mut sym = vec![0.0f32; cw];
        for c in 0..cw {
            let ap = above.iter().filter(|&&r| {
                (crop_g[r * cw + c] as f32 - bg).abs() >= d_thr || emag[r * cw + c] >= e_thr
            }).count();
            let bp = below.iter().filter(|&&r| {
                (crop_g[r * cw + c] as f32 - bg).abs() >= d_thr || emag[r * cw + c] >= e_thr
            }).count();
            sym[c] = ap.min(bp) as f32;
        }
        let mut sm = vec![0.0f32; cw];
        for c in 0..cw {
            let lo = c.saturating_sub(4);
            let hi = (c + 5).min(cw);
            sm[c] = sym[lo..hi].iter().sum::<f32>() / 9.0;
        }
        let thr = if is_dark { 1.1 } else { 0.75 };
        let mut work = sm.clone();
        let mut peaks: Vec<(f32, usize)> = Vec::new();
        for _ in 0..3 {
            let (mut best_i, mut best_v) = (0usize, -1.0f32);
            for (i, &v) in work.iter().enumerate() {
                if v > best_v { best_v = v; best_i = i; }
            }
            if best_v < thr {
                break;
            }
            let lo = best_i.saturating_sub(11);
            let hi = (best_i + 12).min(cw);
            let mut num = 0.0f64;
            let mut den = 0.0f64;
            for i in lo..hi {
                let wv = sm[i].max(0.0) as f64;
                num += i as f64 * wv;
                den += wv;
            }
            let ctr = (num / den.max(1e-6)).round() as usize;
            peaks.push((best_v, ctr));
            for i in best_i.saturating_sub(26)..(best_i + 27).min(cw) {
                work[i] = 0.0;
            }
        }
        peaks.sort_by_key(|p| p.1);
        let pad = if cw >= 150 { 9 } else { 8 };
        let t_start = x1 as i32 + pad;
        let t_end = x2 as i32 - pad;
        return peaks
            .into_iter()
            .take(2)
            .map(|(val, ctr)| {
                let tx = x1 as i32 + ctr as i32;
                let r = ((tx - t_start) as f64 / (t_end - t_start).max(1) as f64).clamp(0.0, 1.0);
                (SliderThumb { x: tx, y: y1 as i32 + cy_loc as i32, ratio: (r * 1000.0).round() / 1000.0 }, val)
            })
            .collect();
    }

    // Vertical slider (bottom = 0.0, top = 1.0)
    let cx_loc = cw / 2;
    let mut bg_s = Vec::with_capacity(ch * 4);
    for r in 0..ch {
        for c in [0usize, 1, cw.saturating_sub(2), cw.saturating_sub(1)] {
            bg_s.push(crop_g[r * cw + c]);
        }
    }
    let bg = median_u8(&bg_s) as f32;
    let is_dark = bg < 120.0;
    let d_thr = if is_dark { 45.0 } else { 5.0 };
    let e_thr = if is_dark { 40.0 } else { 10.0 };
    let left_c: Vec<usize> = (0..cw).filter(|&c| c < cx_loc && (5..=11).contains(&(cx_loc - c))).collect();
    let right_c: Vec<usize> = (0..cw).filter(|&c| c > cx_loc && (5..=11).contains(&(c - cx_loc))).collect();
    if left_c.is_empty() || right_c.is_empty() {
        return Vec::new();
    }
    let mut sym = vec![0.0f32; ch];
    for r in 0..ch {
        let lp = left_c.iter().filter(|&&c| {
            (crop_g[r * cw + c] as f32 - bg).abs() >= d_thr || emag[r * cw + c] >= e_thr
        }).count();
        let rp = right_c.iter().filter(|&&c| {
            (crop_g[r * cw + c] as f32 - bg).abs() >= d_thr || emag[r * cw + c] >= e_thr
        }).count();
        sym[r] = lp.min(rp) as f32;
    }
    let mut sm = vec![0.0f32; ch];
    for r in 0..ch {
        let lo = r.saturating_sub(4);
        let hi = (r + 5).min(ch);
        sm[r] = sym[lo..hi].iter().sum::<f32>() / 9.0;
    }
    let thr = if is_dark { 1.1 } else { 0.75 };
    let (mut best_i, mut best_v) = (0usize, -1.0f32);
    for (i, &v) in sm.iter().enumerate() {
        if v > best_v { best_v = v; best_i = i; }
    }
    if best_v < thr {
        return Vec::new();
    }
    let lo = best_i.saturating_sub(11);
    let hi = (best_i + 12).min(ch);
    let mut num = 0.0f64;
    let mut den = 0.0f64;
    for i in lo..hi {
        let wv = sm[i].max(0.0) as f64;
        num += i as f64 * wv;
        den += wv;
    }
    let ctr = (num / den.max(1e-6)).round() as usize;
    let pad = 10;
    let t_top = y1 as i32 + pad;
    let t_bot = y2 as i32 - pad;
    let ty = y1 as i32 + ctr as i32;
    let r = ((t_bot - ty) as f64 / (t_bot - t_top).max(1) as f64).clamp(0.0, 1.0);
    vec![(SliderThumb { x: x1 as i32 + cx_loc as i32, y: ty, ratio: (r * 1000.0).round() / 1000.0 }, best_v)]
}

fn tick_mark_signal(planes: &GrayHsvPlanes, bbox: BBox, orientation: &'static str) -> f64 {
    if orientation != "horizontal" {
        return 0.0;
    }
    let (w, h) = (planes.w, planes.h);
    let by1 = (bbox.y2().max(0) as usize).saturating_sub(1).min(h.saturating_sub(1));
    let by2 = (bbox.y2().max(0) as usize + 11).min(h);
    let x1 = (bbox.x.max(0) as usize + 6).min(w);
    let x2 = (bbox.x2().max(0) as usize).saturating_sub(6).min(w);
    if by2 <= by1 + 2 || x2 <= x1 + 4 {
        return 0.0;
    }
    let mut strip = Vec::with_capacity((by2 - by1) * (x2 - x1));
    for y in by1..by2 {
        strip.extend_from_slice(&planes.gray[y * w + x1..y * w + x2]);
    }
    let bg = median_u8(&strip);
    let mut transitions = 0usize;
    let mut in_run = false;
    let mut run_len = 0usize;
    for x in x1..x2 {
        let hits = (by1..by2).filter(|&y| (planes.gray[y * w + x] as f64 - bg).abs() >= 12.0).count();
        let on = hits >= 2;
        if on && !in_run {
            in_run = true;
            run_len = 1;
        } else if on && in_run {
            run_len += 1;
        } else if !on && in_run {
            if (1..=4).contains(&run_len) {
                transitions += 1;
            }
            in_run = false;
        }
    }
    (transitions as f64 / 5.0).min(1.0)
}

fn measure_slider_geom(planes: &GrayHsvPlanes, bbox: BBox, orientation: &'static str) -> SliderGeom {
    let iw = planes.w as i32;
    let ih = planes.h as i32;
    let x1 = bbox.x.clamp(0, iw) as usize;
    let y1 = bbox.y.clamp(0, ih) as usize;
    let x2 = bbox.x2().clamp(0, iw) as usize;
    let y2 = bbox.y2().clamp(0, ih) as usize;
    let cw = x2.saturating_sub(x1);
    let ch = y2.saturating_sub(y1);
    let mut thumbs: Vec<SliderThumb> = find_thumbs_1d(planes, bbox, orientation)
        .into_iter()
        .map(|(t, _)| t)
        .collect();

    let (mut acc_cnt, mut tot, mut bg_s, mut diffs) = (0usize, 0usize, Vec::new(), Vec::new());
    if cw > 0 && ch > 0 {
        if orientation == "horizontal" {
            for x in x1..x2 {
                bg_s.push(planes.gray[y1 * planes.w + x]);
                bg_s.push(planes.gray[(y2 - 1) * planes.w + x]);
            }
            let bg = median_u8(&bg_s);
            let my1 = (y1 + ch / 2).saturating_sub(4).max(y1);
            let my2 = (y1 + ch / 2 + 5).min(y2);
            for y in my1..my2 {
                for x in x1..x2 {
                    let i = y * planes.w + x;
                    if (92..=130).contains(&planes.hsv_h[i]) && planes.hsv_s[i] >= 70 { acc_cnt += 1; }
                    diffs.push((planes.gray[i] as f64 - bg).abs() as f32);
                    tot += 1;
                }
            }
        } else {
            for y in y1..y2 {
                bg_s.push(planes.gray[y * planes.w + x1]);
                bg_s.push(planes.gray[y * planes.w + x2 - 1]);
            }
            let bg = median_u8(&bg_s);
            let mx1 = (x1 + cw / 2).saturating_sub(4).max(x1);
            let mx2 = (x1 + cw / 2 + 5).min(x2);
            for y in y1..y2 {
                for x in mx1..mx2 {
                    let i = y * planes.w + x;
                    if (92..=130).contains(&planes.hsv_h[i]) && planes.hsv_s[i] >= 70 { acc_cnt += 1; }
                    diffs.push((planes.gray[i] as f64 - bg).abs() as f32);
                    tot += 1;
                }
            }
        }
    }
    let bg = median_u8(&bg_s);
    let is_dark = bg < 120.0;
    let accent_r = acc_cnt as f64 / tot.max(1) as f64;
    let track_contrast = percentile_f32(&mut diffs, 92.0) as f64 / 255.0;
    let disabled_cue = if !thumbs.is_empty() && accent_r < 0.02 && !is_dark {
        let tx0 = thumbs[0].x;
        let ty0 = thumbs[0].y;
        let mut tp = Vec::new();
        for y in (ty0 - 9).max(0) as usize..(ty0 + 10).min(ih) as usize {
            for x in (tx0 - 9).max(0) as usize..(tx0 + 10).min(iw) as usize {
                tp.push(planes.gray[y * planes.w + x] as f32);
            }
        }
        let kb = percentile_f32(&mut tp, 95.0);
        let kr = percentile_f32(&mut tp, 5.0);
        if kb >= 253.0 && (kb - kr) >= 34.0 && thumbs[0].ratio <= 0.14 {
            false
        } else {
            track_contrast < 0.24
        }
    } else {
        accent_r < 0.02 && track_contrast < if is_dark { 0.34 } else { 0.24 }
    };

    if orientation == "horizontal" && thumbs.is_empty() && accent_r >= 0.08 && cw > 0 && ch > 0 {
        let my1 = (y1 + ch / 2).saturating_sub(4).max(y1);
        let my2 = (y1 + ch / 2 + 5).min(y2);
        let mut last_blue = None;
        for x in 0..cw {
            let hit = (my1..my2).any(|y| {
                let i = y * planes.w + (x1 + x);
                (92..=130).contains(&planes.hsv_h[i]) && planes.hsv_s[i] >= 70
            });
            if hit { last_blue = Some(x); }
        }
        if let Some(bc) = last_blue {
            let tx_fb = (x1 as i32 + bc as i32 + 8).min(x2 as i32 - 4);
            let pad = if cw >= 150 { 9 } else { 8 };
            let r_fb = ((tx_fb - (x1 as i32 + pad)) as f64 / ((x2 as i32 - pad) - (x1 as i32 + pad)).max(1) as f64).clamp(0.0, 1.0);
            thumbs.push(SliderThumb {
                x: tx_fb,
                y: ((y1 + y2) / 2) as i32,
                ratio: (r_fb * 1000.0).round() / 1000.0,
            });
        }
    }

    let is_dual = orientation == "horizontal" && thumbs.len() >= 2;
    let (ratio_low, ratio_high) = if is_dual {
        (thumbs[0].ratio, Some(thumbs[1].ratio))
    } else if let Some(t) = thumbs.first() {
        (t.ratio, None)
    } else {
        (0.0, None)
    };
    let track_range = if orientation == "horizontal" {
        [x1 as i32, x2 as i32]
    } else {
        [y1 as i32, y2 as i32]
    };
    SliderGeom {
        orientation,
        track_range,
        thumbs,
        ratio_low,
        ratio_high,
        is_dual_thumb: is_dual,
        has_ticks: tick_mark_signal(planes, bbox, orientation) >= 0.45,
        disabled_cue,
    }
}

fn pair_slider_label(bbox: BBox, orientation: &'static str, ocr_items: &[OcrItem<'_>], win_frame: BBox) -> String {
    let (cx, cy) = bbox.center_f64();
    if orientation == "horizontal" {
        let min_cx = win_frame.x as f64 + if win_frame.w > 600 && win_frame.x > 100 { win_frame.w as f64 * 0.25 } else { 0.0 };
        let mut left: Vec<&OcrItem<'_>> = ocr_items
            .iter()
            .filter(|it| {
                (it.cy - cy).abs() <= 14.0
                    && it.bbox.x2() <= bbox.x + 6
                    && (bbox.x - it.bbox.x2()) <= 360
                    && it.cx >= min_cx
            })
            .collect();
        if !left.is_empty() {
            left.sort_by(|a, b| b.bbox.x.cmp(&a.bbox.x));
            let t = left[0].text.trim();
            if !t.is_empty() && !t.ends_with('%') && t.chars().count() <= 22 {
                return t.to_string();
            }
        }
        let mut above: Vec<&OcrItem<'_>> = ocr_items
            .iter()
            .filter(|it| {
                let dy = bbox.y as f64 - it.cy;
                (-2.0..=38.0).contains(&dy)
                    && it.bbox.x >= bbox.x - 58
                    && it.bbox.x <= bbox.x + 180.min((bbox.w as f64 * 0.65) as i32)
                    && !it.text.trim().ends_with('%')
            })
            .collect();
        if !above.is_empty() {
            above.sort_by(|a, b| {
                (bbox.y as f64 - a.cy)
                    .total_cmp(&(bbox.y as f64 - b.cy))
                    .then_with(|| a.bbox.x.cmp(&b.bbox.x))
            });
            return above[0].text.trim().to_string();
        }
        return String::new();
    }
    let mut below: Vec<&OcrItem<'_>> = ocr_items
        .iter()
        .filter(|it| {
            let dy = it.cy - bbox.y2() as f64;
            (4.0..=46.0).contains(&dy) && (it.cx - cx).abs() <= 44.0
        })
        .collect();
    if !below.is_empty() {
        below.sort_by(|a, b| (a.cx - cx).abs().total_cmp(&(b.cx - cx).abs()));
        return below[0].text.trim().to_string();
    }
    String::new()
}

fn scan_1d_bars(planes: &GrayHsvPlanes, win_frame: BBox, orientation: &'static str) -> Vec<SliderCand> {
    let iw = planes.w as i32;
    let ih = planes.h as i32;
    let wx1 = (win_frame.x + 4).max(0) as usize;
    let wy1 = (win_frame.y + 28).max(0) as usize;
    let wx2 = (win_frame.x2() - 6).min(iw).max(wx1 as i32) as usize;
    let wy2 = (win_frame.y2() - 6).min(ih).max(wy1 as i32) as usize;
    let rw = wx2.saturating_sub(wx1);
    let rh = wy2.saturating_sub(wy1);
    if rw < 16 || rh < 16 {
        return Vec::new();
    }
    let n = rw * rh;
    let mut roi_g = Vec::with_capacity(n);
    let mut blue_m = vec![0u8; n];
    let mut green_m = vec![0u8; n];
    for y in 0..rh {
        let fy = wy1 + y;
        for x in 0..rw {
            let fi = fy * planes.w + (wx1 + x);
            let li = y * rw + x;
            roi_g.push(planes.gray[fi]);
            let (hh, ss, vv) = (planes.hsv_h[fi], planes.hsv_s[fi], planes.hsv_v[fi]);
            if (92..=130).contains(&hh) && ss >= 75 && vv >= 80 { blue_m[li] = 255; }
            if (48..=88).contains(&hh) && ss >= 85 && vv >= 80 { green_m[li] = 255; }
        }
    }
    let mut out = Vec::new();
    if orientation == "horizontal" {
        let (top_h, blk_h) = morph_tophat_blackhat(&roi_g, rw, rh, 1, 13);
        let mut bar = vec![0u8; n];
        for i in 0..n {
            if top_h[i] >= 16 || blk_h[i] >= 16 || blue_m[i] != 0 || green_m[i] != 0 {
                bar[i] = 255;
            }
        }
        bar = morph_open(&bar, rw, rh, 15, 1);
        let bridged = morph_close(&bar, rw, rh, 18, 3);
        let mut raw_segs: Vec<[usize; 4]> = connected_components(&bridged, rw, rh)
            .into_iter()
            .filter(|&(_, _, w, h, _)| w >= 20 && h <= 34)
            .map(|(x, y, w, h, _)| [x, y, w, h])
            .collect();
        raw_segs.sort_by_key(|b| (b[1], b[0]));
        let mut merged: Vec<[usize; 4]> = Vec::new();
        for seg in raw_segs {
            let [sx, sy, sw, sh] = seg;
            let scy = sy as f64 + sh as f64 * 0.5;
            let mut joined = false;
            for m in &mut merged {
                let [mx, my, mw, mh] = *m;
                let mcy = my as f64 + mh as f64 * 0.5;
                let gap = sx as i32 - (mx + mw) as i32;
                if (scy - mcy).abs() <= 9.0
                    && ((my + mh) as i32 - (sy + sh) as i32).abs() <= 8
                    && gap > 0
                    && gap <= 26
                {
                    let gx1 = (mx + mw).min(rw);
                    let gx2 = sx.min(rw);
                    let gy_mid = ((scy + mcy) * 0.5).round() as usize;
                    let gy1 = gy_mid.saturating_sub(9);
                    let gy2 = (gy_mid + 10).min(rh);
                    let mut gp = Vec::new();
                    for yy in gy1..gy2 {
                        gp.extend_from_slice(&roi_g[yy * rw + gx1..yy * rw + gx2]);
                    }
                    let lt_x1 = (mx + mw).saturating_sub(10);
                    let lt_blue = mask_fill_ratio(&blue_m, rw, lt_x1, my, (mx + mw) - lt_x1, mh);
                    let mut gp_f: Vec<f32> = gp.iter().map(|&v| v as f32).collect();
                    if !gp_f.is_empty() && lt_blue >= 0.18 && percentile_f32(&mut gp_f, 90.0) >= 248.0 {
                        let nx2 = (mx + mw).max(sx + sw);
                        let ny1 = my.min(sy);
                        let ny2 = (my + mh).max(sy + sh);
                        *m = [mx, ny1, nx2 - mx, ny2 - ny1];
                        joined = true;
                        break;
                    }
                }
            }
            if !joined {
                merged.push(seg);
            }
        }
        for [x, y, w, h] in merged {
            if w < 110 || h > 34 || h < 2 || (w as f64 / h.max(1) as f64) < 4.0 || w as f64 > win_frame.w as f64 * 0.92 {
                continue;
            }
            let mut col_sums: Vec<f32> = (x..x + w)
                .map(|cx| (y..y + h).filter(|&cy| bar[cy * rw + cx] != 0).count() as f32)
                .collect();
            if median_f32(&mut col_sums.clone()) > 11.0 || percentile_f32(&mut col_sums, 90.0) > 24.0 {
                continue;
            }
            let mut ym = y;
            let mut best_rs = 0usize;
            for cy in y..y + h {
                let rs = (x..x + w).filter(|&cx| bar[cy * rw + cx] != 0).count();
                if rs > best_rs { best_rs = rs; ym = cy; }
            }
            let bx1 = (wx1 + x) as i32;
            let bx2 = (wx1 + x + w).min(planes.w) as i32;
            let by1 = (wy1 + ym).saturating_sub(12) as i32;
            let by2 = (wy1 + ym + 12).min(planes.h) as i32;
            if bx2 - bx1 < 110 {
                continue;
            }
            let tall_blue = (x..x + w)
                .filter(|&cx| (y..y + h).filter(|&cy| blue_m[cy * rw + cx] != 0).count() >= 16)
                .count();
            if tall_blue as f64 / w.max(1) as f64 >= 0.35 {
                continue;
            }
            // Also bridge end-seated white circular thumbs (e.g. ratio=0.0 or 1.0) right past either track end
            let mut bb = BBox::new(bx1, by1, bx2 - bx1, (by2 - by1).max(16));
            let ry_lo = ym.saturating_sub(3);
            let ry_hi = (ym + 4).min(rh);
            let col_any: Vec<bool> = (x..x + w)
                .map(|cx| (ry_lo..ry_hi).any(|cy| bar[cy * rw + cx] != 0))
                .collect();
            let seg_len = col_any.len();
            if seg_len >= 160 {
                let mut left_gap: Option<usize> = None;
                let max_gx = 22usize.min(seg_len.saturating_sub(100));
                for gx in 6..max_gx {
                    if !col_any[gx..(gx + 3).min(seg_len)].iter().any(|&v| v) {
                        left_gap = Some(gx + 3);
                    }
                }
                if let Some(mut lg) = left_gap {
                    while lg < seg_len && !col_any[lg] {
                        lg += 1;
                    }
                    if seg_len.saturating_sub(lg) >= 110 {
                        bb.x += lg as i32;
                        bb.w -= lg as i32;
                    }
                }
            }
            // Extend up to 24px past left/right track ends ONLY if a genuine white circular knob sits right at the endpoint
            let bb_x1 = bb.x.clamp(0, iw) as usize;
            let bb_x2 = bb.x2().clamp(0, iw) as usize;
            let bb_y1 = bb.y.clamp(0, ih.saturating_sub(1)) as usize;
            let bb_y2 = bb.y2().saturating_sub(1).clamp(0, ih.saturating_sub(1)) as usize;
            let mut bg_samples = Vec::with_capacity((bb_x2 - bb_x1) * 2);
            if bb_x2 > bb_x1 {
                bg_samples.extend_from_slice(&planes.gray[bb_y1 * planes.w + bb_x1..bb_y1 * planes.w + bb_x2]);
                bg_samples.extend_from_slice(&planes.gray[bb_y2 * planes.w + bb_x1..bb_y2 * planes.w + bb_x2]);
            }
            let bg_est = if bg_samples.is_empty() { 240.0 } else { median_u8(&bg_samples) };
            let is_dk = bg_est < 120.0;
            let ep_d_thr = if is_dk { 35.0 } else { 5.0 };
            let ep_inner_thr = if is_dk { 210.0 } else { 252.0 };
            let wx1_i = wx1 as i32;
            let wx2_i = wx2 as i32;
            for is_left in [true, false] {
                let ex1 = if is_left {
                    (bb.x - 24).max(wx1_i)
                } else {
                    (bb.x + bb.w - 2).min(wx2_i)
                };
                let ex2 = if is_left {
                    (bb.x + 2).max(wx1_i)
                } else {
                    (bb.x + bb.w + 24).min(wx2_i)
                };
                if ex2 - ex1 >= 14 && bb.h >= 18 {
                    let ey1 = bb.y.clamp(0, ih) as usize;
                    let ey2 = bb.y2().clamp(0, ih) as usize;
                    let ep_h = ey2.saturating_sub(ey1);
                    let ex1_u = ex1 as usize;
                    let ex2_u = ex2 as usize;
                    let ep_w = ex2_u.saturating_sub(ex1_u);
                    if ep_h >= 18 && ep_w >= 14 {
                        let cy_e = ep_h / 2;
                        let ab_lo = cy_e.saturating_sub(10);
                        let ab_hi = cy_e.saturating_sub(5).max(1).min(ep_h);
                        let bl_lo = (cy_e + 6).min(ep_h.saturating_sub(1));
                        let bl_hi = (cy_e + 11).min(ep_h);
                        let mut hit_cols: Vec<usize> = Vec::new();
                        for c in 0..ep_w {
                            let gx = ex1_u + c;
                            let ab_cnt = (ab_lo..ab_hi)
                                .filter(|&r| (planes.gray[(ey1 + r) * planes.w + gx] as f64 - bg_est).abs() >= ep_d_thr)
                                .count();
                            let bl_cnt = (bl_lo..bl_hi)
                                .filter(|&r| (planes.gray[(ey1 + r) * planes.w + gx] as f64 - bg_est).abs() >= ep_d_thr)
                                .count();
                            if ab_cnt.min(bl_cnt) >= 2 {
                                hit_cols.push(c);
                            }
                        }
                        if (8..=22).contains(&hit_cols.len()) {
                            let outer_gx = if is_left { ex1_u } else { ex2_u - 1 };
                            let outer_max = (0..ep_h)
                                .map(|r| (planes.gray[(ey1 + r) * planes.w + outer_gx] as f64 - bg_est).abs())
                                .fold(0.0_f64, f64::max);
                            let in_r_lo = cy_e.saturating_sub(6);
                            let in_r_hi = (cy_e + 7).min(ep_h);
                            let mut inner_vals: Vec<f32> = Vec::with_capacity((in_r_hi - in_r_lo) * hit_cols.len());
                            for r in in_r_lo..in_r_hi {
                                let row_off = (ey1 + r) * planes.w;
                                for &c in &hit_cols {
                                    inner_vals.push(planes.gray[row_off + ex1_u + c] as f32);
                                }
                            }
                            if outer_max <= 18.0
                                && !inner_vals.is_empty()
                                && percentile_f32(&mut inner_vals, 90.0) as f64 >= ep_inner_thr
                            {
                                if is_left {
                                    let new_x1 = ex1 + hit_cols[0] as i32 - 2;
                                    if new_x1 < bb.x {
                                        let clamped = new_x1.max(wx1_i);
                                        bb.w += bb.x - clamped;
                                        bb.x = clamped;
                                    }
                                } else {
                                    let new_x2 = ex1 + *hit_cols.last().unwrap() as i32 + 3;
                                    if new_x2 > bb.x + bb.w {
                                        bb.w = new_x2.min(wx2_i) - bb.x;
                                    }
                                }
                            }
                        }
                    }
                }
            }
            // Stop right edge before a trailing % label if separated by >=6px blank gap inside rightmost 48px
            if bb.w >= 220 {
                let ty1 = (bb.y + 5).max(0) as usize;
                let ty2 = (bb.y + bb.h - 5).min(ih).max(ty1 as i32) as usize;
                let tx1 = (bb.x + bb.w - 48).max(0) as usize;
                let tx2 = (bb.x + bb.w).min(iw).max(tx1 as i32) as usize;
                if ty2 > ty1 && tx2 > tx1 {
                    let tb_x1 = bb.x.clamp(0, iw) as usize;
                    let tb_x2 = bb.x2().clamp(0, iw) as usize;
                    let tb_y1 = bb.y.clamp(0, ih.saturating_sub(1)) as usize;
                    let tb_y2 = bb.y2().saturating_sub(1).clamp(0, ih.saturating_sub(1)) as usize;
                    let mut t_bg_s = Vec::with_capacity((tb_x2 - tb_x1) * 2);
                    if tb_x2 > tb_x1 {
                        t_bg_s.extend_from_slice(&planes.gray[tb_y1 * planes.w + tb_x1..tb_y1 * planes.w + tb_x2]);
                        t_bg_s.extend_from_slice(&planes.gray[tb_y2 * planes.w + tb_x1..tb_y2 * planes.w + tb_x2]);
                    }
                    let t_bg = if t_bg_s.is_empty() { bg_est } else { median_u8(&t_bg_s) };
                    let t_thr = if t_bg < 120.0 { 25.0 } else { 10.0 };
                    let t_len = tx2 - tx1;
                    let t_col: Vec<bool> = (0..t_len)
                        .map(|c| {
                            let gx = tx1 + c;
                            (ty1..ty2).any(|gy| (planes.gray[gy * planes.w + gx] as f64 - t_bg).abs() >= t_thr)
                        })
                        .collect();
                    if t_len > 12 {
                        for gx in (5..=t_len - 8).rev() {
                            if !t_col[gx..gx + 6].iter().any(|&v| v) {
                                bb.w = (bb.w - 48) + gx as i32 + 1;
                                break;
                            }
                        }
                    }
                }
            }
            let geom = measure_slider_geom(planes, bb, "horizontal");
            let blue_band = mask_fill_ratio(&blue_m, rw, x, ym.saturating_sub(3), w, ((ym + 4).min(rh)).saturating_sub(ym.saturating_sub(3)));
            out.push(SliderCand {
                bbox: bb,
                orientation: "horizontal",
                has_thumb_cue: !geom.thumbs.is_empty(),
                score_hint: geom.thumbs.len() as f64 + blue_band * 0.5,
                geom,
                label: String::new(),
                has_readout_near: false,
                near_edge_scrollbar: false,
            });
        }
        return out;
    }

    // Vertical bars
    let (top_h, blk_h) = morph_tophat_blackhat(&roi_g, rw, rh, 13, 1);
    let mut bar = vec![0u8; n];
    for i in 0..n {
        if top_h[i] >= 16 || blk_h[i] >= 16 || blue_m[i] != 0 {
            bar[i] = 255;
        }
    }
    bar = morph_open(&bar, rw, rh, 1, 15);
    let bridged = morph_close(&bar, rw, rh, 3, 28);
    for (x, y, w, h, _) in connected_components(&bridged, rw, rh) {
        if h < 85 || w > 34 || w < 2 || (h as f64 / w.max(1) as f64) < 3.2 {
            continue;
        }
        if (wx1 + x) as i32 >= win_frame.x2() - 22 && h >= 60 {
            continue;
        }
        let mut row_sums: Vec<f32> = (y..y + h)
            .map(|cy| (x..x + w).filter(|&cx| bar[cy * rw + cx] != 0).count() as f32)
            .collect();
        if median_f32(&mut row_sums.clone()) > 11.0 || percentile_f32(&mut row_sums, 90.0) > 24.0 {
            continue;
        }
        let mut xm = x;
        let mut best_cs = 0usize;
        for cx in x..x + w {
            let cs = (y..y + h).filter(|&cy| bar[cy * rw + cx] != 0).count();
            if cs > best_cs { best_cs = cs; xm = cx; }
        }
        let bx1 = (wx1 + xm).saturating_sub(12) as i32;
        let bx2 = (wx1 + xm + 12).min(planes.w) as i32;
        let by1 = (wy1 + y) as i32;
        let by2 = (wy1 + y + h).min(planes.h) as i32;
        let bb = BBox::new(bx1, by1, (bx2 - bx1).max(16), by2 - by1);
        let geom = measure_slider_geom(planes, bb, "vertical");
        out.push(SliderCand {
            bbox: bb,
            orientation: "vertical",
            has_thumb_cue: !geom.thumbs.is_empty(),
            score_hint: geom.thumbs.len() as f64 + 0.5,
            geom,
            label: String::new(),
            has_readout_near: false,
            near_edge_scrollbar: bb.x >= win_frame.x2() - 28,
        });
    }
    out
}

/// Pure slider proposer mirroring `slider_pipeline.py:propose_sliders`.
pub fn propose_slider_cands(
    img: RgbImage<'_>,
    win_frame: BBox,
    ocr_items: &[OcrItem<'_>],
) -> Vec<SliderCand> {
    if !img.is_valid() || img.width == 0 || img.height == 0 {
        return Vec::new();
    }
    let planes = GrayHsvPlanes::from_image(img);
    let mut raw = scan_1d_bars(&planes, win_frame, "horizontal");
    raw.extend(scan_1d_bars(&planes, win_frame, "vertical"));
    let mut gcands: Vec<GeomCand> = raw
        .iter()
        .enumerate()
        .map(|(i, c)| {
            let grp = if c.orientation == "horizontal" { 0 } else { 1 };
            GeomCand::new(c.bbox, if c.has_thumb_cue { 1 } else { 0 }, c.score_hint, i as u32, grp)
        })
        .collect();
    let kept = l0_geom::nms_merge_boxes(&mut gcands, &GeomNmsPolicy::slider());
    let ocr_pol = OcrSpatialPolicy::default();
    kept.into_iter()
        .map(|i| {
            let mut c = raw[i].clone();
            c.label = pair_slider_label(c.bbox, c.orientation, ocr_items, win_frame);
            c.has_readout_near =
                l0_ocr::find_nearby_readout(c.bbox, c.orientation == "vertical", ocr_items, &ocr_pol)
                    .is_some();
            c
        })
        .collect()
}

pub struct SliderCtx<'a> {
    pub img: RgbImage<'a>,
    pub win_frame: BBox,
    pub ocr_items: &'a [OcrItem<'a>],
    pub cands: &'a [SliderCand],
    pub embeddings: &'a [[f64; 384]],
    pub pca: &'a PcaModel,
    pub model: &'a Model,
    pub thresholds: &'a ThresholdMap,
    pub regions: &'a [RegionInfo],
    pub model_name: &'a str,
}

pub enum SliderStage {
    Window,
    Pixel {
        vis8: Vec<[f64; 8]>,
        cues4: Vec<[f64; 4]>,
        is_dark: Vec<bool>,
        mid_std: Vec<f64>,
    },
    Ocr {
        vis8: Vec<[f64; 8]>,
        cues4: Vec<[f64; 4]>,
        is_dark: Vec<bool>,
        mid_std: Vec<f64>,
        tail8: Vec<[f64; 8]>,
        labels: Vec<String>,
        has_readout: Vec<bool>,
    },
    Encoded {
        vecs: Vec<[f64; 64]>,
        labels: Vec<String>,
    },
}

fn slider_chip_pixel(
    ctx: &SliderCtx<'_>,
    state: SliderStage,
) -> Result<ControlFlow<SliderOutput, SliderStage>, String> {
    let SliderStage::Window = state else {
        return Err("SLIDER_EXPECTED_WINDOW".into());
    };
    if ctx.cands.len() != ctx.embeddings.len() {
        return Err("SLIDER_EMBEDDINGS_LEN_MISMATCH".into());
    }
    let planes = GrayHsvPlanes::from_image(ctx.img);
    let mut vis8 = Vec::with_capacity(ctx.cands.len());
    let mut cues4 = Vec::with_capacity(ctx.cands.len());
    let mut is_dark_v = Vec::with_capacity(ctx.cands.len());
    let mut mid_std_v = Vec::with_capacity(ctx.cands.len());
    for c in ctx.cands {
        let bb = c.bbox;
        let iw = planes.w as i32;
        let ih = planes.h as i32;
        let x1 = bb.x.clamp(0, iw) as usize;
        let y1 = bb.y.clamp(0, ih) as usize;
        let x2 = bb.x2().clamp(0, iw) as usize;
        let y2 = bb.y2().clamp(0, ih) as usize;
        let cw = x2.saturating_sub(x1);
        let ch = y2.saturating_sub(y1);
        let mut cg = Vec::with_capacity(cw * ch);
        let mut sat_sum = 0u64;
        let mut blue_cnt = 0usize;
        let mut green_cnt = 0usize;
        for y in y1..y2 {
            for x in x1..x2 {
                let i = y * planes.w + x;
                cg.push(planes.gray[i]);
                sat_sum += planes.hsv_s[i] as u64;
                if (92..=130).contains(&planes.hsv_h[i]) && planes.hsv_s[i] >= 75 { blue_cnt += 1; }
                if (48..=88).contains(&planes.hsv_h[i]) && planes.hsv_s[i] >= 85 { green_cnt += 1; }
            }
        }
        if cg.is_empty() {
            cg = vec![240u8; 64];
        }
        let tot = cg.len().max(1) as f64;
        let mean_g = mean_u8(&cg) / 255.0;
        let mean_sat = (sat_sum as f64 / tot) / 255.0;
        let blue_r = blue_cnt as f64 / tot;
        let green_r = green_cnt as f64 / tot;
        let mut cg_f: Vec<f32> = cg.iter().map(|&v| v as f32).collect();
        let contrast = (percentile_f32(&mut cg_f, 95.0) - percentile_f32(&mut cg_f, 5.0)) as f64 / 255.0;
        let edge_r = if cw >= 3 && ch >= 3 {
            let e = l0_pixel::canny_edges(&cg, cw, ch, 30, 100);
            e.iter().filter(|&&v| v > 0).count() as f64 / tot
        } else {
            0.0
        };
        let (bg, prom, thinness, m_std) = if c.orientation == "horizontal" && cw > 0 && ch > 0 {
            let mut bg_s = Vec::with_capacity(cw * 2);
            bg_s.extend_from_slice(&cg[..cw]);
            bg_s.extend_from_slice(&cg[(ch - 1) * cw..]);
            let bgv = median_u8(&bg_s);
            let cy_loc = ch / 2;
            let rb: Vec<usize> = (0..ch).filter(|&r| { let d = r.abs_diff(cy_loc); (5..=10).contains(&d) }).collect();
            let prom = if !rb.is_empty() {
                let d_thr = if bgv < 120.0 { 35.0 } else { 6.0 };
                let mut col_p: Vec<f32> = (0..cw)
                    .map(|col| {
                        let hits = rb.iter().filter(|&&r| (cg[r * cw + col] as f64 - bgv).abs() >= d_thr).count();
                        hits as f32 / rb.len() as f32
                    })
                    .collect();
                let mx = col_p.iter().copied().fold(0.0_f32, f32::max);
                let md = median_f32(&mut col_p);
                (mx - md).clamp(0.0, 1.0) as f64
            } else {
                0.0
            };
            let thin = (bb.w as f64 / bb.h.max(1) as f64).min(28.0) / 28.0;
            let mid_row = &cg[cy_loc * cw..(cy_loc + 1) * cw];
            (bgv, prom, thin, std_u8(mid_row) / 255.0)
        } else if cw > 0 && ch > 0 {
            let mut bg_s = Vec::with_capacity(ch * 2);
            for r in 0..ch {
                bg_s.push(cg[r * cw]);
                bg_s.push(cg[r * cw + cw - 1]);
            }
            let bgv = median_u8(&bg_s);
            let cx_loc = cw / 2;
            let cb: Vec<usize> = (0..cw).filter(|&col| { let d = col.abs_diff(cx_loc); (5..=11).contains(&d) }).collect();
            let prom = if !cb.is_empty() {
                let d_thr = if bgv < 120.0 { 35.0 } else { 6.0 };
                let mut row_p: Vec<f32> = (0..ch)
                    .map(|r| {
                        let hits = cb.iter().filter(|&&col| (cg[r * cw + col] as f64 - bgv).abs() >= d_thr).count();
                        hits as f32 / cb.len() as f32
                    })
                    .collect();
                let mx = row_p.iter().copied().fold(0.0_f32, f32::max);
                let md = median_f32(&mut row_p);
                (mx - md).clamp(0.0, 1.0) as f64
            } else {
                0.0
            };
            let thin = (bb.h as f64 / bb.w.max(1) as f64).min(28.0) / 28.0;
            let mid_col: Vec<u8> = (0..ch).map(|r| cg[r * cw + cx_loc]).collect();
            (bgv, prom, thin, std_u8(&mid_col) / 255.0)
        } else {
            (240.0, 0.0, 0.0, 0.0)
        };
        let tick = tick_mark_signal(&planes, bb, c.orientation);
        cues4.push([prom, thinness, (blue_r * 6.0).min(1.0), tick]);
        vis8.push([
            mean_g,
            mean_sat,
            blue_r,
            green_r,
            contrast,
            edge_r,
            (mean_g - bg / 255.0).abs(),
            if green_r >= 0.04 { 1.0 } else { 0.0 },
        ]);
        is_dark_v.push(bg < 120.0);
        mid_std_v.push(m_std);
    }
    Ok(Continue(SliderStage::Pixel {
        vis8,
        cues4,
        is_dark: is_dark_v,
        mid_std: mid_std_v,
    }))
}

fn slider_chip_ocr(
    ctx: &SliderCtx<'_>,
    state: SliderStage,
) -> Result<ControlFlow<SliderOutput, SliderStage>, String> {
    let SliderStage::Pixel { vis8, cues4, is_dark, mid_std } = state else {
        return Err("SLIDER_EXPECTED_PIXEL".into());
    };
    let ocr_pol = OcrSpatialPolicy::default();
    let mut labels = Vec::with_capacity(ctx.cands.len());
    let mut has_readout = Vec::with_capacity(ctx.cands.len());
    let mut tail8 = Vec::with_capacity(ctx.cands.len());
    for (i, c) in ctx.cands.iter().enumerate() {
        let lbl = if c.label.is_empty() {
            pair_slider_label(c.bbox, c.orientation, ctx.ocr_items, ctx.win_frame)
        } else {
            c.label.clone()
        };
        let hr = c.has_readout_near
            || l0_ocr::find_nearby_readout(c.bbox, c.orientation == "vertical", ctx.ocr_items, &ocr_pol)
                .is_some();
        let geom12 = normalize_bbox_aspect_div(c.bbox, ctx.win_frame, 28.0, true);
        let txt_near = ctx
            .ocr_items
            .iter()
            .filter(|it| {
                it.cx >= (c.bbox.x - 40) as f64
                    && it.cx <= (c.bbox.x2() + 50) as f64
                    && it.cy >= (c.bbox.y - 36) as f64
                    && it.cy <= (c.bbox.y2() + 30) as f64
            })
            .map(|it| it.text)
            .collect::<Vec<_>>()
            .join(" ");
        let has_pct_num = txt_near.contains('%') || txt_near.chars().any(|ch| ch.is_ascii_digit());
        let has_time = txt_near.contains(':') && txt_near.chars().any(|ch| ch.is_ascii_digit());
        let has_minmax = ["慢", "快", "小", "大", "正常", "最大", "长", "短", "0%", "100%"]
            .iter()
            .any(|k| txt_near.contains(k));
        let lbl_len = (lbl.chars().count().min(20) as f64) / 20.0;
        let in_body = (0.15..=0.95).contains(&geom12[4]) && (0.10..=0.95).contains(&geom12[5]);
        let in_top = geom12[5] <= 0.15;
        tail8.push([
            if has_pct_num { 1.0 } else { 0.0 },
            if has_time { 1.0 } else { 0.0 },
            if has_minmax { 1.0 } else { 0.0 },
            lbl_len,
            if in_body { 1.0 } else { 0.0 },
            if in_top { 1.0 } else { 0.0 },
            if is_dark[i] { 1.0 } else { 0.0 },
            mid_std[i],
        ]);
        labels.push(lbl);
        has_readout.push(hr);
    }
    Ok(Continue(SliderStage::Ocr { vis8, cues4, is_dark, mid_std, tail8, labels, has_readout }))
}

fn slider_chip_encode(
    ctx: &SliderCtx<'_>,
    state: SliderStage,
) -> Result<ControlFlow<SliderOutput, SliderStage>, String> {
    let SliderStage::Ocr { vis8, cues4, tail8, labels, has_readout, .. } = state else {
        return Err("SLIDER_EXPECTED_OCR".into());
    };
    let n = ctx.cands.len();
    let mut vecs = Vec::with_capacity(n);
    for i in 0..n {
        let c = &ctx.cands[i];
        let proj = l0_encode::try_project_pca_20(&ctx.embeddings[i], ctx.pca)
            .map_err(|e| e.to_string())?;
        let is_h = if c.orientation == "horizontal" { 1.0 } else { 0.0 };
        let n_thumbs = c.geom.thumbs.len();
        let head4 = [
            is_h,
            1.0 - is_h,
            if n_thumbs >= 1 { 1.0 } else { 0.0 },
            if c.geom.is_dual_thumb { 1.0 } else { 0.0 },
        ];
        let geom12 = normalize_bbox_aspect_div(c.bbox, ctx.win_frame, 28.0, true);
        let parallel_peers = ctx
            .cands
            .iter()
            .enumerate()
            .filter(|&(j, o)| {
                j != i
                    && o.orientation == c.orientation
                    && if c.orientation == "horizontal" {
                        (o.bbox.x - c.bbox.x).abs() <= 40 && (o.bbox.y - c.bbox.y).abs() <= 180
                    } else {
                        (o.bbox.y - c.bbox.y).abs() <= 30 && (o.bbox.x - c.bbox.x).abs() <= 400
                    }
            })
            .count();
        let thumb_kind = if n_thumbs == 1 { 1.0 } else if n_thumbs >= 2 { 0.7 } else { 0.0 };
        let has_right_pad = if (1.0 - (geom12[0] + geom12[2]).max(0.0)) >= 0.02 { 1.0 } else { 0.0 };
        let ctx8 = [
            (n_thumbs.min(2) as f64) / 2.0,
            thumb_kind,
            has_right_pad,
            if c.near_edge_scrollbar { 1.0 } else { 0.0 },
            if !labels[i].is_empty() { 1.0 } else { 0.0 },
            if has_readout[i] { 1.0 } else { 0.0 },
            (parallel_peers.min(4) as f64) / 4.0,
            if c.geom.disabled_cue { 1.0 } else { 0.0 },
        ];
        vecs.push(l0_encode::encode_slider_64(head4, cues4[i], geom12, vis8[i], ctx8, tail8[i], proj));
    }
    Ok(Continue(SliderStage::Encoded { vecs, labels }))
}

fn slider_chip_score(
    ctx: &SliderCtx<'_>,
    state: SliderStage,
) -> Result<ControlFlow<SliderOutput, SliderStage>, String> {
    let SliderStage::Encoded { vecs, labels } = state else {
        return Err("SLIDER_EXPECTED_ENCODED".into());
    };
    if vecs.is_empty() {
        return Ok(Break(SliderOutput {
            engine: "track6-slider-v1".to_string(),
            model_used: ctx.model_name.to_string(),
            sliders: Vec::new(),
            candidate_count: 0,
        }));
    }
    let scores = l0_score::score_batch_64(ctx.model, &vecs).map_err(|e| e.to_string())?;
    let thr = ctx.thresholds.get_flat("slider").unwrap_or(0.0);
    let mut hits = Vec::new();
    for (i, c) in ctx.cands.iter().enumerate() {
        if scores[i] <= thr {
            continue;
        }
        hits.push(SliderHit {
            bbox: c.bbox,
            orientation: c.geom.orientation,
            track_range: c.geom.track_range,
            thumbs: c.geom.thumbs.clone(),
            ratio_low: c.geom.ratio_low,
            ratio_high: c.geom.ratio_high,
            is_dual_thumb: c.geom.is_dual_thumb,
            has_ticks: c.geom.has_ticks,
            disabled: c.geom.disabled_cue,
            enabled: !c.geom.disabled_cue,
            label: labels[i].clone(),
            region: assign_region_for_bbox(c.bbox, ctx.regions).to_string(),
            score: scores[i],
            threshold: thr,
            model_used: ctx.model_name.to_string(),
        });
    }
    hits.sort_by_key(|s| (s.bbox.y, s.bbox.x));
    Ok(Break(SliderOutput {
        engine: "track6-slider-v1".to_string(),
        model_used: ctx.model_name.to_string(),
        sliders: hits,
        candidate_count: ctx.cands.len(),
    }))
}

/// Circuit 4: `l1.slider_perceive` (`l0.pixel_stats -> l0.ocr_spatial -> l0.pca_encode64 -> l0.nnbin_score`).
pub fn slider_perceive_chain<'a>() -> StaticChain<SliderCtx<'a>, SliderStage, SliderOutput, 4> {
    StaticChain::bind_chips(
        "l1.slider_perceive",
        "window",
        "sliders",
        [
            Chip::new("l0.pixel_stats", "window", "pixel", Effect::Pure, slider_chip_pixel),
            Chip::new("l0.ocr_spatial", "pixel", "ocr", Effect::Pure, slider_chip_ocr),
            Chip::new("l0.pca_encode64", "ocr", "encoded", Effect::Pure, slider_chip_encode),
            Chip::new("l0.nnbin_score", "encoded", "sliders", Effect::Pure, slider_chip_score),
        ],
    )
}

// ===========================================================================
// 5. L1 Circuit: `l1.copy_icon_perceive`
//    Chips: l0.pixel_stats -> l0.ocr_spatial -> l0.pca_encode64 -> l0.nnbin_score
// ===========================================================================

#[derive(Clone, Debug, PartialEq)]
pub struct CopyIconCand {
    pub bbox: BBox,
    pub is_pill: bool,
    pub ocr_text: String,
    pub src: &'static str,
}

fn matches_copy_bbox(cand: BBox, gt: BBox) -> bool {
    if l0_geom::box_iou(cand, gt) >= 0.40 {
        return true;
    }
    let (cx, cy) = cand.center_f64();
    let (gx, gy) = gt.center_f64();
    (cx - gx).abs() <= 10.0 && (cy - gy).abs() <= 10.0
}

/// Pure copy-icon proposer mirroring `copy_icon_pipeline.py:propose_copy_icons`.
pub fn propose_copy_icon_cands(
    img: RgbImage<'_>,
    win_frame: BBox,
    ocr_items: &[OcrItem<'_>],
) -> Vec<CopyIconCand> {
    if !img.is_valid() || img.width == 0 || img.height == 0 {
        return Vec::new();
    }
    let iw = img.width as i32;
    let ih = img.height as i32;
    let wx1 = (win_frame.x + 4).max(0) as usize;
    let wy1 = (win_frame.y + 28).max(0) as usize;
    let wx2 = (win_frame.x2() - 4).min(iw).max(wx1 as i32) as usize;
    let wy2 = (win_frame.y2() - 4).min(ih).max(wy1 as i32) as usize;
    let rw = wx2.saturating_sub(wx1);
    let rh = wy2.saturating_sub(wy1);
    if rw == 0 || rh == 0 {
        return Vec::new();
    }

    let mut raw: Vec<CopyIconCand> = Vec::new();
    // Strategy A: OCR-anchored pills
    for it in ocr_items {
        let txt = it.text.trim();
        let tl = txt.to_lowercase();
        if !["复制", "已复制", "copy", "copied"].iter().any(|k| tl.contains(k)) {
            continue;
        }
        if it.cx < wx1 as f64 || it.cx > wx2 as f64 || it.cy < wy1 as f64 || it.cy > wy2 as f64
            || it.bbox.w > 90 || it.bbox.h > 28
        {
            continue;
        }
        let bx1 = (it.bbox.x - 28).max(wx1 as i32);
        let bx2 = (it.bbox.x2() + 12).min(wx2 as i32);
        let by1 = (it.cy.round() as i32 - 15).max(wy1 as i32);
        let by2 = (it.cy.round() as i32 + 15).min(wy2 as i32);
        let bw = bx2 - bx1;
        let bh = by2 - by1;
        if (48..=108).contains(&bw) && (20..=36).contains(&bh) {
            raw.push(CopyIconCand {
                bbox: BBox::new(bx1, by1, bw, bh),
                is_pill: true,
                ocr_text: txt.to_string(),
                src: "pill_ocr",
            });
        }
    }

    // Strategy B: Small square stroke-glyph icons via local median bg diff
    let roi = GrayHsvPlanes::from_roi(img, wx1, wy1, wx2, wy2);
    let bg = local_median_bg(&roi.gray, rw, rh, 17);
    let mut mask = vec![0u8; rw * rh];
    for i in 0..rw * rh {
        let diff = (roi.gray[i] as f32 - bg[i] as f32).abs();
        if diff >= 35.0 || (roi.hsv_s[i] >= 65 && diff >= 10.0) {
            mask[i] = 255;
        }
    }
    let dil = morph_rect(&mask, rw, rh, 5, 5, true);
    let ocr_pol = OcrSpatialPolicy { attach_pad: 0, ..OcrSpatialPolicy::default() };
    for (x, y, w, h, _) in connected_components(&dil, rw, rh) {
        if !(14..=38).contains(&w) || !(14..=38).contains(&h) {
            continue;
        }
        let asp = w as f64 / h.max(1) as f64;
        if !(0.62..=1.60).contains(&asp) {
            continue;
        }
        let cx = wx1 as i32 + (x + w / 2) as i32;
        let cy = wy1 as i32 + (y + h / 2) as i32;
        let bx1 = (cx - 15).max(0);
        let by1 = (cy - 15).max(0);
        let bx2 = (bx1 + 30).min(iw);
        let by2 = (by1 + 30).min(ih);
        let bb = BBox::new(bx1, by1, bx2 - bx1, by2 - by1);
        if raw.iter().any(|r| {
            r.is_pill
                && cx >= r.bbox.x - 2
                && cx <= r.bbox.x2() + 2
                && cy >= r.bbox.y - 2
                && cy <= r.bbox.y2() + 2
        }) {
            continue;
        }
        let txt_hit = l0_ocr::attach_ocr_text(bb, ocr_items, &ocr_pol);
        raw.push(CopyIconCand {
            bbox: bb,
            is_pill: false,
            ocr_text: txt_hit,
            src: "icon_cc",
        });
    }

    let mut gcands: Vec<GeomCand> = raw
        .iter()
        .enumerate()
        .map(|(i, c)| GeomCand::new(c.bbox, if c.is_pill { 1 } else { 0 }, 0.0, i as u32, 0))
        .collect();
    let kept_idxs = l0_geom::nms_merge_boxes(
        &mut gcands,
        &GeomNmsPolicy {
            iou_threshold: 0.45,
            inclusive_iou: true,
            require_same_group: false,
            ..GeomNmsPolicy::default()
        },
    );
    let cands: Vec<CopyIconCand> = kept_idxs.into_iter().map(|i| raw[i].clone()).collect();
    cands
        .iter()
        .enumerate()
        .filter(|&(i, c)| {
            if c.is_pill {
                return true;
            }
            let (cx, cy) = c.bbox.center_f64();
            let peers = cands
                .iter()
                .enumerate()
                .filter(|&(j, o)| {
                    if j == i {
                        return false;
                    }
                    let (ocx, ocy) = o.bbox.center_f64();
                    (ocy - cy).abs() <= 14.0 && (ocx - cx).abs() <= 220.0
                })
                .count();
            peers >= 1
        })
        .map(|(_, c)| c.clone())
        .collect()
}

#[derive(Clone, Debug, PartialEq)]
pub struct CopyIconHit {
    pub state: String,
    pub bbox: BBox,
    pub click_target: Point,
    pub is_pill: bool,
    pub ocr_text: String,
    pub score: f64,
    pub threshold: f64,
    pub model_used: String,
}

impl CopyIconHit {
    pub fn to_json(&self) -> String {
        format!(
            "{{\"state\":{},\"bbox\":{},\"clickTarget\":{},\"isPill\":{},\"ocrText\":{},\"score\":{},\"threshold\":{},\"modelUsed\":{}}}",
            escape_json_str(&self.state),
            fmt_bbox_json(self.bbox),
            fmt_point_json(self.click_target),
            self.is_pill,
            escape_json_str(&self.ocr_text),
            fmt_f64_round(self.score, 4),
            fmt_f64_round(self.threshold, 4),
            escape_json_str(&self.model_used),
        )
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct CopyIconOutput {
    pub engine: String,
    pub model_used: String,
    pub icons: BTreeMap<String, Vec<CopyIconHit>>,
    pub candidate_count: usize,
}

impl CopyIconOutput {
    pub fn to_json(&self) -> String {
        let entries: Vec<String> = self
            .icons
            .iter()
            .map(|(k, list)| {
                let items: Vec<String> = list.iter().map(CopyIconHit::to_json).collect();
                format!("{}:[{}]", escape_json_str(k), items.join(","))
            })
            .collect();
        format!(
            "{{\"engine\":{},\"modelUsed\":{},\"icons\":{{{}}},\"candidateCount\":{}}}",
            escape_json_str(&self.engine),
            escape_json_str(&self.model_used),
            entries.join(","),
            self.candidate_count,
        )
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct CopyVerifyResult {
    pub ok: bool,
    pub copy_succeeded: bool,
    pub icon_state: &'static str,
    pub matched_bbox: BBox,
    pub scores: BTreeMap<String, f64>,
    pub thresholds: BTreeMap<String, f64>,
    pub model_used: String,
}

impl CopyVerifyResult {
    pub fn to_json(&self) -> String {
        let sc: Vec<String> = self.scores.iter().map(|(k, v)| format!("{}:{}", escape_json_str(k), fmt_f64_round(*v, 4))).collect();
        let th: Vec<String> = self.thresholds.iter().map(|(k, v)| format!("{}:{}", escape_json_str(k), fmt_f64_round(*v, 4))).collect();
        format!(
            "{{\"ok\":{},\"copySucceeded\":{},\"iconState\":{},\"matchedBbox\":{},\"scores\":{{{}}},\"thresholds\":{{{}}},\"modelUsed\":{}}}",
            self.ok,
            self.copy_succeeded,
            escape_json_str(self.icon_state),
            fmt_bbox_json(self.matched_bbox),
            sc.join(","),
            th.join(","),
            escape_json_str(&self.model_used),
        )
    }
}

pub struct CopyIconCtx<'a> {
    pub img: RgbImage<'a>,
    pub win_frame: BBox,
    pub ocr_items: &'a [OcrItem<'a>],
    pub cands: &'a [CopyIconCand],
    pub embeddings: &'a [[f64; 384]],
    pub pca: &'a PcaModel,
    pub model: &'a Model,
    pub thresholds: &'a ThresholdMap,
    pub model_name: &'a str,
}

pub struct CopyVisualFeats {
    cues6: [f64; 6],
    vis8: [f64; 8],
    is_dark: f64,
    ink_density: f64,
}

fn extract_copy_visual(img: RgbImage<'_>, c: &CopyIconCand) -> CopyVisualFeats {
    let bb = c.bbox;
    let Some((x1, y1, x2, y2)) = clamp_bbox_usize(img, bb) else {
        return CopyVisualFeats {
            cues6: [0.0; 6],
            vis8: [0.0; 8],
            is_dark: 0.0,
            ink_density: 0.0,
        };
    };
    let planes = GrayHsvPlanes::from_roi(img, x1, y1, x2, y2);
    let (cw, ch) = (planes.w, planes.h);
    let n = cw * ch;
    let mut ring = Vec::with_capacity(2 * (cw + ch));
    ring.extend_from_slice(&planes.gray[..cw]);
    ring.extend_from_slice(&planes.gray[(ch - 1) * cw..]);
    for y in 0..ch {
        ring.push(planes.gray[y * cw]);
        ring.push(planes.gray[y * cw + cw - 1]);
    }
    let bg_l = median_u8(&ring);
    let is_dark = if bg_l < 120.0 { 1.0 } else { 0.0 };
    let mut fg_mask = vec![false; n];
    let mut delta_sum = 0.0f64;
    let mut fg_cnt = 0usize;
    let mut sat_sum = 0u64;
    let mut green_cnt = 0usize;
    let mut blue_cnt = 0usize;
    for i in 0..n {
        let d = (planes.gray[i] as f64 - bg_l).abs();
        delta_sum += d;
        if d >= 32.0 {
            fg_mask[i] = true;
            fg_cnt += 1;
        }
        let (hh, ss, vv) = (planes.hsv_h[i], planes.hsv_s[i], planes.hsv_v[i]);
        sat_sum += ss as u64;
        if (48..=90).contains(&hh) && ss >= 45 && vv >= 70 { green_cnt += 1; }
        if (95..=130).contains(&hh) && ss >= 65 { blue_cnt += 1; }
    }
    let nf = n.max(1) as f64;
    let fg_delta = (delta_sum / nf) / 255.0;
    let ink_density = fg_cnt as f64 / nf;
    let green_frac = green_cnt as f64 / nf;
    let blue_frac = blue_cnt as f64 / nf;

    let (gx, gy) = sobel_abs_xy(&planes.gray, cw, ch);
    let mut h_cnt = 0usize;
    let mut v_cnt = 0usize;
    let mut d_cnt = 0usize;
    for i in 0..n {
        let gxv = gx[i] * 4.0;
        let gyv = gy[i] * 4.0;
        let mag = gxv + gyv + 1e-6;
        if mag >= 80.0 {
            if gyv > gxv * 1.6 { h_cnt += 1; }
            if gxv > gyv * 1.6 { v_cnt += 1; }
            if (gxv - gyv).abs() <= mag * 0.45 { d_cnt += 1; }
        }
    }
    let horiz_f = h_cnt as f64 / nf;
    let vert_f = v_cnt as f64 / nf;
    let diag_f = d_cnt as f64 / nf;
    let hv_ratio = ((horiz_f + vert_f) / diag_f.max(1e-4)).min(4.0) / 4.0;

    let mh = (ch / 2).max(1);
    let mw = (cw / 2).max(1);
    let quad_mean = |r0: usize, r1: usize, c0: usize, c1: usize| -> f64 {
        let mut s = 0usize;
        let mut t = 0usize;
        for y in r0..r1.min(ch) {
            for x in c0..c1.min(cw) {
                if fg_mask[y * cw + x] { s += 1; }
                t += 1;
            }
        }
        s as f64 / t.max(1) as f64
    };
    let ur = quad_mean(0, mh, mw, cw);
    let ll = quad_mean(mh, ch, 0, mw);
    let ul = quad_mean(0, mh, 0, mw);
    let check_asym = ((ur - ul) + (diag_f - horiz_f)).clamp(-1.0, 1.0);
    let ocr_f = OcrFeat16::from_text(&c.ocr_text);
    let cues6 = [
        (green_frac * 5.0).min(1.0),
        check_asym,
        hv_ratio,
        ur - ll,
        if c.is_pill { 1.0 } else { 0.0 },
        if ocr_f.has_copy || ocr_f.has_copied { 1.0 } else { 0.0 },
    ];
    let vis8 = [
        fg_delta,
        ink_density,
        (sat_sum as f64 / nf) / 255.0,
        green_frac,
        blue_frac,
        horiz_f,
        vert_f,
        diag_f,
    ];
    CopyVisualFeats { cues6, vis8, is_dark, ink_density }
}

pub enum CopyStage {
    Window,
    Pixel {
        vis: Vec<CopyVisualFeats>,
    },
    Ocr {
        vis: Vec<CopyVisualFeats>,
        ocr_feats: Vec<OcrFeat16>,
        near_lang: Vec<f64>,
    },
    Encoded {
        projs: Vec<[f64; 20]>,
        vis: Vec<CopyVisualFeats>,
        ocr_feats: Vec<OcrFeat16>,
        near_lang: Vec<f64>,
    },
}

fn encode_copy_row(
    cands: &[CopyIconCand],
    idx: usize,
    win_frame: BBox,
    vis: &CopyVisualFeats,
    ocr_f: &OcrFeat16,
    near_lang: f64,
    cls_idx: usize,
    proj: [f64; 20],
) -> [f64; 64] {
    let bb = cands[idx].bbox;
    let mut geom12 = normalize_bbox_aspect_div(bb, win_frame, 4.0, false);
    geom12[7] = ((bb.area() as f64) / (win_frame.area().max(1) as f64)).min(0.1) * 10.0;
    let (cx, cy) = bb.center_f64();
    let mut row_peers = 0usize;
    let mut left_peers = 0usize;
    for (j, o) in cands.iter().enumerate() {
        if j == idx {
            continue;
        }
        let (ocx, ocy) = o.bbox.center_f64();
        if (ocy - cy).abs() <= 14.0 && (ocx - cx).abs() <= 260.0 {
            row_peers += 1;
            if ocx < cx - 8.0 {
                left_peers += 1;
            }
        }
    }
    let is_leftmost = if row_peers >= 1 && left_peers == 0 { 1.0 } else { 0.0 };
    let rank_norm = if row_peers > 0 { left_peers as f64 / row_peers as f64 } else { 0.0 };
    let near_right = if (geom12[0] + geom12[2]) >= 0.72 { 1.0 } else { 0.0 };
    let asp_raw = bb.w as f64 / bb.h.max(1) as f64;
    let is_sq = if (0.75..=1.35).contains(&asp_raw) { 1.0 } else { 0.0 };
    let ctx8 = [
        (row_peers.min(6) as f64) / 6.0,
        is_leftmost,
        rank_norm,
        near_right,
        if geom12[1] >= 0.20 { 1.0 } else { 0.0 },
        vis.is_dark,
        is_sq,
        (vis.ink_density * 3.0).min(1.0),
    ];
    let cx_in_band = if (0.10..=0.95).contains(&geom12[4]) { 1.0 } else { 0.0 };
    let cy_ge_045 = if geom12[5] >= 0.45 { 1.0 } else { 0.0 };
    l0_encode::encode_copy_icon_64(
        cls_idx,
        vis.cues6,
        geom12,
        vis.vis8,
        ctx8,
        ocr_f,
        near_lang,
        cx_in_band,
        cy_ge_045,
        proj,
    )
}

fn copy_chip_pixel(
    ctx: &CopyIconCtx<'_>,
    state: CopyStage,
) -> Result<ControlFlow<CopyIconOutput, CopyStage>, String> {
    let CopyStage::Window = state else {
        return Err("COPY_EXPECTED_WINDOW".into());
    };
    if ctx.cands.len() != ctx.embeddings.len() {
        return Err("COPY_EMBEDDINGS_LEN_MISMATCH".into());
    }
    let vis = ctx.cands.iter().map(|c| extract_copy_visual(ctx.img, c)).collect();
    Ok(Continue(CopyStage::Pixel { vis }))
}

fn copy_chip_ocr(
    ctx: &CopyIconCtx<'_>,
    state: CopyStage,
) -> Result<ControlFlow<CopyIconOutput, CopyStage>, String> {
    let CopyStage::Pixel { vis } = state else {
        return Err("COPY_EXPECTED_PIXEL".into());
    };
    let langs = ["shell", "bash", "env", "python", "js", "ts", "json", "sql", "code", "yaml"];
    let mut ocr_feats = Vec::with_capacity(ctx.cands.len());
    let mut near_lang = Vec::with_capacity(ctx.cands.len());
    for c in ctx.cands {
        ocr_feats.push(OcrFeat16::from_text(&c.ocr_text));
        let cy = c.bbox.center_f64().1;
        let hit = ctx.ocr_items.iter().any(|it| {
            (it.cy - cy).abs() <= 18.0 && langs.contains(&it.text.trim().to_lowercase().as_str())
        });
        near_lang.push(if hit { 1.0 } else { 0.0 });
    }
    Ok(Continue(CopyStage::Ocr { vis, ocr_feats, near_lang }))
}

fn copy_chip_encode(
    ctx: &CopyIconCtx<'_>,
    state: CopyStage,
) -> Result<ControlFlow<CopyIconOutput, CopyStage>, String> {
    let CopyStage::Ocr { vis, ocr_feats, near_lang } = state else {
        return Err("COPY_EXPECTED_OCR".into());
    };
    let mut projs = Vec::with_capacity(ctx.embeddings.len());
    for e in ctx.embeddings {
        projs.push(l0_encode::try_project_pca_20(e, ctx.pca).map_err(|er| er.to_string())?);
    }
    Ok(Continue(CopyStage::Encoded { projs, vis, ocr_feats, near_lang }))
}

fn copy_chip_score(
    ctx: &CopyIconCtx<'_>,
    state: CopyStage,
) -> Result<ControlFlow<CopyIconOutput, CopyStage>, String> {
    let CopyStage::Encoded { projs, vis, ocr_feats, near_lang } = state else {
        return Err("COPY_EXPECTED_ENCODED".into());
    };
    let mut icons = BTreeMap::new();
    let n = ctx.cands.len();
    for (ci, &cls_name) in COPY_ICON_CLASSES.iter().enumerate() {
        if n == 0 {
            icons.insert(cls_name.to_string(), Vec::new());
            continue;
        }
        let rows: Vec<[f64; 64]> = (0..n)
            .map(|i| encode_copy_row(ctx.cands, i, ctx.win_frame, &vis[i], &ocr_feats[i], near_lang[i], ci, projs[i]))
            .collect();
        let sc = l0_score::score_batch_64(ctx.model, &rows).map_err(|e| e.to_string())?;
        let thr = ctx.thresholds.get_flat(cls_name).unwrap_or(0.0);
        let mut hits = Vec::new();
        for i in 0..n {
            if sc[i] > thr {
                let bb = ctx.cands[i].bbox;
                hits.push(CopyIconHit {
                    state: cls_name.to_string(),
                    bbox: bb,
                    click_target: l0_geom::resolve_click_target(bb),
                    is_pill: ctx.cands[i].is_pill,
                    ocr_text: ctx.cands[i].ocr_text.clone(),
                    score: sc[i],
                    threshold: thr,
                    model_used: ctx.model_name.to_string(),
                });
            }
        }
        hits.sort_by_key(|h| (h.bbox.y, h.bbox.x));
        icons.insert(cls_name.to_string(), hits);
    }
    Ok(Break(CopyIconOutput {
        engine: "track7-copy-v1".to_string(),
        model_used: ctx.model_name.to_string(),
        icons,
        candidate_count: n,
    }))
}

/// Circuit 5: `l1.copy_icon_perceive` (`l0.pixel_stats -> l0.ocr_spatial -> l0.pca_encode64 -> l0.nnbin_score`).
pub fn copy_icon_perceive_chain<'a>() -> StaticChain<CopyIconCtx<'a>, CopyStage, CopyIconOutput, 4> {
    StaticChain::bind_chips(
        "l1.copy_icon_perceive",
        "window",
        "copy_icons",
        [
            Chip::new("l0.pixel_stats", "window", "pixel", Effect::Pure, copy_chip_pixel),
            Chip::new("l0.ocr_spatial", "pixel", "ocr", Effect::Pure, copy_chip_ocr),
            Chip::new("l0.pca_encode64", "ocr", "encoded", Effect::Pure, copy_chip_encode),
            Chip::new("l0.nnbin_score", "encoded", "copy_icons", Effect::Pure, copy_chip_score),
        ],
    )
}

/// Pure helper verifying `copy_idle -> copy_success` transition inside a known `icon_bbox`.
/// Mirrors `nn_gui_service.py:verify_copy_bbox_state`.
pub fn verify_copy_bbox(
    img: RgbImage<'_>,
    win_frame: BBox,
    icon_bbox: BBox,
    ocr_items: &[OcrItem<'_>],
    cands: &[CopyIconCand],
    target_embedding: &[f64; 384],
    pca: &PcaModel,
    model: &Model,
    thresholds: &ThresholdMap,
    model_name: &str,
) -> Result<CopyVerifyResult, String> {
    let target = cands
        .iter()
        .find(|c| matches_copy_bbox(c.bbox, icon_bbox))
        .cloned()
        .unwrap_or_else(|| CopyIconCand {
            bbox: icon_bbox,
            is_pill: icon_bbox.w >= 48,
            ocr_text: String::new(),
            src: "explicit_bbox",
        });
    let mut ctx_cands = cands.to_vec();
    let t_idx = if let Some(pos) = ctx_cands.iter().position(|c| c.bbox == target.bbox) {
        pos
    } else {
        ctx_cands.push(target.clone());
        ctx_cands.len() - 1
    };
    let vis = extract_copy_visual(img, &target);
    let ocr_f = OcrFeat16::from_text(&target.ocr_text);
    let langs = ["shell", "bash", "env", "python", "js", "ts", "json", "sql", "code", "yaml"];
    let cy = target.bbox.center_f64().1;
    let near_lang = if ocr_items.iter().any(|it| {
        (it.cy - cy).abs() <= 18.0 && langs.contains(&it.text.trim().to_lowercase().as_str())
    }) {
        1.0
    } else {
        0.0
    };
    let proj = l0_encode::try_project_pca_20(target_embedding, pca).map_err(|e| e.to_string())?;
    let rows: Vec<[f64; 64]> = (0..COPY_ICON_CLASSES.len())
        .map(|ci| encode_copy_row(&ctx_cands, t_idx, win_frame, &vis, &ocr_f, near_lang, ci, proj))
        .collect();
    let sc = l0_score::score_batch_64(model, &rows).map_err(|e| e.to_string())?;
    let thr_idle = thresholds.get_flat("copy_idle").unwrap_or(0.0);
    let thr_ok = thresholds.get_flat("copy_success").unwrap_or(0.0);
    let s_idle = (sc[0] * 10000.0).round() / 10000.0;
    let s_ok = (sc[1] * 10000.0).round() / 10000.0;
    let is_success = s_ok > thr_ok && s_ok > s_idle;
    let icon_state = if is_success {
        "copy_success"
    } else if s_idle > thr_idle {
        "copy_idle"
    } else {
        "unknown"
    };
    let mut scores = BTreeMap::new();
    scores.insert("copy_idle".to_string(), s_idle);
    scores.insert("copy_success".to_string(), s_ok);
    let mut thrs = BTreeMap::new();
    thrs.insert("copy_idle".to_string(), thr_idle);
    thrs.insert("copy_success".to_string(), thr_ok);
    Ok(CopyVerifyResult {
        ok: true,
        copy_succeeded: is_success,
        icon_state,
        matched_bbox: target.bbox,
        scores,
        thresholds: thrs,
        model_used: model_name.to_string(),
    })
}

// ===========================================================================
// 6. L1 Circuit: `l1.data_extract`
//    Chips: l0.geom_nms -> l0.ocr_spatial -> l0.safety_gate
// ===========================================================================

#[derive(Clone, Debug, PartialEq)]
pub struct ExtractedTab {
    pub text: String,
    pub selected: bool,
    pub disabled: bool,
    pub bbox: BBox,
}

impl ExtractedTab {
    pub fn to_json(&self) -> String {
        format!(
            "{{\"text\":{},\"selected\":{},\"disabled\":{},\"bbox\":{}}}",
            escape_json_str(&self.text), self.selected, self.disabled, fmt_bbox_json(self.bbox)
        )
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct ExtractedMenuOption {
    pub text: String,
    pub shortcut: String,
    pub enabled: bool,
    pub disabled: bool,
    pub checked: bool,
    pub has_submenu: bool,
    pub bbox: BBox,
}

impl ExtractedMenuOption {
    pub fn to_json(&self) -> String {
        format!(
            "{{\"text\":{},\"shortcut\":{},\"enabled\":{},\"disabled\":{},\"checked\":{},\"hasSubmenu\":{},\"bbox\":{}}}",
            escape_json_str(&self.text),
            escape_json_str(&self.shortcut),
            self.enabled,
            self.disabled,
            self.checked,
            self.has_submenu,
            fmt_bbox_json(self.bbox)
        )
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct ExtractedSidebarItem {
    pub index: usize,
    pub text: String,
    pub selected: bool,
    pub bbox: BBox,
}

impl ExtractedSidebarItem {
    pub fn to_json(&self) -> String {
        format!(
            "{{\"index\":{},\"text\":{},\"selected\":{},\"bbox\":{}}}",
            self.index, escape_json_str(&self.text), self.selected, fmt_bbox_json(self.bbox)
        )
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct ExtractedFormField {
    pub label: String,
    pub value_type: String,
    pub value: String,
    pub checked: Option<bool>,
    pub disabled: bool,
    pub focused: bool,
    pub label_bbox: Option<BBox>,
    pub value_bbox: BBox,
}

impl ExtractedFormField {
    pub fn to_json(&self) -> String {
        let chk_s = self.checked.map_or_else(|| "null".to_string(), |b| b.to_string());
        let lb_s = self.label_bbox.map_or_else(|| "null".to_string(), fmt_bbox_json);
        format!(
            "{{\"label\":{},\"valueType\":{},\"value\":{},\"checked\":{},\"disabled\":{},\"focused\":{},\"labelBbox\":{},\"valueBbox\":{}}}",
            escape_json_str(&self.label),
            escape_json_str(&self.value_type),
            escape_json_str(&self.value),
            chk_s,
            self.disabled,
            self.focused,
            lb_s,
            fmt_bbox_json(self.value_bbox)
        )
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct ExtractedTableRow {
    pub row_idx: usize,
    pub cells: BTreeMap<String, String>,
    pub selected: bool,
    pub bbox: BBox,
}

impl ExtractedTableRow {
    pub fn to_json(&self) -> String {
        let cs: Vec<String> = self.cells.iter().map(|(k, v)| format!("{}:{}", escape_json_str(k), escape_json_str(v))).collect();
        format!(
            "{{\"rowIdx\":{},\"cells\":{{{}}},\"selected\":{},\"bbox\":{}}}",
            self.row_idx, cs.join(","), self.selected, fmt_bbox_json(self.bbox)
        )
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct ExtractedTable {
    pub columns: Vec<String>,
    pub header_row_detected: bool,
    pub row_count: usize,
    pub rows: Vec<ExtractedTableRow>,
}

impl ExtractedTable {
    pub fn to_json(&self) -> String {
        let rows: Vec<String> = self.rows.iter().map(ExtractedTableRow::to_json).collect();
        format!(
            "{{\"columns\":{},\"headerRowDetected\":{},\"rowCount\":{},\"rows\":[{}]}}",
            fmt_str_slice_json(&self.columns), self.header_row_detected, self.row_count, rows.join(",")
        )
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct ExtractedTextBlock {
    pub region: String,
    pub line_count: usize,
    pub lines: Vec<String>,
}

impl ExtractedTextBlock {
    pub fn to_json(&self) -> String {
        format!(
            "{{\"region\":{},\"lineCount\":{},\"lines\":{}}}",
            escape_json_str(&self.region), self.line_count, fmt_str_slice_json(&self.lines)
        )
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct ExtractCoverage {
    pub viewport_only: bool,
    pub has_scrollbar: bool,
    pub scrollable_regions: Vec<String>,
    pub line_count: usize,
    pub widget_count: usize,
    pub redacted: bool,
}

impl ExtractCoverage {
    pub fn to_json(&self) -> String {
        format!(
            "{{\"viewportOnly\":{},\"hasScrollbar\":{},\"scrollableRegions\":{},\"lineCount\":{},\"widgetCount\":{},\"redacted\":{}}}",
            self.viewport_only,
            self.has_scrollbar,
            fmt_str_slice_json(&self.scrollable_regions),
            self.line_count,
            self.widget_count,
            self.redacted
        )
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct ExtractDiff {
    pub has_changes: bool,
    pub added_lines: Vec<String>,
    pub removed_lines: Vec<String>,
    pub changed_form_keys: Vec<String>,
    pub is_initial: bool,
}

impl ExtractDiff {
    pub fn to_json(&self) -> String {
        format!(
            "{{\"hasChanges\":{},\"addedLines\":{},\"removedLines\":{},\"changedFormKeys\":{},\"isInitial\":{}}}",
            self.has_changes,
            fmt_str_slice_json(&self.added_lines),
            fmt_str_slice_json(&self.removed_lines),
            fmt_str_slice_json(&self.changed_form_keys),
            self.is_initial
        )
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct DataExtractOutput {
    pub schema_version: &'static str,
    pub window_frame: BBox,
    pub regions: Vec<String>,
    pub coverage: ExtractCoverage,
    pub tabs: Vec<ExtractedTab>,
    pub menu_options: Vec<ExtractedMenuOption>,
    pub sidebar_items: Vec<ExtractedSidebarItem>,
    pub forms: Vec<ExtractedFormField>,
    pub sliders: Vec<SliderHit>,
    pub tables: Vec<ExtractedTable>,
    pub text_blocks: Vec<ExtractedTextBlock>,
    pub fingerprint: String,
    pub diff: ExtractDiff,
}

impl DataExtractOutput {
    pub fn to_json(&self) -> String {
        let tabs: Vec<String> = self.tabs.iter().map(ExtractedTab::to_json).collect();
        let menus: Vec<String> = self.menu_options.iter().map(ExtractedMenuOption::to_json).collect();
        let sb: Vec<String> = self.sidebar_items.iter().map(ExtractedSidebarItem::to_json).collect();
        let forms: Vec<String> = self.forms.iter().map(ExtractedFormField::to_json).collect();
        let sliders: Vec<String> = self.sliders.iter().map(SliderHit::to_json).collect();
        let tables: Vec<String> = self.tables.iter().map(ExtractedTable::to_json).collect();
        let blocks: Vec<String> = self.text_blocks.iter().map(ExtractedTextBlock::to_json).collect();
        format!(
            "{{\"schemaVersion\":{},\"windowFrame\":{},\"regions\":{},\"coverage\":{},\"tabs\":[{}],\"menuOptions\":[{}],\"sidebarItems\":[{}],\"forms\":[{}],\"sliders\":[{}],\"tables\":[{}],\"textBlocks\":[{}],\"fingerprint\":{},\"diff\":{}}}",
            escape_json_str(self.schema_version),
            fmt_bbox_json(self.window_frame),
            fmt_str_slice_json(&self.regions),
            self.coverage.to_json(),
            tabs.join(","),
            menus.join(","),
            sb.join(","),
            forms.join(","),
            sliders.join(","),
            tables.join(","),
            blocks.join(","),
            escape_json_str(&self.fingerprint),
            self.diff.to_json(),
        )
    }
}

pub struct DataExtractCtx<'a> {
    pub img: RgbImage<'a>,
    pub win_frame: BBox,
    pub regions: &'a [RegionInfo],
    pub ocr_items: &'a [OcrItem<'a>],
    pub base_controls: Option<&'a HierControlsOutput>,
    pub ext_widgets: Option<&'a ExtWidgetsOutput>,
    pub sliders: Option<&'a SliderOutput>,
    pub app: &'a str,
    pub redact_private: bool,
    pub prev_extraction: Option<&'a DataExtractOutput>,
}

pub struct DedupFormWidget {
    value_type: &'static str,
    bbox: BBox,
    score: f64,
    ocr_text: String,
    state: Option<WidgetStateInfo>,
}

pub enum ExtractStage {
    Perceived,
    GeomDedup {
        value_widgets: Vec<DedupFormWidget>,
    },
    SpatialGrouped {
        tabs: Vec<ExtractedTab>,
        menu_options: Vec<ExtractedMenuOption>,
        sidebar_items: Vec<ExtractedSidebarItem>,
        forms: Vec<ExtractedFormField>,
        sliders: Vec<SliderHit>,
        tables: Vec<ExtractedTable>,
        text_blocks: Vec<ExtractedTextBlock>,
        scoped_header_allowlisted: bool,
    },
}

fn extract_chip_geom(
    ctx: &DataExtractCtx<'_>,
    state: ExtractStage,
) -> Result<ControlFlow<DataExtractOutput, ExtractStage>, String> {
    let ExtractStage::Perceived = state else {
        return Err("EXTRACT_EXPECTED_PERCEIVED".into());
    };
    let mut raw: Vec<DedupFormWidget> = Vec::new();
    if let Some(ext) = ctx.ext_widgets {
        for wtype in ["toggle_checkbox", "dropdown_select"] {
            if let Some(list) = ext.widgets.get(wtype) {
                for w in list {
                    let reg = assign_region_for_bbox(w.bbox, ctx.regions);
                    if EXTRACT_KV_REGIONS.contains(&reg) {
                        raw.push(DedupFormWidget {
                            value_type: wtype,
                            bbox: w.bbox,
                            score: w.score,
                            ocr_text: w.ocr_text.clone(),
                            state: w.state.clone(),
                        });
                    }
                }
            }
        }
    }
    if let Some(base) = ctx.base_controls {
        if let Some(ti) = base.roles.get("text_input") {
            if ti.above_threshold {
                if let Some(bb) = ti.bbox {
                    let reg = assign_region_for_bbox(bb, ctx.regions);
                    if EXTRACT_KV_REGIONS.contains(&reg) {
                        raw.push(DedupFormWidget {
                            value_type: "text_input",
                            bbox: bb,
                            score: ti.score,
                            ocr_text: ti.ocr_text.clone(),
                            state: ti.state.clone(),
                        });
                    }
                }
            }
        }
    }

    let mut gcands: Vec<GeomCand> = raw
        .iter()
        .enumerate()
        .map(|(i, w)| {
            let grp = match w.value_type {
                "toggle_checkbox" => 0,
                "dropdown_select" => 1,
                _ => 2,
            };
            GeomCand::new(w.bbox, 0, w.score, i as u32, grp)
        })
        .collect();
    let kept = l0_geom::nms_merge_boxes(
        &mut gcands,
        &GeomNmsPolicy {
            iou_threshold: EXTRACT_POLICY.kv_value_dedup_iou,
            inclusive_iou: true,
            require_same_group: true,
            ..GeomNmsPolicy::default()
        },
    );
    let mut value_widgets: Vec<DedupFormWidget> = kept
        .into_iter()
        .map(|i| DedupFormWidget {
            value_type: raw[i].value_type,
            bbox: raw[i].bbox,
            score: raw[i].score,
            ocr_text: raw[i].ocr_text.clone(),
            state: raw[i].state.clone(),
        })
        .collect();
    value_widgets.sort_by_key(|w| (w.bbox.y, w.bbox.x));
    Ok(Continue(ExtractStage::GeomDedup { value_widgets }))
}

fn ocr_line_text_and_bbox(items: &[OcrItem<'_>], idxs: &[usize]) -> (String, BBox) {
    let text = idxs
        .iter()
        .map(|&i| items[i].text.trim())
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    let x1 = idxs.iter().map(|&i| items[i].bbox.x).min().unwrap_or(0);
    let y1 = idxs.iter().map(|&i| items[i].bbox.y).min().unwrap_or(0);
    let x2 = idxs.iter().map(|&i| items[i].bbox.x2()).max().unwrap_or(x1 + 1);
    let y2 = idxs.iter().map(|&i| items[i].bbox.y2()).max().unwrap_or(y1 + 1);
    (text, BBox::new(x1, y1, (x2 - x1).max(1), (y2 - y1).max(1)))
}

fn extract_chip_ocr(
    ctx: &DataExtractCtx<'_>,
    state: ExtractStage,
) -> Result<ControlFlow<DataExtractOutput, ExtractStage>, String> {
    let ExtractStage::GeomDedup { value_widgets } = state else {
        return Err("EXTRACT_EXPECTED_GEOM_DEDUP".into());
    };
    let scoped_idxs = l0_ocr::ocr_in_box(ctx.ocr_items, ctx.win_frame, 2);
    let header_min_x = ctx.win_frame.x as f64 + ctx.win_frame.w as f64 * PRIVACY_HEADER_BAND_MIN_REL_X;
    let header_max_y = ctx.win_frame.y as f64 + PRIVACY_HEADER_BAND_MAX_REL_Y as f64;
    let header_joined: String = scoped_idxs
        .iter()
        .filter(|&&i| ctx.ocr_items[i].cx > header_min_x && ctx.ocr_items[i].cy < header_max_y)
        .map(|&i| ctx.ocr_items[i].text)
        .collect::<Vec<_>>()
        .join(" ");
    let scoped_header_allowlisted = WRITABLE_ALLOWLIST.iter().any(|k| header_joined.contains(k));

    // 1. Reading-order textBlocks per semantic region
    let mut text_blocks = Vec::new();
    for reg in ctx.regions {
        if reg.region_type == "scroll_area" {
            continue;
        }
        let r_idxs: Vec<usize> = scoped_idxs
            .iter()
            .copied()
            .filter(|&i| {
                let it = &ctx.ocr_items[i];
                it.cx >= (reg.bbox.x - 2) as f64
                    && it.cx <= (reg.bbox.x2() + 2) as f64
                    && it.cy >= (reg.bbox.y - 2) as f64
                    && it.cy <= (reg.bbox.y2() + 2) as f64
            })
            .collect();
        let lines = l0_ocr::group_ocr_lines(ctx.ocr_items, &r_idxs, EXTRACT_POLICY.text_line_group_tol_px as f64);
        let txt_lines: Vec<String> = lines
            .into_iter()
            .take(EXTRACT_POLICY.text_max_lines_per_region)
            .map(|r| ocr_line_text_and_bbox(ctx.ocr_items, &r).0)
            .filter(|s| !s.is_empty())
            .collect();
        text_blocks.push(ExtractedTextBlock {
            region: reg.region_type.to_string(),
            line_count: txt_lines.len(),
            lines: txt_lines,
        });
    }

    // 2. Tabs with peer-relative selection
    let mut tabs = Vec::new();
    let mut sel_scores: Vec<Option<f64>> = Vec::new();
    if let Some(ext) = ctx.ext_widgets {
        if let Some(raw_tabs) = ext.widgets.get("tab_item") {
            let mut sorted: Vec<&ExtWidgetHit> = raw_tabs.iter().collect();
            sorted.sort_by_key(|t| (t.bbox.y, t.bbox.x));
            for t in sorted {
                let mut txt = t.ocr_text.trim().to_string();
                if txt.is_empty() {
                    let hits = l0_ocr::ocr_in_box(ctx.ocr_items, t.bbox, 4);
                    txt = hits
                        .iter()
                        .filter(|&&i| scoped_idxs.contains(&i))
                        .map(|&i| ctx.ocr_items[i].text.trim())
                        .collect::<Vec<_>>()
                        .join(" ");
                }
                let (selected, disabled, sc) = if let Some(ref st) = t.state {
                    (st.selected, st.disabled, st.scores.get("selected").copied())
                } else {
                    (false, false, None)
                };
                sel_scores.push(sc);
                tabs.push(ExtractedTab { text: txt, selected, disabled, bbox: t.bbox });
            }
        }
    }
    let mut tab_rows: Vec<Vec<usize>> = Vec::new();
    for (idx, t) in tabs.iter().enumerate() {
        let cy = t.bbox.center_f64().1;
        if let Some(row) = tab_rows.iter_mut().find(|r| {
            let mean_cy: f64 = r.iter().map(|&i| tabs[i].bbox.center_f64().1).sum::<f64>() / r.len() as f64;
            (cy - mean_cy).abs() <= EXTRACT_POLICY.tabs_row_group_tol_px as f64
        }) {
            row.push(idx);
        } else {
            tab_rows.push(vec![idx]);
        }
    }
    for r in tab_rows {
        if r.len() < EXTRACT_POLICY.tabs_min_peers || r.iter().any(|&i| tabs[i].selected) {
            continue;
        }
        let mut scored: Vec<(f64, usize)> = r.iter().filter_map(|&i| sel_scores[i].map(|s| (s, i))).collect();
        if scored.len() < EXTRACT_POLICY.tabs_min_peers {
            continue;
        }
        scored.sort_by(|a, b| b.0.total_cmp(&a.0));
        if scored[0].0 >= EXTRACT_POLICY.tabs_min_top_score
            && (scored[0].0 - scored[1].0) >= EXTRACT_POLICY.tabs_min_margin_over_second
        {
            tabs[scored[0].1].selected = true;
        }
    }

    // 3. Menu options
    let mut menu_options = Vec::new();
    if let Some(ext) = ctx.ext_widgets {
        if let Some(raw_menus) = ext.widgets.get("menu_item") {
            let mut sorted: Vec<&ExtWidgetHit> = raw_menus.iter().collect();
            sorted.sort_by_key(|m| (m.bbox.y, m.bbox.x));
            for m in sorted {
                let mut toks = l0_ocr::ocr_in_box(ctx.ocr_items, m.bbox, 3);
                toks.sort_by_key(|&i| ctx.ocr_items[i].bbox.x);
                let mut parts = Vec::new();
                let mut shortcut = String::new();
                let mut has_sub = false;
                for i in toks {
                    let it = &ctx.ocr_items[i];
                    let t = it.text.trim();
                    if t.is_empty() {
                        continue;
                    }
                    if t == EXTRACT_POLICY.submenu_marker || t == "›" {
                        has_sub = true;
                    } else if MENU_SHORTCUT_SYMBOLS.iter().any(|s| t.contains(s))
                        && it.cx > m.bbox.x as f64 + m.bbox.w as f64 * 0.55
                    {
                        shortcut = t.to_string();
                    } else {
                        parts.push(t);
                    }
                }
                let txt = if parts.is_empty() { m.ocr_text.trim().to_string() } else { parts.join(" ") };
                let (disabled, checked) = m.state.as_ref().map_or((false, false), |s| (s.disabled, s.checked));
                menu_options.push(ExtractedMenuOption {
                    text: txt,
                    shortcut,
                    enabled: !disabled,
                    disabled,
                    checked,
                    has_submenu: has_sub,
                    bbox: m.bbox,
                });
            }
        }
    }

    // 4. Sidebar items
    let mut sidebar_items = Vec::new();
    if let Some(sb) = ctx.regions.iter().find(|r| r.region_type == "sidebar") {
        let sb_idxs = l0_ocr::ocr_in_box(ctx.ocr_items, sb.bbox, 2);
        let scoped_sb: Vec<usize> = sb_idxs.into_iter().filter(|i| scoped_idxs.contains(i)).collect();
        let lines = l0_ocr::group_ocr_lines(ctx.ocr_items, &scoped_sb, 10.0);
        let iw = ctx.img.width as i32;
        let ih = ctx.img.height as i32;
        for (idx, row) in lines.iter().enumerate() {
            let (txt, bb) = ocr_line_text_and_bbox(ctx.ocr_items, row);
            if txt.is_empty() {
                continue;
            }
            let x1 = (sb.bbox.x + 8).clamp(0, iw) as u32;
            let x2 = (sb.bbox.x2() - 8).clamp(0, iw) as u32;
            let y1 = (bb.y - 4).clamp(0, ih) as u32;
            let y2 = (bb.y2() + 4).clamp(0, ih) as u32;
            let mut selected = false;
            if ctx.img.is_valid() && x2 > x1 + 20 && y2 > y1 + 8 {
                let mut r_sum = 0u64;
                let mut b_sum = 0u64;
                let mut gs = Vec::new();
                for y in y1..y2 {
                    for x in x1..x2 {
                        let [r, g, b] = ctx.img.pixel(x, y);
                        r_sum += r as u64;
                        b_sum += b as u64;
                        gs.push(((r as u16 + g as u16 + b as u16) / 3) as u8);
                    }
                }
                let cnt = gs.len().max(1) as f64;
                let is_blue = (b_sum as f64 / cnt - r_sum as f64 / cnt) >= 35.0;
                let row_med = median_u8(&gs);
                let up_y = y1.saturating_sub(14);
                let dn_y = (y2 + 10).min(ctx.img.height.saturating_sub(1));
                let mut ref_g = Vec::new();
                for x in x1..x2 {
                    let [r1, g1, b1] = ctx.img.pixel(x, up_y);
                    let [r2, g2, b2] = ctx.img.pixel(x, dn_y);
                    ref_g.push(((r1 as u16 + g1 as u16 + b1 as u16) / 3) as u8);
                    ref_g.push(((r2 as u16 + g2 as u16 + b2 as u16) / 3) as u8);
                }
                let ref_med = median_u8(&ref_g);
                let is_gray_pill = (195.0..=236.0).contains(&row_med) && (ref_med - row_med) >= 8.0;
                selected = is_blue || is_gray_pill;
            }
            sidebar_items.push(ExtractedSidebarItem { index: idx, text: txt, selected, bbox: bb });
        }
    }

    // 5. Key-value form fields
    let mut forms = Vec::new();
    for w in value_widgets {
        let wcy = w.bbox.center_f64().1;
        let w_reg = assign_region_for_bbox(w.bbox, ctx.regions);
        let mut left_cands: Vec<usize> = scoped_idxs
            .iter()
            .copied()
            .filter(|&i| {
                let it = &ctx.ocr_items[i];
                (it.cy - wcy).abs() <= EXTRACT_POLICY.kv_max_row_dy as f64
                    && it.bbox.x2() <= w.bbox.x + 6
                    && (w.bbox.x - it.bbox.x2()) <= EXTRACT_POLICY.kv_max_horizontal_gap as i32
                    && (w_reg != "main_content" || assign_region_for_bbox(it.bbox, ctx.regions) == "main_content")
            })
            .collect();
        let (label, label_bbox) = if !left_cands.is_empty() {
            left_cands.sort_by_key(|&i| ctx.ocr_items[i].bbox.x);
            let (t, lb) = ocr_line_text_and_bbox(ctx.ocr_items, &left_cands);
            (t, Some(lb))
        } else if w.value_type == "toggle_checkbox" && w.bbox.w <= 26 {
            let mut right_cands: Vec<usize> = scoped_idxs
                .iter()
                .copied()
                .filter(|&i| {
                    let it = &ctx.ocr_items[i];
                    (it.cy - wcy).abs() <= EXTRACT_POLICY.kv_max_row_dy as f64
                        && it.bbox.x >= w.bbox.x2() - 2
                        && (it.bbox.x - w.bbox.x2()) <= 180
                })
                .collect();
            if !right_cands.is_empty() {
                right_cands.sort_by_key(|&i| ctx.ocr_items[i].bbox.x);
                let it = &ctx.ocr_items[right_cands[0]];
                (it.text.trim().to_string(), Some(it.bbox))
            } else {
                (String::new(), None)
            }
        } else {
            (String::new(), None)
        };
        let (checked, disabled, focused) = w.state.as_ref().map_or((false, false, false), |s| (s.checked, s.disabled, s.focused));
        let mut value = w.ocr_text.trim().to_string();
        if w.value_type == "dropdown_select" && value.is_empty() {
            let hits = l0_ocr::ocr_in_box(ctx.ocr_items, w.bbox, 4);
            value = hits
                .iter()
                .filter(|&&i| scoped_idxs.contains(&i))
                .map(|&i| ctx.ocr_items[i].text.trim())
                .collect::<Vec<_>>()
                .join(" ");
        }
        if w.value_type == "toggle_checkbox" {
            value = if checked { "on" } else { "off" }.to_string();
        }
        forms.push(ExtractedFormField {
            label,
            value_type: w.value_type.to_string(),
            value,
            checked: if w.value_type == "toggle_checkbox" { Some(checked) } else { None },
            disabled,
            focused,
            label_bbox,
            value_bbox: w.bbox,
        });
    }

    // 6. Sliders into both sliders[] and forms[]
    let mut sliders_out = Vec::new();
    if let Some(sl_out) = ctx.sliders {
        for sl in &sl_out.sliders {
            sliders_out.push(sl.clone());
            let val_fmt = if let Some(rh) = sl.ratio_high {
                format!("[{:.3}, {:.3}]", sl.ratio_low, rh)
            } else {
                format!("{:.3}", sl.ratio_low)
            };
            forms.push(ExtractedFormField {
                label: sl.label.clone(),
                value_type: "slider".to_string(),
                value: val_fmt,
                checked: None,
                disabled: sl.disabled,
                focused: false,
                label_bbox: None,
                value_bbox: sl.bbox,
            });
        }
    }

    // 7. Tables in main_content
    let mut tables = Vec::new();
    if let Some(mc) = ctx.regions.iter().find(|r| r.region_type == "main_content") {
        let mc_idxs: Vec<usize> = l0_ocr::ocr_in_box(ctx.ocr_items, mc.bbox, 2)
            .into_iter()
            .filter(|i| scoped_idxs.contains(i))
            .collect();
        let lines = l0_ocr::group_ocr_lines(ctx.ocr_items, &mc_idxs, 8.0);
        let multi: Vec<Vec<usize>> = lines.into_iter().filter(|r| r.len() >= EXTRACT_POLICY.grid_min_columns).collect();
        if multi.len() >= EXTRACT_POLICY.grid_min_rows {
            let mut all_x: Vec<f64> = multi.iter().flat_map(|r| r.iter().map(|&i| ctx.ocr_items[i].bbox.x as f64)).collect();
            all_x.sort_by(|a, b| a.total_cmp(b));
            let mut col_centers: Vec<f64> = Vec::new();
            for xv in all_x {
                if let Some(last) = col_centers.last_mut() {
                    if (xv - *last).abs() <= EXTRACT_POLICY.grid_column_align_tol_px as f64 {
                        *last = *last * 0.8 + xv * 0.2;
                        continue;
                    }
                }
                col_centers.push(xv);
            }
            if col_centers.len() >= EXTRACT_POLICY.grid_min_columns {
                let mut grid_rows: Vec<(BTreeMap<usize, String>, BBox, bool)> = Vec::new();
                for r in multi {
                    let mut cells: BTreeMap<usize, Vec<&str>> = BTreeMap::new();
                    for &i in &r {
                        let t = ctx.ocr_items[i].text.trim();
                        if t.is_empty() { continue; }
                        let xv = ctx.ocr_items[i].bbox.x as f64;
                        let ci = col_centers
                            .iter()
                            .enumerate()
                            .min_by(|a, b| (xv - a.1).abs().total_cmp(&(xv - b.1).abs()))
                            .map(|(idx, _)| idx)
                            .unwrap_or(0);
                        cells.entry(ci).or_default().push(t);
                    }
                    if cells.len() < EXTRACT_POLICY.grid_min_columns {
                        continue;
                    }
                    let (_, bb) = ocr_line_text_and_bbox(ctx.ocr_items, &r);
                    let x1 = (mc.bbox.x + 8).clamp(0, ctx.img.width as i32) as u32;
                    let x2 = (mc.bbox.x2() - 8).clamp(0, ctx.img.width as i32) as u32;
                    let y1 = (bb.y - 2).clamp(0, ctx.img.height as i32) as u32;
                    let y2 = (bb.y2() + 2).clamp(0, ctx.img.height as i32) as u32;
                    let mut selected = false;
                    if ctx.img.is_valid() && x2 > x1 + 20 && y2 > y1 + 6 {
                        let (mut rs, mut bs, mut c) = (0u64, 0u64, 0u64);
                        for y in y1..y2 {
                            for x in x1..x2 {
                                let [rr, _, bbv] = ctx.img.pixel(x, y);
                                rs += rr as u64;
                                bs += bbv as u64;
                                c += 1;
                            }
                        }
                        if c > 0 && (bs as f64 / c as f64 - rs as f64 / c as f64) >= 45.0 {
                            selected = true;
                        }
                    }
                    let joined: BTreeMap<usize, String> = cells.into_iter().map(|(k, v)| (k, v.join(" "))).collect();
                    grid_rows.push((joined, bb, selected));
                }
                if grid_rows.len() >= EXTRACT_POLICY.grid_min_rows {
                    let hdr_kws = ["名称", "修改日期", "大小", "种类", "Name", "Date", "Size", "Kind"];
                    let r0_txt = grid_rows[0].0.values().cloned().collect::<Vec<_>>().join(" ");
                    let has_hdr = hdr_kws.iter().any(|k| r0_txt.contains(k));
                    let active_cols: Vec<usize> = {
                        let mut s = BTreeSet::new();
                        for (c, _, _) in &grid_rows {
                            for &k in c.keys() { s.insert(k); }
                        }
                        s.into_iter().collect()
                    };
                    let (col_names, start_idx): (Vec<String>, usize) = if has_hdr {
                        let names = active_cols
                            .iter()
                            .enumerate()
                            .map(|(i, ci)| {
                                grid_rows[0]
                                    .0
                                    .get(ci)
                                    .map(|s| s.trim_matches(|ch| matches!(ch, ' ' | '～' | '|' | '~')).to_string())
                                    .unwrap_or_else(|| format!("col_{i}"))
                            })
                            .collect();
                        (names, 1)
                    } else {
                        ((0..active_cols.len()).map(|i| format!("col_{i}")).collect(), 0)
                    };
                    let mut rows = Vec::new();
                    for (ri, (cells, bb, sel)) in grid_rows.into_iter().skip(start_idx).enumerate() {
                        let mut row_cells = BTreeMap::new();
                        for (&ci, cname) in active_cols.iter().zip(col_names.iter()) {
                            row_cells.insert(cname.clone(), cells.get(&ci).cloned().unwrap_or_default());
                        }
                        rows.push(ExtractedTableRow { row_idx: ri, cells: row_cells, selected: sel, bbox: bb });
                    }
                    tables.push(ExtractedTable {
                        columns: col_names,
                        header_row_detected: has_hdr,
                        row_count: rows.len(),
                        rows,
                    });
                }
            }
        }
    }

    Ok(Continue(ExtractStage::SpatialGrouped {
        tabs,
        menu_options,
        sidebar_items,
        forms,
        sliders: sliders_out,
        tables,
        text_blocks,
        scoped_header_allowlisted,
    }))
}

fn extract_chip_safety(
    ctx: &DataExtractCtx<'_>,
    state: ExtractStage,
) -> Result<ControlFlow<DataExtractOutput, ExtractStage>, String> {
    let ExtractStage::SpatialGrouped {
        tabs,
        menu_options,
        mut sidebar_items,
        mut forms,
        mut sliders,
        mut tables,
        mut text_blocks,
        scoped_header_allowlisted,
    } = state
    else {
        return Err("EXTRACT_EXPECTED_SPATIAL".into());
    };

    let is_redacted_app = REDACTED_APPS.iter().any(|a| *a == ctx.app.trim());
    let redact_now = ctx.redact_private && is_redacted_app && !scoped_header_allowlisted;
    let redact_field = |s: &str| -> String {
        l0_safety::redact_private_label(s, scoped_header_allowlisted, false, redact_now)
    };

    if redact_now {
        for tb in &mut text_blocks {
            for ln in &mut tb.lines {
                *ln = redact_field(ln);
            }
        }
        for sb in &mut sidebar_items {
            sb.text = redact_field(&sb.text);
        }
        for f in &mut forms {
            if !f.label.is_empty() {
                f.label = redact_field(&f.label);
            }
            if !f.value.is_empty() && f.value_type != "toggle_checkbox" && f.value_type != "slider" {
                f.value = redact_field(&f.value);
            }
        }
        for sl in &mut sliders {
            if !sl.label.is_empty() {
                sl.label = redact_field(&sl.label);
            }
        }
        for tbl in &mut tables {
            for row in &mut tbl.rows {
                for v in row.cells.values_mut() {
                    if !v.is_empty() {
                        *v = redact_field(v);
                    }
                }
            }
        }
    }

    let scroll_regs: Vec<String> = ctx
        .regions
        .iter()
        .filter(|r| r.region_type == "scroll_area")
        .filter_map(|r| r.parent_region.clone())
        .collect();
    let total_lines: usize = text_blocks.iter().map(|b| b.line_count).sum();
    let ext_cnt: usize = ctx.ext_widgets.map_or(0, |e| e.widgets.values().map(Vec::len).sum());
    let base_cnt: usize = ctx
        .base_controls
        .map_or(0, |b| b.roles.values().filter(|r| r.above_threshold).count());
    let widget_count = ext_cnt + base_cnt + sliders.len();
    let region_names: Vec<String> = ctx
        .regions
        .iter()
        .filter(|r| r.region_type != "scroll_area")
        .map(|r| r.region_type.to_string())
        .collect();

    // Fingerprint (SHA-256 hex prefix 24)
    let mut fp_src = String::new();
    for t in &tabs { fp_src.push_str(&format!("T:{}:{};", t.text, t.selected)); }
    for m in &menu_options { fp_src.push_str(&format!("M:{}:{}:{};", m.text, m.disabled, m.checked)); }
    for f in &forms { fp_src.push_str(&format!("F:{}:{}:{}:{:?};", f.label, f.value_type, f.value, f.checked)); }
    for s in &sliders { fp_src.push_str(&format!("S:{}:{:.3}:{};", s.label, s.ratio_low, s.disabled)); }
    for b in &text_blocks { fp_src.push_str(&format!("B:{}:{};", b.region, b.lines.join("|"))); }
    let fingerprint = sha256_hex(fp_src.as_bytes())[..24].to_string();

    let diff = if let Some(prev) = ctx.prev_extraction {
        let prev_lines: BTreeSet<&str> = prev.text_blocks.iter().flat_map(|b| b.lines.iter().map(String::as_str)).collect();
        let cur_lines: BTreeSet<&str> = text_blocks.iter().flat_map(|b| b.lines.iter().map(String::as_str)).collect();
        let added_lines: Vec<String> = cur_lines.difference(&prev_lines).take(20).map(|s| (*s).to_string()).collect();
        let removed_lines: Vec<String> = prev_lines.difference(&cur_lines).take(20).map(|s| (*s).to_string()).collect();
        let prev_forms: BTreeMap<&str, &str> = prev.forms.iter().filter(|f| !f.label.is_empty()).map(|f| (f.label.as_str(), f.value.as_str())).collect();
        let cur_forms: BTreeMap<&str, &str> = forms.iter().filter(|f| !f.label.is_empty()).map(|f| (f.label.as_str(), f.value.as_str())).collect();
        let mut changed_keys = BTreeSet::new();
        for (&k, &v) in &prev_forms {
            if cur_forms.get(k).copied() != Some(v) { changed_keys.insert(k.to_string()); }
        }
        for (&k, &v) in &cur_forms {
            if prev_forms.get(k).copied() != Some(v) { changed_keys.insert(k.to_string()); }
        }
        ExtractDiff {
            has_changes: prev.fingerprint != fingerprint,
            added_lines,
            removed_lines,
            changed_form_keys: changed_keys.into_iter().collect(),
            is_initial: false,
        }
    } else {
        ExtractDiff {
            has_changes: true,
            added_lines: Vec::new(),
            removed_lines: Vec::new(),
            changed_form_keys: Vec::new(),
            is_initial: true,
        }
    };

    Ok(Break(DataExtractOutput {
        schema_version: "nn-gui-extract.v1",
        window_frame: ctx.win_frame,
        regions: region_names,
        coverage: ExtractCoverage {
            viewport_only: true,
            has_scrollbar: !scroll_regs.is_empty(),
            scrollable_regions: scroll_regs,
            line_count: total_lines,
            widget_count,
            redacted: redact_now,
        },
        tabs,
        menu_options,
        sidebar_items,
        forms,
        sliders,
        tables,
        text_blocks,
        fingerprint,
        diff,
    }))
}

/// Circuit 6: `l1.data_extract` (`l0.geom_nms -> l0.ocr_spatial -> l0.safety_gate`).
pub fn data_extract_chain<'a>() -> StaticChain<DataExtractCtx<'a>, ExtractStage, DataExtractOutput, 3> {
    StaticChain::bind_chips(
        "l1.data_extract",
        "perceived",
        "extracted",
        [
            Chip::new("l0.geom_nms", "perceived", "dedup", Effect::Pure, extract_chip_geom),
            Chip::new("l0.ocr_spatial", "dedup", "spatial", Effect::Pure, extract_chip_ocr),
            Chip::new("l0.safety_gate", "spatial", "extracted", Effect::Pure, extract_chip_safety),
        ],
    )
}

// ===========================================================================
// Tests (unit + real fixture image checks)
// ===========================================================================

#[cfg(test)]
mod tests {
    use super::*;
    use crate::gui_tables::LAYOUT_POLICY;
    use crate::json::parse_json;
    use crate::nnbin::create_xavier_model;

    fn sample_pca() -> PcaModel {
        let mut components = vec![vec![0.0; 384]; 20];
        for k in 0..20 {
            components[k][k] = 1.0;
        }
        PcaModel {
            mean: vec![0.0; 384],
            components,
            scales: vec![1.0; 20],
            out_dim: 20,
            in_dim: 384,
        }
    }

    fn make_solid_rgb(w: u32, h: u32, rgb: [u8; 3]) -> Vec<u8> {
        let mut data = Vec::with_capacity((w * h * 3) as usize);
        for _ in 0..(w * h) {
            data.extend_from_slice(&rgb);
        }
        data
    }

    #[test]
    fn all_six_circuit_ids_and_l0_fan_in_exact() {
        let i1 = layout_segment_chain().inspect();
        assert_eq!(i1.graph.id, "l1.layout_segment");
        assert_eq!(
            i1.execution.iter().map(|s| s.chip.as_str()).collect::<Vec<_>>(),
            vec!["l0.pixel_stats", "l0.geom_nms", "l0.ocr_spatial"]
        );
        assert!(i1.execution.iter().all(|s| s.effect == Some(Effect::Pure)));

        let i2 = hier_controls_chain().inspect();
        assert_eq!(i2.graph.id, "l1.hier_controls");
        assert_eq!(
            i2.execution.iter().map(|s| s.chip.as_str()).collect::<Vec<_>>(),
            vec!["l0.pixel_stats", "l0.ocr_spatial", "l0.pca_encode64", "l0.nnbin_score"]
        );
        assert!(i2.execution.iter().all(|s| s.effect == Some(Effect::Pure)));

        let i3 = ext_widgets_state_chain().inspect();
        assert_eq!(i3.graph.id, "l1.ext_widgets_state");
        assert_eq!(
            i3.execution.iter().map(|s| s.chip.as_str()).collect::<Vec<_>>(),
            vec!["l0.pixel_stats", "l0.ocr_spatial", "l0.pca_encode64", "l0.nnbin_score"]
        );
        assert!(i3.execution.iter().all(|s| s.effect == Some(Effect::Pure)));

        let i4 = slider_perceive_chain().inspect();
        assert_eq!(i4.graph.id, "l1.slider_perceive");
        assert_eq!(
            i4.execution.iter().map(|s| s.chip.as_str()).collect::<Vec<_>>(),
            vec!["l0.pixel_stats", "l0.ocr_spatial", "l0.pca_encode64", "l0.nnbin_score"]
        );
        assert!(i4.execution.iter().all(|s| s.effect == Some(Effect::Pure)));

        let i5 = copy_icon_perceive_chain().inspect();
        assert_eq!(i5.graph.id, "l1.copy_icon_perceive");
        assert_eq!(
            i5.execution.iter().map(|s| s.chip.as_str()).collect::<Vec<_>>(),
            vec!["l0.pixel_stats", "l0.ocr_spatial", "l0.pca_encode64", "l0.nnbin_score"]
        );
        assert!(i5.execution.iter().all(|s| s.effect == Some(Effect::Pure)));

        let i6 = data_extract_chain().inspect();
        assert_eq!(i6.graph.id, "l1.data_extract");
        assert_eq!(
            i6.execution.iter().map(|s| s.chip.as_str()).collect::<Vec<_>>(),
            vec!["l0.geom_nms", "l0.ocr_spatial", "l0.safety_gate"]
        );
        assert!(i6.execution.iter().all(|s| s.effect == Some(Effect::Pure)));
    }

    #[test]
    fn layout_fallback_and_json_parse() {
        let buf = make_solid_rgb(640, 480, [240, 240, 240]);
        let img = RgbImage::new(&buf, 640, 480);
        let ocr = [OcrItem::new("Demo", BBox::new(40, 10, 50, 16), 0.99)];
        let ctx = LayoutCtx {
            img,
            ocr_items: &ocr,
            policy: &LAYOUT_POLICY,
        };
        let out = layout_segment_chain().run(&ctx, LayoutStage::Frame).unwrap();
        assert_eq!(out.windows.len(), 1);
        assert_eq!(out.windows[0].detection_method, "fullscreen_fallback");
        let js = out.to_json();
        let parsed = parse_json(&js).expect("valid layout json");
        assert!(parsed.field("windows").is_some());
    }

    #[test]
    fn hier_controls_ext_widgets_slider_copy_and_extract_roundtrip() {
        let buf = make_solid_rgb(800, 600, [245, 245, 245]);
        let img = RgbImage::new(&buf, 800, 600);
        let win = BBox::new(0, 28, 800, 520);
        let regions = segment_regions_for_window(img, win, &[], false, &LAYOUT_POLICY);
        let ocr = [
            OcrItem::new("允许", BBox::new(400, 300, 48, 22), 0.95),
            OcrItem::new("搜索", BBox::new(120, 45, 40, 18), 0.95),
            OcrItem::new("Volume", BBox::new(200, 200, 60, 18), 0.95),
            OcrItem::new("72%", BBox::new(500, 200, 32, 18), 0.95),
            OcrItem::new("复制", BBox::new(300, 400, 36, 18), 0.95),
            OcrItem::new("张三", BBox::new(400, 40, 48, 18), 0.95),
        ];
        let pca = sample_pca();
        let mut model = create_xavier_model(11, "test-l1", "v1");
        model.bout = 1.2;

        // 2. hier_controls
        let base_cands = vec![
            BaseCand { bbox: BBox::new(390, 294, 72, 32), src: "btn_fill", ocr_text: "允许".into() },
            BaseCand { bbox: BBox::new(104, 38, 180, 30), src: "ocr_search", ocr_text: "搜索".into() },
        ];
        let embs = vec![[0.0; 384]; base_cands.len()];
        let h_thr = l0_score::parse_thresholds_json(
            r#"{
              "coarseStrictThr":{"input_field":0.5,"button":0.5,"list_item":0.5},
              "coarseRelaxThr":{"input_field":-0.5,"button":-0.5,"list_item":-0.5},
              "fineStrictThr":{"search_box":0.5,"btn_confirm_agree":0.5},
              "fineBacktrackThr":{"search_box":0.0,"btn_confirm_agree":0.0}
            }"#,
        )
        .unwrap();
        let f_thr = l0_score::parse_thresholds_json(
            r#"{"thresholds":{"dropdown_select":0.5,"toggle_checkbox":0.5,"tab_item":0.5,"menu_item":0.5,"focused":0.5,"disabled":0.5,"selected":0.5,"checked":0.5,"slider":0.5,"copy_idle":0.5,"copy_success":0.5}}"#,
        )
        .unwrap();
        let h_ctx = HierControlsCtx {
            img,
            win_frame: win,
            ocr_items: &ocr,
            cands: &base_cands,
            embeddings: &embs,
            pca: &pca,
            coarse_model: &model,
            fine_input_model: &model,
            fine_button_model: &model,
            thresholds: &h_thr,
            policy_spec: &HIER_POLICY_V4,
            roles: &["search_box", "btn_confirm_agree"],
            regions: &regions,
            failed_bboxes: &[],
            model_label: "test-hier",
            state_model: Some(&model),
            state_pca: Some(&pca),
            state_thresholds: Some(&f_thr),
            state_model_name: "test-state",
        };
        let h_out = hier_controls_chain().run(&h_ctx, HierStage::Window).unwrap();
        assert!(parse_json(&h_out.to_json()).is_ok());

        // 3. ext_widgets_state
        let ext_cands = vec![ExtCand {
            bbox: BBox::new(320, 140, 44, 24),
            hint: "toggle_checkbox",
            ocr_text: String::new(),
            in_popover: false,
            tab_peers: 0,
        }];
        let ext_embs = vec![[0.0; 384]; ext_cands.len()];
        let e_ctx = ExtWidgetsCtx {
            img,
            win_frame: win,
            ocr_items: &ocr,
            cands: &ext_cands,
            embeddings: &ext_embs,
            pca: &pca,
            ext_model: &model,
            ext_thresholds: &f_thr,
            state_model: &model,
            state_thresholds: &f_thr,
            types: EXT_WIDGET_CLASSES,
            regions: &regions,
            failed_bboxes: &[],
            ext_model_name: "test-ext",
            state_model_name: "test-state",
        };
        let e_out = ext_widgets_state_chain().run(&e_ctx, ExtStage::Window).unwrap();
        assert!(parse_json(&e_out.to_json()).is_ok());
        assert!(!e_out.widgets["toggle_checkbox"].is_empty());

        // 4. slider_perceive + ratio_to_coord
        let sl_cand = SliderCand {
            bbox: BBox::new(280, 198, 200, 24),
            orientation: "horizontal",
            has_thumb_cue: true,
            score_hint: 1.0,
            geom: SliderGeom {
                orientation: "horizontal",
                track_range: [280, 480],
                thumbs: vec![SliderThumb { x: 380, y: 210, ratio: 0.5 }],
                ratio_low: 0.5,
                ratio_high: None,
                is_dual_thumb: false,
                has_ticks: false,
                disabled_cue: false,
            },
            label: "Volume".into(),
            has_readout_near: true,
            near_edge_scrollbar: false,
        };
        let s_embs = [[0.0; 384]];
        let s_ctx = SliderCtx {
            img,
            win_frame: win,
            ocr_items: &ocr,
            cands: std::slice::from_ref(&sl_cand),
            embeddings: &s_embs,
            pca: &pca,
            model: &model,
            thresholds: &f_thr,
            regions: &regions,
            model_name: "test-slider",
        };
        let s_out = slider_perceive_chain().run(&s_ctx, SliderStage::Window).unwrap();
        assert_eq!(s_out.sliders.len(), 1);
        let pt = ratio_to_coord(&s_out.sliders[0], 0.5);
        assert_eq!(pt, Point::new(380, 210));
        assert!(parse_json(&s_out.to_json()).is_ok());

        // 5. copy_icon_perceive + verify_copy_bbox
        let cp_cands = vec![CopyIconCand {
            bbox: BBox::new(280, 392, 68, 28),
            is_pill: true,
            ocr_text: "复制".into(),
            src: "pill_ocr",
        }];
        let cp_embs = [[0.0; 384]];
        let c_ctx = CopyIconCtx {
            img,
            win_frame: win,
            ocr_items: &ocr,
            cands: &cp_cands,
            embeddings: &cp_embs,
            pca: &pca,
            model: &model,
            thresholds: &f_thr,
            model_name: "test-copy",
        };
        let c_out = copy_icon_perceive_chain().run(&c_ctx, CopyStage::Window).unwrap();
        assert!(parse_json(&c_out.to_json()).is_ok());
        let vr = verify_copy_bbox(
            img, win, cp_cands[0].bbox, &ocr, &cp_cands, &cp_embs[0], &pca, &model, &f_thr, "test-copy"
        ).unwrap();
        assert!(vr.ok);
        assert!(parse_json(&vr.to_json()).is_ok());

        // 6. data_extract with privacy redaction
        let d_ctx = DataExtractCtx {
            img,
            win_frame: win,
            regions: &regions,
            ocr_items: &ocr,
            base_controls: Some(&h_out),
            ext_widgets: Some(&e_out),
            sliders: Some(&s_out),
            app: "微信",
            redact_private: true,
            prev_extraction: None,
        };
        let d_out = data_extract_chain().run(&d_ctx, ExtractStage::Perceived).unwrap();
        assert!(d_out.coverage.redacted);
        assert!(d_out.text_blocks.iter().flat_map(|b| &b.lines).all(|ln| ln == "[redacted]"));
        assert!(parse_json(&d_out.to_json()).is_ok());
    }

    #[test]
    fn real_fixture_layout_detection_when_samples_present() {
        let root = std::env::var("NN_CU_SAMPLES_ROOT")
            .unwrap_or_else(|_| "/Volumes/extension/code/NNAnything/training/samples/computer-use".to_string());
        let root_path = std::path::Path::new(&root);
        if !root_path.exists() {
            return;
        }
        let fixtures = [
            "multi_finder_syssettings.png",
            "modal_alert_over_finder.png",
            "multi_safari_iterm.png",
        ];
        for name in fixtures {
            // Find fixture under samples root (recursively up to 4 levels)
            let mut found = None;
            let mut stack = vec![root_path.to_path_buf()];
            while let Some(dir) = stack.pop() {
                let Ok(entries) = std::fs::read_dir(&dir) else { continue };
                for ent in entries.flatten() {
                    let p = ent.path();
                    if p.is_file() && p.file_name().and_then(|s| s.to_str()) == Some(name) {
                        found = Some(p);
                        break;
                    } else if p.is_dir() && p.components().count() <= root_path.components().count() + 4 {
                        stack.push(p);
                    }
                }
                if found.is_some() { break; }
            }
            let Some(img_path) = found else {
                eprintln!("SKIP_MISSING_FIXTURE {name}");
                continue;
            };
            let bytes = std::fs::read(&img_path).expect("read fixture png");
            let img = l0_pixel::decode_png_rgb(&bytes).expect("decode fixture png");
            let ctx = LayoutCtx {
                img: img.as_view(),
                ocr_items: &[],
                policy: &LAYOUT_POLICY,
            };
            let out = layout_segment_chain().run(&ctx, LayoutStage::Frame).expect("layout_segment");
            assert!(!out.windows.is_empty(), "expected >= 1 window in {name}");
            let has_non_fallback = out.windows.iter().any(|w| w.detection_method != "fullscreen_fallback");
            let has_modal = out.windows.iter().any(|w| w.is_modal);
            eprintln!(
                "FIXTURE_LAYOUT {name}: windows={} non_fallback={has_non_fallback} has_modal={has_modal} frames={:?}",
                out.windows.len(),
                out.windows.iter().map(|w| (w.win_frame, w.detection_method)).collect::<Vec<_>>()
            );
            assert!(has_non_fallback, "expected real detected window in {name}");
            // Verify proposers run cleanly on the frontmost window without panicking
            let wf = out.windows[0].win_frame;
            let bc = propose_base_cands(img.as_view(), wf, &[], 135);
            let ec = propose_ext_cands(img.as_view(), wf, &[]);
            let sc = propose_slider_cands(img.as_view(), wf, &[]);
            let cc = propose_copy_icon_cands(img.as_view(), wf, &[]);
            eprintln!(
                "FIXTURE_PROPOSERS {name}: base={} ext={} slider={} copy={}",
                bc.len(), ec.len(), sc.len(), cc.len()
            );
            assert!(parse_json(&out.to_json()).is_ok());
        }
    }

    #[test]
    fn stage3c_parity_fixes_on_real_fixtures() {
        let root = std::env::var("NN_CU_SAMPLES_ROOT")
            .unwrap_or_else(|_| "/Volumes/extension/code/NNAnything/training/samples/computer-use".to_string());
        let root_path = std::path::Path::new(&root);
        if !root_path.exists() {
            return;
        }
        let load = |rel: &str| -> Option<l0_pixel::OwnedRgbImage> {
            let p = root_path.join(rel);
            let bytes = std::fs::read(&p).ok()?;
            l0_pixel::decode_png_rgb(&bytes).ok()
        };

        // 1. SL1: disabled slider on ss_sound_sliders.png
        if let Some(img) = load("raw/track6_sliders/ss_sound_sliders.png") {
            let cands = propose_slider_cands(img.as_view(), BBox::new(284, 65, 717, 626), &[]);
            let disabled = cands.iter().find(|c| {
                c.orientation == "horizontal"
                    && l0_geom::box_iou(c.bbox, BBox::new(747, 529, 196, 24)) >= 0.80
            });
            let d = disabled.unwrap_or_else(|| {
                panic!(
                    "expected disabled slider [747,529,196,24], got: {:?}",
                    cands.iter().map(|c| (c.bbox, c.geom.disabled_cue, c.geom.thumbs.len(), c.geom.ratio_low)).collect::<Vec<_>>()
                )
            });
            assert!(d.geom.disabled_cue, "expected disabled_cue=true on 输出音量");
            assert_eq!(d.geom.thumbs.len(), 1, "expected 1 thumb on 输出音量");
            assert!((d.geom.ratio_low - 1.0).abs() <= 0.05, "expected ratio~1.0, got {}", d.geom.ratio_low);
            eprintln!("SL1_DISABLED_OK: bbox={:?} ratio={} disabled={}", d.bbox, d.geom.ratio_low, d.geom.disabled_cue);
        }

        // SL2..SL5 proposer sanity: verify non-regression on all slider val/blind frames
        for (rel, win, expected_min) in [
            ("raw/track6_sliders/ss_accessibility_display.png", BBox::new(284, 65, 717, 626), 1usize),
            ("raw/track6_sliders/wb_main_light.png", BBox::new(16, 108, 1248, 616), 7usize),
            ("raw/track6_sliders/wb_extra_light.png", BBox::new(16, 108, 1248, 616), 5usize),
            ("raw/track6_sliders/wb_main_dark.png", BBox::new(16, 108, 1248, 616), 7usize),
            ("raw/track6_sliders/wb_extra_dark.png", BBox::new(16, 108, 1248, 616), 5usize),
        ] {
            if let Some(img) = load(rel) {
                let cands = propose_slider_cands(img.as_view(), win, &[]);
                assert!(
                    cands.len() >= expected_min,
                    "{rel}: expected >= {expected_min} slider cands, got {}",
                    cands.len()
                );
                eprintln!("SL_CANDS {rel}: count={}", cands.len());
            }
        }

        // 2a. ss_controlcenter: vertically aligned unchecked gray square checkboxes
        if let Some(img) = load("raw/track4_item2_frames/ss_controlcenter.png") {
            let cands = propose_ext_cands(img.as_view(), BBox::new(284, 65, 717, 626), &[]);
            for gt_y in [476, 519, 562] {
                let hit = cands.iter().any(|c| {
                    c.hint == "toggle_checkbox"
                        && (c.bbox.x - 533).abs() <= 4
                        && (c.bbox.y - gt_y).abs() <= 8
                });
                assert!(
                    hit,
                    "ss_controlcenter missing unchecked checkbox near [533, {gt_y}]; got {:?}",
                    cands.iter().filter(|c| c.hint == "toggle_checkbox" && (c.bbox.x - 533).abs() <= 6).map(|c| c.bbox).collect::<Vec<_>>()
                );
            }
            eprintln!("ITEM2_SS_CC_OK: total_ext={}", cands.len());
        }

        // 2b. textedit_settings_opensave: vertically aligned unchecked gray square checkboxes
        if let Some(img) = load("raw/track4_item2_v2_extra/textedit_settings_opensave.png") {
            let cands = propose_ext_cands(img.as_view(), BBox::new(146, 66, 444, 672), &[]);
            for gt_y in [177, 198] {
                let hit = cands.iter().any(|c| {
                    c.hint == "toggle_checkbox"
                        && (c.bbox.x - 193).abs() <= 4
                        && (c.bbox.y - gt_y).abs() <= 8
                });
                assert!(
                    hit,
                    "textedit_settings_opensave missing unchecked checkbox near [193, {gt_y}]; got {:?}",
                    cands.iter().filter(|c| c.hint == "toggle_checkbox").map(|c| c.bbox).collect::<Vec<_>>()
                );
            }
            eprintln!("ITEM2_TE_OS_OK: total_ext={}", cands.len());
        }

        // 2c. finder_main: toolbar 4-icon segmented tab_item group from dil_tb
        if let Some(img) = load("raw/track4_item2_frames/finder_main.png") {
            let cands = propose_ext_cands(img.as_view(), BBox::new(179, 95, 918, 435), &[]);
            let segs: Vec<BBox> = cands
                .iter()
                .filter(|c| c.hint == "tab_item" && c.tab_peers == 4 && c.bbox.x >= 680 && c.bbox.x <= 840)
                .map(|c| c.bbox)
                .collect();
            assert_eq!(segs.len(), 4, "finder_main expected 4 toolbar tab_item segments, got {segs:?}");
            let tgs: Vec<BBox> = cands
                .iter()
                .filter(|c| c.hint == "toggle_checkbox")
                .map(|c| c.bbox)
                .collect();
            eprintln!("ITEM2_FINDER_OK: segs={segs:?} toggles={tgs:?}");
        }

        // 3. Engine label string == "item2-ext-v1" (both empty and non-empty branches)
        let buf = make_solid_rgb(640, 480, [240, 240, 240]);
        let img = RgbImage::new(&buf, 640, 480);
        let win = BBox::new(0, 28, 640, 420);
        let regions = segment_regions_for_window(img, win, &[], false, &LAYOUT_POLICY);
        let pca = sample_pca();
        let mut model = create_xavier_model(11, "test-l1", "v1");
        model.bout = 1.2;
        let f_thr = l0_score::parse_thresholds_json(
            r#"{"thresholds":{"dropdown_select":0.5,"toggle_checkbox":0.5,"tab_item":0.5,"menu_item":0.5,"focused":0.5,"disabled":0.5,"selected":0.5,"checked":0.5}}"#,
        )
        .unwrap();
        let empty_ctx = ExtWidgetsCtx {
            img, win_frame: win, ocr_items: &[], cands: &[], embeddings: &[], pca: &pca,
            ext_model: &model, ext_thresholds: &f_thr, state_model: &model, state_thresholds: &f_thr,
            types: EXT_WIDGET_CLASSES, regions: &regions, failed_bboxes: &[],
            ext_model_name: "test-ext", state_model_name: "test-state",
        };
        let empty_out = ext_widgets_state_chain().run(&empty_ctx, ExtStage::Window).unwrap();
        assert_eq!(empty_out.engine, "item2-ext-v1");
        let one_cand = [ExtCand {
            bbox: BBox::new(320, 140, 44, 24),
            hint: "toggle_checkbox",
            ocr_text: String::new(),
            in_popover: false,
            tab_peers: 0,
        }];
        let one_emb = [[0.0; 384]];
        let non_empty_ctx = ExtWidgetsCtx {
            cands: &one_cand, embeddings: &one_emb, ..empty_ctx
        };
        let non_empty_out = ext_widgets_state_chain().run(&non_empty_ctx, ExtStage::Window).unwrap();
        assert_eq!(non_empty_out.engine, "item2-ext-v1");
    }
}
