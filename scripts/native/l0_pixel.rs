//! L0 pure chip module: `l0.pixel_stats` (cold `&PixelStatsPolicy`).
//!
//! Pure zero-IO RGB/HSV/grayscale conversions (OpenCV scale & exact RGB2GRAY fixed-point weights),
//! 8-dim visual crop stats, extended luma/ring stats, button accent/box cues, chevron/toggle cues,
//! active/inactive traffic-light triplet detection (reusing `crate::gui_tables::LayoutPolicy`),
//! PNG decoding, and square-padded PNG encoding with FIPS 180-4 SHA-256 digest.
//!
//! Reference Python sources:
//! - `playground/computer-use/lib/gui_pipeline.py` (`encode_64d:466-515`, `_square_pad_png_bytes:362-378`)
//! - `playground/computer-use/lib/hier_infer.py` (`_button_accent_score:91-116`, `_has_visual_button_box:118-140`)
//! - `playground/computer-use/lib/item2_pipeline.py` (`_has_right_chevron:116-133`, `_has_toggle_thumb:136-159`, `_luma_stats:433-468`)
//! - `playground/computer-use/lib/gui_layout.py` (`_detect_active_triplets:62-120`, `_detect_inactive_triplets:123-187`)

use std::collections::VecDeque;

use crate::chip_registry::assert_l0_port_size;
use crate::gui_tables::LayoutPolicy;
use crate::l0_geom::{BBox, Point};
use crate::sha256::sha256_hex;

/// Zero-copy borrowed packed 8-bit RGB image (24 bytes <= 64B).
#[derive(Clone, Copy, Debug)]
pub struct RgbImage<'a> {
    pub data: &'a [u8],
    pub width: u32,
    pub height: u32,
}

impl<'a> RgbImage<'a> {
    #[inline]
    pub const fn new(data: &'a [u8], width: u32, height: u32) -> Self {
        Self {
            data,
            width,
            height,
        }
    }

    #[inline]
    pub fn is_valid(self) -> bool {
        let need = (self.width as usize)
            .checked_mul(self.height as usize)
            .and_then(|n| n.checked_mul(3));
        matches!(need, Some(n) if self.data.len() >= n)
    }

    #[inline]
    pub fn pixel(self, x: u32, y: u32) -> [u8; 3] {
        let idx = ((y as usize) * (self.width as usize) + (x as usize)) * 3;
        [self.data[idx], self.data[idx + 1], self.data[idx + 2]]
    }
}

/// Owned packed 8-bit RGB image returned by `decode_png_rgb` (32 bytes <= 64B).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct OwnedRgbImage {
    pub data: Vec<u8>,
    pub width: u32,
    pub height: u32,
}

impl OwnedRgbImage {
    #[inline]
    pub fn as_view(&self) -> RgbImage<'_> {
        RgbImage::new(&self.data, self.width, self.height)
    }
}

/// Compact luma, saturation, edge, and exterior-ring statistics (60 bytes <= 64B).
///
/// Covers all fields of `item2_pipeline.py:_luma_stats` plus `mean`, `std`, `p25`, `p75`.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct LumaStats {
    pub mean: f32,
    pub std: f32,
    pub p10: f32,
    pub p25: f32,
    pub p50: f32,
    pub p75: f32,
    pub p90: f32,
    pub mean_sat: f32,
    pub accent: f32,
    pub edge: f32,
    pub left_l: f32,
    pub right_l: f32,
    pub ring_l: f32,
    pub ring_s: f32,
    pub contrast: f32,
}

impl LumaStats {
    /// Absolute contrast between interior median luma and exterior 4px ring median luma.
    #[inline]
    pub fn ring_contrast(&self) -> f32 {
        (self.p50 - self.ring_l).abs()
    }
}

/// Detected macOS window traffic-light triplet (40 bytes <= 64B).
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct TrafficLightTriplet {
    pub anchor: Point,
    pub dots: [Point; 3],
    pub spacing: i32,
    pub active: bool,
    pub partial_dimmed: bool,
}

const _: () = {
    assert_l0_port_size::<RgbImage<'static>>();
    assert_l0_port_size::<OwnedRgbImage>();
    assert_l0_port_size::<LumaStats>();
    assert_l0_port_size::<TrafficLightTriplet>();
};

/// Cold declarative policy for `l0.pixel_stats`.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct PixelStatsPolicy {
    pub empty_crop_fill: u8,
    pub ring_pad_px: i32,
    pub canny_low: u8,
    pub canny_high: u8,
    // crop_visual_stats8 thresholds (`gui_pipeline.py:475-514`)
    pub blue_h_min: u8,
    pub blue_h_max: u8,
    pub blue_s_min: u8,
    pub green_h_min: u8,
    pub green_h_max: u8,
    pub green_s_min: u8,
    pub red_h_low_max: u8,
    pub red_h_high_min: u8,
    pub red_s_min: u8,
    pub gray_s_max: u8,
    pub gray_min: u8,
    pub gray_max: u8,
    pub white_min: u8,
    pub ink_band_h: usize,
    pub ink_edge_ratio_min: f64,
    pub scrollbar_strip_w: usize,
    pub scrollbar_min_w: usize,
    pub scrollbar_min_h: usize,
    pub scrollbar_gray_min: u8,
    pub scrollbar_gray_max: u8,
    pub scrollbar_ratio_min: f64,
    pub scrollbar_ratio_max: f64,
    // button_accent_score & has_visual_button_box (`hier_infer.py:91-140`)
    pub btn_blue_h_min: u8,
    pub btn_blue_h_max: u8,
    pub btn_purple_h_min: u8,
    pub btn_purple_h_max: u8,
    pub btn_accent_s_min: u8,
    pub btn_dark_in_mean_max: f64,
    pub btn_light_out_mean_min: f64,
    pub btn_dark_on_light_bonus: f64,
    pub btn_accent_box_min: f64,
    pub btn_ring_bg_diff_min: f64,
    // right chevron (`item2_pipeline.py:116-133`)
    pub chev_min_w: i32,
    pub chev_min_h: i32,
    pub chev_max_h: i32,
    pub chev_dark_max: u8,
    pub chev_mid_min: u8,
    pub chev_mid_max: u8,
    pub chev_bg_p80_min: f64,
    pub chev_dark_ratio_min: f64,
    pub chev_dark_ratio_max: f64,
    pub chev_mid_ratio_min: f64,
    // toggle thumb (`item2_pipeline.py:136-159`)
    pub toggle_min_w: i32,
    pub toggle_max_w: i32,
    pub toggle_min_h: i32,
    pub toggle_max_h: i32,
    pub toggle_aspect_min: f64,
    pub toggle_aspect_max: f64,
    pub toggle_thumb_white_min: u8,
    pub toggle_thumb_ratio_min: f64,
    pub toggle_on_sat_min: u8,
    pub toggle_on_sat_ratio_min: f64,
    pub toggle_off_gray_min: u8,
    pub toggle_off_gray_max: u8,
    pub toggle_off_gray_ratio_min: f64,
}

impl Default for PixelStatsPolicy {
    fn default() -> Self {
        Self {
            empty_crop_fill: 240,
            ring_pad_px: 4,
            canny_low: 30,
            canny_high: 100,
            blue_h_min: 95,
            blue_h_max: 128,
            blue_s_min: 100,
            green_h_min: 48,
            green_h_max: 88,
            green_s_min: 80,
            red_h_low_max: 10,
            red_h_high_min: 170,
            red_s_min: 120,
            gray_s_max: 25,
            gray_min: 200,
            gray_max: 246,
            white_min: 246,
            ink_band_h: 14,
            ink_edge_ratio_min: 0.015,
            scrollbar_strip_w: 10,
            scrollbar_min_w: 24,
            scrollbar_min_h: 40,
            scrollbar_gray_min: 145,
            scrollbar_gray_max: 220,
            scrollbar_ratio_min: 0.12,
            scrollbar_ratio_max: 0.75,
            btn_blue_h_min: 90,
            btn_blue_h_max: 128,
            btn_purple_h_min: 118,
            btn_purple_h_max: 158,
            btn_accent_s_min: 80,
            btn_dark_in_mean_max: 70.0,
            btn_light_out_mean_min: 180.0,
            btn_dark_on_light_bonus: 0.85,
            btn_accent_box_min: 0.25,
            btn_ring_bg_diff_min: 8.0,
            chev_min_w: 38,
            chev_min_h: 14,
            chev_max_h: 44,
            chev_dark_max: 145,
            chev_mid_min: 150,
            chev_mid_max: 238,
            chev_bg_p80_min: 210.0,
            chev_dark_ratio_min: 0.03,
            chev_dark_ratio_max: 0.36,
            chev_mid_ratio_min: 0.08,
            toggle_min_w: 28,
            toggle_max_w: 56,
            toggle_min_h: 14,
            toggle_max_h: 28,
            toggle_aspect_min: 1.45,
            toggle_aspect_max: 2.75,
            toggle_thumb_white_min: 242,
            toggle_thumb_ratio_min: 0.28,
            toggle_on_sat_min: 90,
            toggle_on_sat_ratio_min: 0.35,
            toggle_off_gray_min: 195,
            toggle_off_gray_max: 238,
            toggle_off_gray_ratio_min: 0.30,
        }
    }
}

/// Exact OpenCV `COLOR_RGB2GRAY` fixed-point formula (`(9798*R + 19235*G + 3735*B + 16384) >> 15`).
#[inline]
pub const fn rgb_to_gray_luma(r: u8, g: u8, b: u8) -> u8 {
    ((9798u32 * (r as u32) + 19235u32 * (g as u32) + 3735u32 * (b as u32) + (1u32 << 14)) >> 15)
        as u8
}

/// OpenCV-compatible 8-bit `RGB -> HSV` conversion using fixed-point `hsv_shift = 12` tables.
/// Output ranges: `H in 0..=179`, `S in 0..=255`, `V in 0..=255`.
#[inline]
pub fn rgb_to_hsv_opencv(r: u8, g: u8, b: u8) -> (u8, u8, u8) {
    let ri = r as i32;
    let gi = g as i32;
    let bi = b as i32;
    let v = ri.max(gi).max(bi);
    let vmin = ri.min(gi).min(bi);
    let diff = v - vmin;
    if v == 0 || diff == 0 {
        return (0, 0, v as u8);
    }

    // OpenCV hsv_shift = 12 rounded reciprocal tables (computed as const-safe integer rounding).
    let sdiv = ((255i64 << 12) + (v as i64) / 2) / (v as i64);
    let s = ((diff as i64 * sdiv + (1 << 11)) >> 12).clamp(0, 255) as u8;

    let hdiv = ((30i64 << 12) + (diff as i64) / 2) / (diff as i64);
    let mut h = if v == ri {
        (((gi - bi) as i64 * hdiv + (1 << 11)) >> 12) as i32
    } else if v == gi {
        (((bi - ri) as i64 * hdiv + (1 << 11)) >> 12) as i32 + 60
    } else {
        (((ri - gi) as i64 * hdiv + (1 << 11)) >> 12) as i32 + 120
    };
    if h < 0 {
        h += 180;
    } else if h >= 180 {
        h -= 180;
    }
    (h as u8, s, v as u8)
}

/// Clamp `bbox` to image bounds `(x1, y1, x2, y2)`. Returns `None` if empty or invalid image.
#[inline]
fn clamp_roi(img: RgbImage<'_>, bbox: BBox) -> Option<(usize, usize, usize, usize)> {
    if !img.is_valid() || img.width == 0 || img.height == 0 {
        return None;
    }
    let x1 = bbox.x.max(0).min(img.width as i32) as usize;
    let y1 = bbox.y.max(0).min(img.height as i32) as usize;
    let x2 = bbox.x2().max(0).min(img.width as i32) as usize;
    let y2 = bbox.y2().max(0).min(img.height as i32) as usize;
    if x2 <= x1 || y2 <= y1 {
        None
    } else {
        Some((x1, y1, x2, y2))
    }
}

/// Linear-interpolation percentile matching `numpy.percentile(arr, p)` on a sorted slice.
fn percentile_sorted(sorted: &[u8], p: f64) -> f64 {
    if sorted.is_empty() {
        return 0.0;
    }
    if sorted.len() == 1 {
        return sorted[0] as f64;
    }
    let pos = (p / 100.0) * (sorted.len() - 1) as f64;
    let lo = pos.floor() as usize;
    let hi = pos.ceil() as usize;
    let frac = pos - lo as f64;
    (sorted[lo] as f64) * (1.0 - frac) + (sorted[hi] as f64) * frac
}

/// Pure-Rust Canny edge detector matching OpenCV `cv2.Canny(gray, low, high)` defaults
/// (3x3 Sobel gradients, L1 norm `|gx| + |gy|`, non-max suppression, hysteresis).
pub fn canny_edges(gray: &[u8], width: usize, height: usize, low: u8, high: u8) -> Vec<u8> {
    let n = width * height;
    let mut out = vec![0u8; n];
    if width < 3 || height < 3 {
        return out;
    }
    let mut gx = vec![0i32; n];
    let mut gy = vec![0i32; n];
    let mut mag = vec![0i32; n];

    let at = |x: usize, y: usize| -> i32 { gray[y * width + x] as i32 };

    for y in 0..height {
        let ym = y.saturating_sub(1);
        let yp = (y + 1).min(height - 1);
        for x in 0..width {
            let xm = x.saturating_sub(1);
            let xp = (x + 1).min(width - 1);
            let dx = -at(xm, ym) + at(xp, ym) - 2 * at(xm, y) + 2 * at(xp, y) - at(xm, yp)
                + at(xp, yp);
            let dy = -at(xm, ym) - 2 * at(x, ym) - at(xp, ym) + at(xm, yp) + 2 * at(x, yp)
                + at(xp, yp);
            let idx = y * width + x;
            gx[idx] = dx;
            gy[idx] = dy;
            mag[idx] = dx.abs() + dy.abs();
        }
    }

    let low_t = low as i32;
    let high_t = high as i32;
    // OpenCV fixed-point tan(22.5 deg) ~= 0.41421356 * 32768 = 13573, tan(67.5 deg) ~= 2.41421356 * 32768 = 79109
    let mut state = vec![0u8; n]; // 0 = reject, 1 = weak, 2 = strong
    let mut queue = VecDeque::new();

    for y in 1..height - 1 {
        for x in 1..width - 1 {
            let idx = y * width + x;
            let m = mag[idx];
            if m <= low_t {
                continue;
            }
            let xs = gx[idx];
            let ys = gy[idx];
            let ax = xs.abs() as i64;
            let ay = (ys.abs() as i64) << 15;
            let tg22 = ax * 13573;
            let tg67 = ax * 79109;

            let is_max = if ay < tg22 {
                // Horizontal gradient -> compare left/right
                m > mag[idx - 1] && m >= mag[idx + 1]
            } else if ay > tg67 {
                // Vertical gradient -> compare up/down
                m > mag[idx - width] && m >= mag[idx + width]
            } else if (xs ^ ys) < 0 {
                // -45 / +135 deg
                m > mag[idx - width + 1] && m > mag[idx + width - 1]
            } else {
                // +45 / -135 deg
                m > mag[idx - width - 1] && m > mag[idx + width + 1]
            };

            if is_max {
                if m > high_t {
                    state[idx] = 2;
                    queue.push_back(idx);
                } else {
                    state[idx] = 1;
                }
            }
        }
    }

    while let Some(idx) = queue.pop_front() {
        let x = idx % width;
        let y = idx / width;
        for ny in y.saturating_sub(1)..=(y + 1).min(height - 1) {
            for nx in x.saturating_sub(1)..=(x + 1).min(width - 1) {
                let nidx = ny * width + nx;
                if state[nidx] == 1 {
                    state[nidx] = 2;
                    queue.push_back(nidx);
                }
            }
        }
    }

    for i in 0..n {
        if state[i] == 2 {
            out[i] = 255;
        }
    }
    out
}

/// Extract grayscale + HSV buffers for a cropped region (or filled fallback when empty).
fn crop_gray_hsv(
    img: RgbImage<'_>,
    bbox: BBox,
    fallback_side: usize,
    fallback_fill: u8,
) -> (Vec<u8>, Vec<(u8, u8, u8)>, usize, usize) {
    if let Some((x1, y1, x2, y2)) = clamp_roi(img, bbox) {
        let cw = x2 - x1;
        let ch = y2 - y1;
        let mut g = Vec::with_capacity(cw * ch);
        let mut hsv = Vec::with_capacity(cw * ch);
        let stride = img.width as usize;
        for y in y1..y2 {
            for x in x1..x2 {
                let p = (y * stride + x) * 3;
                let (r, gr, b) = (img.data[p], img.data[p + 1], img.data[p + 2]);
                g.push(rgb_to_gray_luma(r, gr, b));
                hsv.push(rgb_to_hsv_opencv(r, gr, b));
            }
        }
        (g, hsv, cw, ch)
    } else {
        let n = fallback_side * fallback_side;
        let gl = rgb_to_gray_luma(fallback_fill, fallback_fill, fallback_fill);
        let hv = rgb_to_hsv_opencv(fallback_fill, fallback_fill, fallback_fill);
        (vec![gl; n], vec![hv; n], fallback_side, fallback_side)
    }
}

/// 8-dim visual / color / edge / focus-ring / ink-row / scrollbar stats matching
/// `gui_pipeline.py:encode_64d` lines 466-515 (`vec[20..28]`).
pub fn crop_visual_stats8(img: RgbImage<'_>, bbox: BBox, policy: &PixelStatsPolicy) -> [f64; 8] {
    let (gray, hsv, cw, ch) = crop_gray_hsv(img, bbox, 8, policy.empty_crop_fill);
    let total = (cw * ch).max(1) as f64;

    let mut blue_cnt = 0usize;
    let mut green_cnt = 0usize;
    let mut red_cnt = 0usize;
    let mut gray_cnt = 0usize;
    let mut white_cnt = 0usize;
    let mut sat_sum = 0u64;

    for (&g, &(h, s, _v)) in gray.iter().zip(hsv.iter()) {
        if h >= policy.blue_h_min && h <= policy.blue_h_max && s >= policy.blue_s_min {
            blue_cnt += 1;
        }
        if h >= policy.green_h_min && h <= policy.green_h_max && s >= policy.green_s_min {
            green_cnt += 1;
        }
        if (h <= policy.red_h_low_max || h >= policy.red_h_high_min) && s >= policy.red_s_min {
            red_cnt += 1;
        }
        if s < policy.gray_s_max && g >= policy.gray_min && g <= policy.gray_max {
            gray_cnt += 1;
        }
        if g > policy.white_min {
            white_cnt += 1;
        }
        sat_sum += s as u64;
    }

    let blue_r = blue_cnt as f64 / total;
    let green_r = green_cnt as f64 / total;
    let red_r = red_cnt as f64 / total;
    let gray_r = gray_cnt as f64 / total;
    let white_r = white_cnt as f64 / total;

    // Border blue/green focus ring or crisp vertical caret stroke
    let mut border_blue_green = 0.0;
    if ch >= 12 && cw >= 12 {
        let is_bg = |(h, s, _v): (u8, u8, u8)| -> bool {
            (h >= 95 && h <= 130 && s >= 40) || (h >= 45 && h <= 88 && s >= 90)
        };
        let mut top_hit = 0usize;
        let mut bot_hit = 0usize;
        for y in 0..3 {
            for x in 0..cw {
                if is_bg(hsv[y * cw + x]) {
                    top_hit += 1;
                }
                if is_bg(hsv[(ch - 3 + y) * cw + x]) {
                    bot_hit += 1;
                }
            }
        }
        let mut left_hit = 0usize;
        let mut right_hit = 0usize;
        for y in 0..ch {
            for x in 0..3 {
                if is_bg(hsv[y * cw + x]) {
                    left_hit += 1;
                }
                if is_bg(hsv[y * cw + (cw - 3 + x)]) {
                    right_hit += 1;
                }
            }
        }
        let tb_den = (3 * cw) as f64;
        let lr_den = (3 * ch) as f64;
        if (top_hit as f64 / tb_den) > 0.35
            && (bot_hit as f64 / tb_den) > 0.35
            && (left_hit as f64 / lr_den) > 0.25
            && (right_hit as f64 / lr_den) > 0.25
        {
            border_blue_green = 1.0;
        }
        let ih = ch - 6;
        let iw = cw - 6;
        if ih > 0 && iw > 0 {
            let mut inner_total_hits = 0usize;
            let mut max_col_hits = 0usize;
            for x in 3..cw - 3 {
                let mut col_hits = 0usize;
                for y in 3..ch - 3 {
                    if is_bg(hsv[y * cw + x]) {
                        col_hits += 1;
                    }
                }
                inner_total_hits += col_hits;
                if col_hits > max_col_hits {
                    max_col_hits = col_hits;
                }
            }
            if max_col_hits >= 12 && (inner_total_hits as f64 / (ih * iw) as f64) < 0.05 {
                border_blue_green = 1.0;
            }
        }
    }

    // Ink row fill ratio across horizontal bands using Canny(30, 100)
    let edges = canny_edges(&gray, cw, ch, policy.canny_low, policy.canny_high);
    let band_h = policy.ink_band_h.max(1);
    let n_bands = (ch / band_h).max(1);
    let mut band_hits = 0usize;
    for bi in 0..n_bands {
        let by1 = bi * band_h;
        let by2 = ((bi + 1) * band_h).min(ch);
        let mut e_cnt = 0usize;
        let b_area = ((by2 - by1) * cw).max(1);
        for y in by1..by2 {
            let row = &edges[y * cw..(y + 1) * cw];
            e_cnt += row.iter().filter(|&&v| v > 0).count();
        }
        if (e_cnt as f64 / b_area as f64) > policy.ink_edge_ratio_min {
            band_hits += 1;
        }
    }
    let ink_row_fill = band_hits as f64 / n_bands as f64;

    // Right-edge scrollbar signal
    let mut scrollbar_sig = 0.0;
    if cw >= policy.scrollbar_min_w && ch >= policy.scrollbar_min_h {
        let sw = policy.scrollbar_strip_w.min(cw);
        let sx0 = cw - sw;
        let mut bar_cnt = 0usize;
        for y in 0..ch {
            for x in sx0..cw {
                let gv = gray[y * cw + x];
                if gv >= policy.scrollbar_gray_min && gv <= policy.scrollbar_gray_max {
                    bar_cnt += 1;
                }
            }
        }
        let bar_r = bar_cnt as f64 / (ch * sw).max(1) as f64;
        if bar_r >= policy.scrollbar_ratio_min && bar_r <= policy.scrollbar_ratio_max {
            scrollbar_sig = 1.0;
        }
    }

    let sat_m = (sat_sum as f64 / total) / 255.0;
    [
        blue_r,
        green_r,
        red_r,
        gray_r,
        white_r,
        ink_row_fill,
        border_blue_green,
        if scrollbar_sig > sat_m {
            scrollbar_sig
        } else {
            sat_m
        },
    ]
}

/// Extended interior & exterior-ring luma/saturation/edge stats matching `item2_pipeline.py:_luma_stats`.
pub fn luma_stats(img: RgbImage<'_>, bbox: BBox) -> LumaStats {
    let pol = PixelStatsPolicy::default();
    let (gray, hsv, cw, ch) = crop_gray_hsv(img, bbox, 8, pol.empty_crop_fill);
    let total = gray.len().max(1) as f64;

    let sum_g: f64 = gray.iter().map(|&v| v as f64).sum();
    let mean_raw = sum_g / total;
    let var_raw: f64 = gray
        .iter()
        .map(|&v| {
            let d = v as f64 - mean_raw;
            d * d
        })
        .sum::<f64>()
        / total;
    let std_raw = var_raw.sqrt();

    let mut sorted = gray.clone();
    sorted.sort_unstable();
    let p5 = percentile_sorted(&sorted, 5.0);
    let p10 = percentile_sorted(&sorted, 10.0);
    let p25 = percentile_sorted(&sorted, 25.0);
    let p50 = percentile_sorted(&sorted, 50.0);
    let p75 = percentile_sorted(&sorted, 75.0);
    let p90 = percentile_sorted(&sorted, 90.0);
    let p95 = percentile_sorted(&sorted, 95.0);

    let sat_sum: u64 = hsv.iter().map(|&(_, s, _)| s as u64).sum();
    let mean_sat = (sat_sum as f64 / total) / 255.0;

    let mut blue_cnt = 0usize;
    let mut green_cnt = 0usize;
    for &(h, s, _) in &hsv {
        if h >= 90 && h <= 130 && s >= 80 {
            blue_cnt += 1;
        }
        if h >= 48 && h <= 88 && s >= 80 {
            green_cnt += 1;
        }
    }
    let accent = (blue_cnt as f64 + green_cnt as f64) / total;

    let edges = canny_edges(&gray, cw, ch, pol.canny_low, pol.canny_high);
    let edge_ratio = edges.iter().filter(|&&v| v > 0).count() as f64 / total;

    let mid = (cw / 2).max(1).min(cw);
    let mut left_sum = 0u64;
    let mut left_cnt = 0usize;
    let mut right_sum = 0u64;
    let mut right_cnt = 0usize;
    for y in 0..ch {
        for x in 0..cw {
            let v = gray[y * cw + x] as u64;
            if x < mid {
                left_sum += v;
                left_cnt += 1;
            } else {
                right_sum += v;
                right_cnt += 1;
            }
        }
    }
    let left_l = if left_cnt > 0 {
        (left_sum as f64 / left_cnt as f64) / 255.0
    } else {
        0.0
    };
    let right_l = if right_cnt > 0 {
        (right_sum as f64 / right_cnt as f64) / 255.0
    } else {
        0.0
    };

    let (ring_l, ring_s) = if let Some((x1, y1, x2, y2)) = clamp_roi(img, bbox) {
        let pad = pol.ring_pad_px as usize;
        let ox1 = x1.saturating_sub(pad);
        let oy1 = y1.saturating_sub(pad);
        let ox2 = (x2 + pad).min(img.width as usize);
        let oy2 = (y2 + pad).min(img.height as usize);
        let stride = img.width as usize;
        let mut rg = Vec::new();
        let mut rs = Vec::new();
        for y in oy1..oy2 {
            for x in ox1..ox2 {
                if x >= x1 && x < x2 && y >= y1 && y < y2 {
                    continue;
                }
                let p = (y * stride + x) * 3;
                let (r, gr, b) = (img.data[p], img.data[p + 1], img.data[p + 2]);
                rg.push(rgb_to_gray_luma(r, gr, b));
                rs.push(rgb_to_hsv_opencv(r, gr, b).1);
            }
        }
        if rg.is_empty() {
            (p50 / 255.0, 0.0)
        } else {
            rg.sort_unstable();
            rs.sort_unstable();
            (
                percentile_sorted(&rg, 50.0) / 255.0,
                percentile_sorted(&rs, 50.0) / 255.0,
            )
        }
    } else {
        (p50 / 255.0, 0.0)
    };

    LumaStats {
        mean: (mean_raw / 255.0) as f32,
        std: (std_raw / 255.0) as f32,
        p10: (p10 / 255.0) as f32,
        p25: (p25 / 255.0) as f32,
        p50: (p50 / 255.0) as f32,
        p75: (p75 / 255.0) as f32,
        p90: (p90 / 255.0) as f32,
        mean_sat: mean_sat as f32,
        accent: accent as f32,
        edge: edge_ratio as f32,
        left_l: left_l as f32,
        right_l: right_l as f32,
        ring_l: ring_l as f32,
        ring_s: ring_s as f32,
        contrast: ((p95 - p5) / 255.0) as f32,
    }
}

/// Accent fill score matching `hier_infer.py:_button_accent_score` lines 91-116.
pub fn button_accent_score(img: RgbImage<'_>, bbox: BBox, policy: &PixelStatsPolicy) -> f64 {
    let Some((x1, y1, x2, y2)) = clamp_roi(img, bbox) else {
        return 0.0;
    };
    let stride = img.width as usize;
    let mut blue_cnt = 0usize;
    let mut green_cnt = 0usize;
    let mut purple_cnt = 0usize;
    let mut in_sum = 0u64;
    let mut total = 0usize;
    for y in y1..y2 {
        for x in x1..x2 {
            let p = (y * stride + x) * 3;
            let (r, g, b) = (img.data[p], img.data[p + 1], img.data[p + 2]);
            let (h, s, _) = rgb_to_hsv_opencv(r, g, b);
            if h >= policy.btn_blue_h_min && h <= policy.btn_blue_h_max && s >= policy.btn_accent_s_min {
                blue_cnt += 1;
            }
            if h >= policy.green_h_min && h <= policy.green_h_max && s >= policy.btn_accent_s_min {
                green_cnt += 1;
            }
            if h >= policy.btn_purple_h_min && h <= policy.btn_purple_h_max && s >= policy.btn_accent_s_min {
                purple_cnt += 1;
            }
            in_sum += rgb_to_gray_luma(r, g, b) as u64;
            total += 1;
        }
    }
    let denom = total.max(1) as f64;
    let blue_r = blue_cnt as f64 / denom;
    let green_r = green_cnt as f64 / denom;
    let purple_r = purple_cnt as f64 / denom;

    let pad = policy.ring_pad_px.max(1) as usize;
    let ox1 = x1.saturating_sub(pad);
    let oy1 = y1.saturating_sub(pad);
    let ox2 = (x2 + pad).min(img.width as usize);
    let oy2 = (y2 + pad).min(img.height as usize);
    let mut ring_sum = 0u64;
    let mut ring_cnt = 0usize;
    for y in oy1..oy2 {
        for x in ox1..ox2 {
            if x >= x1 && x < x2 && y >= y1 && y < y2 {
                continue;
            }
            let p = (y * stride + x) * 3;
            ring_sum += rgb_to_gray_luma(img.data[p], img.data[p + 1], img.data[p + 2]) as u64;
            ring_cnt += 1;
        }
    }
    let mut dark_on_light = 0.0;
    if ring_cnt > 0 {
        let in_mean = in_sum as f64 / denom;
        let out_mean = ring_sum as f64 / ring_cnt as f64;
        if in_mean <= policy.btn_dark_in_mean_max && out_mean >= policy.btn_light_out_mean_min {
            dark_on_light = policy.btn_dark_on_light_bonus;
        }
    }
    (blue_r + green_r + purple_r + dark_on_light).min(1.5)
}

/// Visual pill/box detector matching `hier_infer.py:_has_visual_button_box` lines 118-140.
pub fn has_visual_button_box(img: RgbImage<'_>, bbox: BBox, policy: &PixelStatsPolicy) -> bool {
    let Some((x1, y1, x2, y2)) = clamp_roi(img, bbox) else {
        return false;
    };
    if button_accent_score(img, bbox, policy) >= policy.btn_accent_box_min {
        return true;
    }
    let pad = policy.ring_pad_px.max(1) as usize;
    let ox1 = x1.saturating_sub(pad);
    let oy1 = y1.saturating_sub(pad);
    let ox2 = (x2 + pad).min(img.width as usize);
    let oy2 = (y2 + pad).min(img.height as usize);
    let stride = img.width as usize;

    let mut g_in = Vec::with_capacity((x2 - x1) * (y2 - y1));
    let mut g_ring = Vec::new();
    for y in oy1..oy2 {
        for x in ox1..ox2 {
            let p = (y * stride + x) * 3;
            let gv = rgb_to_gray_luma(img.data[p], img.data[p + 1], img.data[p + 2]);
            if x >= x1 && x < x2 && y >= y1 && y < y2 {
                g_in.push(gv);
            } else {
                g_ring.push(gv);
            }
        }
    }
    if g_ring.is_empty() || g_in.is_empty() {
        return false;
    }
    g_in.sort_unstable();
    g_ring.sort_unstable();
    let in_bg = percentile_sorted(&g_in, 75.0);
    let out_bg = percentile_sorted(&g_ring, 50.0);
    (in_bg - out_bg).abs() >= policy.btn_ring_bg_diff_min
}

/// Right-cap dropdown chevron score matching `item2_pipeline.py:_has_right_chevron` lines 116-133.
pub fn right_chevron_score(img: RgbImage<'_>, bbox: BBox, policy: &PixelStatsPolicy) -> f64 {
    if !img.is_valid() {
        return 0.0;
    }
    let (x, y, w, h) = (bbox.x, bbox.y, bbox.w, bbox.h);
    if w < policy.chev_min_w || h < policy.chev_min_h || h > policy.chev_max_h {
        return 0.0;
    }
    let iw = img.width as i32;
    let ih = img.height as i32;
    let cap_w = h.max(16).min(24);
    let rx1 = (x + w - cap_w).max(0);
    let rx2 = (x + w - 1).min(iw);
    let ry1 = (y + 2).max(0);
    let ry2 = (y + h - 2).min(ih);
    if rx2 <= rx1 || ry2 <= ry1 {
        return 0.0;
    }
    let stride = img.width as usize;
    let mut vals = Vec::with_capacity(((rx2 - rx1) * (ry2 - ry1)) as usize);
    let mut dark_cnt = 0usize;
    let mut mid_cnt = 0usize;
    for py in ry1..ry2 {
        for px in rx1..rx2 {
            let p = (py as usize * stride + px as usize) * 3;
            let gv = rgb_to_gray_luma(img.data[p], img.data[p + 1], img.data[p + 2]);
            vals.push(gv);
            if gv <= policy.chev_dark_max {
                dark_cnt += 1;
            }
            if gv >= policy.chev_mid_min && gv <= policy.chev_mid_max {
                mid_cnt += 1;
            }
        }
    }
    if vals.is_empty() {
        return 0.0;
    }
    vals.sort_unstable();
    let total = vals.len() as f64;
    let dark_r = dark_cnt as f64 / total;
    let mid_r = mid_cnt as f64 / total;
    let bg_p80 = percentile_sorted(&vals, 80.0);
    if bg_p80 >= policy.chev_bg_p80_min
        && dark_r >= policy.chev_dark_ratio_min
        && dark_r <= policy.chev_dark_ratio_max
        && mid_r >= policy.chev_mid_ratio_min
    {
        (dark_r * 5.0).min(1.0)
    } else {
        0.0
    }
}

/// Boolean right-chevron indicator matching `item2_pipeline.py:_has_right_chevron`.
#[inline]
pub fn has_right_chevron(img: RgbImage<'_>, bbox: BBox, policy: &PixelStatsPolicy) -> bool {
    right_chevron_score(img, bbox, policy) > 0.0
}

/// Toggle-switch thumb score (`1.0` = ON, `0.9` = OFF, `0.0` = none) matching `item2_pipeline.py:_has_toggle_thumb`.
pub fn toggle_thumb_score(img: RgbImage<'_>, bbox: BBox, policy: &PixelStatsPolicy) -> f64 {
    let (w, h) = (bbox.w, bbox.h);
    if w < policy.toggle_min_w
        || w > policy.toggle_max_w
        || h < policy.toggle_min_h
        || h > policy.toggle_max_h
    {
        return 0.0;
    }
    let asp = w as f64 / h.max(1) as f64;
    if asp < policy.toggle_aspect_min || asp > policy.toggle_aspect_max {
        return 0.0;
    }
    let Some((x1, y1, x2, y2)) = clamp_roi(img, bbox) else {
        return 0.0;
    };
    let cw = x2 - x1;
    let ch = y2 - y1;
    if cw < 2 || ch == 0 {
        return 0.0;
    }
    let mid = cw / 2;
    let stride = img.width as usize;
    let mut left_w = 0usize;
    let mut right_w = 0usize;
    let mut left_sat = 0usize;
    let mut right_gray = 0usize;
    for y in y1..y2 {
        for x in x1..x2 {
            let lx = x - x1;
            let p = (y * stride + x) * 3;
            let (r, g, b) = (img.data[p], img.data[p + 1], img.data[p + 2]);
            let gv = rgb_to_gray_luma(r, g, b);
            let s = rgb_to_hsv_opencv(r, g, b).1;
            if lx < mid {
                if gv >= policy.toggle_thumb_white_min {
                    left_w += 1;
                }
                if s >= policy.toggle_on_sat_min {
                    left_sat += 1;
                }
            } else {
                if gv >= policy.toggle_thumb_white_min {
                    right_w += 1;
                }
                if gv >= policy.toggle_off_gray_min && gv <= policy.toggle_off_gray_max {
                    right_gray += 1;
                }
            }
        }
    }
    let left_n = (mid * ch).max(1) as f64;
    let right_n = ((cw - mid) * ch).max(1) as f64;
    if (right_w as f64 / right_n) >= policy.toggle_thumb_ratio_min
        && (left_sat as f64 / left_n) >= policy.toggle_on_sat_ratio_min
    {
        return 1.0;
    }
    if (left_w as f64 / left_n) >= policy.toggle_thumb_ratio_min
        && (right_gray as f64 / right_n) >= policy.toggle_off_gray_ratio_min
    {
        return 0.9;
    }
    0.0
}

/// Boolean toggle-thumb indicator matching `item2_pipeline.py:_has_toggle_thumb`.
#[inline]
pub fn has_toggle_thumb(img: RgbImage<'_>, bbox: BBox, policy: &PixelStatsPolicy) -> bool {
    toggle_thumb_score(img, bbox, policy) > 0.0
}

/// Find connected dot components in a binary mask within `[y_min, y_max]`, matching `gui_layout.py:_find_dots`.
fn find_dots(
    mask: &[u8],
    width: usize,
    height: usize,
    y_min: usize,
    y_max: usize,
    d_min: i32,
    d_max: i32,
    aspect_min: f64,
    aspect_max: f64,
) -> Vec<(i32, i32, i32, i32)> {
    let mut visited = vec![false; width * height];
    let mut out = Vec::new();
    let mut queue = VecDeque::new();
    let y_lo = y_min.min(height);
    let y_hi = y_max.min(height);

    for sy in y_lo..y_hi {
        for sx in 0..width {
            let sidx = sy * width + sx;
            if mask[sidx] == 0 || visited[sidx] {
                continue;
            }
            visited[sidx] = true;
            queue.push_back((sx, sy));
            let mut min_x = sx;
            let mut max_x = sx;
            let mut min_y = sy;
            let mut max_y = sy;
            let mut area = 0usize;

            while let Some((x, y)) = queue.pop_front() {
                area += 1;
                if x < min_x {
                    min_x = x;
                }
                if x > max_x {
                    max_x = x;
                }
                if y < min_y {
                    min_y = y;
                }
                if y > max_y {
                    max_y = y;
                }
                for ny in y.saturating_sub(1)..=(y + 1).min(height - 1) {
                    for nx in x.saturating_sub(1)..=(x + 1).min(width - 1) {
                        let nidx = ny * width + nx;
                        if mask[nidx] != 0 && !visited[nidx] {
                            visited[nidx] = true;
                            queue.push_back((nx, ny));
                        }
                    }
                }
            }

            let bw = (max_x - min_x + 1) as i32;
            let bh = (max_y - min_y + 1) as i32;
            let cy = min_y as i32 + bh / 2;
            if cy < y_min as i32 || cy > y_max as i32 {
                continue;
            }
            if bw >= d_min && bw <= d_max && bh >= d_min && bh <= d_max {
                let asp = bw as f64 / bh.max(1) as f64;
                if asp >= aspect_min && asp <= aspect_max && area >= 24 {
                    out.push((min_x as i32 + bw / 2, cy, bw, bh));
                }
            }
        }
    }
    out.sort();
    out
}

fn patch_median(gray: &[u8], width: usize, height: usize, x1: i32, y1: i32, x2: i32, y2: i32) -> f64 {
    let lx1 = x1.max(0).min(width as i32) as usize;
    let ly1 = y1.max(0).min(height as i32) as usize;
    let lx2 = x2.max(0).min(width as i32) as usize;
    let ly2 = y2.max(0).min(height as i32) as usize;
    if lx2 <= lx1 || ly2 <= ly1 {
        return 0.0;
    }
    let mut vals = Vec::with_capacity((lx2 - lx1) * (ly2 - ly1));
    for y in ly1..ly2 {
        vals.extend_from_slice(&gray[y * width + lx1..y * width + lx2]);
    }
    vals.sort_unstable();
    percentile_sorted(&vals, 50.0)
}

/// Pure-Rust radial circle detector for inactive grayscale traffic lights (`gui_layout.py:123-187`).
fn detect_inactive_circle_centers(
    gray: &[u8],
    sat: &[u8],
    width: usize,
    height: usize,
    policy: &LayoutPolicy,
) -> Vec<(i32, i32)> {
    let y_min = policy.menu_bar_height as usize;
    let y_max = (policy.inactive_max_anchor_y as usize).min(height);
    if y_max <= y_min + 6 || width < 24 {
        return Vec::new();
    }
    let r_min = policy.inactive_min_radius.max(3) as i32;
    let r_max = policy.inactive_max_radius.max(r_min as u32) as i32;
    let roi_h = y_max - y_min;

    // 3x3 Gaussian blur on ROI
    let mut blur = vec![0.0f32; roi_h * width];
    for ry in 0..roi_h {
        let sy = y_min + ry;
        let ym = sy.saturating_sub(1);
        let yp = (sy + 1).min(height - 1);
        for x in 0..width {
            let xm = x.saturating_sub(1);
            let xp = (x + 1).min(width - 1);
            let acc = gray[ym * width + xm] as f32
                + 2.0 * gray[ym * width + x] as f32
                + gray[ym * width + xp] as f32
                + 2.0 * gray[sy * width + xm] as f32
                + 4.0 * gray[sy * width + x] as f32
                + 2.0 * gray[sy * width + xp] as f32
                + gray[yp * width + xm] as f32
                + 2.0 * gray[yp * width + x] as f32
                + gray[yp * width + xp] as f32;
            blur[ry * width + x] = acc / 16.0;
        }
    }

    // Radial gradient Hough accumulator gated on Canny edges (`param1=40`, `param2=14` matching `gui_layout.py:129-138`)
    let blur_u8: Vec<u8> = blur.iter().map(|&v| v.round().clamp(0.0, 255.0) as u8).collect();
    let edges = canny_edges(&blur_u8, width, roi_h, 20, 40);
    let mut acc = vec![0u16; roi_h * width];
    for ry in 1..roi_h - 1 {
        for x in 1..width - 1 {
            if edges[ry * width + x] == 0 {
                continue;
            }
            let gx = blur[ry * width + x + 1] - blur[ry * width + x - 1];
            let gy = blur[(ry + 1) * width + x] - blur[(ry - 1) * width + x];
            let mag = (gx * gx + gy * gy).sqrt();
            if mag < 1.0 {
                continue;
            }
            let nx = gx / mag;
            let ny = gy / mag;
            for r in r_min..=r_max {
                // Dark circle on bright titlebar: gradient points outward (away from center), so vote along -normal.
                let cx = (x as f32 - nx * r as f32).round() as i32;
                let cy = (ry as f32 - ny * r as f32).round() as i32;
                if cx >= 10 && cx < width as i32 - 10 && cy >= 6 && cy < roi_h as i32 - 4 {
                    let cidx = cy as usize * width + cx as usize;
                    acc[cidx] = acc[cidx].saturating_add(1);
                }
            }
        }
    }

    // Extract peaks with min distance 14px, then filter by low sat, gray range, and ring contrast
    let mut peaks: Vec<(u16, usize, usize)> = Vec::new();
    for ry in 6..roi_h.saturating_sub(4) {
        for x in 10..width.saturating_sub(10) {
            let v = acc[ry * width + x];
            if v >= 14 {
                peaks.push((v, x, ry));
            }
        }
    }
    peaks.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)).then_with(|| a.2.cmp(&b.2)));

    let mut chosen: Vec<(i32, i32)> = Vec::new();
    let max_sat = policy.inactive_max_sat as f64;
    let g_min = policy.inactive_gray_min as f64;
    let g_max = policy.inactive_gray_max as f64;
    let min_c = policy.inactive_min_ring_contrast;

    for (_v, px, pry) in peaks {
        let icx = px as i32;
        let icy = (y_min + pry) as i32;
        if chosen
            .iter()
            .any(|&(ox, oy)| ((icx - ox) as f64).hypot((icy - oy) as f64) < 14.0)
        {
            continue;
        }
        let g_in = patch_median(gray, width, height, icx - 3, icy - 3, icx + 4, icy + 4);
        let s_in = patch_median(sat, width, height, icx - 3, icy - 3, icx + 4, icy + 4);
        if s_in <= max_sat && g_in >= g_min && g_in <= g_max {
            let rad = (r_max + 3).max(9);
            let mut ring_pts = [
                gray[(icy - rad).clamp(0, height as i32 - 1) as usize * width + icx as usize] as f64,
                gray[(icy + rad).clamp(0, height as i32 - 1) as usize * width + icx as usize] as f64,
                gray[icy as usize * width + (icx - rad).clamp(0, width as i32 - 1) as usize] as f64,
                gray[icy as usize * width + (icx + rad).clamp(0, width as i32 - 1) as usize] as f64,
            ];
            ring_pts.sort_by(|a, b| a.total_cmp(b));
            let ring_med = 0.5 * (ring_pts[1] + ring_pts[2]);
            if ring_med - g_in >= min_c {
                chosen.push((icx, icy));
            }
        }
    }
    chosen.sort();
    chosen
}

/// Detect active (and partial-dimmed) and inactive macOS window traffic-light triplets.
/// Reuses `crate::gui_tables::LayoutPolicy` directly (zero duplicated constants).
/// Mirrors `gui_layout.py:_detect_active_triplets` and `_detect_inactive_triplets`.
pub fn detect_traffic_lights(
    img: RgbImage<'_>,
    policy: &LayoutPolicy,
) -> Vec<TrafficLightTriplet> {
    if !img.is_valid() || img.width < 48 || img.height < 48 {
        return Vec::new();
    }
    let w = img.width as usize;
    let h = img.height as usize;
    let scan_h = (policy
        .active_max_anchor_y
        .max(policy.inactive_max_anchor_y) as usize
        + policy.active_dot_size_max as usize
        + 16)
        .min(h);
    let n = w * scan_h;

    let mut gray = Vec::with_capacity(n);
    let mut sat = Vec::with_capacity(n);
    let mut m_red = vec![0u8; n];
    let mut m_yel = vec![0u8; n];
    let mut m_grn = vec![0u8; n];

    let r1 = policy.active_red_hue_ranges[0];
    let r2 = policy.active_red_hue_ranges[1];
    let yr = policy.active_yellow_hue_range;
    let gr = policy.active_green_hue_range;

    for i in 0..n {
        let p = i * 3;
        let (r, g, b) = (img.data[p], img.data[p + 1], img.data[p + 2]);
        let gl = rgb_to_gray_luma(r, g, b);
        let (hv, sv, vv) = rgb_to_hsv_opencv(r, g, b);
        gray.push(gl);
        sat.push(sv);

        if ((hv >= r1[0] && hv <= r1[1]) || (hv >= r2[0] && hv <= r2[1]))
            && sv >= policy.active_red_min_sat
            && vv >= policy.active_red_min_val
        {
            m_red[i] = 255;
        }
        if hv >= yr[0]
            && hv <= yr[1]
            && sv >= policy.active_yellow_min_sat
            && vv >= policy.active_yellow_min_val
        {
            m_yel[i] = 255;
        }
        if hv >= gr[0]
            && hv <= gr[1]
            && sv >= policy.active_green_min_sat
            && vv >= policy.active_green_min_val
        {
            m_grn[i] = 255;
        }
    }

    let y_min = (policy.menu_bar_height as usize) + 2;
    let y_max = (policy.active_max_anchor_y as usize).min(scan_h);
    let d_min = policy.active_dot_size_min as i32;
    let d_max = policy.active_dot_size_max as i32;
    let a_min = policy.active_dot_aspect_min;
    let a_max = policy.active_dot_aspect_max;

    let reds = find_dots(&m_red, w, scan_h, y_min, y_max, d_min, d_max, a_min, a_max);
    let yels = find_dots(&m_yel, w, scan_h, y_min, y_max, d_min, d_max, a_min, a_max);
    let grns = find_dots(&m_grn, w, scan_h, y_min, y_max, d_min, d_max, a_min, a_max);

    let smin = policy.active_spacing_min as i32;
    let smax = policy.active_spacing_max as i32;
    let max_dy = policy.active_max_dy as i32;
    let tol = policy.active_spacing_tol as i32;

    let mut found: Vec<TrafficLightTriplet> = Vec::new();
    let mut used_yg: Vec<(i32, i32)> = Vec::new();

    for &(rx, ry, _, _) in &reds {
        for &(yx, yy, _, _) in &yels {
            if (yy - ry).abs() <= max_dy && yx - rx >= smin && yx - rx <= smax {
                for &(gx, gy, _, _) in &grns {
                    if (gy - yy).abs() <= max_dy
                        && gx - yx >= smin
                        && gx - yx <= smax
                        && ((gx - yx) - (yx - rx)).abs() <= tol
                    {
                        found.push(TrafficLightTriplet {
                            anchor: Point::new(rx, ry),
                            dots: [Point::new(rx, ry), Point::new(yx, yy), Point::new(gx, gy)],
                            spacing: ((gx - rx) as f64 / 2.0).round() as i32,
                            active: true,
                            partial_dimmed: false,
                        });
                        used_yg.push((yx, yy));
                    }
                }
            }
        }
    }

    // Partial-dimmed active triplets (yellow + green present, red dot dimmed)
    for &(yx, yy, _, _) in &yels {
        if used_yg.contains(&(yx, yy)) {
            continue;
        }
        for &(gx, gy, _, _) in &grns {
            let dx = gx - yx;
            if (gy - yy).abs() <= max_dy && dx >= smin && dx <= smax {
                let rx_est = yx - dx;
                if rx_est < 6 || rx_est >= w as i32 - 6 {
                    continue;
                }
                let p_med = patch_median(&gray, w, scan_h, rx_est - 3, yy - 3, rx_est + 4, yy + 4);
                let r_med = patch_median(&gray, w, scan_h, rx_est - 11, yy - 11, rx_est + 12, yy + 12);
                if (p_med - r_med).abs() >= 6.0 {
                    found.push(TrafficLightTriplet {
                        anchor: Point::new(rx_est, yy),
                        dots: [
                            Point::new(rx_est, yy),
                            Point::new(yx, yy),
                            Point::new(gx, gy),
                        ],
                        spacing: dx,
                        active: true,
                        partial_dimmed: true,
                    });
                }
            }
        }
    }

    // Inactive grayscale triplets
    let existing_anchors: Vec<Point> = found.iter().map(|t| t.anchor).collect();
    let pts = detect_inactive_circle_centers(&gray, &sat, w, scan_h, policy);
    let ismin = policy.inactive_spacing_min as i32;
    let ismax = policy.inactive_spacing_max as i32;
    let imax_dy = policy.inactive_max_dy as i32;
    let itol = policy.inactive_spacing_tol as i32;

    for i in 0..pts.len() {
        for j in (i + 1)..pts.len() {
            let d1 = pts[j].0 - pts[i].0;
            if (pts[j].1 - pts[i].1).abs() > imax_dy || d1 < ismin || d1 > ismax {
                continue;
            }
            for k in (j + 1)..pts.len() {
                let d2 = pts[k].0 - pts[j].0;
                if (pts[k].1 - pts[i].1).abs() > imax_dy || d2 < ismin || d2 > ismax {
                    continue;
                }
                if (d2 - d1).abs() <= itol {
                    let (ax, ay) = pts[i];
                    if existing_anchors
                        .iter()
                        .any(|ea| (ax - ea.x).abs() <= 20 && (ay - ea.y).abs() <= 12)
                    {
                        continue;
                    }
                    if found
                        .iter()
                        .filter(|t| !t.active)
                        .any(|t| (ax - t.anchor.x).abs() <= 20 && (ay - t.anchor.y).abs() <= 12)
                    {
                        continue;
                    }
                    found.push(TrafficLightTriplet {
                        anchor: Point::new(ax, ay),
                        dots: [
                            Point::new(pts[i].0, pts[i].1),
                            Point::new(pts[j].0, pts[j].1),
                            Point::new(pts[k].0, pts[k].1),
                        ],
                        spacing: ((pts[k].0 - pts[i].0) as f64 / 2.0).round() as i32,
                        active: false,
                        partial_dimmed: false,
                    });
                }
            }
        }
    }

    found
}

/// Decode a PNG byte buffer into an 8-bit packed RGB image using the `png` crate.
pub fn decode_png_rgb(bytes: &[u8]) -> Result<OwnedRgbImage, String> {
    let mut decoder = png::Decoder::new(std::io::Cursor::new(bytes));
    decoder.set_transformations(png::Transformations::EXPAND | png::Transformations::STRIP_16);
    let mut reader = decoder
        .read_info()
        .map_err(|e| format!("png read_info failed: {e}"))?;
    let buf_len = reader
        .output_buffer_size()
        .ok_or_else(|| "png output_buffer_size overflow".to_string())?;
    let mut buf = vec![0u8; buf_len];
    let info = reader
        .next_frame(&mut buf)
        .map_err(|e| format!("png next_frame failed: {e}"))?;
    let raw = &buf[..info.buffer_size()];
    let w = info.width;
    let h = info.height;
    let pixels = (w as usize)
        .checked_mul(h as usize)
        .ok_or_else(|| "png dimensions overflow".to_string())?;

    let rgb = match info.color_type {
        png::ColorType::Rgb => raw.to_vec(),
        png::ColorType::Rgba => {
            let mut out = Vec::with_capacity(pixels * 3);
            for chunk in raw.chunks_exact(4) {
                out.extend_from_slice(&chunk[..3]);
            }
            out
        }
        png::ColorType::Grayscale => {
            let mut out = Vec::with_capacity(pixels * 3);
            for &g in raw {
                out.push(g);
                out.push(g);
                out.push(g);
            }
            out
        }
        png::ColorType::GrayscaleAlpha => {
            let mut out = Vec::with_capacity(pixels * 3);
            for chunk in raw.chunks_exact(2) {
                let g = chunk[0];
                out.push(g);
                out.push(g);
                out.push(g);
            }
            out
        }
        other => {
            return Err(format!("unsupported decoded png color type: {other:?}"));
        }
    };

    if rgb.len() != pixels * 3 {
        return Err(format!(
            "decoded png rgb length mismatch: got {}, expected {}",
            rgb.len(),
            pixels * 3
        ));
    }

    Ok(OwnedRgbImage {
        data: rgb,
        width: w,
        height: h,
    })
}

/// Crop `bbox` (expanded by `pad`), center-pad onto a square `bg` RGB canvas (`side >= 16`),
/// encode to PNG bytes, and return `(sha256_hex, png_bytes)`.
/// Matches `gui_pipeline.py:_square_pad_png_bytes` when `pad = 0, bg = 240`.
pub fn square_pad_png_bytes(
    img: RgbImage<'_>,
    bbox: BBox,
    pad: i32,
    bg: u8,
) -> Result<(String, Vec<u8>), String> {
    let padded_box = BBox::new(
        bbox.x.saturating_sub(pad),
        bbox.y.saturating_sub(pad),
        bbox.w.saturating_add(pad.saturating_mul(2)),
        bbox.h.saturating_add(pad.saturating_mul(2)),
    );
    let (cw, ch, crop_rgb) = if let Some((x1, y1, x2, y2)) = clamp_roi(img, padded_box) {
        let cw = x2 - x1;
        let ch = y2 - y1;
        let stride = img.width as usize;
        let mut buf = Vec::with_capacity(cw * ch * 3);
        for y in y1..y2 {
            let start = (y * stride + x1) * 3;
            buf.extend_from_slice(&img.data[start..start + cw * 3]);
        }
        (cw, ch, buf)
    } else {
        (24usize, 24usize, vec![bg; 24 * 24 * 3])
    };

    let side = cw.max(ch).max(16);
    let mut canvas = vec![bg; side * side * 3];
    let ox = (side - cw) / 2;
    let oy = (side - ch) / 2;
    for y in 0..ch {
        let dst = ((oy + y) * side + ox) * 3;
        let src = y * cw * 3;
        canvas[dst..dst + cw * 3].copy_from_slice(&crop_rgb[src..src + cw * 3]);
    }

    let mut out = Vec::new();
    {
        let mut encoder = png::Encoder::new(&mut out, side as u32, side as u32);
        encoder.set_color(png::ColorType::Rgb);
        encoder.set_depth(png::BitDepth::Eight);
        let mut writer = encoder
            .write_header()
            .map_err(|e| format!("png write_header failed: {e}"))?;
        writer
            .write_image_data(&canvas)
            .map_err(|e| format!("png write_image_data failed: {e}"))?;
    }
    let digest = sha256_hex(&out);
    Ok((digest, out))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::gui_tables::LAYOUT_POLICY;

    fn solid_rgb(w: u32, h: u32, r: u8, g: u8, b: u8) -> OwnedRgbImage {
        let mut data = Vec::with_capacity((w * h * 3) as usize);
        for _ in 0..(w * h) {
            data.push(r);
            data.push(g);
            data.push(b);
        }
        OwnedRgbImage {
            data,
            width: w,
            height: h,
        }
    }

    fn fill_rect(img: &mut OwnedRgbImage, b: BBox, rgb: [u8; 3]) {
        let stride = img.width as usize;
        for y in b.y.max(0)..b.y2().min(img.height as i32) {
            for x in b.x.max(0)..b.x2().min(img.width as i32) {
                let p = (y as usize * stride + x as usize) * 3;
                img.data[p..p + 3].copy_from_slice(&rgb);
            }
        }
    }

    fn fill_circle(img: &mut OwnedRgbImage, cx: i32, cy: i32, r: i32, rgb: [u8; 3]) {
        let stride = img.width as usize;
        for y in (cy - r).max(0)..=(cy + r).min(img.height as i32 - 1) {
            for x in (cx - r).max(0)..=(cx + r).min(img.width as i32 - 1) {
                if (x - cx) * (x - cx) + (y - cy) * (y - cy) <= r * r {
                    let p = (y as usize * stride + x as usize) * 3;
                    img.data[p..p + 3].copy_from_slice(&rgb);
                }
            }
        }
    }

    #[test]
    fn port_sizes_within_l0_budget() {
        assert!(std::mem::size_of::<RgbImage<'static>>() <= 64);
        assert!(std::mem::size_of::<OwnedRgbImage>() <= 64);
        assert!(std::mem::size_of::<LumaStats>() <= 64);
        assert!(std::mem::size_of::<TrafficLightTriplet>() <= 64);
    }

    #[test]
    fn gray_and_hsv_primaries_match_opencv() {
        assert_eq!(rgb_to_gray_luma(0, 0, 0), 0);
        assert_eq!(rgb_to_gray_luma(255, 255, 255), 255);
        assert_eq!(rgb_to_gray_luma(255, 0, 0), 76);
        assert_eq!(rgb_to_gray_luma(0, 255, 0), 150);
        assert_eq!(rgb_to_gray_luma(0, 0, 255), 29);

        assert_eq!(rgb_to_hsv_opencv(255, 0, 0), (0, 255, 255));
        assert_eq!(rgb_to_hsv_opencv(0, 255, 0), (60, 255, 255));
        assert_eq!(rgb_to_hsv_opencv(0, 0, 255), (120, 255, 255));
        assert_eq!(rgb_to_hsv_opencv(0, 0, 0), (0, 0, 0));
        assert_eq!(rgb_to_hsv_opencv(240, 240, 240), (0, 0, 240));
    }

    #[test]
    fn button_accent_and_visual_box() {
        let mut img = solid_rgb(120, 80, 250, 250, 250);
        let btn = BBox::new(20, 20, 80, 32);
        let pol = PixelStatsPolicy::default();
        // Bare text bg matches surrounding white -> false
        assert!(!has_visual_button_box(img.as_view(), btn, &pol));
        // Solid blue CTA button -> high accent score
        fill_rect(&mut img, btn, [0, 122, 255]);
        assert!(button_accent_score(img.as_view(), btn, &pol) > 0.9);
        assert!(has_visual_button_box(img.as_view(), btn, &pol));
        // Dark pill on light bg -> 0.85 bonus
        fill_rect(&mut img, btn, [20, 20, 20]);
        assert!((button_accent_score(img.as_view(), btn, &pol) - 0.85).abs() < 1e-12);
        assert!(has_visual_button_box(img.as_view(), btn, &pol));
        // Soft gray secondary pill -> diff >= 8.0
        fill_rect(&mut img, btn, [225, 225, 225]);
        assert!(has_visual_button_box(img.as_view(), btn, &pol));
    }

    #[test]
    fn chevron_and_toggle_thumb() {
        let pol = PixelStatsPolicy::default();
        // ON toggle: blue left, white right
        let mut img = solid_rgb(100, 60, 240, 240, 240);
        let tb = BBox::new(20, 20, 44, 22);
        fill_rect(&mut img, BBox::new(20, 20, 22, 22), [0, 122, 255]);
        fill_rect(&mut img, BBox::new(42, 20, 22, 22), [255, 255, 255]);
        assert_eq!(toggle_thumb_score(img.as_view(), tb, &pol), 1.0);
        assert!(has_toggle_thumb(img.as_view(), tb, &pol));

        // OFF toggle: white left, gray right
        fill_rect(&mut img, BBox::new(20, 20, 22, 22), [255, 255, 255]);
        fill_rect(&mut img, BBox::new(42, 20, 22, 22), [215, 215, 215]);
        assert_eq!(toggle_thumb_score(img.as_view(), tb, &pol), 0.9);

        // Right chevron in dropdown cap
        let mut dimg = solid_rgb(160, 60, 248, 248, 248);
        let db = BBox::new(10, 16, 120, 26);
        fill_rect(&mut dimg, BBox::new(112, 22, 6, 6), [90, 90, 90]);
        fill_rect(&mut dimg, BBox::new(112, 28, 12, 4), [190, 190, 190]);
        fill_rect(&mut dimg, BBox::new(118, 22, 4, 8), [180, 180, 180]);
        assert!(has_right_chevron(dimg.as_view(), db, &pol));
    }

    #[test]
    fn crop_stats8_and_luma_stats_on_blue_rect() {
        let mut img = solid_rgb(120, 80, 245, 245, 245);
        let b = BBox::new(20, 20, 60, 30);
        fill_rect(&mut img, b, [0, 122, 255]);
        let stats8 = crop_visual_stats8(img.as_view(), b, &PixelStatsPolicy::default());
        assert!((stats8[0] - 1.0).abs() < 1e-12); // blue_r = 1.0
        assert_eq!(stats8[1], 0.0);
        assert_eq!(stats8[2], 0.0);

        let ls = luma_stats(img.as_view(), b);
        assert!((ls.accent - 1.0).abs() < 1e-6);
        assert!((ls.ring_l - 245.0 / 255.0).abs() < 1e-2);
        assert!(ls.ring_contrast() > 0.4);
    }

    #[test]
    fn detect_active_and_inactive_traffic_lights() {
        let mut img = solid_rgb(320, 200, 236, 236, 236);
        // Active triplet at y=50, spacing=20
        fill_circle(&mut img, 40, 50, 6, [255, 95, 86]);
        fill_circle(&mut img, 60, 50, 6, [255, 189, 46]);
        fill_circle(&mut img, 80, 50, 6, [39, 201, 63]);

        // Inactive triplet at y=110, spacing=20
        fill_circle(&mut img, 140, 110, 6, [205, 205, 205]);
        fill_circle(&mut img, 160, 110, 6, [205, 205, 205]);
        fill_circle(&mut img, 180, 110, 6, [205, 205, 205]);

        let triplets = detect_traffic_lights(img.as_view(), &LAYOUT_POLICY);
        let active_t = triplets.iter().find(|t| t.active && !t.partial_dimmed);
        assert!(active_t.is_some(), "expected active triplet in {triplets:?}");
        let at = active_t.unwrap();
        assert_eq!(at.spacing, 20);
        assert!((at.anchor.x - 40).abs() <= 1 && (at.anchor.y - 50).abs() <= 1);

        let inactive_t = triplets.iter().find(|t| !t.active);
        assert!(
            inactive_t.is_some(),
            "expected inactive triplet in {triplets:?}"
        );
        let it = inactive_t.unwrap();
        assert!((it.spacing - 20).abs() <= 1);
        assert!((it.anchor.x - 140).abs() <= 2 && (it.anchor.y - 110).abs() <= 2);
    }

    #[test]
    fn png_roundtrip_and_square_pad_sha256() {
        let mut img = solid_rgb(64, 48, 220, 100, 50);
        fill_rect(&mut img, BBox::new(10, 10, 30, 12), [20, 120, 250]);
        let (sha1, png1) = square_pad_png_bytes(img.as_view(), BBox::new(10, 10, 30, 12), 0, 240).unwrap();
        assert_eq!(sha1.len(), 64);
        let decoded = decode_png_rgb(&png1).unwrap();
        assert_eq!(decoded.width, 30);
        assert_eq!(decoded.height, 30);
        // Top padding row is bg=240
        assert_eq!(decoded.as_view().pixel(0, 0), [240, 240, 240]);
        // Center pixel is [20, 120, 250]
        assert_eq!(decoded.as_view().pixel(15, 15), [20, 120, 250]);
        // Deterministic digest
        let (sha2, png2) = square_pad_png_bytes(img.as_view(), BBox::new(10, 10, 30, 12), 0, 240).unwrap();
        assert_eq!(sha1, sha2);
        assert_eq!(png1, png2);
    }

    #[test]
    fn real_fixture_parity_against_python_reference() {
        let root = std::env::var("NN_CU_SAMPLES_ROOT")
            .unwrap_or_else(|_| "/Volumes/extension/code/NNAnything/training/samples/computer-use".to_string());
        let dir = std::path::Path::new(&root).join("raw/track3_layout_frames");
        if !dir.is_dir() {
            return;
        }
        let pol = PixelStatsPolicy::default();

        // Golden outputs from PYTHONDONTWRITEBYTECODE=1 python3 running gui_pipeline/hier_infer/item2_pipeline/gui_layout
        struct Case<'a> {
            file: &'static str,
            active_anchor: Option<(i32, i32, i32)>,
            inactive_anchors: &'a [(i32, i32)],
            boxes: &'a [(BBox, [f64; 8], f64, bool, [f64; 6])], // (bbox, vis8, accent, vbox, [p10,p50,p90,mean_g,mean_sat,ring_l])
        }
        let cases = [
            Case {
                file: "multi_finder_syssettings.png",
                active_anchor: Some((304, 92, 23)),
                inactive_anchors: &[(84, 94), (206, 120)],
                boxes: &[
                    (
                        BBox::new(40, 40, 120, 32),
                        [0.9908854166666666, 0.0, 0.0, 0.0, 0.0, 1.0, 1.0, 0.6788868464052287],
                        1.0,
                        true,
                        [0.4666666666666667, 0.4666666666666667, 0.5058823529411764, 0.48180351307189545, 0.6788868464052287, 0.4666666666666667],
                    ),
                    (
                        BBox::new(320, 200, 220, 64),
                        [0.0022727272727272726, 0.0, 0.0, 0.08309659090909091, 0.8396306818181818, 0.75, 0.0, 1.0],
                        0.002485795455,
                        false,
                        [0.9490196078431372, 0.9725490196078431, 0.9764705882352941, 0.9377398061497326, 0.041294284759358285, 0.9725490196078431],
                    ),
                    (
                        BBox::new(640, 400, 180, 40),
                        [0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0],
                        0.0,
                        false,
                        [1.0, 1.0, 1.0, 1.0, 0.0, 1.0],
                    ),
                    (
                        BBox::new(1080, 680, 120, 48),
                        [0.007638888888888889, 0.058680555555555555, 0.0, 0.0, 0.0, 1.0, 0.0, 0.19532271241830065],
                        0.087673611111,
                        true,
                        [0.10196078431372549, 0.17647058823529413, 0.24313725490196078, 0.17443763616557734, 0.19532271241830065, 0.17647058823529413],
                    ),
                ],
            },
            Case {
                file: "modal_alert_over_finder.png",
                active_anchor: None,
                inactive_anchors: &[(46, 56), (206, 120)],
                boxes: &[
                    (
                        BBox::new(40, 40, 120, 32),
                        [0.0, 0.0, 0.0, 0.8752604166666667, 0.0, 1.0, 0.0, 0.017734885620915034],
                        0.0,
                        true,
                        [0.7803921568627451, 0.9176470588235294, 0.9490196078431372, 0.9024407679738562, 0.017734885620915034, 0.9176470588235294],
                    ),
                    (
                        BBox::new(320, 200, 220, 64),
                        [0.0003551136363636364, 0.00809659090909091, 0.0013494318181818182, 0.3458806818181818, 0.5270596590909091, 1.0, 1.0, 0.019271947415329768],
                        0.019673295455,
                        false,
                        [0.615686274509804, 0.9686274509803922, 1.0, 0.9149788324420678, 0.019271947415329768, 0.9686274509803922],
                    ),
                    (
                        BBox::new(640, 400, 180, 40),
                        [0.0, 0.0, 0.0, 0.40166666666666667, 0.5245833333333333, 1.0, 0.0, 0.0013818082788671024],
                        0.0,
                        true,
                        [0.8627450980392157, 0.9686274509803922, 1.0, 0.9498540305010893, 0.0013818082788671024, 0.9607843137254902],
                    ),
                    (
                        BBox::new(1080, 680, 120, 48),
                        [0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0],
                        0.0,
                        false,
                        [0.9137254901960784, 0.9176470588235294, 0.9176470588235294, 0.9115829248366013, 0.015759803921568626, 0.9176470588235294],
                    ),
                ],
            },
            Case {
                file: "multi_safari_iterm.png",
                active_anchor: Some((366, 192, 23)),
                inactive_anchors: &[(46, 56)],
                boxes: &[
                    (
                        BBox::new(40, 40, 120, 32),
                        [0.0, 0.0, 0.0, 0.8752604166666667, 0.0, 1.0, 0.0, 0.017734885620915034],
                        0.0,
                        true,
                        [0.7803921568627451, 0.9176470588235294, 0.9490196078431372, 0.9024407679738562, 0.017734885620915034, 0.9176470588235294],
                    ),
                    (
                        BBox::new(320, 200, 220, 64),
                        [0.0, 0.0, 0.0, 0.09751420454545455, 0.8058238636363636, 0.75, 0.0, 0.001064226827094474],
                        0.0,
                        false,
                        [0.792156862745098, 0.9803921568627451, 1.0, 0.9227885472370766, 0.001064226827094474, 0.9803921568627451],
                    ),
                    (
                        BBox::new(640, 400, 180, 40),
                        [0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0],
                        0.0,
                        false,
                        [0.9803921568627451, 0.9803921568627451, 0.9803921568627451, 0.9803921568627451, 0.0, 0.9803921568627451],
                    ),
                    (
                        BBox::new(1080, 680, 120, 48),
                        [0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0],
                        0.0,
                        false,
                        [0.9137254901960784, 0.9176470588235294, 0.9176470588235294, 0.9115829248366013, 0.015759803921568626, 0.9176470588235294],
                    ),
                ],
            },
        ];

        let mut max_luma_err = 0.0f64;
        let mut max_vis_color_err = 0.0f64;
        let mut max_sat_err = 0.0f64;
        let mut max_accent_err = 0.0f64;
        let mut max_ink_err = 0.0f64;

        for c in cases {
            let bytes = std::fs::read(dir.join(c.file)).unwrap();
            let img = decode_png_rgb(&bytes).unwrap();
            let view = img.as_view();
            let tls = detect_traffic_lights(view, &LAYOUT_POLICY);
            eprintln!("fixture={} traffic_lights={:?}", c.file, tls);
            if let Some((ax, ay, sp)) = c.active_anchor {
                assert!(
                    tls.iter().any(|t| t.active
                        && (t.anchor.x - ax).abs() <= 2
                        && (t.anchor.y - ay).abs() <= 2
                        && (t.spacing - sp).abs() <= 1),
                    "{}: missing active anchor ({ax},{ay},{sp}) in {tls:?}",
                    c.file
                );
            }
            for &(ix, iy) in c.inactive_anchors {
                assert!(
                    tls.iter().any(|t| !t.active
                        && (t.anchor.x - ix).abs() <= 3
                        && (t.anchor.y - iy).abs() <= 3),
                    "{}: missing inactive anchor ({ix},{iy}) in {tls:?}",
                    c.file
                );
            }

            for &(bb, exp_vis, exp_acc, exp_vbox, exp_ls) in c.boxes {
                let got_vis = crop_visual_stats8(view, bb, &pol);
                let got_acc = button_accent_score(view, bb, &pol);
                let got_vbox = has_visual_button_box(view, bb, &pol);
                let got_ls = luma_stats(view, bb);

                let got_luma6 = [
                    got_ls.p10 as f64,
                    got_ls.p50 as f64,
                    got_ls.p90 as f64,
                    got_ls.mean as f64,
                    got_ls.mean_sat as f64,
                    got_ls.ring_l as f64,
                ];
                for i in 0..6 {
                    let e = (got_luma6[i] - exp_ls[i]).abs();
                    if i == 4 {
                        max_sat_err = max_sat_err.max(e);
                    } else {
                        max_luma_err = max_luma_err.max(e);
                    }
                }
                for i in 0..5 {
                    max_vis_color_err = max_vis_color_err.max((got_vis[i] - exp_vis[i]).abs());
                }
                max_ink_err = max_ink_err.max((got_vis[5] - exp_vis[5]).abs());
                max_accent_err = max_accent_err.max((got_acc - exp_acc).abs());
                assert_eq!(got_vis[6], exp_vis[6], "{} {bb:?} border_blue_green", c.file);
                assert_eq!(got_vis[7] == 1.0, exp_vis[7] == 1.0, "{} {bb:?} scrollbar_sig", c.file);
                assert_eq!(got_vbox, exp_vbox, "{} {bb:?} vbox", c.file);
            }
        }
        eprintln!(
            "PARITY max_luma_err={max_luma_err:.2e} max_sat_err={max_sat_err:.2e} max_vis_color_err={max_vis_color_err:.2e} max_accent_err={max_accent_err:.2e} max_ink_err={max_ink_err:.2e}"
        );
        assert!(max_luma_err < 1e-6, "luma err {max_luma_err}");
        assert!(max_sat_err < 2e-4, "sat err {max_sat_err}");
        assert!(max_vis_color_err < 2e-3, "vis color err {max_vis_color_err}");
        assert!(max_accent_err < 2e-3, "accent err {max_accent_err}");
        assert!(max_ink_err <= 0.25, "ink err {max_ink_err}");
    }
}
