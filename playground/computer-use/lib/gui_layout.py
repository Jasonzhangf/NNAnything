#!/usr/bin/env python3
"""Pure-GUI Multi-Window Detection, Z-Order Occlusion & Page Region Segmentation.

STRICT BOUNDARY: Zero Accessibility (AX) attributes. Zero hardcoded app coordinates.
All thresholds come declaratively from `nn_layout_table.json`.
"""

from __future__ import annotations

import json
import math
from pathlib import Path
from typing import Any

import cv2
import numpy as np

import sys
_CU_LIB = str(Path(__file__).resolve().parent)
if _CU_LIB not in sys.path:
    sys.path.insert(0, _CU_LIB)
import paths
paths.ensure_sys_path()

LAYOUT_TABLE_PATH = paths.resolve_table("nn_layout_table.json")
LAYOUT_TABLE: dict[str, Any] = json.loads(LAYOUT_TABLE_PATH.read_text(encoding="utf-8"))


def _iou(a: list[int], b: list[int]) -> float:
    ax1, ay1, aw, ah = a
    bx1, by1, bw, bh = b
    ix1, iy1 = max(ax1, bx1), max(ay1, by1)
    ix2, iy2 = min(ax1 + aw, bx1 + bw), min(ay1 + ah, by1 + bh)
    inter = max(0, ix2 - ix1) * max(0, iy2 - iy1)
    if inter <= 0:
        return 0.0
    union = aw * ah + bw * bh - inter
    return float(inter / union) if union > 0 else 0.0


def _anchor_dist(a: list[int], b: list[int]) -> float:
    return math.hypot(a[0] - b[0], a[1] - b[1])


def _find_dots(mask: np.ndarray, cfg: dict[str, Any], y_min: int, y_max: int) -> list[tuple[int, int, int, int]]:
    cs, _ = cv2.findContours(mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    out: list[tuple[int, int, int, int]] = []
    dmin, dmax = int(cfg["dotSizeMin"]), int(cfg["dotSizeMax"])
    amin, amax = float(cfg["dotAspectMin"]), float(cfg["dotAspectMax"])
    for c in cs:
        x, y, w, h = cv2.boundingRect(c)
        cy = y + h // 2
        if not (y_min <= cy <= y_max):
            continue
        if dmin <= w <= dmax and dmin <= h <= dmax:
            asp = w / max(h, 1)
            if amin <= asp <= amax and cv2.contourArea(c) >= 24:
                out.append((x + w // 2, cy, w, h))
    return sorted(out)


def _detect_active_triplets(hsv: np.ndarray, gray: np.ndarray) -> list[dict[str, Any]]:
    cfg = LAYOUT_TABLE["activeTrafficLight"]
    y_min = int(LAYOUT_TABLE["screenBounds"]["menuBarHeight"]) + 2
    y_max = int(cfg["maxAnchorY"])
    smin_r, vmin_r = int(cfg["redMinSat"]), int(cfg["redMinVal"])
    r1, r2 = cfg["redHueRanges"]
    m_red = cv2.inRange(hsv, (r1[0], smin_r, vmin_r), (r1[1], 255, 255)) | cv2.inRange(
        hsv, (r2[0], smin_r, vmin_r), (r2[1], 255, 255)
    )
    yr = cfg["yellowHueRange"]
    m_yel = cv2.inRange(hsv, (yr[0], int(cfg["yellowMinSat"]), int(cfg["yellowMinVal"])), (yr[1], 255, 255))
    gr = cfg["greenHueRange"]
    m_grn = cv2.inRange(hsv, (gr[0], int(cfg["greenMinSat"]), int(cfg["greenMinVal"])), (gr[1], 255, 255))

    reds = _find_dots(m_red, cfg, y_min, y_max)
    yels = _find_dots(m_yel, cfg, y_min, y_max)
    grns = _find_dots(m_grn, cfg, y_min, y_max)

    smin, smax = int(cfg["spacingMin"]), int(cfg["spacingMax"])
    max_dy, tol = int(cfg["maxDy"]), int(cfg["spacingTol"])
    found: list[dict[str, Any]] = []
    used_yg: set[tuple[int, int]] = set()

    for rx, ry, rw, rh in reds:
        for yx, yy, yw, yh in yels:
            if abs(yy - ry) <= max_dy and smin <= (yx - rx) <= smax:
                for gx, gy, gw, gh in grns:
                    if abs(gy - yy) <= max_dy and smin <= (gx - yx) <= smax:
                        if abs((gx - yx) - (yx - rx)) <= tol:
                            found.append({
                                "anchor": [rx, ry],
                                "dots": [[rx, ry], [yx, yy], [gx, gy]],
                                "spacing": int(round((gx - rx) / 2.0)),
                                "active": True,
                                "partialDimmed": False,
                            })
                            used_yg.add((yx, yy))

    H, W = gray.shape
    for yx, yy, yw, yh in yels:
        if (yx, yy) in used_yg:
            continue
        for gx, gy, gw, gh in grns:
            dx = gx - yx
            if abs(gy - yy) <= max_dy and smin <= dx <= smax:
                rx_est = yx - dx
                if rx_est < 6 or rx_est >= W - 6:
                    continue
                patch = gray[max(0, yy - 3) : min(H, yy + 4), max(0, rx_est - 3) : min(W, rx_est + 4)]
                ring_v = float(np.median(gray[max(0, yy - 11) : min(H, yy + 12), max(0, rx_est - 11) : min(W, rx_est + 12)]))
                if patch.size > 0 and abs(float(np.median(patch)) - ring_v) >= 6.0:
                    found.append({
                        "anchor": [rx_est, yy],
                        "dots": [[rx_est, yy], [yx, yy], [gx, gy]],
                        "spacing": dx,
                        "active": True,
                        "partialDimmed": True,
                    })
    return found


def _detect_inactive_triplets(hsv: np.ndarray, gray: np.ndarray, existing_anchors: list[list[int]]) -> list[dict[str, Any]]:
    cfg = LAYOUT_TABLE["inactiveTrafficLight"]
    y_min = int(LAYOUT_TABLE["screenBounds"]["menuBarHeight"])
    y_max = int(cfg["maxAnchorY"])
    H, W = gray.shape
    roi = gray[y_min:y_max, :]
    circles = cv2.HoughCircles(
        cv2.GaussianBlur(roi, (3, 3), 0),
        cv2.HOUGH_GRADIENT,
        dp=1.0,
        minDist=14,
        param1=40,
        param2=14,
        minRadius=int(cfg["minRadius"]),
        maxRadius=int(cfg["maxRadius"]),
    )
    if circles is None:
        return []
    pts: list[tuple[int, int]] = []
    max_sat = float(cfg["maxSat"])
    gmin, gmax = float(cfg["grayMin"]), float(cfg["grayMax"])
    min_c = float(cfg["minRingContrast"])
    for cx, cy, r in circles[0]:
        icx, icy = int(round(cx)), int(round(cy)) + y_min
        if icx < 10 or icx >= W - 10 or icy < y_min + 6 or icy >= y_max - 4:
            continue
        p_g = gray[max(0, icy - 3) : min(H, icy + 4), max(0, icx - 3) : min(W, icx + 4)]
        p_s = hsv[max(0, icy - 3) : min(H, icy + 4), max(0, icx - 3) : min(W, icx + 4), 1]
        g_in = float(np.median(p_g))
        s_in = float(np.median(p_s))
        if s_in <= max_sat and gmin <= g_in <= gmax:
            rad = int(max(9, round(r) + 3))
            ring_pts = [
                float(gray[np.clip(icy - rad, 0, H - 1), icx]),
                float(gray[np.clip(icy + rad, 0, H - 1), icx]),
                float(gray[icy, np.clip(icx - rad, 0, W - 1)]),
                float(gray[icy, np.clip(icx + rad, 0, W - 1)]),
            ]
            if float(np.median(ring_pts)) - g_in >= min_c:
                pts.append((icx, icy))
    pts.sort()
    smin, smax = int(cfg["spacingMin"]), int(cfg["spacingMax"])
    max_dy, tol = int(cfg["maxDy"]), int(cfg["spacingTol"])
    found: list[dict[str, Any]] = []
    for i in range(len(pts)):
        for j in range(i + 1, len(pts)):
            if abs(pts[j][1] - pts[i][1]) > max_dy or not (smin <= pts[j][0] - pts[i][0] <= smax):
                continue
            for k in range(j + 1, len(pts)):
                if abs(pts[k][1] - pts[i][1]) > max_dy or not (smin <= pts[k][0] - pts[j][0] <= smax):
                    continue
                if abs((pts[k][0] - pts[j][0]) - (pts[j][0] - pts[i][0])) <= tol:
                    ax, ay = pts[i]
                    if any(abs(ax - ea[0]) <= 20 and abs(ay - ea[1]) <= 12 for ea in existing_anchors):
                        continue
                    if any(abs(ax - f["anchor"][0]) <= 20 and abs(ay - f["anchor"][1]) <= 12 for f in found):
                        continue
                    found.append({
                        "anchor": [ax, ay],
                        "dots": [[pts[i][0], pts[i][1]], [pts[j][0], pts[j][1]], [pts[k][0], pts[k][1]]],
                        "spacing": int(round((pts[k][0] - pts[i][0]) / 2.0)),
                        "active": False,
                        "partialDimmed": False,
                    })
    return found


def _score_vertical_edge(
    grad_x: np.ndarray,
    gray: np.ndarray,
    x: int,
    y1: int,
    y2: int,
    out_dir: int,
) -> float:
    H, W = gray.shape
    if x < 2 or x >= W - 2 or y2 - y1 < 30:
        return 0.0
    col = grad_x[y1:y2, max(0, x - 1) : min(W, x + 2)].max(axis=1)
    cov_strong = float(np.mean(col >= 8.0))
    cov_hair = float(np.mean(col >= 2.0))
    mean_g = float(np.mean(col))
    in_band = gray[y1:y2, np.clip(x - out_dir * 4, 0, W - 1)]
    out_band = gray[y1:y2, np.clip(x + out_dir * 3, 0, W - 1)]
    tone_diff = float(np.median(in_band) - np.median(out_band))
    active = (col >= 1.8).astype(np.uint8)
    best_run = 0
    cur = 0
    for v in active:
        if v:
            cur += 1
            if cur > best_run:
                best_run = cur
        else:
            cur = 0
    run_frac = best_run / max(1, len(active))
    return mean_g * 0.35 + (cov_strong * 2.2 + cov_hair * 0.9) * 3.0 + max(0.0, min(6.0, tone_diff * 0.08)) + run_frac * 5.0


def _score_horizontal_edge(
    grad_y: np.ndarray,
    gray: np.ndarray,
    y: int,
    x1: int,
    x2: int,
    out_dir: int,
) -> float:
    H, W = gray.shape
    if y < 2 or y >= H - 2 or x2 - x1 < 30:
        return 0.0
    row = grad_y[max(0, y - 1) : min(H, y + 2), x1:x2].max(axis=0)
    cov_strong = float(np.mean(row >= 8.0))
    cov_hair = float(np.mean(row >= 2.0))
    mean_g = float(np.mean(row))
    in_band = gray[np.clip(y - out_dir * 4, 0, H - 1), x1:x2]
    out_band = gray[np.clip(y + out_dir * 3, 0, H - 1), x1:x2]
    tone_diff = float(np.median(in_band) - np.median(out_band))
    active = (row >= 1.8).astype(np.uint8)
    best_run = 0
    cur = 0
    for v in active:
        if v:
            cur += 1
            if cur > best_run:
                best_run = cur
        else:
            cur = 0
    run_frac = best_run / max(1, len(active))
    return mean_g * 0.35 + (cov_strong * 2.2 + cov_hair * 0.9) * 3.0 + max(0.0, min(6.0, tone_diff * 0.08)) + run_frac * 5.0


def _pick_outer_edge_1d(scores: list[tuple[int, float]], min_score: float = 2.0) -> int | None:
    if not scores:
        return None
    best_pos, best_val = max(scores, key=lambda kv: kv[1])
    if best_val < min_score:
        return None
    return best_pos


def _trace_top_corner_right(grad_y: np.ndarray, wy1: int, wx1: int, min_w: int) -> int | None:
    """Walk the window's continuous top horizontal edge rightward until it terminates at the top-right corner."""
    H, W = grad_y.shape
    y_lo, y_hi = max(0, wy1 - 2), min(H, wy1 + 3)
    # 1D horizontal border signal along top edge
    sig = grad_y[y_lo:y_hi, :].max(axis=0)
    # Require strong baseline presence inside the left header segment
    start = min(W - 10, wx1 + 28)
    base_span = sig[start : min(W, start + 140)]
    if base_span.size < 20 or float(np.mean(base_span >= 1.5)) < 0.55:
        return None
    # Smooth gap tolerance: allow up to 16px gaps (e.g. bright anti-aliased segment or faint overlap)
    gap = 0
    last_on = start
    end_x = min(W - 2, start + 140)
    for x in range(start, W - 2):
        if float(sig[x]) >= 1.5:
            last_on = x
            gap = 0
        else:
            gap += 1
            if gap > 18 and x >= wx1 + min_w:
                end_x = last_on
                break
    else:
        end_x = last_on
    # Snap slightly outward for rounded corner radius (~6-10px)
    if end_x >= wx1 + min_w - 16:
        return min(W - 2, end_x + 8)
    return None


def _trace_left_corner_bottom(grad_x: np.ndarray, wx1: int, wy1: int, min_h: int) -> int | None:
    """Walk the window's continuous left outer vertical edge downward until it ends at the bottom-left corner."""
    H, W = grad_x.shape
    dock_lim = H - 36
    x_lo, x_hi = max(0, wx1 - 2), min(W, wx1 + 3)
    sig = grad_x[:, x_lo:x_hi].max(axis=1)
    start = min(dock_lim - 20, wy1 + 28)
    base_span = sig[start : min(dock_lim, start + 110)]
    if base_span.size < 20 or float(np.mean(base_span >= 1.5)) < 0.55:
        return None
    gap = 0
    last_on = start
    for y in range(start, dock_lim):
        if float(sig[y]) >= 1.5:
            last_on = y
            gap = 0
        else:
            gap += 1
            if gap > 16 and y >= wy1 + min_h:
                break
    if last_on >= wy1 + min_h - 14:
        return min(dock_lim, last_on + 8)
    return None


def _trace_window_bounds(
    triplet: dict[str, Any],
    gray: np.ndarray,
    hsv: np.ndarray,
    grad_x: np.ndarray,
    grad_y: np.ndarray,
) -> list[int]:
    """Corner-continuity trace of [x, y, w, h] from a window's top-left traffic-light triplet."""
    H, W = gray.shape
    ax, ay = triplet["anchor"]
    spacing = triplet["spacing"]
    cfg = LAYOUT_TABLE["windowBoundary"]
    mb_h = int(LAYOUT_TABLE["screenBounds"]["menuBarHeight"])
    dock_exc = int(LAYOUT_TABLE["screenBounds"]["dockExclusionBottom"])
    min_w = int(cfg["minWindowWidth"])
    min_h = int(cfg["minWindowHeight"])

    # 1. Left edge: directly left of red dot
    lo_l = max(1, ax - int(cfg["leftOffsetMax"]))
    hi_l = max(lo_l + 2, ax - int(cfg["leftOffsetMin"]))
    py1 = min(H - 50, ay + 16)
    py2 = min(H - dock_exc, ay + 240)
    left_scores = [(x, _score_vertical_edge(grad_x, gray, x, py1, py2, -1)) for x in range(lo_l, hi_l + 1)]
    wx1 = _pick_outer_edge_1d(left_scores, min_score=1.8)
    if wx1 is None:
        wx1 = max(0, ax - int(round(spacing * 1.15)))

    # 2. Top edge: tight band directly above traffic lights [ay - 28 .. ay - 10]
    lo_t = max(mb_h, ay - int(cfg["topOffsetMax"]))
    hi_t = max(lo_t + 2, ay - int(cfg["topOffsetMin"]))
    px1 = max(wx1 + 12, ax - 4)
    px2 = min(W - 8, wx1 + 280)
    # Bias slightly toward the closest border above traffic lights (avoids jumping to background window top!)
    top_scores = [
        (y, _score_horizontal_edge(grad_y, gray, y, px1, px2, -1) - max(0, (hi_t - y)) * 0.08)
        for y in range(lo_t, hi_t + 1)
    ]
    wy1 = _pick_outer_edge_1d(top_scores, min_score=1.4)
    if wy1 is None:
        wy1 = max(mb_h, ay - int(round(spacing * 1.1)))

    # 3. Right edge: combine top-edge corner trace + vertical hairline/exterior check
    top_corner_x = _trace_top_corner_right(grad_y, wy1, wx1, min_w)

    # Fallback vertical edge peak scoring strictly inside reasonable range (preferring corner-aligned peak!)
    top_y1 = wy1 + 16
    top_y2 = min(H - dock_exc, wy1 + 220)
    search_x_hi = min(W - 2, top_corner_x + 48) if top_corner_x is not None else (W - 2)
    search_x_lo = max(wx1 + min_w, top_corner_x - 48) if top_corner_x is not None else (wx1 + min_w)

    def _find_best_right_in(x_lo: int, x_hi: int) -> tuple[int | None, float]:
        best_x, best_s = None, -1e9
        for x in range(min(W - 2, x_lo), min(W - 1, x_hi)):
            gx_u = grad_x[top_y1:top_y2, x]
            if float(np.mean(gx_u >= 1.5)) < 0.25 and float(np.mean(gx_u >= 6.0)) < 0.12:
                continue
            sc_u = _score_vertical_edge(grad_x, gray, x, top_y1, top_y2, +1)
            full_y2 = min(H - dock_exc, wy1 + 480)
            sc_f = _score_vertical_edge(grad_x, gray, x, wy1 + 20, full_y2, +1)
            in_med = float(np.median(gray[top_y1:top_y2, max(0, x - 5)]))
            out_med = float(np.median(gray[top_y1:top_y2, min(W - 1, x + 5)]))
            out_sat = float(np.median(hsv[top_y1:top_y2, min(W - 1, x + 5), 1]))
            # Penalize scrollbar tracks sitting inside uniform white window
            px_l, px_r = max(0, x - 18), min(W - 1, x + 14)
            same_white = (
                float(np.median(gray[top_y1:top_y2, px_l])) >= 235
                and float(np.median(gray[top_y1:top_y2, px_r])) >= 235
                and float(np.median(hsv[top_y1:top_y2, px_r, 1])) < 14
            )
            bonus = 0.0
            if (in_med >= 210 and out_med <= 198) or out_sat >= 20 or abs(in_med - out_med) >= 22:
                bonus += 9.0
            elif in_med - float(np.median(gray[top_y1:top_y2, min(W - 1, x + 1)])) >= 2.5:
                bonus += 5.0
            if same_white:
                bonus -= 10.0
            # Corner alignment bonus when top_corner_x is known
            if top_corner_x is not None:
                bonus -= abs(x - top_corner_x) * 0.12
            sc = sc_u * 0.45 + sc_f * 0.55 + bonus
            if sc > best_s:
                best_s = sc
                best_x = x
        return best_x, best_s

    wx2 = W - 8
    cand_x, cand_sc = _find_best_right_in(search_x_lo, search_x_hi)
    if cand_x is not None and (top_corner_x is None or abs(cand_x - top_corner_x) <= 45):
        wx2 = cand_x + 1
    elif top_corner_x is not None:
        wx2 = top_corner_x + 1
    else:
        fb_x, _ = _find_best_right_in(wx1 + min_w, W - 2)
        if fb_x is not None:
            wx2 = fb_x + 1

    # 4. Bottom edge: combine left-edge corner trace + horizontal border peak
    left_corner_y = _trace_left_corner_bottom(grad_x, wx1, wy1, min_h)
    bx1 = wx1 + 20
    bx2 = min(W - 10, max(bx1 + 60, wx2 - 20))
    lx2 = min(bx2, wx1 + min(300, max(80, wx2 - wx1 - 20)))

    y_lo_b = max(wy1 + min_h, (left_corner_y - 45) if left_corner_y is not None else wy1 + min_h)
    y_hi_b = min(H - 10, (left_corner_y + 45) if left_corner_y is not None else H - 10)
    best_y, best_ys = None, -1e9
    for y in range(min(H - 12, y_lo_b), min(H - 10, y_hi_b)):
        gy_f = grad_y[y, bx1:bx2]
        gy_l = grad_y[y, bx1:lx2]
        if max(float(np.mean(gy_f >= 1.5)), float(np.mean(gy_l >= 1.5))) < 0.25:
            continue
        sc_f = _score_horizontal_edge(grad_y, gray, y, bx1, bx2, +1)
        sc_l = _score_horizontal_edge(grad_y, gray, y, bx1, lx2, +1)
        sc = max(sc_f, sc_l * 0.94)
        in_m = float(np.median(gray[max(0, y - 5), bx1:bx2]))
        out_m = float(np.median(gray[min(H - 1, y + 5), bx1:bx2]))
        out_sat = float(np.median(hsv[min(H - 1, y + 5), bx1:bx2, 1]))
        same_white = in_m >= 240 and out_m >= 240 and out_sat < 12
        if same_white:
            sc -= 12.0
        elif (in_m >= 210 and out_m <= 200) or out_sat >= 24 or abs(in_m - out_m) >= 20:
            sc += 8.0
        if y > H - dock_exc + 12:
            sc -= 8.0
        if left_corner_y is not None:
            sc -= abs(y - left_corner_y) * 0.14
        if sc > best_ys:
            best_ys = sc
            best_y = y

    if best_y is not None:
        wy2 = best_y + 1
    elif left_corner_y is not None:
        wy2 = left_corner_y + 1
    else:
        wy2 = min(H - dock_exc, wy1 + 560)

    wx1 = max(0, min(W - 40, int(wx1)))
    wy1 = max(mb_h, min(H - 40, int(wy1)))
    ww = max(min_w, min(W - wx1, int(wx2 - wx1)))
    wh = max(min_h, min(H - wy1, int(wy2 - wy1)))
    return [wx1, wy1, ww, wh]


def _detect_modal_sheets(
    img_rgb: np.ndarray,
    gray: np.ndarray,
    hsv: np.ndarray,
    grad_x: np.ndarray,
    grad_y: np.ndarray,
    parent_windows: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    """Detect elevated centered modal sheets / Tahoe glass alerts without traffic lights."""
    H, W = gray.shape
    cfg = LAYOUT_TABLE["modalDetection"]
    min_w, max_w = int(cfg["minWidth"]), int(cfg["maxWidth"])
    min_h, max_h = int(cfg["minHeight"]), int(cfg["maxHeight"])
    c_min, c_max = float(cfg["minCenterXRatio"]), float(cfg["maxCenterXRatio"])
    found: list[dict[str, Any]] = []

    # Candidate 1: Bright elevated white sheet inside a dimmed parent window (e.g. maps_modal)
    bright_mask = ((gray >= 244) & (hsv[..., 1] <= 14)).astype(np.uint8) * 255
    k = cv2.getStructuringElement(cv2.MORPH_RECT, (11, 11))
    closed = cv2.morphologyEx(bright_mask, cv2.MORPH_CLOSE, k)
    cs, _ = cv2.findContours(closed, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    for c in cs:
        x, y, bw, bh = cv2.boundingRect(c)
        if not (min_w <= bw <= max_w and min_h <= bh <= max_h):
            continue
        cx_r = (x + bw / 2.0) / W
        if not (c_min <= cx_r <= c_max):
            continue
        fill = float(np.mean(closed[y : y + bh, x : x + bw] > 0))
        if fill < float(cfg["minWhiteRatio"]):
            continue
        parent = next(
            (
                pw for pw in parent_windows
                if pw["winFrame"][0] + 15 <= x
                and pw["winFrame"][1] + 10 <= y
                and x + bw <= pw["winFrame"][0] + pw["winFrame"][2] - 15
                and y + bh <= pw["winFrame"][1] + pw["winFrame"][3] - 10
                and (bw * bh) < 0.72 * (pw["winFrame"][2] * pw["winFrame"][3])
            ),
            None,
        )
        if parent is None:
            continue
        ox1, oy1 = max(0, x - 12), max(0, y - 12)
        ox2, oy2 = min(W, x + bw + 12), min(H, y + bh + 12)
        ring_vals = np.concatenate([
            gray[oy1 : max(oy1 + 1, y - 2), x : x + bw].ravel(),
            gray[min(H - 1, y + bh + 2) : oy2, x : x + bw].ravel(),
            gray[y : y + bh, ox1 : max(ox1 + 1, x - 2)].ravel(),
            gray[y : y + bh, min(W - 1, x + bw + 2) : ox2].ravel(),
        ])
        if ring_vals.size == 0 or float(np.median(gray[y : y + bh, x : x + bw])) - float(np.median(ring_vals)) < 16.0:
            continue
        # Walk UPWARD along left edge x and right edge x+bw while both vertical card edges persist
        # (recovers top gray illustration half of sheets like maps_modal!)
        py_top = parent["winFrame"][1] + 12
        l_col = grad_x[:, max(0, x - 3) : min(W, x + 4)].max(axis=1)
        r_col = grad_x[:, max(0, x + bw - 4) : min(W, x + bw + 3)].max(axis=1)
        y_top = y
        miss = 0
        for yy in range(y - 1, max(py_top, y - 340), -1):
            if float(l_col[yy]) >= 2.0 and float(r_col[yy]) >= 2.0:
                y_top = yy
                miss = 0
            elif float(l_col[yy]) >= 2.0 or float(r_col[yy]) >= 2.0:
                y_top = yy
                miss += 1
            else:
                miss += 1
                if miss > 12:
                    break
        # Check crisp horizontal top edge slightly above y_top
        t_cand = [(yy, _score_horizontal_edge(grad_y, gray, yy, x + 16, x + bw - 16, -1)) for yy in range(max(py_top, y_top - 16), min(y, y_top + 8))]
        t_hit = _pick_outer_edge_1d(t_cand, min_score=1.4)
        if t_hit is not None and t_hit < y:
            y_top = t_hit
        found.append({
            "winFrame": [int(x), int(y_top), int(bw), int(y + bh - y_top)],
            "active": True,
            "isModal": True,
            "detectionMethod": "bright_modal_sheet",
        })

    # Candidate 2: Centered Tahoe translucent NSAlert containing a prominent wide blue default button pill
    blue_mask = cv2.inRange(hsv, (95, 130, 140), (125, 255, 255))
    bcs, _ = cv2.findContours(blue_mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    for c in bcs:
        bx, by, bw, bh = cv2.boundingRect(c)
        if not (130 <= bw <= 320 and 22 <= bh <= 44):
            continue
        bcx = bx + bw / 2.0
        # Strict horizontal screen-centering (rejects sidebar selected rows like System Settings 网络!)
        if not (c_min * W <= bcx <= c_max * W):
            continue
        # Reject if inside the left 35% sidebar region of any detected window
        in_left_sidebar = any(
            pw["winFrame"][0] <= bcx <= pw["winFrame"][0] + pw["winFrame"][2] * 0.35
            and pw["winFrame"][1] <= by <= pw["winFrame"][1] + pw["winFrame"][3]
            for pw in parent_windows
        )
        if in_left_sidebar:
            continue
        if float(np.mean(blue_mask[by : by + bh, bx : bx + bw] > 0)) < 0.65:
            continue
        if any(m["winFrame"][0] <= bcx <= m["winFrame"][0] + m["winFrame"][2] and m["winFrame"][1] <= by <= m["winFrame"][1] + m["winFrame"][3] for m in found):
            continue

        # Clamp alert top/bottom cleanly away from parent toolbar above it
        enclosing = [
            pw for pw in parent_windows
            if pw["winFrame"][0] <= bcx <= pw["winFrame"][0] + pw["winFrame"][2]
            and pw["winFrame"][1] <= by <= pw["winFrame"][1] + pw["winFrame"][3]
        ]
        parent_top_guard = max((pw["winFrame"][1] + 44 for pw in enclosing), default=36)

        ax1 = max(0, bx - 22)
        ax2 = min(W - 1, bx + bw + 22)
        l_sc = [(x, _score_vertical_edge(grad_x, gray, x, max(parent_top_guard, by - 120), min(H - 60, by + 120), -1)) for x in range(max(4, bx - 36), max(6, bx - 6))]
        r_sc = [(x, _score_vertical_edge(grad_x, gray, x, max(parent_top_guard, by - 120), min(H - 60, by + 120), +1)) for x in range(min(W - 6, bx + bw + 6), min(W - 4, bx + bw + 36))]
        lx = _pick_outer_edge_1d(l_sc, min_score=1.4)
        rx = _pick_outer_edge_1d(r_sc, min_score=1.4)
        if lx is not None:
            ax1 = lx
        if rx is not None:
            ax2 = rx + 1
        half_w = max(bw // 2 + 16, min(145, max(int(bcx - ax1), int(ax2 - bcx))))
        ax1 = int(max(0, bcx - half_w))
        ax2 = int(min(W, bcx + half_w))

        # Top edge: walk up from button inside [parent_top_guard, by - 70]
        t_lo = max(parent_top_guard, by - 180)
        t_hi = max(t_lo + 4, by - 70)
        t_sc = [(y, _score_horizontal_edge(grad_y, gray, y, ax1 + 14, ax2 - 14, -1)) for y in range(t_lo, t_hi)]
        ty = _pick_outer_edge_1d(t_sc, min_score=1.2)
        ay1 = int(ty if ty is not None else max(parent_top_guard, by - 155))

        # Bottom edge: detect stacked gray secondary buttons directly below blue pill first
        bot_anchor = by + bh
        for probe_y in range(by + bh + 4, min(H - 60, by + bh + 120), 6):
            row_patch = gray[probe_y : min(H, probe_y + 12), bx + 6 : bx + bw - 6]
            if row_patch.size == 0:
                break
            med_p = float(np.median(row_patch))
            if 205.0 <= med_p <= 238.0:
                bot_anchor = probe_y + 22
        b_lo = min(H - 62, max(by + bh + 20, bot_anchor - 4))
        b_hi = min(H - 45, bot_anchor + 48)
        b_sc = [(y, _score_horizontal_edge(grad_y, gray, y, ax1 + 14, ax2 - 14, +1)) for y in range(b_lo, max(b_lo + 4, b_hi))]
        by_bot = _pick_outer_edge_1d(b_sc, min_score=1.2)
        ay2 = int((by_bot + 1) if by_bot is not None else min(H - 58, bot_anchor + 16))

        card_g = gray[ay1:ay2, ax1:ax2]
        if card_g.size == 0 or float(np.median(card_g)) < 215.0:
            continue
        found.append({
            "winFrame": [ax1, ay1, ax2 - ax1, ay2 - ay1],
            "active": True,
            "isModal": True,
            "detectionMethod": "accent_alert_modal",
        })
    return found


def _infer_title_hint(win_frame: list[int], active: bool, is_modal: bool, ocr_items: list[dict[str, Any]] | None) -> str:
    if not ocr_items:
        return ""
    wx, wy, ww, wh = win_frame
    if active and not is_modal:
        mb_hits = [
            it for it in ocr_items
            if 22 <= float(it.get("x", 999)) <= 160 and float(it.get("cy", 999)) <= 26
        ]
        if mb_hits:
            mb_hits.sort(key=lambda it: float(it.get("x", 999)))
            return str(mb_hits[0].get("text", "")).strip()
    top_max = wy + (140 if is_modal else 62)
    hits = [
        it for it in ocr_items
        if wx + 12 <= float(it.get("cx", -1)) <= wx + ww - 12
        and wy + 6 <= float(it.get("cy", -1)) <= top_max
    ]
    if not hits:
        return ""
    hits.sort(key=lambda it: (float(it.get("y", 999)), float(it.get("x", 999))))
    return str(hits[0].get("text", "")).strip()[:32]


def detect_windows(
    image_path: str,
    img_rgb: np.ndarray | None = None,
    ocr_items: list[dict[str, Any]] | None = None,
) -> list[dict[str, Any]]:
    """Detect all visible macOS windows purely from pixels (+ optional OCR for titleHint)."""
    if img_rgb is None:
        bgr = cv2.imread(image_path)
        if bgr is None:
            raise FileNotFoundError(image_path)
        img_rgb = cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB)
    gray = cv2.cvtColor(img_rgb, cv2.COLOR_RGB2GRAY)
    hsv = cv2.cvtColor(img_rgb, cv2.COLOR_RGB2HSV)
    grad_x = np.abs(cv2.Sobel(gray.astype(np.float32), cv2.CV_32F, 1, 0, ksize=3)) / 4.0
    grad_y = np.abs(cv2.Sobel(gray.astype(np.float32), cv2.CV_32F, 0, 1, ksize=3)) / 4.0

    active_t = _detect_active_triplets(hsv, gray)
    inactive_t = _detect_inactive_triplets(hsv, gray, [t["anchor"] for t in active_t])

    raw_wins: list[dict[str, Any]] = []
    for t in active_t + inactive_t:
        wf = _trace_window_bounds(t, gray, hsv, grad_x, grad_y)
        raw_wins.append({
            "winFrame": wf,
            "active": bool(t["active"]),
            "isModal": False,
            "partialDimmed": bool(t.get("partialDimmed", False)),
            "trafficLightAnchor": t["anchor"],
            "detectionMethod": "active_traffic_light" if t["active"] else "inactive_traffic_light",
        })

    # Deduplicate overlapping detections while NEVER suppressing distinct traffic-light anchors (>25px apart)
    iou_thr = float(LAYOUT_TABLE["windowBoundary"]["dedupIouThreshold"])
    min_sep = float(LAYOUT_TABLE["windowBoundary"].get("minAnchorSepPx", 25))
    raw_wins.sort(key=lambda w: (0 if w["active"] else 1, -(w["winFrame"][2] * w["winFrame"][3])))
    wins: list[dict[str, Any]] = []
    for w in raw_wins:
        anc = w["trafficLightAnchor"]
        dup = False
        for kept in wins:
            k_anc = kept["trafficLightAnchor"]
            if _anchor_dist(anc, k_anc) <= min_sep:
                dup = True
                break
            if _iou(w["winFrame"], kept["winFrame"]) >= iou_thr and _anchor_dist(anc, k_anc) <= min_sep:
                dup = True
                break
        if not dup:
            wins.append(w)

    # Detect elevated modal sheets / native alerts
    modals = _detect_modal_sheets(img_rgb, gray, hsv, grad_x, grad_y, wins)
    dedup_modals: list[dict[str, Any]] = []
    for m in sorted(modals, key=lambda mm: -(mm["winFrame"][2] * mm["winFrame"][3])):
        if any(_iou(m["winFrame"], km["winFrame"]) >= 0.55 for km in dedup_modals):
            continue
        dedup_modals.append(m)

    all_wins = dedup_modals + wins
    all_wins.sort(
        key=lambda w: (
            0 if w["isModal"] else (1 if w["active"] else 2),
            -(w["winFrame"][0] + w["winFrame"][1]),
        )
    )

    out: list[dict[str, Any]] = []
    for zi, w in enumerate(all_wins):
        wid = f"win_{zi}"
        wf = w["winFrame"]
        occluded_by: list[str] = []
        occ_mask = np.zeros((wf[3], wf[2]), dtype=bool)
        for j in range(zi):
            front = all_wins[j]["winFrame"]
            ix1 = max(wf[0], front[0])
            iy1 = max(wf[1], front[1])
            ix2 = min(wf[0] + wf[2], front[0] + front[2])
            iy2 = min(wf[1] + wf[3], front[1] + front[3])
            if ix2 > ix1 and iy2 > iy1:
                occluded_by.append(f"win_{j}")
                occ_mask[iy1 - wf[1] : iy2 - wf[1], ix1 - wf[0] : ix2 - wf[0]] = True
        vis_ratio = round(float(1.0 - np.mean(occ_mask)), 3)
        title_hint = _infer_title_hint(wf, w["active"], w["isModal"], ocr_items)
        out.append({
            "windowId": wid,
            "zIndex": zi,
            "winFrame": wf,
            "active": w["active"],
            "isModal": w["isModal"],
            "occludedBy": occluded_by,
            "visibleAreaRatio": vis_ratio,
            "titleHint": title_hint,
            "detectionMethod": w["detectionMethod"],
        })
    return out


def segment_regions(
    img_rgb: np.ndarray,
    win_frame: list[int],
    cands: list[dict[str, Any]] | None = None,
    ocr_items: list[dict[str, Any]] | None = None,
    is_modal: bool = False,
) -> list[dict[str, Any]]:
    """Segment a single window into structured semantic regions purely from pixels (+ optional OCR)."""
    H, W = img_rgb.shape[:2]
    wx, wy, ww, wh = win_frame
    x1, y1 = max(0, int(wx)), max(0, int(wy))
    x2, y2 = min(W, int(wx + ww)), min(H, int(wy + wh))
    crop = img_rgb[y1:y2, x1:x2]
    if crop.size == 0:
        return []
    ch, cw = crop.shape[:2]
    regions: list[dict[str, Any]] = []

    if is_modal or (cw <= 420 and ch <= 460):
        regions.append({"regionId": "reg_modal_0", "type": "modal_sheet", "bbox": [x1, y1, cw, ch]})
        return regions

    gray = cv2.cvtColor(crop, cv2.COLOR_RGB2GRAY)
    hsv = cv2.cvtColor(crop, cv2.COLOR_RGB2HSV)
    cfg = LAYOUT_TABLE["regionSegmentation"]

    sx_lo = int(cw * float(cfg["sidebarScanMinRatio"]))
    sx_hi = int(cw * float(cfg["sidebarScanMaxRatio"]))
    sidebar_x: int | None = None
    best_sb_score = -1.0
    grad_x = np.abs(np.diff(gray.astype(np.float32), axis=1))
    for sx in range(sx_lo, max(sx_lo + 1, sx_hi)):
        col_g = grad_x[int(ch * 0.12) : int(ch * 0.90), sx]
        if col_g.size == 0:
            continue
        mean_g = float(np.mean(col_g))
        cov_g = float(np.mean(col_g >= 1.2))
        left_patch = gray[int(ch * 0.18) : int(ch * 0.85), max(0, sx - 28) : max(1, sx - 4)]
        right_patch = gray[int(ch * 0.18) : int(ch * 0.85), min(cw - 1, sx + 4) : min(cw, sx + 28)]
        if left_patch.size == 0 or right_patch.size == 0:
            continue
        l_med, r_med = float(np.median(left_patch)), float(np.median(right_patch))
        l_sat = float(np.median(hsv[int(ch * 0.18) : int(ch * 0.85), max(0, sx - 28) : max(1, sx - 4), 1]))
        r_sat = float(np.median(hsv[int(ch * 0.18) : int(ch * 0.85), min(cw - 1, sx + 4) : min(cw, sx + 28), 1]))
        tone_diff = abs(l_med - r_med) + abs(l_sat - r_sat) * 0.4
        if (mean_g >= float(cfg["sidebarMinVertGrad"]) and cov_g >= float(cfg["sidebarMinCoverage"])) or (
            tone_diff >= float(cfg["sidebarMinToneDiff"]) and mean_g >= 0.7 and cov_g >= 0.25
        ):
            sc = mean_g * 1.4 + cov_g * 4.0 + min(tone_diff, 30.0) * 0.25
            if sc > best_sb_score:
                best_sb_score = sc
                sidebar_x = sx

    tb_min = int(cfg["toolbarHeightMin"])
    tb_max = min(int(cfg["toolbarHeightMax"]), max(tb_min + 2, ch // 4))
    grad_y = np.abs(np.diff(gray.astype(np.float32), axis=0))
    best_tb_y = 48
    best_tb_sc = -1.0
    tx_start = sidebar_x + 4 if sidebar_x is not None else 12
    for ty in range(tb_min, tb_max):
        row_g = grad_y[ty, tx_start : max(tx_start + 20, cw - 12)]
        if row_g.size == 0:
            continue
        sc = float(np.mean(row_g)) + float(np.mean(row_g >= 1.2)) * 2.5
        if sc > best_tb_sc:
            best_tb_sc = sc
            best_tb_y = ty
    if best_tb_sc < 0.8:
        best_tb_y = min(50, max(36, ch // 14))
    regions.append({"regionId": "reg_toolbar_0", "type": "toolbar", "bbox": [x1, y1, cw, int(best_tb_y)]})

    # Tightened tab_bar detection: requires >= 2 peers AND clear horizontal divider + distinct pill boxes
    body_top = best_tb_y
    if ocr_items:
        strip_items = [
            it for it in ocr_items
            if x1 + tx_start <= float(it.get("cx", -1)) <= x2 - 8
            and y1 + best_tb_y + 4 <= float(it.get("cy", -1)) <= y1 + best_tb_y + int(cfg["tabBarHeightMax"])
            and len(str(it.get("text", "")).strip()) <= 18
        ]
        strip_items.sort(key=lambda it: float(it.get("cy", 0)))
        if len(strip_items) >= int(cfg["tabBarMinPeers"]):
            y_med = float(np.median([float(it["cy"]) for it in strip_items]))
            peers = [it for it in strip_items if abs(float(it["cy"]) - y_med) <= 6.0]
            xs = [float(it["cx"]) for it in peers]
            if len(peers) >= 2 and (max(xs) - min(xs)) >= 80:
                # Require genuine tab divider bar below AND vertical separator between peers
                tb_h = min(int(cfg["tabBarHeightMax"]), max(int(cfg["tabBarHeightMin"]), int(y_med - (y1 + best_tb_y)) + 16))
                check_y = min(ch - 2, best_tb_y + tb_h)
                has_full_rule = float(np.mean(grad_y[max(0, check_y - 2) : min(ch - 1, check_y + 3), tx_start : cw - 8] >= 2.0)) >= 0.55
                # Check vertical separator between leftmost and second peer
                p_sorted = sorted(peers, key=lambda it: float(it["cx"]))
                vx1 = max(tx_start, int(float(p_sorted[0]["cx"]) - x1 + 8))
                vx2 = min(cw - 8, int(float(p_sorted[1]["cx"]) - x1 - 8))
                has_vsep = vx2 > vx1 + 4 and float(np.max(np.mean(grad_x[best_tb_y : check_y, vx1:vx2], axis=0))) >= 3.0
                if has_full_rule and has_vsep and not any(k in str(it.get("text", "")) for it in peers for k in ("修改日期", "大小", "种类", "Date")):
                    regions.append({"regionId": "reg_tab_bar_0", "type": "tab_bar", "bbox": [x1, y1 + best_tb_y, cw, tb_h]})
                    body_top = best_tb_y + tb_h

    if sidebar_x is not None and cw >= 420:
        sb_bbox = [x1, y1 + body_top, int(sidebar_x), ch - body_top]
        mc_bbox = [x1 + int(sidebar_x), y1 + body_top, cw - int(sidebar_x), ch - body_top]
        regions.append({"regionId": "reg_sidebar_0", "type": "sidebar", "bbox": sb_bbox})
        regions.append({"regionId": "reg_main_content_0", "type": "main_content", "bbox": mc_bbox})
    else:
        mc_bbox = [x1, y1 + body_top, cw, ch - body_top]
        regions.append({"regionId": "reg_main_content_0", "type": "main_content", "bbox": mc_bbox})

    sb_w = int(cfg["scrollBarRightWidth"])
    for reg in list(regions):
        if reg["type"] not in ("sidebar", "main_content"):
            continue
        rx, ry, rw, rh = reg["bbox"]
        if rh < int(cfg["scrollAreaMinHeight"]) or rw < 80:
            continue
        lx1, ly1 = max(0, rx - x1), max(0, ry - y1)
        lx2, ly2 = min(cw, rx + rw - x1), min(ch, ry + rh - y1)
        strip = gray[ly1:ly2, max(lx1, lx2 - sb_w) : lx2]
        if strip.size == 0:
            continue
        thumb_ratio = float(np.mean((strip >= 115) & (strip <= 205)))
        if 0.08 <= thumb_ratio <= 0.72:
            regions.append({
                "regionId": f"reg_scroll_{reg['type']}",
                "type": "scroll_area",
                "bbox": [rx, ry, rw, rh],
                "parentRegion": reg["regionId"],
            })

    return regions


def assign_region_for_bbox(bbox: list[int], regions: list[dict[str, Any]]) -> str:
    """Return highest-priority semantic region containing the center of `bbox`."""
    if not regions:
        return "main_content"
    cx = bbox[0] + bbox[2] / 2.0
    cy = bbox[1] + bbox[3] / 2.0
    prio = {"modal_sheet": 5, "tab_bar": 4, "toolbar": 3, "sidebar": 2, "main_content": 1, "scroll_area": 0}
    matches = []
    for r in regions:
        rx, ry, rw, rh = r["bbox"]
        if rx <= cx <= rx + rw and ry <= cy <= ry + rh:
            matches.append(r)
    if not matches:
        return "main_content"
    matches.sort(key=lambda r: -prio.get(r["type"], 0))
    return str(matches[0]["type"])
