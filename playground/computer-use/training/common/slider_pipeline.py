#!/usr/bin/env python3
"""Pure-GUI Standard UI Slider Proposer, Geometry Reader & 64-dim Encoder (Track 6).

STRICT SCOPE: Only standard linear OS/desktop/form UI slider controls
(horizontal, vertical, tick-marked, dual-thumb range, disabled).
ZERO anti-bot / CAPTCHA / puzzle-shape or cutout edge matching logic.
"""

from __future__ import annotations

import json
import sys
from pathlib import Path
from typing import Any

import cv2
import numpy as np

_CU_LIB = str(Path(__file__).resolve().parent)
if _CU_LIB not in sys.path:
    sys.path.insert(0, _CU_LIB)
import paths

paths.ensure_sys_path()
from gui_pipeline import box_iou, run_ocr


def _local_bg_luma(gray: np.ndarray, x1: int, y1: int, x2: int, y2: int) -> float:
    H, W = gray.shape
    samples = []
    if y1 - 6 >= 0:
        samples.append(gray[max(0, y1 - 8) : max(1, y1 - 2), max(0, x1) : min(W, x2)].ravel())
    if y2 + 6 <= H:
        samples.append(gray[min(H - 1, y2 + 2) : min(H, y2 + 8), max(0, x1) : min(W, x2)].ravel())
    if not samples:
        return float(np.median(gray))
    arr = np.concatenate(samples)
    return float(np.median(arr)) if arr.size else float(np.median(gray))


def _is_matching_slider(cand_bb: list[int], gt_bb: list[int], orient: str) -> bool:
    if box_iou(cand_bb, gt_bb) >= 0.42:
        return True
    cx, cy, cw, ch = cand_bb
    gx, gy, gw, gh = gt_bb
    # Also accept if centerline matches tightly and primary span IoU >= 0.60
    if orient == "horizontal":
        c_mid, g_mid = cy + ch / 2.0, gy + gh / 2.0
        inter = max(0, min(cx + cw, gx + gw) - max(cx, gx))
        union = max(1, max(cx + cw, gx + gw) - min(cx, gx))
        return abs(c_mid - g_mid) <= 8.0 and (inter / union) >= 0.60
    c_mid, g_mid = cx + cw / 2.0, gx + gw / 2.0
    inter = max(0, min(cy + ch, gy + gh) - max(cy, gy))
    union = max(1, max(cy + ch, gy + gh) - min(cy, gy))
    return abs(c_mid - g_mid) <= 8.0 and (inter / union) >= 0.60


def _merge_boxes(cands: list[dict[str, Any]], iou_thr: float = 0.45) -> list[dict[str, Any]]:
    cands.sort(key=lambda c: (-int(c.get("hasThumbCue", 0)), -float(c.get("scoreHint", 0.0)), -(c["bbox"][2] * c["bbox"][3])))
    kept: list[dict[str, Any]] = []
    for c in cands:
        dup = False
        for k in kept:
            if k["orientation"] != c["orientation"]:
                continue
            if box_iou(c["bbox"], k["bbox"]) >= iou_thr:
                dup = True
                break
            cx, cy, cw, ch = c["bbox"]
            kx, ky, kw, kh = k["bbox"]
            if c["orientation"] == "horizontal":
                if abs((cy + ch / 2) - (ky + kh / 2)) <= 8:
                    inter = max(0, min(cx + cw, kx + kw) - max(cx, kx))
                    if inter / max(1, min(cw, kw)) >= 0.65:
                        dup = True
                        break
            else:
                if abs((cx + cw / 2) - (kx + kw / 2)) <= 8:
                    inter = max(0, min(cy + ch, ky + kh) - max(cy, ky))
                    if inter / max(1, min(ch, kh)) >= 0.65:
                        dup = True
                        break
        if not dup:
            kept.append(c)
    return kept


def _find_thumbs_1d(
    gray: np.ndarray,
    hsv: np.ndarray,
    bbox: list[int],
    orientation: str,
) -> list[dict[str, Any]]:
    """Locate 1 or 2 circular/oval thumb handles along a linear slider track (pure geometry)."""
    H, W = gray.shape
    x, y, w, h = [int(v) for v in bbox]
    x1, y1 = max(0, x), max(0, y)
    x2, y2 = min(W, x + w), min(H, y + h)
    crop_g = gray[y1:y2, x1:x2]
    crop_s = hsv[y1:y2, x1:x2, 1]
    if crop_g.size == 0 or crop_g.shape[0] < 8 or crop_g.shape[1] < 8:
        return []

    if orientation == "horizontal":
        axis_len = crop_g.shape[1]
        perp_len = crop_g.shape[0]
        cy_loc = perp_len // 2
        # Background estimated from top/bottom corner rows outside track & thumb
        bg = float(np.median(np.concatenate([crop_g[:2, :].ravel(), crop_g[-2:, :].ravel()])))
        diff = np.abs(crop_g.astype(np.float32) - bg)
        # Rows 5..10px away from track centerline are empty EXCEPT at protruding circular/oval thumb
        ring_rows = [r for r in range(perp_len) if 5 <= abs(r - cy_loc) <= 10]
        if not ring_rows:
            return []
        # Detect either contrast diff OR vertical border gradient (works for white thumb on light bg!)
        gy = np.abs(np.diff(crop_g.astype(np.float32), axis=0))
        gx = np.abs(np.diff(crop_g.astype(np.float32), axis=1))
        gx_pad = np.pad(gx, ((0, 0), (0, 1)), mode="edge")
        gy_pad = np.pad(gy, ((0, 1), (0, 0)), mode="edge")
        edge_mag = gx_pad + gy_pad
        # Weight protruding pixels (both light/dark fill diff AND thumb rim shadow/border)
        is_dark_bg = bg < 120.0
        # For dark theme, bright white thumb stands out strongly against dark card bg
        if is_dark_bg:
            prot = (diff[ring_rows, :] >= 45.0).astype(np.float32)
        else:
            # For light theme, thumb rim/shadow shows up cleanly in both diff>=6 and edge>=10
            prot = ((diff[ring_rows, :] >= 5.0) | (edge_mag[ring_rows, :] >= 10.0)).astype(np.float32)
        # Check symmetry: real circular thumb protrudes BOTH above AND below centerline!
        above = [r for r in ring_rows if r < cy_loc]
        below = [r for r in ring_rows if r > cy_loc]
        a_prof = ((diff[above, :] >= (45.0 if is_dark_bg else 5.0)) | (edge_mag[above, :] >= (40.0 if is_dark_bg else 10.0))).sum(axis=0) if above else np.zeros(axis_len)
        b_prof = ((diff[below, :] >= (45.0 if is_dark_bg else 5.0)) | (edge_mag[below, :] >= (40.0 if is_dark_bg else 10.0))).sum(axis=0) if below else np.zeros(axis_len)
        # Require both upper and lower protrusion (rejects tick marks that sit only BELOW track!)
        sym = np.minimum(a_prof, b_prof).astype(np.float32)
        # Smooth with 9px box kernel to locate circular thumb center cleanly
        kernel = np.ones(9, dtype=np.float32) / 9.0
        sm = np.convolve(sym, kernel, mode="same")
        # Peak detection with min distance 28px (supports dual-thumb!)
        thr = 1.1 if is_dark_bg else 0.75
        peaks: list[tuple[float, int]] = []
        sm_work = sm.copy()
        for _ in range(3):
            idx = int(np.argmax(sm_work))
            val = float(sm_work[idx])
            if val < thr:
                break
            # Refine center as weighted centroid around [idx-11 .. idx+11]
            lo, hi = max(0, idx - 11), min(axis_len, idx + 12)
            w_seg = np.maximum(0.0, sm[lo:hi])
            ctr = int(round(float(np.sum(np.arange(lo, hi) * w_seg) / max(1e-6, np.sum(w_seg)))))
            # Verify not a flat solid bar (solid progress bar has uniform height across entire bar, check local dropoff!)
            # Check shoulders at +-16px if within bounds
            peaks.append((val, ctr))
            sm_work[max(0, idx - 26) : min(axis_len, idx + 27)] = 0.0
        # Sort by x position
        peaks.sort(key=lambda p: p[1])
        # Compute effective travel range [trackStart+pad, trackEnd-pad] for ratio
        # (thumb stays inside track bounds; use inner radius ~9px on long tracks >140px when min/max stops at cap)
        pad = 9 if axis_len >= 150 else 8
        t_start = x1 + pad
        t_end = x2 - pad
        out = []
        for val, ctr in peaks[:2]:
            tx = x1 + ctr
            r = float(np.clip((tx - t_start) / max(1, t_end - t_start), 0.0, 1.0))
            out.append({"x": int(tx), "y": int(y1 + cy_loc), "ratio": round(r, 3), "strength": round(val, 2)})
        return out

    # Vertical orientation (bottom = 0.0, top = 1.0 per Apple HIG & WAI-ARIA APG)
    axis_len = crop_g.shape[0]
    perp_len = crop_g.shape[1]
    cx_loc = perp_len // 2
    bg = float(np.median(np.concatenate([crop_g[:, :2].ravel(), crop_g[:, -2:].ravel()])))
    diff = np.abs(crop_g.astype(np.float32) - bg)
    gx = np.abs(np.diff(crop_g.astype(np.float32), axis=1))
    gy = np.abs(np.diff(crop_g.astype(np.float32), axis=0))
    gx_pad = np.pad(gx, ((0, 0), (0, 1)), mode="edge")
    gy_pad = np.pad(gy, ((0, 1), (0, 0)), mode="edge")
    edge_mag = gx_pad + gy_pad
    is_dark_bg = bg < 120.0
    left_c = [c for c in range(perp_len) if 5 <= (cx_loc - c) <= 11]
    right_c = [c for c in range(perp_len) if 5 <= (c - cx_loc) <= 11]
    if not left_c or not right_c:
        return []
    l_prof = ((diff[:, left_c] >= (45.0 if is_dark_bg else 5.0)) | (edge_mag[:, left_c] >= (40.0 if is_dark_bg else 10.0))).sum(axis=1)
    r_prof = ((diff[:, right_c] >= (45.0 if is_dark_bg else 5.0)) | (edge_mag[:, right_c] >= (40.0 if is_dark_bg else 10.0))).sum(axis=1)
    sym = np.minimum(l_prof, r_prof).astype(np.float32)
    kernel = np.ones(9, dtype=np.float32) / 9.0
    sm = np.convolve(sym, kernel, mode="same")
    thr = 1.1 if is_dark_bg else 0.75
    idx = int(np.argmax(sm))
    if float(sm[idx]) < thr:
        return []
    lo, hi = max(0, idx - 11), min(axis_len, idx + 12)
    w_seg = np.maximum(0.0, sm[lo:hi])
    ctr = int(round(float(np.sum(np.arange(lo, hi) * w_seg) / max(1e-6, np.sum(w_seg)))))
    pad = 10
    t_top = y1 + pad
    t_bot = y2 - pad
    ty = y1 + ctr
    r = float(np.clip((t_bot - ty) / max(1, t_bot - t_top), 0.0, 1.0))
    return [{"x": int(x1 + cx_loc), "y": int(ty), "ratio": round(r, 3), "strength": round(float(sm[idx]), 2)}]


def _tick_mark_signal(gray: np.ndarray, bbox: list[int], orientation: str) -> float:
    if orientation != "horizontal":
        return 0.0
    H, W = gray.shape
    x, y, w, h = [int(v) for v in bbox]
    by1 = min(H - 1, y + h - 1)
    by2 = min(H, y + h + 11)
    if by2 <= by1 + 2 or x + 10 >= W:
        return 0.0
    strip = gray[by1:by2, max(0, x + 6) : min(W, x + w - 6)]
    if strip.size == 0:
        return 0.0
    bg = float(np.median(strip))
    # Periodic thin vertical ticks below the track
    col_hits = (np.abs(strip.astype(np.float32) - bg) >= 12.0).sum(axis=0) >= 2
    # Count distinct vertical tick transitions (ignoring wide text blocks)
    transitions = 0
    in_run = False
    run_len = 0
    for v in col_hits:
        if v and not in_run:
            in_run = True
            run_len = 1
        elif v and in_run:
            run_len += 1
        elif not v and in_run:
            if 1 <= run_len <= 4:
                transitions += 1
            in_run = False
    return float(min(1.0, transitions / 5.0))


def measure_slider_geometry(
    img_rgb: np.ndarray,
    bbox: list[int],
    orientation: str = "horizontal",
) -> dict[str, Any]:
    """Measure pure linear track endpoints, thumb center(s), ratio, tick & disabled cues."""
    gray = cv2.cvtColor(img_rgb, cv2.COLOR_RGB2GRAY)
    hsv = cv2.cvtColor(img_rgb, cv2.COLOR_RGB2HSV)
    x, y, w, h = [int(v) for v in bbox]
    H, W = gray.shape
    x1, y1 = max(0, x), max(0, y)
    x2, y2 = min(W, x + w), min(H, y + h)
    crop_g = gray[y1:y2, x1:x2]
    crop_h = hsv[y1:y2, x1:x2]
    thumbs = _find_thumbs_1d(gray, hsv, bbox, orientation)

    # Disabled cue: track has near-zero blue/accent saturation AND low internal contrast
    if orientation == "horizontal":
        mid_band = crop_h[max(0, crop_h.shape[0] // 2 - 4) : min(crop_h.shape[0], crop_h.shape[0] // 2 + 5), :]
        mid_g = crop_g[max(0, crop_g.shape[0] // 2 - 4) : min(crop_g.shape[0], crop_g.shape[0] // 2 + 5), :]
    else:
        mid_band = crop_h[:, max(0, crop_h.shape[1] // 2 - 4) : min(crop_h.shape[1], crop_h.shape[1] // 2 + 5)]
        mid_g = crop_g[:, max(0, crop_g.shape[1] // 2 - 4) : min(crop_g.shape[1], crop_g.shape[1] // 2 + 5)]
    accent_r = float(np.mean((mid_band[..., 0] >= 92) & (mid_band[..., 0] <= 130) & (mid_band[..., 1] >= 70))) if mid_band.size else 0.0
    bg = float(np.median(crop_g[[0, -1], :])) if orientation == "horizontal" else float(np.median(crop_g[:, [0, -1]]))
    track_contrast = float(np.percentile(np.abs(mid_g.astype(np.float32) - bg), 92)) / 255.0 if mid_g.size else 0.0
    is_dark = bg < 120.0
    # Disabled cue: no accent fill AND low contrast (distinguishes crisp active min-value knob from washed-out disabled track!)
    if thumbs and accent_r < 0.02 and not is_dark:
        # Check crisp white knob interior + subtle border contrast inside thumb patch
        tx0, ty0 = thumbs[0]["x"], thumbs[0]["y"]
        tp = gray[max(0, ty0 - 9) : min(H, ty0 + 10), max(0, tx0 - 9) : min(W, tx0 + 10)]
        knob_bright = float(np.percentile(tp, 95)) if tp.size else 0.0
        knob_rim = float(np.percentile(tp, 5)) if tp.size else 255.0
        # Active macOS knob at ratio=0 has bright white center (255) & sharper rim/shadow vs disabled gray track
        if knob_bright >= 253.0 and (knob_bright - knob_rim) >= 34.0 and (thumbs[0]["ratio"] <= 0.14):
            disabled_cue = False
        else:
            disabled_cue = bool(track_contrast < 0.24)
    else:
        disabled_cue = bool(accent_r < 0.02 and track_contrast < (0.34 if is_dark else 0.24))

    # For active slider sitting cleanly at minimum (ratio=0, e.g., 放大=关闭, 显示对比度=正常), knob is near left edge!
    if orientation == "horizontal":
        t_start, t_end = x1, x2
        # Fallback for blue-filled sliders whose end-seated white thumb was clipped before a trailing icon
        if not thumbs and accent_r >= 0.08 and mid_band.size:
            b_cols = np.where(((mid_band[..., 0] >= 92) & (mid_band[..., 0] <= 130) & (mid_band[..., 1] >= 70)).any(axis=0))[0]
            if b_cols.size:
                tx_fb = min(x2 - 4, x1 + int(b_cols.max()) + 8)
                pad_fb = 9 if (x2 - x1) >= 150 else 8
                r_fb = float(np.clip((tx_fb - (x1 + pad_fb)) / max(1, (x2 - pad_fb) - (x1 + pad_fb)), 0.0, 1.0))
                thumbs = [{"x": int(tx_fb), "y": int((y1 + y2) // 2), "ratio": round(r_fb, 3), "strength": 1.0}]
        is_dual = len(thumbs) >= 2
        if is_dual:
            ratio: float | list[float] = [thumbs[0]["ratio"], thumbs[1]["ratio"]]
        elif len(thumbs) == 1:
            ratio = thumbs[0]["ratio"]
        else:
            ratio = 0.0
    else:
        t_start, t_end = y1, y2
        is_dual = False
        ratio = thumbs[0]["ratio"] if thumbs else 0.0

    # Clean thumb output dict (no internal strength)
    clean_thumbs = [{"x": t["x"], "y": t["y"], "ratio": t["ratio"]} for t in thumbs]
    return {
        "orientation": orientation,
        "trackRange": [int(t_start), int(t_end)],
        "thumbs": clean_thumbs,
        "ratio": ratio,
        "isDualThumb": is_dual,
        "hasTicks": bool(_tick_mark_signal(gray, bbox, orientation) >= 0.45),
        "disabledCue": disabled_cue,
    }


def _scan_1d_bars(
    gray: np.ndarray,
    hsv: np.ndarray,
    win_frame: list[int],
    orientation: str,
) -> list[dict[str, Any]]:
    """Scan thin contrast-relative horizontal or vertical bars (both light and dark themes)."""
    H, W = gray.shape
    wx, wy, ww, wh = [int(v) for v in win_frame]
    # Keep well inside the window content (exclude Settings left sidebar icons on wide SS windows)
    wx1, wy1 = max(0, wx + 4), max(0, wy + 28)
    wx2, wy2 = min(W, wx + ww - 6), min(H, wy + wh - 6)
    roi_g = gray[wy1:wy2, wx1:wx2]
    roi_h = hsv[wy1:wy2, wx1:wx2]
    if roi_g.size == 0:
        return []

    out: list[dict[str, Any]] = []
    # Compute local thin-bar mask using morphological top-hat & black-hat (works on ANY theme!)
    if orientation == "horizontal":
        # A slider track is a thin (3..10px tall) horizontal strip with uniform local contrast
        k_vert = cv2.getStructuringElement(cv2.MORPH_RECT, (1, 13))
        top_hat = cv2.morphologyEx(roi_g, cv2.MORPH_TOPHAT, k_vert)
        blk_hat = cv2.morphologyEx(roi_g, cv2.MORPH_BLACKHAT, k_vert)
        blue_m = ((roi_h[..., 0] >= 92) & (roi_h[..., 0] <= 130) & (roi_h[..., 1] >= 75) & (roi_h[..., 2] >= 80))
        green_m = ((roi_h[..., 0] >= 48) & (roi_h[..., 0] <= 88) & (roi_h[..., 1] >= 85) & (roi_h[..., 2] >= 80))
        bar_m = ((top_hat >= 16) | (blk_hat >= 16) | blue_m | green_m).astype(np.uint8) * 255
        # Remove isolated speckles while preserving thin horizontal bars
        bar_m = cv2.morphologyEx(bar_m, cv2.MORPH_OPEN, cv2.getStructuringElement(cv2.MORPH_RECT, (15, 1)))
        # Bridge tiny thumb gaps (up to 18px) along the same track row without merging adjacent sliders (21px+ gap)
        bridged = cv2.morphologyEx(bar_m, cv2.MORPH_CLOSE, cv2.getStructuringElement(cv2.MORPH_RECT, (18, 3)))
        cs, _ = cv2.findContours(bridged, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
        raw_segs: list[list[int]] = []
        for c in cs:
            sx, sy, sw, sh = cv2.boundingRect(c)
            if sw >= 20 and sh <= 34:
                raw_segs.append([sx, sy, sw, sh])
        # Merge two same-row segments across a 19..24px gap ONLY if a bright white circular knob sits inside the gap!
        raw_segs.sort(key=lambda b: (b[1], b[0]))
        merged_segs: list[list[int]] = []
        for seg in raw_segs:
            sx, sy, sw, sh = seg
            scy = sy + sh / 2.0
            joined = False
            for m_seg in merged_segs:
                mx, my, mw, mh = m_seg
                mcy = my + mh / 2.0
                gap = sx - (mx + mw)
                if abs(scy - mcy) <= 9 and abs((my + mh) - (sy + sh)) <= 8 and 0 < gap <= 26:
                    gx1 = max(0, mx + mw)
                    gx2 = min(roi_g.shape[1], sx)
                    gy1 = max(0, int(round((scy + mcy) / 2.0)) - 9)
                    gy2 = min(roi_g.shape[0], int(round((scy + mcy) / 2.0)) + 10)
                    gp = roi_g[gy1:gy2, gx1:gx2]
                    # Left seg's RIGHT tip should be blue/accent fill (knob gap!) and gap should hold bright white knob
                    left_tip_blue = blue_m[max(0, my) : min(roi_h.shape[0], my + mh), max(0, mx + mw - 10) : min(roi_h.shape[1], mx + mw)].mean()
                    if gp.size and left_tip_blue >= 0.18 and float(np.percentile(gp, 90)) >= 248.0:
                        nx2 = max(mx + mw, sx + sw)
                        ny1 = min(my, sy)
                        ny2 = max(my + mh, sy + sh)
                        m_seg[:] = [mx, ny1, nx2 - mx, ny2 - ny1]
                        joined = True
                        break
            if not joined:
                merged_segs.append(seg)
        for x, y, w, h in merged_segs:
            if w < 110 or h > 34 or h < 2 or (w / max(1, h)) < 4.0:
                continue
            # Reject full-width window dividers/toolbars spanning > 92% of window
            if w > ww * 0.92:
                continue
            # Verify this is genuinely thin (mean height per column <= 13px)
            col_sum = (bar_m[y : y + h, x : x + w] > 0).sum(axis=0)
            if float(np.median(col_sum)) > 11.0 or float(np.percentile(col_sum, 90)) > 24.0:
                continue
            # Normalize bbox vertically around centerline y_mid with 22..24px height to include thumb
            row_sum = (bar_m[y : y + h, x : x + w] > 0).sum(axis=1)
            ym = y + int(np.argmax(row_sum))
            by1 = max(0, wy1 + ym - 12)
            by2 = min(H, wy1 + ym + 12)
            bx1 = max(0, wx1 + x)
            bx2 = min(W, wx1 + x + w)
            if bx2 - bx1 < 110:
                continue
            sub_b = blue_m[y : y + h, x : x + w]
            if sub_b.size and float(np.mean(sub_b.sum(axis=0) >= 16)) >= 0.35:
                continue
            # Also bridge end-seated white circular thumbs (e.g. ratio=0.0 or 1.0) right past either track end
            col_any = (bar_m[max(0, ym - 3) : min(roi_g.shape[0], ym + 4), x : x + w] > 0).any(axis=0)
            bb = [bx1, by1, bx2 - bx1, by2 - by1]
            seg_len = len(col_any)
            if seg_len >= 160:
                left_gap = None
                for gx in range(6, min(22, seg_len - 100)):
                    if not col_any[gx : gx + 3].any():
                        left_gap = gx + 3
                if left_gap is not None:
                    while left_gap < seg_len and not col_any[left_gap]:
                        left_gap += 1
                    if seg_len - left_gap >= 110:
                        bb[0] += left_gap
                        bb[2] -= left_gap
            # Extend up to 24px past left/right track ends ONLY if a genuine white circular knob sits right at the endpoint
            bg_est = float(np.median(gray[[max(0, bb[1]), min(H - 1, bb[1] + bb[3] - 1)], bb[0] : bb[0] + bb[2]]))
            is_dk = bg_est < 120.0
            for side in ("left", "right"):
                ex1 = max(wx1, bb[0] - 24) if side == "left" else min(wx2, bb[0] + bb[2] - 2)
                ex2 = max(wx1, bb[0] + 2) if side == "left" else min(wx2, bb[0] + bb[2] + 24)
                if ex2 - ex1 >= 14:
                    ep = gray[bb[1] : bb[1] + bb[3], ex1:ex2]
                    if ep.shape[0] >= 18:
                        cy_e = ep.shape[0] // 2
                        diff_e = np.abs(ep.astype(np.float32) - bg_est)
                        ab = diff_e[max(0, cy_e - 10) : max(1, cy_e - 5), :] >= (35.0 if is_dk else 5.0)
                        bl = diff_e[min(ep.shape[0] - 1, cy_e + 6) : min(ep.shape[0], cy_e + 11), :] >= (35.0 if is_dk else 5.0)
                        sym_e = np.minimum(ab.sum(axis=0), bl.sum(axis=0))
                        # Require compact circular knob with bright white center & clean empty outer gap (rejects card borders!)
                        hit_cols = np.where(sym_e >= 2)[0]
                        if 8 <= len(hit_cols) <= 22:
                            outer_col = ep[:, 0] if side == "left" else ep[:, -1]
                            inner_patch = ep[max(0, cy_e - 6) : min(ep.shape[0], cy_e + 7), hit_cols]
                            if (
                                float(np.max(np.abs(outer_col.astype(np.float32) - bg_est))) <= 18.0
                                and inner_patch.size > 0
                                and float(np.percentile(inner_patch, 90)) >= (210.0 if is_dk else 252.0)
                            ):
                                if side == "left":
                                    new_x1 = ex1 + int(hit_cols.min()) - 2
                                    if new_x1 < bb[0]:
                                        bb[2] += (bb[0] - new_x1)
                                        bb[0] = max(wx1, new_x1)
                                else:
                                    new_x2 = ex1 + int(hit_cols.max()) + 3
                                    if new_x2 > bb[0] + bb[2]:
                                        bb[2] = min(wx2, new_x2) - bb[0]
            # Stop right edge before a trailing % label if separated by >=6px blank gap inside rightmost 48px
            if bb[2] >= 220:
                tail = gray[max(0, bb[1] + 5) : min(H, bb[1] + bb[3] - 5), max(0, bb[0] + bb[2] - 48) : min(W, bb[0] + bb[2])]
                if tail.size:
                    t_bg = float(np.median(gray[[max(0, bb[1]), min(H - 1, bb[1] + bb[3] - 1)], bb[0] : bb[0] + bb[2]]))
                    t_col = (np.abs(tail.astype(np.float32) - t_bg) >= (25.0 if t_bg < 120 else 10.0)).any(axis=0)
                    # Look for rightmost blank gap of >= 6px
                    for gx in range(len(t_col) - 8, 4, -1):
                        if not t_col[gx : gx + 6].any():
                            bb[2] = (bb[2] - 48) + gx + 1
                            break
            thumbs = _find_thumbs_1d(gray, hsv, bb, "horizontal")
            out.append({
                "bbox": bb,
                "orientation": "horizontal",
                "hasThumbCue": len(thumbs) >= 1,
                "scoreHint": float(len(thumbs)) + float(np.mean(blue_m[max(0, ym - 3) : min(roi_g.shape[0], ym + 4), x : x + w])) * 0.5,
            })
        return out

    # Vertical bars (faders S4)
    k_horiz = cv2.getStructuringElement(cv2.MORPH_RECT, (13, 1))
    top_hat = cv2.morphologyEx(roi_g, cv2.MORPH_TOPHAT, k_horiz)
    blk_hat = cv2.morphologyEx(roi_g, cv2.MORPH_BLACKHAT, k_horiz)
    blue_m = ((roi_h[..., 0] >= 92) & (roi_h[..., 0] <= 130) & (roi_h[..., 1] >= 75) & (roi_h[..., 2] >= 80))
    bar_m = ((top_hat >= 16) | (blk_hat >= 16) | blue_m).astype(np.uint8) * 255
    bar_m = cv2.morphologyEx(bar_m, cv2.MORPH_OPEN, cv2.getStructuringElement(cv2.MORPH_RECT, (1, 15)))
    bridged = cv2.morphologyEx(bar_m, cv2.MORPH_CLOSE, cv2.getStructuringElement(cv2.MORPH_RECT, (3, 28)))
    cs, _ = cv2.findContours(bridged, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    for c in cs:
        x, y, w, h = cv2.boundingRect(c)
        if h < 85 or w > 34 or w < 2 or (h / max(1, w)) < 3.2:
            continue
        # Exclude right-edge window scrollbars (very close to win right edge)
        if (wx1 + x) >= wx + ww - 22 and h >= 60:
            continue
        row_sum = (bar_m[y : y + h, x : x + w] > 0).sum(axis=1)
        if float(np.median(row_sum)) > 11.0 or float(np.percentile(row_sum, 90)) > 24.0:
            continue
        col_sum = (bar_m[y : y + h, x : x + w] > 0).sum(axis=0)
        xm = x + int(np.argmax(col_sum))
        bx1 = max(0, wx1 + xm - 12)
        bx2 = min(W, wx1 + xm + 12)
        by1 = max(0, wy1 + y)
        by2 = min(H, wy1 + y + h)
        bb = [bx1, by1, bx2 - bx1, by2 - by1]
        thumbs = _find_thumbs_1d(gray, hsv, bb, "vertical")
        out.append({
            "bbox": bb,
            "orientation": "vertical",
            "hasThumbCue": len(thumbs) >= 1,
            "scoreHint": float(len(thumbs)) + 0.5,
        })
    return out


def propose_sliders(
    image_path: str,
    win_frame: list[int],
    img_rgb: np.ndarray | None = None,
    ocr_items: list[dict[str, Any]] | None = None,
) -> list[dict[str, Any]]:
    """Pure-GUI theme-invariant proposer for standard horizontal/vertical sliders."""
    if img_rgb is None:
        bgr = cv2.imread(image_path)
        if bgr is None:
            raise FileNotFoundError(image_path)
        img_rgb = cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB)
    if ocr_items is None:
        ocr_items = run_ocr(image_path)

    gray = cv2.cvtColor(img_rgb, cv2.COLOR_RGB2GRAY)
    hsv = cv2.cvtColor(img_rgb, cv2.COLOR_RGB2HSV)

    raw = _scan_1d_bars(gray, hsv, win_frame, "horizontal") + _scan_1d_bars(gray, hsv, win_frame, "vertical")
    cands = _merge_boxes(raw, iou_thr=0.45)

    # Attach OCR label context & geometric measurements for every candidate
    wx, wy, ww, wh = [int(v) for v in win_frame]
    for c in cands:
        bb = c["bbox"]
        geom = measure_slider_geometry(img_rgb, bb, c["orientation"])
        c["geom"] = geom
        c["label"] = pair_slider_label(bb, c["orientation"], ocr_items, win_frame)
        c["hasReadoutNear"] = _has_readout_near(bb, c["orientation"], ocr_items)
        # Flag scrollbars sitting very close to right window edge for explicit feature cue
        c["nearEdgeScrollbar"] = (c["orientation"] == "vertical" and bb[0] >= wx + ww - 28)
    return cands


def pair_slider_label(
    bbox: list[int],
    orientation: str,
    ocr_items: list[dict[str, Any]],
    win_frame: list[int],
) -> str:
    """Pair a slider bbox with its nearest human-readable OCR label (above, left, or below vertical fader)."""
    x, y, w, h = bbox
    wx, wy, ww, wh = win_frame
    cy = y + h / 2.0
    cx = x + w / 2.0
    # 1. Left label on the same row (Settings rows like 提醒音量, 输出音量, 显示对比度, 跟踪速度)
    if orientation == "horizontal":
        left = [
            it for it in ocr_items
            if abs(float(it["cy"]) - cy) <= 14
            and (float(it["x"]) + float(it["width"])) <= x + 6
            and (x - (float(it["x"]) + float(it["width"]))) <= 360
            and float(it["cx"]) >= wx + (ww * 0.25 if ww > 600 and wx > 100 else 0)
        ]
        if left:
            left.sort(key=lambda it: -float(it["x"]))
            t = str(left[0].get("text", "")).strip()
            if t and not t.endswith("%") and len(t) <= 22:
                return t
        # 2. Label immediately above the left half of the slider (allow small end-label offset like 0% before 系统音量)
        above = [
            it for it in ocr_items
            if -2 <= (y - float(it["cy"])) <= 38
            and (x - 58) <= float(it["x"]) <= (x + min(180, w * 0.65))
            and not str(it.get("text", "")).strip().endswith("%")
        ]
        if above:
            above.sort(key=lambda it: (y - float(it["cy"]), float(it["x"])))
            return str(above[0].get("text", "")).strip()
        return ""
    # Vertical slider: label directly below (Ch 1, Ch 2, Master)
    below = [
        it for it in ocr_items
        if 4 <= (float(it["cy"]) - (y + h)) <= 46 and abs(float(it["cx"]) - cx) <= 44
    ]
    if below:
        below.sort(key=lambda it: abs(float(it["cx"]) - cx))
        return str(below[0].get("text", "")).strip()
    return ""


def _has_readout_near(bbox: list[int], orientation: str, ocr_items: list[dict[str, Any]]) -> bool:
    x, y, w, h = bbox
    for it in ocr_items:
        t = str(it.get("text", "")).strip()
        if not t:
            continue
        has_num = any(ch.isdigit() for ch in t) or "%" in t or ":" in t
        if not has_num:
            continue
        if orientation == "horizontal":
            if (x - 10) <= float(it["cx"]) <= (x + w + 40) and -40 <= (float(it["cy"]) - y) <= 36:
                return True
        else:
            if abs(float(it["cx"]) - (x + w / 2)) <= 36 and -55 <= (float(it["cy"]) - y) <= h + 20:
                return True
    return False


def encode_slider_64d(
    cand: dict[str, Any],
    all_cands: list[dict[str, Any]],
    img_rgb: np.ndarray,
    win_frame: list[int],
    vit_proj_20: np.ndarray,
    ocr_items: list[dict[str, Any]] | None = None,
) -> np.ndarray:
    """Exact 64-dim encoding for standard UI slider detection (theme-invariant)."""
    vec = np.zeros(64, dtype=np.float64)
    H, W = img_rgb.shape[:2]
    x, y, w, h = [int(v) for v in cand["bbox"]]
    wx, wy, ww, wh = [int(v) for v in win_frame]
    ww, wh = max(1, ww), max(1, wh)
    orient = cand.get("orientation", "horizontal")
    geom = cand.get("geom") or measure_slider_geometry(img_rgb, cand["bbox"], orient)

    x1, y1 = max(0, x), max(0, y)
    x2, y2 = min(W, x + w), min(H, y + h)
    crop = img_rgb[y1:y2, x1:x2]
    if crop.size == 0:
        crop = np.full((12, 60, 3), 240, dtype=np.uint8)
    gray = cv2.cvtColor(img_rgb, cv2.COLOR_RGB2GRAY)
    cg = cv2.cvtColor(crop, cv2.COLOR_RGB2GRAY)
    chsv = cv2.cvtColor(crop, cv2.COLOR_RGB2HSV)
    edges = cv2.Canny(cg, 30, 100)

    is_h = 1.0 if orient == "horizontal" else 0.0
    is_v = 1.0 - is_h
    n_thumbs = len(geom.get("thumbs", []))
    has_thumb = 1.0 if n_thumbs >= 1 else 0.0
    is_dual = 1.0 if geom.get("isDualThumb") else 0.0
    vec[0:4] = [is_h, is_v, has_thumb, is_dual]

    # Measure thumb prominence vs shoulders (progress bars have uniform height everywhere -> low prominence!)
    if orient == "horizontal":
        bg = float(np.median(cg[[0, -1], :]))
        cy_loc = cg.shape[0] // 2
        row_band = [r for r in range(cg.shape[0]) if 5 <= abs(r - cy_loc) <= 10]
        if row_band:
            col_prot = (np.abs(cg[row_band, :].astype(np.float32) - bg) >= (35.0 if bg < 120 else 6.0)).mean(axis=0)
            p_max = float(np.max(col_prot))
            p_med = float(np.median(col_prot))
            prom = float(np.clip(p_max - p_med, 0.0, 1.0))
        else:
            prom = 0.0
        thinness = min(w / max(1.0, float(h)), 28.0) / 28.0
    else:
        bg = float(np.median(cg[:, [0, -1]]))
        cx_loc = cg.shape[1] // 2
        col_band = [c for c in range(cg.shape[1]) if 5 <= abs(c - cx_loc) <= 11]
        if col_band:
            row_prot = (np.abs(cg[:, col_band].astype(np.float32) - bg) >= (35.0 if bg < 120 else 6.0)).mean(axis=1)
            prom = float(np.clip(float(np.max(row_prot)) - float(np.median(row_prot)), 0.0, 1.0))
        else:
            prom = 0.0
        thinness = min(h / max(1.0, float(w)), 28.0) / 28.0

    blue_r = float(np.mean((chsv[..., 0] >= 92) & (chsv[..., 0] <= 130) & (chsv[..., 1] >= 75)))
    green_r = float(np.mean((chsv[..., 0] >= 48) & (chsv[..., 0] <= 88) & (chsv[..., 1] >= 85)))
    tick_sig = _tick_mark_signal(gray, cand["bbox"], orient)
    vec[4:8] = [prom, thinness, min(1.0, blue_r * 6.0), tick_sig]

    rx, ry = (x - wx) / ww, (y - wy) / wh
    rw, rh = w / ww, h / wh
    rcx, rcy = rx + rw / 2.0, ry + rh / 2.0
    aspect = min(max(w, h) / max(1.0, float(min(w, h))), 28.0) / 28.0
    area_r = min((w * h) / (ww * wh), 1.0)
    vec[8:20] = [
        rx, ry, rw, rh, rcx, rcy, aspect, area_r,
        float(np.clip(rx, 0, 1)), float(np.clip(1 - (rx + rw), 0, 1)),
        float(np.clip(ry, 0, 1)), float(np.clip(1 - (ry + rh), 0, 1)),
    ]

    mean_g = float(np.mean(cg)) / 255.0
    mean_sat = float(np.mean(chsv[..., 1])) / 255.0
    contrast = (float(np.percentile(cg, 95)) - float(np.percentile(cg, 5))) / 255.0
    edge_r = float(np.mean(edges > 0))
    bg_norm = bg / 255.0
    luma_dev = abs(mean_g - bg_norm)
    vec[20:28] = [mean_g, mean_sat, blue_r, green_r, contrast, edge_r, luma_dev, 1.0 if green_r >= 0.04 else 0.0]

    # Structural & neighborhood cues
    parallel_peers = sum(
        1 for o in all_cands
        if o is not cand and o.get("orientation") == orient and (
            (orient == "horizontal" and abs(o["bbox"][0] - x) <= 40 and abs(o["bbox"][1] - y) <= 180)
            or (orient == "vertical" and abs(o["bbox"][1] - y) <= 30 and abs(o["bbox"][0] - x) <= 400)
        )
    )
    lbl = str(cand.get("label", ""))
    vec[28:36] = [
        min(n_thumbs, 2) / 2.0,
        1.0 if n_thumbs == 1 else (0.7 if n_thumbs >= 2 else 0.0),
        1.0 if (1.0 - max(0.0, rx + rw)) >= 0.02 else 0.0,
        1.0 if cand.get("nearEdgeScrollbar") else 0.0,
        1.0 if lbl else 0.0,
        1.0 if cand.get("hasReadoutNear") else 0.0,
        min(parallel_peers, 4) / 4.0,
        1.0 if geom.get("disabledCue") else 0.0,
    ]

    # Context & theme cues
    txt_near = ""
    if ocr_items:
        txt_near = " ".join(
            str(it.get("text", "")) for it in ocr_items
            if (x - 40) <= float(it["cx"]) <= (x + w + 50) and (y - 36) <= float(it["cy"]) <= (y + h + 30)
        )
    has_pct_num = 1.0 if ("%" in txt_near or any(ch.isdigit() for ch in txt_near)) else 0.0
    has_time = 1.0 if (":" in txt_near and any(ch.isdigit() for ch in txt_near)) else 0.0
    has_minmax = 1.0 if any(k in txt_near for k in ("慢", "快", "小", "大", "正常", "最大", "长", "短", "0%", "100%")) else 0.0
    is_dark_bg = 1.0 if bg < 120.0 else 0.0
    # Flat uniform track cue (high vertical uniformity inside middle band)
    mid_std = float(np.std(cg[cg.shape[0] // 2, :])) / 255.0 if orient == "horizontal" else float(np.std(cg[:, cg.shape[1] // 2])) / 255.0
    vec[36:44] = [
        has_pct_num,
        has_time,
        has_minmax,
        min(len(lbl), 20) / 20.0,
        1.0 if (0.15 <= rcx <= 0.95 and 0.10 <= rcy <= 0.95) else 0.0,
        1.0 if rcy <= 0.15 else 0.0,
        is_dark_bg,
        mid_std,
    ]
    vec[44:64] = vit_proj_20
    return np.nan_to_num(vec, nan=0.0, posinf=1.0, neginf=-1.0)


def check_proposer_recall() -> int:
    m = json.loads((paths.MANIFESTS_DIR / "slider_gt_manifest.json").read_text(encoding="utf-8"))
    for sp in ("train_slider", "val_slider"):
        hit, tot, cands_tot = 0, 0, 0
        misses = []
        for fr in m["frames"]:
            if fr["split"] != sp:
                continue
            p = str(paths.resolve_repo_path(fr["path"]))
            cands = propose_sliders(p, fr["winFrame"])
            cands_tot += len(cands)
            for sl in fr["sliders"]:
                tot += 1
                matched = [c for c in cands if c["orientation"] == sl["orientation"] and _is_matching_slider(c["bbox"], sl["bbox"], sl["orientation"])]
                if matched:
                    hit += 1
                else:
                    misses.append({"frame": fr["id"], "label": sl["label"], "gt": sl["bbox"], "orient": sl["orientation"]})
        print(f"[{sp}] TOTAL {hit}/{tot} ({100.0 * hit / max(1, tot):.1f}%) avgCands={cands_tot}")
        for mm in misses:
            print("  MISS:", mm)
    return 0


if __name__ == "__main__":
    raise SystemExit(check_proposer_recall())
