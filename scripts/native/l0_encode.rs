//! L0 pure 64-dim feature encoding and PCA-20 projection (`l0.pca_encode64`).
//!
//! Zero IO, zero global mutable state, deterministic, `Send + Sync`.
//! Matches Python reference encoders slot-for-slot across:
//! - `gui_pipeline.py` (`project_pca`, `encode_64d`)
//! - `hier_infer.py` (`encode_fine_button_relational_matrix`, slots `5..=7`)
//! - `item2_pipeline.py` (`encode_ext_widget_64d`, `encode_widget_state_64d`)
//! - `slider_pipeline.py` (`encode_slider_64d`)
//! - `copy_icon_pipeline.py` (`encode_copy_icon_64d`)

use crate::chip_registry::assert_l0_port_size;
use crate::json::{parse_json, JsonVal};

pub const PCA_IN_DIM: usize = 384;
pub const PCA_OUT_DIM: usize = 20;
pub const PCA_CLIP: f64 = 4.0;
pub const FEATURE_DIM: usize = 64;

pub const KW_SEARCH: &[&str] = &["搜索", "搜素", "查找", "输入网站", "search", "find"];
pub const KW_AGREE: &[&str] = &[
    "同意", "允许", "启用", "开启", "打开", "好", "继续", "确定", "确认", "解锁", "完成",
    "开始使用", "开始", "保存", "存储", "登录", "新建", "创建", "下一步",
    "allow", "ok", "agree", "open", "continue", "confirm", "start", "create",
    "sign in", "log in", "next", "done",
];
pub const KW_CANCEL: &[&str] = &["取消", "以后", "稍后", "暂不", "以后再说", "cancel"];
pub const KW_DENY: &[&str] = &["拒绝", "不允许", "不同意", "deny", "don't allow", "reject"];
pub const KW_SEND: &[&str] = &["发送", "提交", "send", "submit"];
pub const KW_CLOSE: &[&str] = &["关闭", "close"];

/// Cold PCA projection model loaded from `vit-pca-20d*.json`.
#[derive(Clone, Debug, PartialEq)]
pub struct PcaModel {
    pub mean: Vec<f64>,
    pub components: Vec<Vec<f64>>,
    pub scales: Vec<f64>,
    pub out_dim: usize,
    pub in_dim: usize,
}

impl PcaModel {
    /// Parse and validate PCA JSON (`{ "mean": [...], "components": [[...]], "scales": [...], "outDim": 20 }`).
    pub fn from_json(json_str: &str) -> Result<Self, String> {
        let root = parse_json(json_str).map_err(|_| "PCA_JSON_PARSE_ERROR".to_string())?;
        let mean = parse_f64_vec(root.field("mean").ok_or("PCA_MISSING_MEAN")?, "mean")?;
        let scales = parse_f64_vec(root.field("scales").ok_or("PCA_MISSING_SCALES")?, "scales")?;
        let comp_arr = root
            .field("components")
            .and_then(JsonVal::as_arr)
            .ok_or("PCA_MISSING_COMPONENTS")?;
        let out_dim = root
            .field_f64("outDim")
            .map(|v| v as usize)
            .unwrap_or(comp_arr.len());
        if out_dim != PCA_OUT_DIM {
            return Err(format!("PCA_UNSUPPORTED_OUT_DIM: expected {PCA_OUT_DIM}, got {out_dim}"));
        }
        let in_dim = mean.len();
        if in_dim == 0 {
            return Err("PCA_EMPTY_MEAN".to_string());
        }
        if scales.len() != out_dim {
            return Err(format!("PCA_SCALES_LEN_MISMATCH: expected {out_dim}, got {}", scales.len()));
        }
        if scales.iter().any(|&s| !s.is_finite() || s == 0.0) {
            return Err("PCA_INVALID_SCALE".to_string());
        }
        if comp_arr.len() != out_dim {
            return Err(format!(
                "PCA_COMPONENTS_ROWS_MISMATCH: expected {out_dim}, got {}",
                comp_arr.len()
            ));
        }
        let mut components = Vec::with_capacity(out_dim);
        for (i, row_val) in comp_arr.iter().enumerate() {
            let row = parse_f64_vec(row_val, "components[]")?;
            if row.len() != in_dim {
                return Err(format!(
                    "PCA_COMPONENTS_COL_MISMATCH[{i}]: expected {in_dim}, got {}",
                    row.len()
                ));
            }
            components.push(row);
        }
        Ok(Self {
            mean,
            components,
            scales,
            out_dim,
            in_dim,
        })
    }
}

fn parse_f64_vec(val: &JsonVal, name: &str) -> Result<Vec<f64>, String> {
    let arr = val
        .as_arr()
        .ok_or_else(|| format!("PCA_FIELD_NOT_ARRAY: {name}"))?;
    let mut out = Vec::with_capacity(arr.len());
    for v in arr {
        let x = v
            .as_f64()
            .ok_or_else(|| format!("PCA_NON_NUMERIC_ENTRY: {name}"))?;
        if !x.is_finite() {
            return Err(format!("PCA_NON_FINITE_ENTRY: {name}"));
        }
        out.push(x);
    }
    Ok(out)
}

/// Compact hot port storing OCR lexical stats and keyword flags (exact integer char count for zero f64 loss).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct OcrFeat16 {
    pub char_count: u16,
    pub is_empty: bool,
    pub kw_search: bool,
    pub kw_agree: bool,
    pub kw_cancel: bool,
    pub kw_deny: bool,
    pub kw_send: bool,
    pub kw_close: bool,
    pub has_shortcut: bool,
    pub has_ellipsis: bool,
    pub has_check_glyph: bool,
    pub has_check_upper_v: bool,
    pub has_digit: bool,
    pub has_copy: bool,
    pub has_copied: bool,
    pub has_copy_check: bool,
}

const _: () = assert_l0_port_size::<OcrFeat16>();

#[inline]
fn contains_any(text_low: &str, kws: &[&str]) -> bool {
    kws.iter().any(|k| text_low.contains(k))
}

impl OcrFeat16 {
    /// Extract all OCR lexical features from a raw candidate text string.
    pub fn from_text(raw: &str) -> Self {
        let txt = raw.trim();
        let tlow = txt.to_lowercase();
        let count = txt.chars().count();
        let char_count = count.min(u16::MAX as usize) as u16;
        let has_copy = tlow.contains("复制") || tlow.contains("copy");
        let has_copied = tlow.contains("已复制") || tlow.contains("copied");
        let has_check_glyph = txt.chars().any(|c| matches!(c, '✓' | '✔'));
        let has_check_upper_v = has_check_glyph || txt.contains('V');
        let has_copy_check =
            has_copied && tlow.chars().any(|c| matches!(c, '✓' | '✔' | 'v'));
        Self {
            char_count,
            is_empty: count == 0,
            kw_search: contains_any(&tlow, KW_SEARCH),
            kw_agree: contains_any(&tlow, KW_AGREE),
            kw_cancel: contains_any(&tlow, KW_CANCEL),
            kw_deny: contains_any(&tlow, KW_DENY),
            kw_send: contains_any(&tlow, KW_SEND),
            kw_close: contains_any(&tlow, KW_CLOSE),
            has_shortcut: ["⌘", "⌥", "⌃", "⇧", "fn"].iter().any(|s| txt.contains(s)),
            has_ellipsis: txt.contains("...") || txt.contains('…'),
            has_check_glyph,
            has_check_upper_v,
            has_digit: txt.chars().any(|c| c.is_ascii_digit()),
            has_copy,
            has_copied,
            has_copy_check,
        }
    }

    #[inline]
    pub fn base_slots8(&self) -> [f64; 8] {
        [
            b2f(self.is_empty),
            (self.char_count.min(30) as f64) / 30.0,
            b2f(self.kw_search),
            b2f(self.kw_agree),
            b2f(self.kw_cancel),
            b2f(self.kw_deny),
            b2f(self.kw_send),
            b2f(self.kw_close),
        ]
    }
}

#[inline]
fn b2f(b: bool) -> f64 {
    if b { 1.0 } else { 0.0 }
}

/// Replace NaN with 0.0, +inf with 1.0, -inf with -1.0 (matches `np.nan_to_num`).
#[inline]
pub fn sanitize_vec64(v: &mut [f64; 64]) {
    for x in v.iter_mut() {
        if x.is_nan() {
            *x = 0.0;
        } else if *x == f64::INFINITY {
            *x = 1.0;
        } else if *x == f64::NEG_INFINITY {
            *x = -1.0;
        }
    }
}

/// Project an embedding into normalized 20-dim PCA coordinates (`clip(z, -4, 4) / 4`), returning error on shape mismatch.
pub fn try_project_pca_20(emb: &[f64], pca: &PcaModel) -> Result<[f64; PCA_OUT_DIM], &'static str> {
    if emb.len() != pca.in_dim {
        return Err("PCA_INPUT_DIM_MISMATCH");
    }
    if pca.out_dim != PCA_OUT_DIM
        || pca.components.len() != PCA_OUT_DIM
        || pca.scales.len() != PCA_OUT_DIM
    {
        return Err("PCA_MODEL_DIM_MISMATCH");
    }
    if emb.iter().any(|x| !x.is_finite()) {
        return Err("PCA_NON_FINITE_INPUT");
    }
    let mut out = [0.0f64; PCA_OUT_DIM];
    for (k, out_slot) in out.iter_mut().enumerate() {
        let comp = &pca.components[k];
        if comp.len() != pca.in_dim {
            return Err("PCA_COMPONENT_ROW_MISMATCH");
        }
        let scale = pca.scales[k];
        if !scale.is_finite() || scale == 0.0 {
            return Err("PCA_INVALID_SCALE");
        }
        let mut dot = 0.0f64;
        for j in 0..pca.in_dim {
            dot += (emb[j] - pca.mean[j]) * comp[j];
        }
        let z = dot / scale;
        if !z.is_finite() {
            return Err("PCA_NON_FINITE_OUTPUT");
        }
        *out_slot = z.clamp(-PCA_CLIP, PCA_CLIP) / PCA_CLIP;
    }
    Ok(out)
}

/// Project an embedding into normalized 20-dim PCA coordinates (`gui_pipeline.py:project_pca`).
pub fn project_pca_20(emb: &[f64], pca: &PcaModel) -> [f64; PCA_OUT_DIM] {
    try_project_pca_20(emb, pca).expect("project_pca_20 input/model contract violation")
}

/// Base 64-dim encoder matching `gui_pipeline.py:encode_64d`.
///
/// Layout:
/// - `0..8`: target role one-hot (`role_idx`)
/// - `8..20`: window-normalized geometry (`geom12`)
/// - `20..28`: visual / color / edge stats (`vis8`)
/// - `28..36`: neighborhood context flags (`src_flags`)
/// - `36..44`: OCR lexical stats & keyword buckets (`ocr_flags.base_slots8()`)
/// - `44..64`: 20-dim DINOv2 PCA projection (`vit20`)
pub fn encode_base_64(
    role_idx: usize,
    geom12: [f64; 12],
    vis8: [f64; 8],
    ocr_flags: &OcrFeat16,
    src_flags: [f64; 8],
    vit20: [f64; 20],
) -> [f64; 64] {
    let mut vec = [0.0f64; 64];
    if role_idx < 8 {
        vec[role_idx] = 1.0;
    }
    vec[8..20].copy_from_slice(&geom12);
    vec[20..28].copy_from_slice(&vis8);
    vec[28..36].copy_from_slice(&src_flags);
    vec[36..44].copy_from_slice(&ocr_flags.base_slots8());
    vec[44..64].copy_from_slice(&vit20);
    sanitize_vec64(&mut vec);
    vec
}

/// Inject Stage-2 button co-occurrence relational features into slots `5..=7`
/// (`hier_infer.py:encode_fine_button_relational_matrix`).
#[inline]
pub fn encode_with_button_rel(
    mut base: [f64; 64],
    group_size_norm: f64,
    rel_accent: f64,
    rel_pos: f64,
) -> [f64; 64] {
    base[5] = group_size_norm;
    base[6] = rel_accent;
    base[7] = rel_pos;
    sanitize_vec64(&mut base);
    base
}

/// Extended widget 64-dim encoder matching `item2_pipeline.py:encode_ext_widget_64d`.
///
/// Layout:
/// - `0..4`: class one-hot (`dropdown_select`, `toggle_checkbox`, `tab_item`, `menu_item`)
/// - `4..8`: `[has_chev, has_thumb, peers_n, in_pop]`
/// - `8..20`: `geom12` (`rx, ry, rw, rh, rcx, rcy, aspect_div16, area_r, d_left, d_right, d_top, d_bot`)
/// - `20..28`: `[mean_g, mean_sat, accent, edge, left_l - right_l, contrast, p10, p90]`
/// - `28..36`: `[h_peers_norm, v_peers_norm, is_small_sq, is_pill_tog, is_menu_w, is_right_side, is_top_half, is_left_col]`
/// - `36..44`: OCR flags matching lines 529-538 of `item2_pipeline.py`
/// - `44..64`: `vit20`
#[allow(clippy::too_many_arguments)]
pub fn encode_item2_ext_64(
    cls_idx: usize,
    shape_cues4: [f64; 4],
    geom12: [f64; 12],
    vis8: [f64; 8],
    ctx8: [f64; 8],
    ocr_flags: &OcrFeat16,
    rcx: f64,
    vit20: [f64; 20],
) -> [f64; 64] {
    let mut vec = [0.0f64; 64];
    if cls_idx < 4 {
        vec[cls_idx] = 1.0;
    }
    vec[4..8].copy_from_slice(&shape_cues4);
    vec[8..20].copy_from_slice(&geom12);
    vec[20..28].copy_from_slice(&vis8);
    vec[28..36].copy_from_slice(&ctx8);
    let len = ocr_flags.char_count as usize;
    vec[36..44].copy_from_slice(&[
        b2f(ocr_flags.is_empty),
        (len.min(24) as f64) / 24.0,
        b2f(ocr_flags.has_shortcut),
        b2f(ocr_flags.has_ellipsis),
        b2f(ocr_flags.has_check_upper_v && len <= 14),
        b2f(len > 0 && len <= 8),
        b2f(ocr_flags.has_digit),
        b2f(rcx >= 0.55 && len > 0),
    ]);
    vec[44..64].copy_from_slice(&vit20);
    sanitize_vec64(&mut vec);
    vec
}

/// Widget state 64-dim encoder matching `item2_pipeline.py:encode_widget_state_64d`.
///
/// Layout:
/// - `0..4`: state one-hot (`focused`, `disabled`, `selected`, `checked`)
/// - `4..8`: `[focus_sig, contrast, in_minus_peer_l + in_minus_peer_a * 2.0, chk_on]`
/// - `8..20`: `geom12`
/// - `20..28`: `[p10, p50, p90, mean_sat, accent, edge, left_l, right_l]`
/// - `28..36`: `[mean_g - ring_l, mean_sat - ring_s, in_minus_peer_l, in_minus_peer_a, in_minus_peer_c, has_peers, is_toggle_sz, is_wide_row]`
/// - `36..44`: `[is_empty, len_norm24, p10_ge_048, p10_le_025, accent_on, bright_active_tab, gray_selected_row, in_popover]`
/// - `44..64`: `vit20`
#[allow(clippy::too_many_arguments)]
pub fn encode_widget_state_64(
    state_idx: usize,
    state_cues4: [f64; 4],
    geom12: [f64; 12],
    vis8: [f64; 8],
    ctx8: [f64; 8],
    ocr_flags: &OcrFeat16,
    visual_state_cues6: [f64; 6],
    vit20: [f64; 20],
) -> [f64; 64] {
    let mut vec = [0.0f64; 64];
    if state_idx < 4 {
        vec[state_idx] = 1.0;
    }
    vec[4..8].copy_from_slice(&state_cues4);
    vec[8..20].copy_from_slice(&geom12);
    vec[20..28].copy_from_slice(&vis8);
    vec[28..36].copy_from_slice(&ctx8);
    vec[36] = b2f(ocr_flags.is_empty);
    vec[37] = (ocr_flags.char_count.min(24) as f64) / 24.0;
    vec[38..44].copy_from_slice(&visual_state_cues6);
    vec[44..64].copy_from_slice(&vit20);
    sanitize_vec64(&mut vec);
    vec
}

/// Slider 64-dim encoder matching `slider_pipeline.py:encode_slider_64d`.
///
/// Layout:
/// - `0..4`: `[is_h, is_v, has_thumb, is_dual]`
/// - `4..8`: `[prom, thinness, min(1, blue_r * 6), tick_sig]`
/// - `8..20`: `geom12` (`aspect = min(max(w,h)/min(w,h), 28)/28`)
/// - `20..28`: `[mean_g, mean_sat, blue_r, green_r, contrast, edge_r, luma_dev, green_ge_004]`
/// - `28..36`: `[min(n_thumbs,2)/2, thumb_kind, has_right_pad, near_edge_scrollbar, has_label, has_readout_near, parallel_peers_norm, disabled_cue]`
/// - `36..44`: `[has_pct_num, has_time, has_minmax, label_len_norm20, in_body, in_top, is_dark_bg, mid_std]`
/// - `44..64`: `vit20`
pub fn encode_slider_64(
    head4: [f64; 4],
    slider_cues4: [f64; 4],
    geom12: [f64; 12],
    vis8: [f64; 8],
    ctx8: [f64; 8],
    ocr_tail8: [f64; 8],
    vit20: [f64; 20],
) -> [f64; 64] {
    let mut vec = [0.0f64; 64];
    vec[0..4].copy_from_slice(&head4);
    vec[4..8].copy_from_slice(&slider_cues4);
    vec[8..20].copy_from_slice(&geom12);
    vec[20..28].copy_from_slice(&vis8);
    vec[28..36].copy_from_slice(&ctx8);
    vec[36..44].copy_from_slice(&ocr_tail8);
    vec[44..64].copy_from_slice(&vit20);
    sanitize_vec64(&mut vec);
    vec
}

/// Copy-icon 64-dim encoder matching `copy_icon_pipeline.py:encode_copy_icon_64d`.
///
/// Layout:
/// - `0..2`: class one-hot (`copy_idle`, `copy_success`)
/// - `2..8`: `[min(1, green_frac*5), check_asym, hv_ratio, ur - ll, is_pill, has_copy_or_copied]`
/// - `8..20`: `geom12` (`aspect_div4`, `area_r_x10_cap1`)
/// - `20..28`: `[fg_delta, ink_density, mean_sat, green_frac, blue_frac, horiz_f, vert_f, diag_f]`
/// - `28..36`: `[row_peers_norm6, is_leftmost, rank_norm, near_right, ry_ge_020, is_dark, is_sq, min(1, ink_density*3)]`
/// - `36..44`: `[has_copy, has_copied, has_copy_check, is_empty, len_norm12, near_code_lang, cx_in_band, cy_ge_045]`
/// - `44..64`: `vit20`
#[allow(clippy::too_many_arguments)]
pub fn encode_copy_icon_64(
    cls_idx: usize,
    copy_cues6: [f64; 6],
    geom12: [f64; 12],
    vis8: [f64; 8],
    ctx8: [f64; 8],
    ocr_flags: &OcrFeat16,
    near_code_lang: f64,
    cx_in_band: f64,
    cy_ge_045: f64,
    vit20: [f64; 20],
) -> [f64; 64] {
    let mut vec = [0.0f64; 64];
    if cls_idx < 2 {
        vec[cls_idx] = 1.0;
    }
    vec[2..8].copy_from_slice(&copy_cues6);
    vec[8..20].copy_from_slice(&geom12);
    vec[20..28].copy_from_slice(&vis8);
    vec[28..36].copy_from_slice(&ctx8);
    vec[36..44].copy_from_slice(&[
        b2f(ocr_flags.has_copy),
        b2f(ocr_flags.has_copied),
        b2f(ocr_flags.has_copy_check),
        b2f(ocr_flags.is_empty),
        (ocr_flags.char_count.min(12) as f64) / 12.0,
        near_code_lang,
        cx_in_band,
        cy_ge_045,
    ]);
    vec[44..64].copy_from_slice(&vit20);
    sanitize_vec64(&mut vec);
    vec
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ocr_feat_char_count_uses_unicode_chars_and_keywords() {
        let f = OcrFeat16::from_text("  文件搜索确认  ");
        assert_eq!(f.char_count, 6);
        assert!(!f.is_empty);
        assert!(f.kw_search);
        assert!(f.kw_agree);
        assert!(!f.kw_cancel);
        assert!((f.base_slots8()[1] - 0.2).abs() < 1e-12);

        let cp = OcrFeat16::from_text("已复制 ✓");
        assert!(cp.has_copy);
        assert!(cp.has_copied);
        assert!(cp.has_copy_check);
        assert!(cp.has_check_glyph);
    }

    #[test]
    fn encode_base_and_button_rel_match_exact_slots() {
        let geom = [0.1, 0.2, 0.3, 0.05, 0.25, 0.225, 0.3, 0.015, 0.1, 0.6, 0.2, 0.75];
        let vis = [0.01, 0.02, 0.03, 0.4, 0.5, 0.6, 1.0, 0.25];
        let ctx = [0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 1.0];
        let mut vit = [0.0; 20];
        vit[0] = 0.75;
        vit[19] = -0.5;
        let ocr = OcrFeat16::from_text("确定");

        let base = encode_base_64(2, geom, vis, &ocr, ctx, vit);
        assert_eq!(base[2], 1.0);
        assert_eq!(base[5], 0.0);
        assert_eq!(base[8..20], geom);
        assert_eq!(base[20..28], vis);
        assert_eq!(base[28..36], ctx);
        assert_eq!(base[39], 1.0); // kw_agree
        assert_eq!(base[44], 0.75);
        assert_eq!(base[63], -0.5);

        let rel = encode_with_button_rel(base, 0.333, 0.5, 1.0);
        assert_eq!(rel[5], 0.333);
        assert_eq!(rel[6], 0.5);
        assert_eq!(rel[7], 1.0);
        assert_eq!(rel[2], 1.0);
    }

    #[test]
    fn pca_projection_clips_and_rejects_bad_dims() {
        let mut mean = vec![0.0; 384];
        mean[0] = 1.0;
        let mut comps = vec![vec![0.0; 384]; 20];
        comps[0][0] = 2.0;
        comps[1][1] = 1.0;
        let scales = vec![0.5; 20];
        let pca = PcaModel {
            mean,
            components: comps,
            scales,
            out_dim: 20,
            in_dim: 384,
        };
        let mut emb = vec![0.0; 384];
        emb[0] = 10.0; // (10 - 1) * 2 / 0.5 = 36 -> clips to 4 -> /4 = 1.0
        emb[1] = 0.5; // (0.5 - 0) * 1 / 0.5 = 1 -> /4 = 0.25
        let proj = project_pca_20(&emb, &pca);
        assert!((proj[0] - 1.0).abs() < 1e-12);
        assert!((proj[1] - 0.25).abs() < 1e-12);
        assert_eq!(try_project_pca_20(&[0.0; 4], &pca), Err("PCA_INPUT_DIM_MISMATCH"));
    }

    #[test]
    fn sanitize_replaces_nan_and_infinities() {
        let mut v = [0.0; 64];
        v[0] = f64::NAN;
        v[1] = f64::INFINITY;
        v[2] = f64::NEG_INFINITY;
        sanitize_vec64(&mut v);
        assert_eq!(v[0], 0.0);
        assert_eq!(v[1], 1.0);
        assert_eq!(v[2], -1.0);
    }

    #[test]
    fn parses_real_pca_models_when_weights_present() {
        let root = std::env::var("NN_CU_WEIGHTS_ROOT")
            .unwrap_or_else(|_| "/Volumes/extension/code/NNAnything/training/weights/computer-use".to_string());
        let root_path = std::path::Path::new(&root);
        if !root_path.exists() {
            return;
        }
        let pca_files = [
            "track1_flat/vit-pca-20d.json",
            "track1_flat/vit-pca-20d-v2.json",
            "track1_flat/vit-pca-20d-v3.json",
            "track2_hierarchical/pca/vit-pca-20d-v4.json",
            "track2_hierarchical/pca/vit-pca-20d-v5.json",
            "track2_hierarchical/pca/vit-pca-20d-v6.json",
            "track2_hierarchical/pca/vit-pca-20d-v7.json",
        ];
        for rel in pca_files {
            let p = root_path.join(rel);
            let txt = std::fs::read_to_string(&p)
                .unwrap_or_else(|e| panic!("failed to read {}: {e}", p.display()));
            let pca = PcaModel::from_json(&txt)
                .unwrap_or_else(|e| panic!("failed to parse {}: {e}", p.display()));
            assert_eq!(pca.out_dim, 20);
            assert_eq!(pca.in_dim, 384);
            let emb: Vec<f64> = (0..384).map(|i| ((i as f64) * 0.013).sin()).collect();
            let proj = try_project_pca_20(&emb, &pca).expect("valid projection");
            assert!(proj.iter().all(|v| v.is_finite() && *v >= -1.0 && *v <= 1.0));
            if rel == "track2_hierarchical/pca/vit-pca-20d-v6.json" {
                let expected_head = [
                    0.823585987329285,
                    0.437463992644354,
                    -0.346395039727658,
                    0.065939112619966,
                    -0.22575787831716,
                ];
                let expected_tail = [-1.0, 1.0, 1.0];
                let mut max_err = 0.0f64;
                for (a, b) in proj[..5].iter().zip(expected_head.iter()) {
                    max_err = max_err.max((a - b).abs());
                    assert!((a - b).abs() < 1e-12, "PCA v6 head mismatch: {a} vs {b}");
                }
                for (a, b) in proj[17..20].iter().zip(expected_tail.iter()) {
                    max_err = max_err.max((a - b).abs());
                    assert!((a - b).abs() < 1e-12, "PCA v6 tail mismatch: {a} vs {b}");
                }
                eprintln!("PCA_V6_PARITY_OK max_abs_err={max_err:.3e}");
            }
        }
    }
}
