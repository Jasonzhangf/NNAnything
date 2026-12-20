#!/usr/bin/env python3
"""Pure-GUI Extended Widget Proposer & Exact 64-dim Encoders for Item 2.

Covers:
  - 4 high-frequency base widgets: dropdown_select, toggle_checkbox, tab_item, menu_item
  - 4 explicit widget states: focused, disabled, selected, checked (enabled = not disabled)

Zero AX attributes. Reuses frozen `vit-pca-20d-v6.json`.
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


from gui_pipeline import box_iou, matches_gt, run_ocr

EXT_CLASSES = ["dropdown_select", "toggle_checkbox", "tab_item", "menu_item"]
WIDGET_STATES = ["focused", "disabled", "selected", "checked"]


def _detect_menu_popover(
    gray: np.ndarray,
    hsv: np.ndarray,
    ocr_items: list[dict[str, Any]],
) -> dict[str, Any] | None:
    """Detect a floating native macOS pull-down / context menu card attached below the menu bar."""
    H, W = gray.shape
    # Look for elevated pale rounded card extending vertically from y~29..36 with >= 4 vertically stacked OCR items
    # Prefer regions where OCR items share a tight left edge in x=[60..680]
    menu_ocr = [it for it in ocr_items if 34 <= float(it.get("cy", 999)) <= 620 and float(it.get("width", 0)) <= 240]
    if len(menu_ocr) < 5:
        return None
    # Detect horizontal span via continuous vertical border pair (left/right edges of floating menu)
    grad_x = np.abs(np.diff(gray[50:420, :].astype(np.float32), axis=1))
    col_mean = np.mean(grad_x, axis=0)
    col_cov = np.mean(grad_x >= 1.5, axis=0)
    # Candidate vertical card borders run consistently over y=50..420
    edge_cols = [int(x) for x in range(10, W - 10) if col_mean[x] >= 2.2 and col_cov[x] >= 0.72]
    if len(edge_cols) < 2:
        return None
    # Collapse nearby edge cols (within 6px)
    groups: list[int] = []
    for x in edge_cols:
        if not groups or x - groups[-1] > 6:
            groups.append(x)
        elif col_mean[x] > col_mean[groups[-1]]:
            groups[-1] = x
    # Find tightest pair (lx, rx) near menu bar y=29..38 whose width is 140..420 and has quiet inner margins
    best = None
    for i, lx in enumerate(groups):
        l_margin = float(np.mean(grad_x[:, lx + 3 : min(W - 1, lx + 7)]))
        if l_margin > 2.5:
            continue
        for rx in groups[i + 1 :]:
            pw = rx - lx
            if not (140 <= pw <= 420):
                continue
            r_margin = float(np.mean(grad_x[:, max(0, rx - 6) : max(1, rx - 2)]))
            if r_margin > 2.5:
                continue
            # Check card interior is bright/uniform and starts right below menu bar (y=32..48)
            patch_top = gray[34:140, lx + 4 : rx - 4]
            if patch_top.size == 0 or float(np.median(patch_top)) < 222.0:
                continue
            inside = [
                it for it in menu_ocr
                if lx + 2 <= float(it["cx"]) <= rx - 2 and 34 <= float(it["cy"]) <= 620
            ]
            if len(inside) < 6:
                continue
            # Group inside OCR items into y-rows (<= 9px) so labels and shortcuts on the same row count once
            ys = sorted(float(it["cy"]) for it in inside)
            y_rows: list[list[float]] = []
            for yv in ys:
                if not y_rows or abs(yv - float(np.mean(y_rows[-1]))) > 9.0:
                    y_rows.append([yv])
                else:
                    y_rows[-1].append(yv)
            y_bot = min(H - 40, int(ys[-1] + 22))
            sc = len(y_rows) * 3.0 - pw * 0.05
            # Prefer a genuine menu popover card whose top sits near y=29 (y_first <= 62)
            if ys[0] <= 62:
                sc += 18.0
                if best is None or sc > best[0]:
                    best = (sc, [lx, 29, pw, y_bot - 29], inside)
    if best is None:
        return None
    _, pbox, inside = best
    return {"bbox": pbox, "items": inside}


def _dedup_ext(cands: list[dict[str, Any]], iou_thr: float = 0.55) -> list[dict[str, Any]]:
    prio = {"menu_item": 4, "toggle_checkbox": 4, "checkbox": 4, "dropdown_select": 3, "tab_item": 3}
    cands.sort(key=lambda c: (-prio.get(c.get("hint", ""), 0), -(c["bbox"][2] * c["bbox"][3])))
    kept: list[dict[str, Any]] = []
    for c in cands:
        if any(box_iou(c["bbox"], k["bbox"]) >= iou_thr for k in kept):
            continue
        kept.append(c)
    return kept


def _has_right_chevron(gray: np.ndarray, hsv: np.ndarray, bbox: list[int]) -> float:
    H, W = gray.shape
    x, y, w, h = bbox
    if w < 38 or h < 14 or h > 44:
        return 0.0
    rx1 = max(0, x + w - min(24, max(16, h)))
    rx2 = min(W, x + w - 1)
    ry1, ry2 = max(0, y + 2), min(H, y + h - 2)
    if rx2 <= rx1 or ry2 <= ry1:
        return 0.0
    patch = gray[ry1:ry2, rx1:rx2]
    # Chevron indicator has compact dark-stroke ink cluster inside the right 18-22px cap
    dark_r = float(np.mean(patch <= 145))
    mid_r = float(np.mean((patch >= 150) & (patch <= 238)))
    bg_bright = float(np.percentile(patch, 80)) >= 210.0
    if bg_bright and 0.03 <= dark_r <= 0.36 and mid_r >= 0.08:
        return float(min(1.0, dark_r * 5.0))
    return 0.0


def _has_toggle_thumb(gray: np.ndarray, hsv: np.ndarray, bbox: list[int]) -> float:
    H, W = gray.shape
    x, y, w, h = bbox
    if not (28 <= w <= 56 and 14 <= h <= 28):
        return 0.0
    asp = w / max(h, 1)
    if not (1.45 <= asp <= 2.75):
        return 0.0
    crop_g = gray[max(0, y) : min(H, y + h), max(0, x) : min(W, x + w)]
    crop_s = hsv[max(0, y) : min(H, y + h), max(0, x) : min(W, x + w), 1]
    if crop_g.size == 0:
        return 0.0
    mid = crop_g.shape[1] // 2
    left_w = float(np.mean(crop_g[:, :mid] >= 242))
    right_w = float(np.mean(crop_g[:, mid:] >= 242))
    left_blue = float(np.mean(crop_s[:, :mid] >= 90))
    right_blue = float(np.mean(crop_s[:, mid:] >= 90))
    # ON toggle: bright white thumb on right + blue/green track on left
    if right_w >= 0.28 and left_blue >= 0.35:
        return 1.0
    # OFF toggle: bright white thumb on left + gray track on right
    if left_w >= 0.28 and float(np.mean((crop_g[:, mid:] >= 195) & (crop_g[:, mid:] <= 238))) >= 0.30:
        return 0.9
    return 0.0


def propose_ext_widgets(
    image_path: str,
    win_frame: list[int],
    img_rgb: np.ndarray | None = None,
    ocr_items: list[dict[str, Any]] | None = None,
) -> list[dict[str, Any]]:
    """Pure-GUI proposer for dropdown_select, toggle_checkbox, tab_item, and menu_item."""
    if img_rgb is None:
        bgr = cv2.imread(image_path)
        if bgr is None:
            raise FileNotFoundError(image_path)
        img_rgb = cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB)
    if ocr_items is None:
        ocr_items = run_ocr(image_path)

    H, W = img_rgb.shape[:2]
    gray = cv2.cvtColor(img_rgb, cv2.COLOR_RGB2GRAY)
    hsv = cv2.cvtColor(img_rgb, cv2.COLOR_RGB2HSV)
    wx, wy, ww, wh = [int(v) for v in win_frame]
    wx1, wy1 = max(0, wx), max(0, wy)
    wx2, wy2 = min(W, wx + ww), min(H, wy + wh)
    raw: list[dict[str, Any]] = []

    def add(x: int, y: int, w: int, h: int, hint: str, text: str = "", in_pop: bool = False, peers: int = 0) -> None:
        x = max(0, min(W - 8, int(x)))
        y = max(0, min(H - 8, int(y)))
        w = max(10, min(W - x, int(w)))
        h = max(10, min(H - y, int(h)))
        raw.append({
            "bbox": [x, y, w, h],
            "src": hint,
            "hint": hint,
            "ocr_text": text,
            "in_popover": in_pop,
            "tab_peers": peers,
        })

    # --- 1. Native floating menu popover & menu_item rows ---
    pop = _detect_menu_popover(gray, hsv, ocr_items)
    if pop is not None:
        px, py, pw, ph = pop["bbox"]
        # Group OCR items inside popover into horizontal rows (cy tol <= 9px) to merge label + shortcut
        sorted_items = sorted(pop["items"], key=lambda it: float(it["cy"]))
        grouped_rows: list[list[dict[str, Any]]] = []
        for it in sorted_items:
            icy = float(it["cy"])
            if not grouped_rows or abs(icy - float(np.mean([float(x["cy"]) for x in grouped_rows[-1]]))) > 9.0:
                grouped_rows.append([it])
            else:
                grouped_rows[-1].append(it)
        for r in grouped_rows:
            r.sort(key=lambda it: float(it["x"]))
            cy = int(round(float(np.mean([float(it["cy"]) for it in r]))))
            row_text = " ".join(str(it.get("text", "")).strip() for it in r if str(it.get("text", "")).strip()).strip()
            y1 = max(py + 4, cy - 11)
            add(px + 6, y1, pw - 12, 22, "menu_item", text=row_text, in_pop=True, peers=len(grouped_rows))
        # Deduplicate tightly before returning menu rows + any other visible widgets outside popover

    # --- 2. Toggle switches (blue/green ON & gray OFF pills) ---
    crop_g = gray[wy1:wy2, wx1:wx2]
    crop_h = hsv[wy1:wy2, wx1:wx2]
    # ON blue/green switches
    m_on = cv2.inRange(crop_h, (95, 120, 130), (128, 255, 255)) | cv2.inRange(crop_h, (48, 100, 110), (88, 255, 255))
    cs, _ = cv2.findContours(m_on, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    for c in cs:
        x, y, w, h = cv2.boundingRect(c)
        if 28 <= w <= 56 and 14 <= h <= 28 and 1.4 <= w / max(h, 1) <= 2.8:
            add(wx1 + x, wy1 + y, w, h, "toggle_checkbox")
        # Checkboxes (square 13..24px solid blue rounded square)
        if 13 <= w <= 23 and 13 <= h <= 23 and 0.78 <= w / max(h, 1) <= 1.28:
            if float(np.mean(m_on[y : y + h, x : x + w] > 0)) >= 0.55:
                # Avoid tiny sidebar icons by requiring white checkmark stroke OR vertical column peer
                patch = crop_g[y + 3 : max(y + 4, y + h - 3), x + 3 : max(x + 4, x + w - 3)]
                if patch.size > 0 and 0.08 <= float(np.mean(patch >= 210)) <= 0.45:
                    add(wx1 + x, wy1 + y, w, h, "toggle_checkbox")

    # OFF gray pill toggles (white thumb inside gray capsule)
    m_off = ((crop_g >= 202) & (crop_g <= 235) & (crop_h[..., 1] <= 18)).astype(np.uint8) * 255
    cs, _ = cv2.findContours(m_off, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    for c in cs:
        x, y, w, h = cv2.boundingRect(c)
        if 28 <= w <= 56 and 14 <= h <= 28 and 1.4 <= w / max(h, 1) <= 2.8:
            if _has_toggle_thumb(gray, hsv, [wx1 + x, wy1 + y, w, h]) >= 0.5:
                add(wx1 + x, wy1 + y, w, h, "toggle_checkbox")

    # Unchecked gray square checkboxes aligned vertically with checked checkboxes (14..18px)
    checked_xs = [c["bbox"][0] for c in raw if c["hint"] == "toggle_checkbox" and c["bbox"][2] <= 24]
    if checked_xs:
        for ref_x in set(checked_xs):
            for yy in range(wy1 + 10, wy2 - 20, 2):
                matched_sz = None
                for sz in (14, 16, 18):
                    if yy + sz >= H or ref_x + sz >= W:
                        continue
                    p = gray[yy : yy + sz, max(0, ref_x) : min(W, ref_x + sz)]
                    s = hsv[yy : yy + sz, max(0, ref_x) : min(W, ref_x + sz), 1]
                    if p.shape == (sz, sz) and float(np.mean((p >= 204) & (p <= 238) & (s < 18))) >= 0.58:
                        l_bg = float(np.median(gray[yy + 2 : yy + sz - 2, max(0, ref_x - 5)]))
                        r_bg = float(np.median(gray[yy + 2 : yy + sz - 2, min(W - 1, ref_x + sz + 4)]))
                        if l_bg >= 236 and r_bg >= 236:
                            matched_sz = sz
                            break
                if matched_sz is not None:
                    if not any(abs(c["bbox"][0] - ref_x) <= 6 and abs(c["bbox"][1] - yy) <= 10 for c in raw):
                        add(ref_x, yy, matched_sz, matched_sz, "toggle_checkbox")
    # Also detect standalone pale gray square checkboxes (incl. disabled unchecked like 静音) immediately left of short OCR labels
    for it in ocr_items:
        txt = str(it.get("text", "")).strip()
        if not (1 <= len(txt) <= 8):
            continue
        ix, icy = int(it["x"]), int(round(float(it["cy"])))
        if not (wx1 + 30 <= ix <= wx2 and wy1 + 40 <= icy <= wy2 - 12):
            continue
        cx1 = ix - 22
        cy1 = icy - 9
        if cx1 < wx1 or cy1 < wy1 or cy1 + 18 >= H:
            continue
        p = gray[cy1 : cy1 + 18, cx1 : cx1 + 18]
        s = hsv[cy1 : cy1 + 18, cx1 : cx1 + 18, 1]
        if p.shape == (18, 18) and float(np.mean((p >= 218) & (p <= 246) & (s < 14))) >= 0.72:
            # Verify brighter exterior ring (distinct square checkbox fill, not plain white canvas)
            l_bg = float(np.median(gray[cy1 + 3 : cy1 + 15, max(0, cx1 - 6)]))
            if l_bg - float(np.median(p)) >= 5.0:
                if not any(abs(c["bbox"][0] - cx1) <= 8 and abs(c["bbox"][1] - cy1) <= 8 for c in raw):
                    add(cx1, cy1, 18, 18, "toggle_checkbox", text=txt)

    # --- 3. Dropdown selects (pill/box ending with right chevron / ⇕ icon) ---
    # Strategy A: OCR-anchored right-hand pills on Settings / Format rows
    for it in ocr_items:
        ix, iy, iw, ih = int(it["x"]), int(it["y"]), int(it["width"]), int(it["height"])
        icx, icy = float(it["cx"]), float(it["cy"])
        if not (wx1 <= icx <= wx2 and wy1 <= icy <= wy2):
            continue
        txt = str(it.get("text", "")).strip()
        if len(txt) > 18 or ih > 24:
            continue
        # Look for chevron cap directly on right edge of text OR inside same-row pill
        bx1 = max(wx1, ix - 8)
        bx2 = min(wx2, ix + iw + 26)
        by1 = max(wy1, icy - 12)
        by2 = min(wy2, icy + 12)
        cand_b = [int(bx1), int(by1), int(bx2 - bx1), int(by2 - by1)]
        if 40 <= cand_b[2] <= 190 and _has_right_chevron(gray, hsv, cand_b) >= 0.15:
            # Verify not inside sidebar
            if icx > wx1 + ww * 0.30 or (ww <= 650 and icy <= wy1 + 70):
                add(cand_b[0], cand_b[1], cand_b[2], cand_b[3], "dropdown_select", text=txt)

    # Strategy B: Contoured gray pill boxes (e.g. Finder toolbar group-by, TextEdit font/size/encoding pills)
    m_pill = ((crop_g >= 208) & (crop_g <= 238) & (crop_h[..., 1] <= 18)).astype(np.uint8) * 255
    cs, _ = cv2.findContours(m_pill, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    for c in cs:
        x, y, w, h = cv2.boundingRect(c)
        if 40 <= w <= 340 and 18 <= h <= 36:
            bb = [wx1 + x, wy1 + y, w, h]
            if _has_right_chevron(gray, hsv, bb) >= 0.12:
                txt = " ".join(str(it["text"]).strip() for it in ocr_items if bb[0] - 4 <= float(it["cx"]) <= bb[0] + bb[2] + 4 and bb[1] - 4 <= float(it["cy"]) <= bb[1] + bb[3] + 4)
                add(bb[0], bb[1], bb[2], bb[3], "dropdown_select", text=txt)

    # Strategy C: Pure-visual small chevron circles on right side of Settings rows (works even when OCR misses short text like 自动)
    m_chev_badge = ((crop_g >= 210) & (crop_g <= 244) & (crop_h[..., 1] <= 18)).astype(np.uint8) * 255
    cs, _ = cv2.findContours(m_chev_badge, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    for c in cs:
        x, y, w, h = cv2.boundingRect(c)
        if 16 <= w <= 26 and 16 <= h <= 26 and 0.78 <= w / max(h, 1) <= 1.28:
            # Must sit near right edge of a Settings card (x > 0.72*ww)
            if x >= ww * 0.72 and wy1 + 40 <= wy1 + y <= wy2 - 14:
                p = crop_g[y + 3 : y + h - 3, x + 3 : x + w - 3]
                if p.size > 0 and 0.03 <= float(np.mean(p <= 135)) <= 0.35:
                    bx = max(wx1 + int(ww * 0.55), wx1 + x - 62)
                    add(bx, wy1 + y - 2, wx1 + x + w + 2 - bx, h + 4, "dropdown_select")

    # Strategy D: Finder/AppKit rounded glass toolbar dropdown pills via Canny edge contour (white pill on toolbar)
    edges_tb = cv2.Canny(crop_g[: min(crop_g.shape[0], 110), :], 10, 40)
    dil_tb = cv2.dilate(edges_tb, np.ones((2, 2), np.uint8), iterations=1)
    cs, _ = cv2.findContours(dil_tb, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    for c in cs:
        x, y, w, h = cv2.boundingRect(c)
        if 42 <= w <= 96 and 20 <= h <= 42 and 1.25 <= w / max(h, 1) <= 3.1:
            bb = [wx1 + x, wy1 + y, w, h]
            if _has_right_chevron(gray, hsv, bb) >= 0.08:
                add(bb[0], bb[1], bb[2], bb[3], "dropdown_select")

    # --- 4. Tab items & Segmented controls ---
    # Strategy A: Multi-tab horizontal OCR strips (Safari tabs, iTerm tabs, Settings 输出/输入)
    # Group OCR items with similar y (<= 6px) in upper 75% of window
    win_ocr = [it for it in ocr_items if wx1 <= float(it["cx"]) <= wx2 and wy1 <= float(it["cy"]) <= wy1 + wh * 0.78]
    y_bins: dict[int, list[dict[str, Any]]] = {}
    for it in win_ocr:
        t = str(it.get("text", "")).strip()
        if not t or len(t) > 16 or t in ("+", "＋", "-", "×", "x", "<", ">", "＜", "＞"):
            continue
        yk = int(round(float(it["cy"]) / 8.0))
        hit_k = next((k for k in y_bins if abs(k - yk) <= 1), None)
        if hit_k is None:
            y_bins[yk] = [it]
        else:
            y_bins[hit_k].append(it)
    for items in y_bins.values():
        items.sort(key=lambda it: float(it["cx"]))
        if len(items) < 2 or len(items) > 5:
            continue
        # Check horizontal regularity (tabs span evenly across a strip)
        xs = [float(it["cx"]) for it in items]
        if max(xs) - min(xs) < 100:
            continue
        y_mid = int(round(float(np.median([float(it["cy"]) for it in items]))))
        # Equal-width cell partition centered on each tab label inside window width (or strip width)
        k = len(items)
        if k == 2 and (xs[1] - xs[0]) >= 140:
            span = xs[1] - xs[0]
            half = int(min(ww * 0.45, span) / 2.0)
            for it in items:
                cx = int(round(float(it["cx"])))
                add(cx - half, y_mid - 13, half * 2, 26, "tab_item", text=str(it["text"]).strip(), peers=k)
        elif k >= 3:
            # Uniform spacing check (exclude random table columns)
            gaps = [xs[i + 1] - xs[i] for i in range(k - 1)]
            if max(gaps) <= min(gaps) * 1.35 and min(gaps) >= 90:
                seg_w = int(round(float(np.median(gaps))))
                for it in items:
                    cx = int(round(float(it["cx"])))
                    add(max(wx1 + 6, cx - seg_w // 2), y_mid - 14, min(seg_w, wx2 - max(wx1 + 6, cx - seg_w // 2) - 6), 28, "tab_item", text=str(it["text"]).strip(), peers=k)

    # Strategy B: Visual segmented control tracks (Finder view icons, TextEdit align buttons, Appearance preview cards)
    # 1) Blue-selected appearance preview cards & adjacent gray peer cards
    m_sel_card = cv2.inRange(crop_h, (95, 110, 130), (125, 255, 255))
    cs, _ = cv2.findContours(m_sel_card, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    for c in cs:
        x, y, w, h = cv2.boundingRect(c)
        if 42 <= w <= 96 and 32 <= h <= 62:
            add(wx1 + x, wy1 + y, w, h, "tab_item", peers=3)
            for dx in (-w - 10, w + 10):
                nx = wx1 + x + dx
                if wx1 + 180 <= nx <= wx2 - w:
                    add(nx, wy1 + y, w, h, "tab_item", peers=3)
        # 1b) Wide 2-way blue-selected segmented control (e.g. System Settings 输出 | 输入, AppKit 新建文稿 | 打开和保存)
        if 64 <= w <= 280 and 18 <= h <= 34:
            if wy1 + y <= wy1 + wh * 0.72:
                add(wx1 + x, wy1 + y, w, h, "tab_item", peers=2)
                if wx1 + x + 2 * w <= wx2 + 12:
                    add(wx1 + x + w, wy1 + y, w, h, "tab_item", peers=2)
                if wx1 + x - w >= wx1:
                    add(wx1 + x - w, wy1 + y, w, h, "tab_item", peers=2)
    # 2) Tight horizontal icon segmented groups (Finder 4-icon bar at toolbar, TextEdit 4-align bar)
    m_seg = ((crop_g >= 214) & (crop_g <= 250) & (crop_h[..., 1] <= 18)).astype(np.uint8) * 255
    for c_src in (m_seg, dil_tb):
        cs, _ = cv2.findContours(c_src, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
        for c in cs:
            x, y, w, h = cv2.boundingRect(c)
            if 74 <= w <= 175 and 18 <= h <= 44 and 2.6 <= w / max(h, 1) <= 6.5:
                if wy1 + y <= wy1 + 160:
                    sw = w // 4
                    for gi in range(4):
                        add(wx1 + x + gi * sw, wy1 + y, sw, h, "tab_item", peers=4)
    # 2b) Blue-active icon segment inside a 4-way alignment group (e.g. TextEdit align_left_selected!)
    cs, _ = cv2.findContours(m_sel_card, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    for c in cs:
        x, y, w, h = cv2.boundingRect(c)
        if 16 <= w <= 30 and 16 <= h <= 28 and 0.68 <= w / max(h, 1) <= 1.35 and wy1 + y <= wy1 + 150:
            # Verify this is an icon button in a toolbar row (not a checkbox in left sidebar of Settings)
            if wx1 + x >= wx1 + ww * 0.35:
                for gi in range(4):
                    nx = wx1 + x + gi * w
                    if nx + w <= wx2:
                        add(nx, wy1 + y, w, h, "tab_item", peers=4)

    # Deduplicate cleanly while keeping menu items intact
    deduped = _dedup_ext(raw, iou_thr=0.52)
    return deduped


def _luma_stats(img_rgb: np.ndarray, bbox: list[int]) -> dict[str, float]:
    H, W = img_rgb.shape[:2]
    x, y, w, h = bbox
    x1, y1 = max(0, x), max(0, y)
    x2, y2 = min(W, x + w), min(H, y + h)
    crop = img_rgb[y1:y2, x1:x2]
    if crop.size == 0:
        crop = np.full((8, 8, 3), 240, dtype=np.uint8)
    g = cv2.cvtColor(crop, cv2.COLOR_RGB2GRAY)
    hsv = cv2.cvtColor(crop, cv2.COLOR_RGB2HSV)
    edges = cv2.Canny(g, 30, 100)
    mid = max(1, g.shape[1] // 2)
    ox1, oy1 = max(0, x1 - 4), max(0, y1 - 4)
    ox2, oy2 = min(W, x2 + 4), min(H, y2 + 4)
    ring_g = cv2.cvtColor(img_rgb[oy1:oy2, ox1:ox2], cv2.COLOR_RGB2GRAY)
    ring_s = cv2.cvtColor(img_rgb[oy1:oy2, ox1:ox2], cv2.COLOR_RGB2HSV)[..., 1]
    mask = np.ones(ring_g.shape, dtype=bool)
    mask[(y1 - oy1) : (y2 - oy1), (x1 - ox1) : (x2 - ox1)] = False
    r_luma = float(np.median(ring_g[mask])) if np.any(mask) else float(np.median(g))
    r_sat = float(np.median(ring_s[mask])) if np.any(mask) else 0.0
    accent = float(np.mean((hsv[..., 0] >= 90) & (hsv[..., 0] <= 130) & (hsv[..., 1] >= 80)))
    green = float(np.mean((hsv[..., 0] >= 48) & (hsv[..., 0] <= 88) & (hsv[..., 1] >= 80)))
    return {
        "p10": float(np.percentile(g, 10)) / 255.0,
        "p50": float(np.percentile(g, 50)) / 255.0,
        "p90": float(np.percentile(g, 90)) / 255.0,
        "mean_g": float(np.mean(g)) / 255.0,
        "mean_sat": float(np.mean(hsv[..., 1])) / 255.0,
        "accent": accent + green,
        "edge": float(np.mean(edges > 0)),
        "left_l": float(np.mean(g[:, :mid])) / 255.0,
        "right_l": float(np.mean(g[:, mid:])) / 255.0,
        "ring_l": r_luma / 255.0,
        "ring_s": r_sat / 255.0,
        "contrast": (float(np.percentile(g, 95)) - float(np.percentile(g, 5))) / 255.0,
    }


def encode_ext_widget_64d(
    cand: dict[str, Any],
    all_cands: list[dict[str, Any]],
    img_rgb: np.ndarray,
    win_frame: list[int],
    cls_idx: int,
    vit_proj_20: np.ndarray,
) -> np.ndarray:
    """Exact 64-dim encoding for [dropdown_select, toggle_checkbox, tab_item, menu_item]."""
    vec = np.zeros(64, dtype=np.float64)
    vec[cls_idx] = 1.0  # slots 0..3

    gray = cv2.cvtColor(img_rgb, cv2.COLOR_RGB2GRAY)
    hsv = cv2.cvtColor(img_rgb, cv2.COLOR_RGB2HSV)
    bx, by, bw, bh = cand["bbox"]
    wx, wy, ww, wh = win_frame
    ww, wh = max(1, ww), max(1, wh)

    has_chev = _has_right_chevron(gray, hsv, cand["bbox"])
    has_thumb = _has_toggle_thumb(gray, hsv, cand["bbox"])
    peers_n = min(float(cand.get("tab_peers", 0)), 6.0) / 6.0
    in_pop = 1.0 if cand.get("in_popover") else 0.0
    vec[4:8] = [has_chev, has_thumb, peers_n, in_pop]

    rx, ry = (bx - wx) / ww, (by - wy) / wh
    rw, rh = bw / ww, bh / wh
    rcx, rcy = rx + rw / 2.0, ry + rh / 2.0
    aspect = min(bw / max(bh, 1), 16.0) / 16.0
    area_r = min((bw * bh) / (ww * wh), 1.0)
    vec[8:20] = [
        rx, ry, rw, rh, rcx, rcy, aspect, area_r,
        float(np.clip(rx, 0, 1)), float(np.clip(1 - (rx + rw), 0, 1)),
        float(np.clip(ry, 0, 1)), float(np.clip(1 - (ry + rh), 0, 1)),
    ]

    st = _luma_stats(img_rgb, cand["bbox"])
    vec[20:28] = [st["mean_g"], st["mean_sat"], st["accent"], st["edge"], st["left_l"] - st["right_l"], st["contrast"], st["p10"], st["p90"]]

    # Neighborhood context (horizontal/vertical peers)
    h_peers = 0
    v_peers = 0
    for o in all_cands:
        if o is cand:
            continue
        ob = o["bbox"]
        if abs((ob[1] + ob[3] / 2) - (by + bh / 2)) <= 12 and abs(ob[0] - bx) <= 450:
            h_peers += 1
        if abs(ob[0] - bx) <= 20 and abs((ob[1] + ob[3] / 2) - (by + bh / 2)) <= 45:
            v_peers += 1
    is_small_sq = 1.0 if (12 <= bw <= 24 and 12 <= bh <= 24) else 0.0
    is_pill_tog = 1.0 if (28 <= bw <= 56 and 14 <= bh <= 28) else 0.0
    is_menu_w = 1.0 if (140 <= bw <= 350 and 16 <= bh <= 28) else 0.0
    is_right_side = 1.0 if rcx >= 0.65 else 0.0
    is_top_half = 1.0 if rcy <= 0.45 else 0.0
    is_left_col = 1.0 if rcx <= 0.35 else 0.0
    vec[28:36] = [min(h_peers, 5) / 5.0, min(v_peers, 5) / 5.0, is_small_sq, is_pill_tog, is_menu_w, is_right_side, is_top_half, is_left_col]

    txt = str(cand.get("ocr_text", "")).strip()
    vec[36:44] = [
        1.0 if not txt else 0.0,
        min(len(txt), 24) / 24.0,
        1.0 if any(ch in txt for ch in ("⌘", "⌥", "⌃", "⇧", "fn")) else 0.0,
        1.0 if "..." in txt or "…" in txt else 0.0,
        1.0 if any(ch in txt for ch in ("✓", "✔", "V")) and len(txt) <= 14 else 0.0,
        1.0 if 0 < len(txt) <= 8 else 0.0,
        1.0 if any(ch.isdigit() for ch in txt) else 0.0,
        1.0 if rcx >= 0.55 and len(txt) > 0 else 0.0,
    ]
    vec[44:64] = vit_proj_20
    return np.nan_to_num(vec, nan=0.0, posinf=1.0, neginf=-1.0)


def encode_widget_state_64d(
    cand: dict[str, Any],
    all_cands: list[dict[str, Any]],
    img_rgb: np.ndarray,
    win_frame: list[int],
    state_idx: int,
    vit_proj_20: np.ndarray,
) -> np.ndarray:
    """Exact 64-dim encoding for [focused, disabled, selected, checked]."""
    vec = np.zeros(64, dtype=np.float64)
    vec[state_idx] = 1.0  # slots 0..3

    H, W = img_rgb.shape[:2]
    bx, by, bw, bh = cand["bbox"]
    wx, wy, ww, wh = win_frame
    ww, wh = max(1, ww), max(1, wh)
    x1, y1 = max(0, bx), max(0, by)
    x2, y2 = min(W, bx + bw), min(H, by + bh)
    crop = img_rgb[y1:y2, x1:x2]
    if crop.size == 0:
        crop = np.full((8, 8, 3), 240, dtype=np.uint8)
    hsv = cv2.cvtColor(crop, cv2.COLOR_RGB2HSV)
    gray = cv2.cvtColor(crop, cv2.COLOR_RGB2GRAY)

    # Focus ring or crisp vertical blue/dark caret signal
    focus_sig = 0.0
    if gray.shape[0] >= 12 and gray.shape[1] >= 12:
        bmask = (hsv[..., 0] >= 92) & (hsv[..., 0] <= 130) & (hsv[..., 1] >= 45)
        top_b = float(np.mean(bmask[:4, :]))
        bot_b = float(np.mean(bmask[-4:, :]))
        left_b = float(np.mean(bmask[:, :4]))
        right_b = float(np.mean(bmask[:, -4:]))
        if top_b >= 0.35 and bot_b >= 0.35 and left_b >= 0.25 and right_b >= 0.25:
            focus_sig = 1.0
        # Check crisp vertical caret inside inner crop
        inner_b = bmask[2:-2, 2:-2]
        if inner_b.size > 0 and float(np.max(np.sum(inner_b, axis=0))) >= 11.0 and float(np.mean(inner_b)) <= 0.06:
            focus_sig = 1.0

    st = _luma_stats(img_rgb, cand["bbox"])
    # Compare against nearby peers (same size / row / group) for selected vs unselected & disabled vs enabled!
    peer_lumas, peer_accents, peer_contrasts = [], [], []
    for o in all_cands:
        if o is cand:
            continue
        ob = o["bbox"]
        same_h = abs(ob[3] - bh) <= 10
        same_w = abs(ob[2] - bw) <= max(24, bw * 0.4)
        aligned_h = abs((ob[1] + ob[3] / 2) - (by + bh / 2)) <= 12
        aligned_v = abs(ob[0] - bx) <= 24 and abs((ob[1] + ob[3] / 2) - (by + bh / 2)) <= 180
        if same_h and (aligned_h or (aligned_v and same_w)):
            ps = _luma_stats(img_rgb, ob)
            peer_lumas.append(ps["mean_g"])
            peer_accents.append(ps["accent"])
            peer_contrasts.append(ps["contrast"])

    has_peers = 1.0 if peer_lumas else 0.0
    in_minus_peer_l = (st["mean_g"] - float(np.mean(peer_lumas))) if peer_lumas else 0.0
    in_minus_peer_a = (st["accent"] - float(np.mean(peer_accents))) if peer_accents else 0.0
    in_minus_peer_c = (st["contrast"] - float(np.mean(peer_contrasts))) if peer_contrasts else 0.0

    # Toggle/checkbox ON & menu-checkmark signal
    chk_on = 0.0
    if 12 <= bw <= 56 and 12 <= bh <= 28:
        if st["accent"] >= 0.25:
            chk_on = 1.0
    elif bw >= 120 and bh <= 30:
        # Check left 20px checkmark ink inside menu_item
        left_cap = gray[:, : min(22, gray.shape[1])]
        if left_cap.size > 0 and 0.02 <= float(np.mean(left_cap <= 110)) <= 0.22:
            chk_on = 0.65

    vec[4:8] = [focus_sig, st["contrast"], in_minus_peer_l + in_minus_peer_a * 2.0, chk_on]

    rx, ry = (bx - wx) / ww, (by - wy) / wh
    rw, rh = bw / ww, bh / wh
    aspect = min(bw / max(bh, 1), 16.0) / 16.0
    vec[8:20] = [
        rx, ry, rw, rh, rx + rw / 2, ry + rh / 2, aspect, min((bw * bh) / (ww * wh), 1.0),
        float(np.clip(rx, 0, 1)), float(np.clip(1 - (rx + rw), 0, 1)),
        float(np.clip(ry, 0, 1)), float(np.clip(1 - (ry + rh), 0, 1)),
    ]

    vec[20:28] = [st["p10"], st["p50"], st["p90"], st["mean_sat"], st["accent"], st["edge"], st["left_l"], st["right_l"]]
    vec[28:36] = [
        st["mean_g"] - st["ring_l"],
        st["mean_sat"] - st["ring_s"],
        in_minus_peer_l,
        in_minus_peer_a,
        in_minus_peer_c,
        has_peers,
        1.0 if (12 <= bw <= 56 and 12 <= bh <= 28) else 0.0,
        1.0 if (bw >= 100 and bh <= 40) else 0.0,
    ]
    txt = str(cand.get("ocr_text", "")).strip()
    vec[36:44] = [
        1.0 if not txt else 0.0,
        min(len(txt), 24) / 24.0,
        1.0 if st["p10"] >= 0.48 else 0.0,  # pale/washed-out text cue (disabled!)
        1.0 if st["p10"] <= 0.25 else 0.0,  # crisp dark text cue (enabled!)
        1.0 if (st["accent"] >= 0.30 and bw >= 20) else 0.0,
        1.0 if (st["mean_g"] >= 0.96 and has_peers > 0 and in_minus_peer_l >= 0.06) else 0.0,  # bright white active tab!
        1.0 if (0.78 <= st["mean_g"] <= 0.945 and (st["mean_g"] - st["ring_l"] <= -0.020 or (has_peers > 0 and in_minus_peer_l <= -0.020))) else 0.0,  # gray selected sidebar row!
        1.0 if cand.get("in_popover") else 0.0,
    ]
    vec[44:64] = vit_proj_20
    return np.nan_to_num(vec, nan=0.0, posinf=1.0, neginf=-1.0)


def check_proposer_recall() -> int:
    m = json.loads((paths.MANIFESTS_DIR / "item2_manifest.json").read_text(encoding="utf-8"))
    stats: dict[str, dict[str, list[int]]] = {}
    misses = []
    for fr in m["frames"]:
        sp = fr["split"]
        if sp == "blind_item2":
            continue  # Report train+val strictly before training
        stats.setdefault(sp, {})
        cands = propose_ext_widgets(str(paths.resolve_repo_path(fr["path"])), fr["winFrame"])
        cboxes = [c["bbox"] for c in cands]
        for t in fr["targets"]:
            cls = t["cls"]
            stats[sp].setdefault(cls, [0, 0])
            stats[sp][cls][1] += 1
            if any(matches_gt(cb, t["bbox"]) for cb in cboxes):
                stats[sp][cls][0] += 1
            else:
                misses.append({"frame": fr["id"], "split": sp, "cls": cls, "label": t["label"], "gt": t["bbox"], "n_cands": len(cands)})
    print("=== ITEM 2 PROPOSER RECALL (train_item2 + val_item2 ONLY) ===")
    for sp, d in stats.items():
        th, tn = sum(v[0] for v in d.values()), sum(v[1] for v in d.values())
        print(f"[{sp}] TOTAL {th}/{tn} ({100.0 * th / max(1, tn):.1f}%)")
        for cls, (h, n) in sorted(d.items()):
            print(f"  {cls:18s}: {h}/{n} ({100.0 * h / max(1, n):.1f}%)")
    if misses:
        print("=== MISSES ===")
        for mm in misses[:20]:
            print(" ", mm)
    return 0


if __name__ == "__main__":
    raise SystemExit(check_proposer_recall())
