//! L0 pure chip module: `l0.ocr_spatial` (cold `&OcrSpatialPolicy`).
//!
//! Pure zero-IO spatial indexing, line grouping, merged token splitting,
//! OCR text attachment, unique/exact window text matching, and slider readout lookup.
//!
//! Reference Python sources:
//! - `playground/computer-use/lib/wechat_chat_reader.py` (`ocr_in_box`, `group_lines_text`)
//! - `playground/computer-use/lib/gui_extractor.py` (`_in_box`, `_group_ocr_lines`)
//! - `playground/computer-use/lib/gui_pipeline.py` (`_split_merged_ocr_tokens`, `_attach_ocr`)
//! - `playground/computer-use/lib/nn_gui_service.py` (`_match_text_in_ocr`)
//! - `playground/computer-use/lib/slider_pipeline.py` (`_has_readout_near`)

use crate::chip_registry::assert_l0_port_size;
use crate::l0_geom::{BBox, Point};

/// Borrowed zero-copy OCR token (56 bytes <= 64B).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct OcrItem<'a> {
    pub text: &'a str,
    pub bbox: BBox,
    pub cx: f64,
    pub cy: f64,
    pub conf: f64,
}

impl<'a> OcrItem<'a> {
    #[inline]
    pub fn new(text: &'a str, bbox: BBox, conf: f64) -> Self {
        let (cx, cy) = bbox.center_f64();
        Self {
            text,
            bbox,
            cx,
            cy,
            conf,
        }
    }

    #[inline]
    pub const fn with_center(text: &'a str, bbox: BBox, cx: f64, cy: f64, conf: f64) -> Self {
        Self {
            text,
            bbox,
            cx,
            cy,
            conf,
        }
    }
}

/// Result of attaching the nearest OCR token to a candidate box (40 bytes <= 64B).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct OcrMatch {
    pub item_idx: usize,
    pub dist_px: f64,
    pub center: Point,
    pub inside_box: bool,
    pub conf: f64,
}

/// Classification outcome for `match_text_in_window`, mirroring `nn_gui_service.py:_match_text_in_ocr`.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum TextMatchKind {
    Exact,
    UniqueSubstring,
    Ambiguous,
    NotFound,
}

impl TextMatchKind {
    pub const fn code(self) -> &'static str {
        match self {
            Self::Exact => "EXACT_MATCH",
            Self::UniqueSubstring => "UNIQUE_SUBSTRING_MATCH",
            Self::Ambiguous => "AMBIGUOUS_TEXT_MATCH",
            Self::NotFound => "NO_TEXT_MATCH",
        }
    }

    pub const fn is_ok(self) -> bool {
        matches!(self, Self::Exact | Self::UniqueSubstring)
    }
}

/// Window text lookup result (56 bytes <= 64B).
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct TextMatchResult {
    pub kind: TextMatchKind,
    pub matched_idx: Option<usize>,
    pub match_count: usize,
    pub click_target: Point,
    pub matched_bbox: BBox,
}

/// Nearby numeric/unit readout match for a slider control (48 bytes <= 64B).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ReadoutMatch {
    pub item_idx: usize,
    pub dx: f64,
    pub dy: f64,
    pub bbox: BBox,
    pub center: Point,
}

const _: () = {
    assert_l0_port_size::<OcrItem<'static>>();
    assert_l0_port_size::<OcrMatch>();
    assert_l0_port_size::<TextMatchResult>();
    assert_l0_port_size::<ReadoutMatch>();
};

/// Cold declarative policy for `l0.ocr_spatial`.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct OcrSpatialPolicy {
    /// Default padding (px) for `ocr_in_box` (`wechat_chat_reader.py:150` -> `2`).
    pub default_box_pad: i32,
    /// Padding (px) for attaching OCR tokens to candidate boxes (`gui_pipeline.py:184` -> `6`).
    pub attach_pad: i32,
    /// Minimum box width (px) before splitting space-separated OCR lines (`gui_pipeline.py:150` -> `90.0`).
    pub split_min_width: f64,
    /// Default y-tolerance (px) for `group_ocr_lines` (`gui_extractor.py:39` -> `10.0`).
    pub line_y_tol: f64,
    /// Window padding (px) for `match_text_in_window` (`nn_gui_service.py:748` -> `2`).
    pub match_win_pad: i32,
    /// Horizontal slider readout left pad (`slider_pipeline.py:598` -> `10.0`).
    pub readout_h_x_pad_left: f64,
    /// Horizontal slider readout right pad (`slider_pipeline.py:598` -> `40.0`).
    pub readout_h_x_pad_right: f64,
    /// Horizontal slider readout min `cy - y` (`slider_pipeline.py:598` -> `-40.0`).
    pub readout_h_dy_min: f64,
    /// Horizontal slider readout max `cy - y` (`slider_pipeline.py:598` -> `36.0`).
    pub readout_h_dy_max: f64,
    /// Vertical slider readout max `|cx - (x + w/2)|` (`slider_pipeline.py:601` -> `36.0`).
    pub readout_v_dx_max: f64,
    /// Vertical slider readout min `cy - y` (`slider_pipeline.py:601` -> `-55.0`).
    pub readout_v_dy_min: f64,
    /// Vertical slider readout extra pad below `y + h` (`slider_pipeline.py:601` -> `20.0`).
    pub readout_v_dy_max_pad: f64,
}

impl Default for OcrSpatialPolicy {
    fn default() -> Self {
        Self {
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
        }
    }
}

/// Return indices of OCR items whose centers fall inside `box_` expanded by `pad`,
/// sorted in reading order `(cy, cx, idx)`. Matches `wechat_chat_reader.py:ocr_in_box`.
pub fn ocr_in_box(items: &[OcrItem<'_>], box_: BBox, pad: i32) -> Vec<usize> {
    let x1 = (box_.x.saturating_sub(pad)) as f64;
    let y1 = (box_.y.saturating_sub(pad)) as f64;
    let x2 = (box_.x2().saturating_add(pad)) as f64;
    let y2 = (box_.y2().saturating_add(pad)) as f64;
    let mut out: Vec<usize> = items
        .iter()
        .enumerate()
        .filter_map(|(i, it)| {
            if it.cx >= x1 && it.cx <= x2 && it.cy >= y1 && it.cy <= y2 {
                Some(i)
            } else {
                None
            }
        })
        .collect();
    out.sort_by(|&a, &b| {
        items[a]
            .cy
            .total_cmp(&items[b].cy)
            .then_with(|| items[a].cx.total_cmp(&items[b].cx))
            .then_with(|| a.cmp(&b))
    });
    out
}

/// Group OCR item indices into horizontal reading-order lines using running-mean `cy` tolerance.
/// Matches `gui_extractor.py:_group_ocr_lines`.
pub fn group_ocr_lines(items: &[OcrItem<'_>], indices: &[usize], y_tol: f64) -> Vec<Vec<usize>> {
    if indices.is_empty() {
        return Vec::new();
    }
    let mut ordered: Vec<usize> = indices
        .iter()
        .copied()
        .filter(|&i| i < items.len())
        .collect();
    ordered.sort_by(|&a, &b| {
        items[a]
            .cy
            .total_cmp(&items[b].cy)
            .then_with(|| items[a].bbox.x.cmp(&items[b].bbox.x))
            .then_with(|| a.cmp(&b))
    });

    let mut rows: Vec<(f64, Vec<usize>)> = Vec::new();
    for idx in ordered {
        let cy = items[idx].cy;
        match rows.last_mut() {
            Some((sum_cy, row)) if (cy - (*sum_cy / row.len() as f64)).abs() <= y_tol => {
                *sum_cy += cy;
                row.push(idx);
            }
            _ => rows.push((cy, vec![idx])),
        }
    }

    rows.into_iter()
        .map(|(_, mut row)| {
            row.sort_by(|&a, &b| {
                items[a]
                    .bbox
                    .x
                    .cmp(&items[b].bbox.x)
                    .then_with(|| items[a].cx.total_cmp(&items[b].cx))
                    .then_with(|| a.cmp(&b))
            });
            row
        })
        .collect()
}

/// Expand wide space-separated OCR lines proportionally into `(token, center_x, center_y)`.
/// Uses Unicode char counts to match Python `len(str)` on CJK and ASCII mixed lines.
/// Matches `gui_pipeline.py:_split_merged_ocr_tokens`.
pub fn split_merged_ocr_token_centers(
    item: &OcrItem<'_>,
    min_width: f64,
) -> Vec<(String, f64, f64)> {
    let txt = item.text.trim();
    if txt.is_empty() {
        return Vec::new();
    }
    let ix = item.bbox.x as f64;
    let iw = item.bbox.w as f64;
    let cy = item.cy;
    if iw < min_width || !txt.contains(' ') {
        return vec![(txt.to_string(), item.cx, cy)];
    }
    let total_chars = txt.chars().count().max(1) as f64;
    let mut out = Vec::new();
    let mut char_pos: usize = 0;
    let mut tok_start: Option<usize> = None;
    let mut byte_start: usize = 0;

    for (bi, ch) in txt.char_indices() {
        if ch == ' ' {
            if let Some(cs) = tok_start.take() {
                let part = &txt[byte_start..bi];
                let len_c = (char_pos - cs) as f64;
                let p_cx = ix + iw * ((cs as f64 + len_c / 2.0) / total_chars);
                out.push((part.to_string(), p_cx, cy));
            }
        } else if tok_start.is_none() {
            tok_start = Some(char_pos);
            byte_start = bi;
        }
        char_pos += 1;
    }
    if let Some(cs) = tok_start {
        let part = &txt[byte_start..];
        let len_c = (char_pos - cs) as f64;
        let p_cx = ix + iw * ((cs as f64 + len_c / 2.0) / total_chars);
        out.push((part.to_string(), p_cx, cy));
    }

    if out.len() <= 1 {
        vec![(txt.to_string(), item.cx, cy)]
    } else {
        out
    }
}

/// Expand wide space-separated OCR lines proportionally into `(token, BBox)`.
/// Matches `gui_pipeline.py:_split_merged_ocr_tokens` with default width threshold `90.0`.
pub fn split_merged_ocr_tokens(item: &OcrItem<'_>) -> Vec<(String, BBox)> {
    let txt = item.text.trim();
    if txt.is_empty() {
        return Vec::new();
    }
    let ix = item.bbox.x as f64;
    let iw = item.bbox.w as f64;
    if iw < 90.0 || !txt.contains(' ') {
        return vec![(txt.to_string(), item.bbox)];
    }
    let total_chars = txt.chars().count().max(1) as f64;
    let mut out = Vec::new();
    let mut char_pos: usize = 0;
    let mut tok_start: Option<usize> = None;
    let mut byte_start: usize = 0;

    for (bi, ch) in txt.char_indices() {
        if ch == ' ' {
            if let Some(cs) = tok_start.take() {
                let part = &txt[byte_start..bi];
                let px1 = ix + iw * (cs as f64 / total_chars);
                let px2 = ix + iw * (char_pos as f64 / total_chars);
                let bx = px1.round() as i32;
                let bw = (px2 - px1).round().max(1.0) as i32;
                out.push((part.to_string(), BBox::new(bx, item.bbox.y, bw, item.bbox.h)));
            }
        } else if tok_start.is_none() {
            tok_start = Some(char_pos);
            byte_start = bi;
        }
        char_pos += 1;
    }
    if let Some(cs) = tok_start {
        let part = &txt[byte_start..];
        let px1 = ix + iw * (cs as f64 / total_chars);
        let px2 = ix + iw * (char_pos as f64 / total_chars);
        let bx = px1.round() as i32;
        let bw = (px2 - px1).round().max(1.0) as i32;
        out.push((part.to_string(), BBox::new(bx, item.bbox.y, bw, item.bbox.h)));
    }

    if out.len() <= 1 {
        vec![(txt.to_string(), item.bbox)]
    } else {
        out
    }
}

/// Join all OCR tokens (splitting wide merged lines) whose centers fall inside `cand_bbox`
/// padded by `policy.attach_pad`. Matches `gui_pipeline.py:_attach_ocr`.
pub fn attach_ocr_text(
    cand_bbox: BBox,
    items: &[OcrItem<'_>],
    policy: &OcrSpatialPolicy,
) -> String {
    let x1 = (cand_bbox.x.saturating_sub(policy.attach_pad)) as f64;
    let y1 = (cand_bbox.y.saturating_sub(policy.attach_pad)) as f64;
    let x2 = (cand_bbox.x2().saturating_add(policy.attach_pad)) as f64;
    let y2 = (cand_bbox.y2().saturating_add(policy.attach_pad)) as f64;
    let mut parts = Vec::new();
    for it in items {
        let txt = it.text.trim();
        if txt.is_empty() {
            continue;
        }
        if it.bbox.w as f64 >= policy.split_min_width && txt.contains(' ') {
            for (t, cx, cy) in split_merged_ocr_token_centers(it, policy.split_min_width) {
                if cx >= x1 && cx <= x2 && cy >= y1 && cy <= y2 {
                    parts.push(t);
                }
            }
        } else if it.cx >= x1 && it.cx <= x2 && it.cy >= y1 && it.cy <= y2 {
            parts.push(txt.to_string());
        }
    }
    parts.join(" ").trim().to_string()
}

/// Attach the nearest non-empty OCR item inside `cand_bbox` padded by `policy.attach_pad`.
pub fn attach_nearest_ocr(
    cand_bbox: BBox,
    items: &[OcrItem<'_>],
    policy: &OcrSpatialPolicy,
) -> Option<OcrMatch> {
    let x1 = (cand_bbox.x.saturating_sub(policy.attach_pad)) as f64;
    let y1 = (cand_bbox.y.saturating_sub(policy.attach_pad)) as f64;
    let x2 = (cand_bbox.x2().saturating_add(policy.attach_pad)) as f64;
    let y2 = (cand_bbox.y2().saturating_add(policy.attach_pad)) as f64;
    let (ccx, ccy) = cand_bbox.center_f64();

    let mut best: Option<OcrMatch> = None;
    for (idx, it) in items.iter().enumerate() {
        if it.text.trim().is_empty() {
            continue;
        }
        let in_padded = if it.bbox.w as f64 >= policy.split_min_width && it.text.contains(' ') {
            split_merged_ocr_token_centers(it, policy.split_min_width)
                .into_iter()
                .filter(|(_, cx, cy)| *cx >= x1 && *cx <= x2 && *cy >= y1 && *cy <= y2)
                .map(|(_, cx, cy)| (cx, cy))
                .min_by(|a, b| {
                    let da = (a.0 - ccx).hypot(a.1 - ccy);
                    let db = (b.0 - ccx).hypot(b.1 - ccy);
                    da.total_cmp(&db)
                })
        } else if it.cx >= x1 && it.cx <= x2 && it.cy >= y1 && it.cy <= y2 {
            Some((it.cx, it.cy))
        } else {
            None
        };

        if let Some((mx, my)) = in_padded {
            let dist = (mx - ccx).hypot(my - ccy);
            let inside = mx >= cand_bbox.x as f64
                && mx <= cand_bbox.x2() as f64
                && my >= cand_bbox.y as f64
                && my <= cand_bbox.y2() as f64;
            let cand_match = OcrMatch {
                item_idx: idx,
                dist_px: dist,
                center: Point::new(mx.round() as i32, my.round() as i32),
                inside_box: inside,
                conf: it.conf,
            };
            let better = match best {
                None => true,
                Some(prev) => match dist.total_cmp(&prev.dist_px) {
                    std::cmp::Ordering::Less => true,
                    std::cmp::Ordering::Greater => false,
                    std::cmp::Ordering::Equal => match it.conf.total_cmp(&prev.conf) {
                        std::cmp::Ordering::Greater => true,
                        std::cmp::Ordering::Less => false,
                        std::cmp::Ordering::Equal => idx < prev.item_idx,
                    },
                },
            };
            if better {
                best = Some(cand_match);
            }
        }
    }
    best
}

/// Match `query` against OCR items scoped to `win` (exact first, then unique case-insensitive substring).
/// Matches `nn_gui_service.py:_match_text_in_ocr`.
pub fn match_text_in_window(
    items: &[OcrItem<'_>],
    win: BBox,
    query: &str,
    policy: &OcrSpatialPolicy,
) -> TextMatchResult {
    let needle = query.trim();
    if needle.is_empty() {
        return TextMatchResult {
            kind: TextMatchKind::NotFound,
            matched_idx: None,
            match_count: 0,
            click_target: Point::default(),
            matched_bbox: BBox::default(),
        };
    }

    let scoped = ocr_in_box(items, win, policy.match_win_pad);
    let exact: Vec<usize> = scoped
        .iter()
        .copied()
        .filter(|&i| items[i].text.trim() == needle)
        .collect();
    if exact.len() == 1 {
        let idx = exact[0];
        let it = items[idx];
        return TextMatchResult {
            kind: TextMatchKind::Exact,
            matched_idx: Some(idx),
            match_count: 1,
            click_target: Point::new(it.cx.round() as i32, it.cy.round() as i32),
            matched_bbox: it.bbox,
        };
    }
    if exact.len() > 1 {
        return TextMatchResult {
            kind: TextMatchKind::Ambiguous,
            matched_idx: None,
            match_count: exact.len(),
            click_target: Point::default(),
            matched_bbox: BBox::default(),
        };
    }

    let needle_low = needle.to_lowercase();
    let sub: Vec<usize> = scoped
        .iter()
        .copied()
        .filter(|&i| items[i].text.to_lowercase().contains(&needle_low))
        .collect();
    if sub.len() == 1 {
        let idx = sub[0];
        let it = items[idx];
        return TextMatchResult {
            kind: TextMatchKind::UniqueSubstring,
            matched_idx: Some(idx),
            match_count: 1,
            click_target: Point::new(it.cx.round() as i32, it.cy.round() as i32),
            matched_bbox: it.bbox,
        };
    }
    if sub.len() > 1 {
        return TextMatchResult {
            kind: TextMatchKind::Ambiguous,
            matched_idx: None,
            match_count: sub.len(),
            click_target: Point::default(),
            matched_bbox: BBox::default(),
        };
    }
    TextMatchResult {
        kind: TextMatchKind::NotFound,
        matched_idx: None,
        match_count: 0,
        click_target: Point::default(),
        matched_bbox: BBox::default(),
    }
}

/// Find the nearest numeric / `%` / `:` readout OCR item near a slider control.
/// Matches `slider_pipeline.py:_has_readout_near`.
pub fn find_nearby_readout(
    slider_bbox: BBox,
    vertical: bool,
    items: &[OcrItem<'_>],
    policy: &OcrSpatialPolicy,
) -> Option<ReadoutMatch> {
    let x = slider_bbox.x as f64;
    let y = slider_bbox.y as f64;
    let w = slider_bbox.w as f64;
    let h = slider_bbox.h as f64;
    let (scx, scy) = slider_bbox.center_f64();

    let mut best: Option<(f64, ReadoutMatch)> = None;
    for (idx, it) in items.iter().enumerate() {
        let t = it.text.trim();
        if t.is_empty() {
            continue;
        }
        let has_num = t.chars().any(|c| c.is_ascii_digit() || c == '%' || c == ':');
        if !has_num {
            continue;
        }
        let dy_top = it.cy - y;
        let hit = if !vertical {
            it.cx >= (x - policy.readout_h_x_pad_left)
                && it.cx <= (x + w + policy.readout_h_x_pad_right)
                && dy_top >= policy.readout_h_dy_min
                && dy_top <= policy.readout_h_dy_max
        } else {
            (it.cx - (x + w / 2.0)).abs() <= policy.readout_v_dx_max
                && dy_top >= policy.readout_v_dy_min
                && dy_top <= (h + policy.readout_v_dy_max_pad)
        };
        if hit {
            let dx = it.cx - scx;
            let dy = it.cy - scy;
            let dist = dx.hypot(dy);
            let rm = ReadoutMatch {
                item_idx: idx,
                dx,
                dy,
                bbox: it.bbox,
                center: Point::new(it.cx.round() as i32, it.cy.round() as i32),
            };
            let take = match best {
                None => true,
                Some((pd, pm)) => {
                    dist < pd || (dist == pd && idx < pm.item_idx)
                }
            };
            if take {
                best = Some((dist, rm));
            }
        }
    }
    best.map(|(_, rm)| rm)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn port_sizes_within_l0_budget() {
        assert!(std::mem::size_of::<OcrItem<'static>>() <= 64);
        assert!(std::mem::size_of::<OcrMatch>() <= 64);
        assert!(std::mem::size_of::<TextMatchResult>() <= 64);
        assert!(std::mem::size_of::<ReadoutMatch>() <= 64);
    }

    #[test]
    fn ocr_in_box_and_group_lines() {
        let items = [
            OcrItem::new("B", BBox::new(120, 42, 20, 14), 0.9),
            OcrItem::new("A", BBox::new(40, 40, 20, 14), 0.95),
            OcrItem::new("C", BBox::new(40, 80, 30, 14), 0.8),
            OcrItem::new("OUT", BBox::new(500, 40, 30, 14), 0.9),
        ];
        let in_win = ocr_in_box(&items, BBox::new(30, 30, 150, 100), 2);
        assert_eq!(in_win, vec![1, 0, 2]);
        let lines = group_ocr_lines(&items, &in_win, 10.0);
        assert_eq!(lines, vec![vec![1, 0], vec![2]]);
    }

    #[test]
    fn split_merged_tokens_unicode_and_narrow() {
        let narrow = OcrItem::new("Save Cancel", BBox::new(10, 20, 80, 20), 0.9);
        assert_eq!(split_merged_ocr_tokens(&narrow).len(), 1);

        let wide = OcrItem::new("取消  确定", BBox::new(100, 50, 120, 20), 0.9);
        let centers = split_merged_ocr_token_centers(&wide, 90.0);
        assert_eq!(centers.len(), 2);
        assert_eq!(centers[0].0, "取消");
        assert_eq!(centers[1].0, "确定");
        // total_chars = 6; "取消" idx=0 len=2 -> cx = 100 + 120*(1/6) = 120
        // "确定" idx=4 len=2 -> cx = 100 + 120*(5/6) = 200
        assert!((centers[0].1 - 120.0).abs() < 1e-12);
        assert!((centers[1].1 - 200.0).abs() < 1e-12);

        let boxes = split_merged_ocr_tokens(&wide);
        assert_eq!(boxes[0].1, BBox::new(100, 50, 40, 20));
        assert_eq!(boxes[1].1, BBox::new(180, 50, 40, 20));
    }

    #[test]
    fn attach_nearest_and_text_with_split() {
        let items = [
            OcrItem::new("取消  发送", BBox::new(100, 200, 150, 24), 0.95),
            OcrItem::new("搜索", BBox::new(20, 20, 40, 18), 0.9),
        ];
        let pol = OcrSpatialPolicy::default();
        let right_btn = BBox::new(200, 198, 56, 28);
        assert_eq!(attach_ocr_text(right_btn, &items, &pol), "发送");
        let m = attach_nearest_ocr(right_btn, &items, &pol).unwrap();
        assert_eq!(m.item_idx, 0);
        assert!(m.inside_box);
    }

    #[test]
    fn match_text_exact_unique_ambiguous_not_found() {
        let items = [
            OcrItem::new("Open", BBox::new(10, 10, 40, 20), 0.9),
            OcrItem::new("Open File", BBox::new(10, 40, 60, 20), 0.9),
            OcrItem::new("Cancel", BBox::new(10, 70, 50, 20), 0.9),
            OcrItem::new("Cancel", BBox::new(90, 70, 50, 20), 0.9),
        ];
        let win = BBox::new(0, 0, 200, 200);
        let pol = OcrSpatialPolicy::default();

        let r_exact = match_text_in_window(&items, win, "Open", &pol);
        assert_eq!(r_exact.kind, TextMatchKind::Exact);
        assert_eq!(r_exact.matched_idx, Some(0));
        assert_eq!(r_exact.click_target, Point::new(30, 20));

        let r_sub = match_text_in_window(&items, win, "file", &pol);
        assert_eq!(r_sub.kind, TextMatchKind::UniqueSubstring);
        assert_eq!(r_sub.matched_idx, Some(1));

        let r_amb = match_text_in_window(&items, win, "Cancel", &pol);
        assert_eq!(r_amb.kind, TextMatchKind::Ambiguous);
        assert_eq!(r_amb.match_count, 2);

        let r_none = match_text_in_window(&items, win, "Missing", &pol);
        assert_eq!(r_none.kind, TextMatchKind::NotFound);
    }

    #[test]
    fn find_nearby_readout_horiz_and_vert() {
        let items = [
            OcrItem::new("Volume", BBox::new(100, 80, 50, 16), 0.9),
            OcrItem::new("72%", BBox::new(295, 96, 30, 16), 0.95),
            OcrItem::new("100", BBox::new(490, 40, 24, 14), 0.9),
        ];
        let pol = OcrSpatialPolicy::default();
        let h_slider = BBox::new(100, 100, 200, 24);
        let m_h = find_nearby_readout(h_slider, false, &items, &pol).unwrap();
        assert_eq!(m_h.item_idx, 1);

        let v_slider = BBox::new(490, 80, 24, 120);
        let m_v = find_nearby_readout(v_slider, true, &items, &pol).unwrap();
        assert_eq!(m_v.item_idx, 2);

        assert!(find_nearby_readout(BBox::new(800, 800, 100, 20), false, &items, &pol).is_none());
    }
}
