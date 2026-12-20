//! L0 pure chip module: `l0.geom_nms` (cold `&GeomNmsPolicy`).
//!
//! Pure zero-IO geometry, IoU, window clipping, NMS / box merging,
//! window-normalized 12-dim feature encoding, and non-overlapping click-target resolution.
//!
//! Reference Python sources:
//! - `playground/computer-use/lib/gui_pipeline.py` (`box_iou`, `center_in`, `matches_gt`, `nms_boxes`, `encode_64d:448-464`)
//! - `playground/computer-use/lib/slider_pipeline.py` (`_merge_boxes`)
//! - `playground/computer-use/lib/item2_pipeline.py` (`_dedup_ext`)
//! - `playground/computer-use/lib/nn_gui_service.py` (`1812-1816` composer click offset)

use crate::chip_registry::assert_l0_port_size;

/// Compact integer bounding box `(x, y, width, height)` in pixels (16 bytes).
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Hash)]
pub struct BBox {
    pub x: i32,
    pub y: i32,
    pub w: i32,
    pub h: i32,
}

impl BBox {
    #[inline]
    pub const fn new(x: i32, y: i32, w: i32, h: i32) -> Self {
        Self { x, y, w, h }
    }

    #[inline]
    pub const fn x2(self) -> i32 {
        self.x.saturating_add(self.w)
    }

    #[inline]
    pub const fn y2(self) -> i32 {
        self.y.saturating_add(self.h)
    }

    #[inline]
    pub const fn area(self) -> i64 {
        if self.w <= 0 || self.h <= 0 {
            0
        } else {
            (self.w as i64) * (self.h as i64)
        }
    }

    #[inline]
    pub const fn is_empty(self) -> bool {
        self.w <= 0 || self.h <= 0
    }

    #[inline]
    pub fn center_f64(self) -> (f64, f64) {
        (
            self.x as f64 + self.w as f64 / 2.0,
            self.y as f64 + self.h as f64 / 2.0,
        )
    }
}

/// Compact integer pixel coordinate `(x, y)` (8 bytes).
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Hash)]
pub struct Point {
    pub x: i32,
    pub y: i32,
}

impl Point {
    #[inline]
    pub const fn new(x: i32, y: i32) -> Self {
        Self { x, y }
    }
}

/// Compact candidate descriptor for NMS / box merging (48 bytes <= 64B).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct GeomCand {
    pub bbox: BBox,
    pub priority: i32,
    pub tag: u32,
    pub group: u32,
    pub merge_allowed: bool,
    pub score: f64,
}

impl GeomCand {
    #[inline]
    pub const fn new(bbox: BBox, priority: i32, score: f64, tag: u32, group: u32) -> Self {
        Self {
            bbox,
            priority,
            tag,
            group,
            merge_allowed: true,
            score,
        }
    }
}

/// Window-normalized 12-dimensional geometry descriptor (48 bytes <= 64B).
///
/// Field order matches `gui_pipeline.py:encode_64d` lines 448-464 (`vec[8..20]`):
/// `[rx, ry, rw, rh, rcx, rcy, aspect, area_ratio, d_left, d_right, d_top, d_bot]`.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct RelGeom {
    pub rx: f32,
    pub ry: f32,
    pub rw: f32,
    pub rh: f32,
    pub rcx: f32,
    pub rcy: f32,
    pub aspect: f32,
    pub area_ratio: f32,
    pub d_left: f32,
    pub d_right: f32,
    pub d_top: f32,
    pub d_bot: f32,
}

impl RelGeom {
    #[inline]
    pub const fn dims(self) -> [f32; 12] {
        [
            self.rx,
            self.ry,
            self.rw,
            self.rh,
            self.rcx,
            self.rcy,
            self.aspect,
            self.area_ratio,
            self.d_left,
            self.d_right,
            self.d_top,
            self.d_bot,
        ]
    }

    #[inline]
    pub const fn dims_f64(self) -> [f64; 12] {
        [
            self.rx as f64,
            self.ry as f64,
            self.rw as f64,
            self.rh as f64,
            self.rcx as f64,
            self.rcy as f64,
            self.aspect as f64,
            self.area_ratio as f64,
            self.d_left as f64,
            self.d_right as f64,
            self.d_top as f64,
            self.d_bot as f64,
        ]
    }
}

const _: () = {
    assert_l0_port_size::<BBox>();
    assert_l0_port_size::<Point>();
    assert_l0_port_size::<GeomCand>();
    assert_l0_port_size::<RelGeom>();
};

/// Cold declarative policy for `l0.geom_nms`.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct GeomNmsPolicy {
    /// IoU cutoff for suppression / merge (default `0.65`, matching `gui_pipeline.py:nms_boxes`).
    pub iou_threshold: f64,
    /// When `true`, compare `iou >= iou_threshold`; when `false`, compare `iou > iou_threshold`.
    pub inclusive_iou: bool,
    /// When `true`, merge suppressed candidates into the surviving bbox via axis-aligned union.
    pub merge_union: bool,
    /// When `true`, only compare candidates with equal `group` id (e.g. `red_dot` vs other or orientation).
    pub require_same_group: bool,
    /// Optional primary-axis overlap ratio threshold over the smaller box (`0.0` disables).
    /// Matches `slider_pipeline.py:_merge_boxes` (`0.65`).
    pub span_overlap_threshold: f64,
    /// Maximum centerline perpendicular distance in pixels for span-overlap matching (`8.0` for sliders).
    pub span_center_tol_px: f64,
    /// When `true`, treat `group == 0` as horizontal and `group != 0` as vertical for span-overlap.
    /// When `false`, pick the longer axis of the survivor box.
    pub span_orientation_from_group: bool,
    /// Width divisor when shifting an input click target away from an overlapping send button (`3`).
    pub non_overlap_divisor: i32,
    /// Maximum x offset (px) inside the input box when shifting away from send button (`220`).
    pub non_overlap_max_x_px: i32,
}

impl Default for GeomNmsPolicy {
    /// Default matches `gui_pipeline.py:nms_boxes` + `nn_gui_service.py:1812-1816`.
    fn default() -> Self {
        Self {
            iou_threshold: 0.65,
            inclusive_iou: false,
            merge_union: false,
            require_same_group: true,
            span_overlap_threshold: 0.0,
            span_center_tol_px: 8.0,
            span_orientation_from_group: false,
            non_overlap_divisor: 3,
            non_overlap_max_x_px: 220,
        }
    }
}

impl GeomNmsPolicy {
    /// Preset matching `slider_pipeline.py:_merge_boxes` (`iou >= 0.45`, same orientation, span overlap `>= 0.65`).
    pub const fn slider() -> Self {
        Self {
            iou_threshold: 0.45,
            inclusive_iou: true,
            merge_union: false,
            require_same_group: true,
            span_overlap_threshold: 0.65,
            span_center_tol_px: 8.0,
            span_orientation_from_group: true,
            non_overlap_divisor: 3,
            non_overlap_max_x_px: 220,
        }
    }

    /// Preset matching `item2_pipeline.py:_dedup_ext` (`iou >= 0.52`, cross-group).
    pub const fn item2() -> Self {
        Self {
            iou_threshold: 0.52,
            inclusive_iou: true,
            merge_union: false,
            require_same_group: false,
            span_overlap_threshold: 0.0,
            span_center_tol_px: 8.0,
            span_orientation_from_group: false,
            non_overlap_divisor: 3,
            non_overlap_max_x_px: 220,
        }
    }

    /// Preset for union-merge dedup mode.
    pub const fn merge(iou_threshold: f64) -> Self {
        Self {
            iou_threshold,
            inclusive_iou: true,
            merge_union: true,
            require_same_group: false,
            span_overlap_threshold: 0.0,
            span_center_tol_px: 8.0,
            span_orientation_from_group: false,
            non_overlap_divisor: 3,
            non_overlap_max_x_px: 220,
        }
    }
}

/// Intersection-over-Union matching `gui_pipeline.py:box_iou` and `gui_layout.py:_iou`.
#[inline]
pub fn box_iou(a: BBox, b: BBox) -> f64 {
    if a.is_empty() || b.is_empty() {
        return 0.0;
    }
    let ix1 = a.x.max(b.x) as i64;
    let iy1 = a.y.max(b.y) as i64;
    let ix2 = a.x2().min(b.x2()) as i64;
    let iy2 = a.y2().min(b.y2()) as i64;
    let iw = (ix2 - ix1).max(0);
    let ih = (iy2 - iy1).max(0);
    let inter = iw * ih;
    if inter <= 0 {
        return 0.0;
    }
    let union = a.area() + b.area() - inter;
    if union > 0 {
        inter as f64 / union as f64
    } else {
        0.0
    }
}

/// Axis-aligned union of two bounding boxes.
#[inline]
pub fn bbox_union(a: BBox, b: BBox) -> BBox {
    if a.is_empty() {
        return b;
    }
    if b.is_empty() {
        return a;
    }
    let x1 = a.x.min(b.x);
    let y1 = a.y.min(b.y);
    let x2 = a.x2().max(b.x2());
    let y2 = a.y2().max(b.y2());
    BBox::new(x1, y1, x2.saturating_sub(x1), y2.saturating_sub(y1))
}

/// Returns `true` when the center of `inner` lies inside `outer` (inclusive), matching `gui_pipeline.py:center_in`.
#[inline]
pub fn center_in(inner: BBox, outer: BBox) -> bool {
    let (cx, cy) = inner.center_f64();
    cx >= outer.x as f64
        && cx <= outer.x2() as f64
        && cy >= outer.y as f64
        && cy <= outer.y2() as f64
}

/// Ground-truth box match helper mirroring `gui_pipeline.py:matches_gt`.
pub fn matches_gt(cand: BBox, gt: BBox) -> bool {
    if box_iou(cand, gt) >= 0.30 {
        return true;
    }
    let area_c = cand.area() as f64;
    let area_g = (gt.area().max(1)) as f64;
    let ratio = area_c / area_g;
    if center_in(cand, gt) && (0.12..=4.5).contains(&ratio) {
        let ix1 = cand.x.max(gt.x) as i64;
        let iy1 = cand.y.max(gt.y) as i64;
        let ix2 = cand.x2().min(gt.x2()) as i64;
        let iy2 = cand.y2().min(gt.y2()) as i64;
        let inter = (ix2 - ix1).max(0) * (iy2 - iy1).max(0);
        let denom = cand.area().min(gt.area()).max(1) as f64;
        if (inter as f64 / denom) >= 0.55 {
            return true;
        }
    }
    false
}

/// Clip `b` to `win`, returning `None` if the clipped intersection is empty.
#[inline]
pub fn clip_to_window(b: BBox, win: BBox) -> Option<BBox> {
    if b.is_empty() || win.is_empty() {
        return None;
    }
    let x1 = b.x.max(win.x);
    let y1 = b.y.max(win.y);
    let x2 = b.x2().min(win.x2());
    let y2 = b.y2().min(win.y2());
    if x2 <= x1 || y2 <= y1 {
        None
    } else {
        Some(BBox::new(x1, y1, x2 - x1, y2 - y1))
    }
}

#[inline]
fn span_overlaps(c: BBox, k: BBox, horizontal: bool, tol_px: f64, thr: f64) -> bool {
    if thr <= 0.0 {
        return false;
    }
    if horizontal {
        let cy = c.y as f64 + c.h as f64 / 2.0;
        let ky = k.y as f64 + k.h as f64 / 2.0;
        if (cy - ky).abs() > tol_px {
            return false;
        }
        let inter = (c.x2().min(k.x2()) as i64 - c.x.max(k.x) as i64).max(0);
        let denom = (c.w.min(k.w)).max(1) as f64;
        (inter as f64 / denom) >= thr
    } else {
        let cx = c.x as f64 + c.w as f64 / 2.0;
        let kx = k.x as f64 + k.w as f64 / 2.0;
        if (cx - kx).abs() > tol_px {
            return false;
        }
        let inter = (c.y2().min(k.y2()) as i64 - c.y.max(k.y) as i64).max(0);
        let denom = (c.h.min(k.h)).max(1) as f64;
        (inter as f64 / denom) >= thr
    }
}

/// Pure deterministic NMS / box-merge operator returning surviving indices into `cands`.
///
/// Sort order matches Python reference: `(-priority, -score, -area, original_index)`.
/// When `policy.merge_union` is `true` and both candidates have `merge_allowed == true`,
/// the suppressed candidate's bbox is unioned into the surviving candidate in place.
pub fn nms_merge_boxes(cands: &mut [GeomCand], policy: &GeomNmsPolicy) -> Vec<usize> {
    if cands.is_empty() {
        return Vec::new();
    }
    let mut order: Vec<usize> = (0..cands.len()).collect();
    order.sort_by(|&ia, &ib| {
        let a = cands[ia];
        let b = cands[ib];
        b.priority
            .cmp(&a.priority)
            .then_with(|| b.score.total_cmp(&a.score))
            .then_with(|| b.bbox.area().cmp(&a.bbox.area()))
            .then_with(|| ia.cmp(&ib))
    });

    let mut kept: Vec<usize> = Vec::with_capacity(order.len());
    for idx in order {
        let cur = cands[idx];
        let mut suppressed_by: Option<usize> = None;
        for &k_idx in &kept {
            let k = cands[k_idx];
            if policy.require_same_group && k.group != cur.group {
                continue;
            }
            let iou = box_iou(cur.bbox, k.bbox);
            let iou_hit = if policy.inclusive_iou {
                iou >= policy.iou_threshold
            } else {
                iou > policy.iou_threshold
            };
            let span_hit = if !iou_hit && policy.span_overlap_threshold > 0.0 {
                let horiz = if policy.span_orientation_from_group {
                    cur.group == 0
                } else {
                    k.bbox.w >= k.bbox.h
                };
                span_overlaps(
                    cur.bbox,
                    k.bbox,
                    horiz,
                    policy.span_center_tol_px,
                    policy.span_overlap_threshold,
                )
            } else {
                false
            };
            if iou_hit || span_hit {
                suppressed_by = Some(k_idx);
                break;
            }
        }
        if let Some(k_idx) = suppressed_by {
            if policy.merge_union && cands[k_idx].merge_allowed && cur.merge_allowed {
                cands[k_idx].bbox = bbox_union(cands[k_idx].bbox, cur.bbox);
            }
        } else {
            kept.push(idx);
        }
    }
    kept
}

/// Full-precision 12-dim window-normalized geometry matching `gui_pipeline.py:encode_64d` lines 448-464.
///
/// Output order: `[rx, ry, rw, rh, rcx, rcy, aspect, area_ratio, d_left, d_right, d_top, d_bot]`.
#[inline]
pub fn normalize_bbox_rel_f64(b: BBox, win: BBox) -> [f64; 12] {
    let ww = (win.w.max(1)) as f64;
    let wh = (win.h.max(1)) as f64;
    let bx = b.x as f64;
    let by = b.y as f64;
    let bw = b.w as f64;
    let bh = b.h as f64;
    let wx = win.x as f64;
    let wy = win.y as f64;

    let rx = (bx - wx) / ww;
    let ry = (by - wy) / wh;
    let rw = bw / ww;
    let rh = bh / wh;
    let rcx = rx + rw / 2.0;
    let rcy = ry + rh / 2.0;
    let aspect = (bw / (b.h.max(1) as f64)).min(20.0) / 20.0;
    let area_ratio = ((bw * bh) / (ww * wh)).min(1.0);
    let d_left = rx.clamp(0.0, 1.0);
    let d_right = (1.0 - (rx + rw)).clamp(0.0, 1.0);
    let d_top = ry.clamp(0.0, 1.0);
    let d_bot = (1.0 - (ry + rh)).clamp(0.0, 1.0);
    [
        rx, ry, rw, rh, rcx, rcy, aspect, area_ratio, d_left, d_right, d_top, d_bot,
    ]
}

/// Compact 48B `RelGeom` matching `gui_pipeline.py:encode_64d` lines 448-464.
#[inline]
pub fn normalize_bbox_rel(b: BBox, win: BBox) -> RelGeom {
    let d = normalize_bbox_rel_f64(b, win);
    RelGeom {
        rx: d[0] as f32,
        ry: d[1] as f32,
        rw: d[2] as f32,
        rh: d[3] as f32,
        rcx: d[4] as f32,
        rcy: d[5] as f32,
        aspect: d[6] as f32,
        area_ratio: d[7] as f32,
        d_left: d[8] as f32,
        d_right: d[9] as f32,
        d_top: d[10] as f32,
        d_bot: d[11] as f32,
    }
}

/// Center click target `(x + w/2, y + h/2)` for a bounding box.
#[inline]
pub const fn resolve_click_target(b: BBox) -> Point {
    Point {
        x: b.x.saturating_add(b.w / 2),
        y: b.y.saturating_add(b.h / 2),
    }
}

/// Resolve a safe click target inside `input` that avoids overlapping `send_btn`.
///
/// Mirrors `nn_gui_service.py:1812-1816`:
/// if `send_btn` horizontally overlaps `input` and its vertical center is within `input.h`
/// of `input`'s vertical center, click at `(bx + min(bw / div, max_x), by + bh / 2)`.
#[inline]
pub fn non_overlap_offset(input: BBox, send_btn: BBox, policy: &GeomNmsPolicy) -> Point {
    let horiz_overlap = send_btn.x < input.x2() && send_btn.x2() > input.x;
    let s_cy = send_btn.y as f64 + send_btn.h as f64 / 2.0;
    let i_cy = input.y as f64 + input.h as f64 / 2.0;
    let vert_near = (s_cy - i_cy).abs() <= input.h as f64;
    if horiz_overlap && vert_near && !send_btn.is_empty() {
        let div = policy.non_overlap_divisor.max(1);
        let dx = (input.w / div).min(policy.non_overlap_max_x_px);
        Point::new(input.x.saturating_add(dx), input.y.saturating_add(input.h / 2))
    } else {
        resolve_click_target(input)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn port_sizes_within_l0_budget() {
        assert!(std::mem::size_of::<BBox>() == 16);
        assert!(std::mem::size_of::<Point>() == 8);
        assert!(std::mem::size_of::<GeomCand>() <= 64);
        assert!(std::mem::size_of::<RelGeom>() == 48);
    }

    #[test]
    fn iou_and_clip_basics() {
        let a = BBox::new(10, 20, 100, 50);
        let b = BBox::new(60, 20, 100, 50);
        let expected = 2500.0 / (5000.0 + 5000.0 - 2500.0);
        assert!((box_iou(a, b) - expected).abs() < 1e-12);
        assert_eq!(box_iou(a, BBox::new(300, 300, 10, 10)), 0.0);
        assert_eq!(box_iou(a, BBox::new(10, 20, 0, 50)), 0.0);

        let win = BBox::new(0, 0, 100, 60);
        assert_eq!(clip_to_window(a, win), Some(BBox::new(10, 20, 90, 40)));
        assert_eq!(clip_to_window(BBox::new(200, 0, 20, 20), win), None);
    }

    #[test]
    fn nms_strict_and_group_isolation() {
        let mut cands = vec![
            GeomCand::new(BBox::new(10, 10, 100, 40), 2, 0.5, 0, 0),
            GeomCand::new(BBox::new(12, 11, 100, 40), 4, 0.9, 1, 0), // wins over idx 0
            GeomCand::new(BBox::new(12, 11, 100, 40), 5, 1.0, 2, 1), // isolated red_dot group
            GeomCand::new(BBox::new(300, 300, 50, 20), 1, 0.2, 3, 0),
        ];
        let pol = GeomNmsPolicy::default();
        let kept = nms_merge_boxes(&mut cands, &pol);
        assert_eq!(kept, vec![2, 1, 3]);
    }

    #[test]
    fn nms_merge_union_mode() {
        let mut cands = vec![
            GeomCand::new(BBox::new(10, 10, 100, 40), 2, 0.8, 0, 0),
            GeomCand::new(BBox::new(20, 12, 100, 40), 1, 0.4, 1, 0),
        ];
        let pol = GeomNmsPolicy::merge(0.5);
        let kept = nms_merge_boxes(&mut cands, &pol);
        assert_eq!(kept, vec![0]);
        assert_eq!(cands[0].bbox, BBox::new(10, 10, 110, 42));
    }

    #[test]
    fn nms_slider_span_overlap() {
        let mut cands = vec![
            GeomCand::new(BBox::new(100, 200, 200, 20), 1, 0.9, 0, 0),
            GeomCand::new(BBox::new(120, 202, 160, 18), 0, 0.5, 1, 0), // same horiz centerline, >0.65 span overlap
            GeomCand::new(BBox::new(120, 202, 160, 18), 0, 0.5, 2, 1), // vertical group -> kept
        ];
        let kept = nms_merge_boxes(&mut cands, &GeomNmsPolicy::slider());
        assert_eq!(kept, vec![0, 2]);
    }

    #[test]
    fn normalize_bbox_rel_matches_gui_pipeline() {
        let win = BBox::new(200, 80, 880, 640);
        let b = BBox::new(400, 240, 220, 40);
        let f64_dims = normalize_bbox_rel_f64(b, win);
        let rel = normalize_bbox_rel(b, win);
        assert!((f64_dims[0] - 200.0 / 880.0).abs() < 1e-12);
        assert!((f64_dims[1] - 160.0 / 640.0).abs() < 1e-12);
        assert!((f64_dims[2] - 220.0 / 880.0).abs() < 1e-12);
        assert!((f64_dims[3] - 40.0 / 640.0).abs() < 1e-12);
        assert!((f64_dims[6] - (220.0 / 40.0) / 20.0).abs() < 1e-12);
        assert!((f64_dims[7] - (220.0 * 40.0) / (880.0 * 640.0)).abs() < 1e-12);
        for (a, c) in rel.dims_f64().iter().zip(f64_dims.iter()) {
            assert!((a - c).abs() < 1e-6);
        }
        // Outside box clamps d_left/d_right/d_top/d_bot to [0, 1]
        let out_b = BBox::new(100, 50, 1200, 800);
        let od = normalize_bbox_rel_f64(out_b, win);
        assert_eq!(od[8], 0.0);
        assert_eq!(od[9], 0.0);
        assert_eq!(od[10], 0.0);
        assert_eq!(od[11], 0.0);
    }

    #[test]
    fn non_overlap_offset_matches_service() {
        let pol = GeomNmsPolicy::default();
        let input = BBox::new(400, 500, 480, 100);
        let send_overlap = BBox::new(800, 540, 60, 32);
        let pt = non_overlap_offset(input, send_overlap, &pol);
        assert_eq!(pt, Point::new(400 + 160, 550));

        let input_wide = BBox::new(100, 500, 900, 100);
        let send_wide = BBox::new(900, 540, 60, 32);
        assert_eq!(non_overlap_offset(input_wide, send_wide, &pol), Point::new(320, 550));

        let send_far = BBox::new(800, 100, 60, 32);
        assert_eq!(non_overlap_offset(input, send_far, &pol), resolve_click_target(input));
    }

    #[test]
    fn matches_gt_behavior() {
        let gt = BBox::new(100, 100, 200, 40);
        assert!(matches_gt(BBox::new(105, 102, 190, 36), gt));
        // Smaller box centered inside gt with inter/min >= 0.55 and ratio in [0.12, 4.5]
        assert!(matches_gt(BBox::new(150, 105, 80, 30), gt));
        assert!(!matches_gt(BBox::new(400, 400, 80, 30), gt));
    }
}
