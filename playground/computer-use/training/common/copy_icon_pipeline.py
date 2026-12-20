#!/usr/bin/env python3
"""Pure-GUI Copy-Icon Proposer & Exact 64-dim Encoder (Track 7 Cross-App Relay).

Detects Copy action icons and post-click Copy-Success checkmark feedback
across light & dark themes, icon-only bars, code-block headers, and pill buttons.
Distinguishes Copy/Checkmark from sibling hard-negative icons (up/down/refresh/share/edit).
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

COPY_CLASSES = ["copy_idle", "copy_success"]


def _matches_copy(cand_bb: list[int], gt_bb: list[int]) -> bool:
    if box_iou(cand_bb, gt_bb) >= 0.40:
        return True
    cx, cy = cand_bb[0] + cand_bb[2] / 2.0, cand_bb[1] + cand_bb[3] / 2.0
    gx, gy = gt_bb[0] + gt_bb[2] / 2.0, gt_bb[1] + gt_bb[3] / 2.0
    return abs(cx - gx) <= 10.0 and abs(cy - gy) <= 10.0


def _merge_cands(cands: list[dict[str, Any]], iou_thr: float = 0.45) -> list[dict[str, Any]]:
    cands.sort(key=lambda c: (-int(c.get("isPill", False)), -(c["bbox"][2] * c["bbox"][3])))
    kept: list[dict[str, Any]] = []
    for c in cands:
        if any(box_iou(c["bbox"], k["bbox"]) >= iou_thr for k in kept):
            continue
        kept.append(c)
    return kept


def propose_copy_icons(
    image_path: str,
    win_frame: list[int],
    img_rgb: np.ndarray | None = None,
    ocr_items: list[dict[str, Any]] | None = None,
) -> list[dict[str, Any]]:
    """Theme-invariant proposer for small action icons + copy/copied pill buttons."""
    if img_rgb is None:
        bgr = cv2.imread(image_path)
        if bgr is None:
            raise FileNotFoundError(image_path)
        img_rgb = cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB)
    if ocr_items is None:
        ocr_items = run_ocr(image_path)

    H, W = img_rgb.shape[:2]
    wx, wy, ww, wh = [int(v) for v in win_frame]
    wx1, wy1 = max(0, wx + 4), max(0, wy + 28)
    wx2, wy2 = min(W, wx + ww - 4), min(H, wy + wh - 4)

    gray = cv2.cvtColor(img_rgb, cv2.COLOR_RGB2GRAY)
    hsv = cv2.cvtColor(img_rgb, cv2.COLOR_RGB2HSV)
    # Local median background makes icon strokes pop equally on light AND dark themes
    bg = cv2.medianBlur(gray, 35)
    diff = np.abs(gray.astype(np.float32) - bg.astype(np.float32))
    mask = ((diff >= 35.0) | ((hsv[..., 1] >= 65) & (diff >= 10.0))).astype(np.uint8) * 255

    raw: list[dict[str, Any]] = []
    # Strategy A: OCR-anchored pill buttons ("复制", "Copy", "已复制", "Copied")
    for it in ocr_items:
        txt = str(it.get("text", "")).strip()
        tl = txt.lower()
        if not any(k in tl for k in ("复制", "已复制", "copy", "copied")):
            continue
        ix, iy, iw, ih = int(it["x"]), int(it["y"]), int(it["width"]), int(it["height"])
        icx, icy = float(it["cx"]), float(it["cy"])
        if not (wx1 <= icx <= wx2 and wy1 <= icy <= wy2) or iw > 90 or ih > 28:
            continue
        # Expand left to include the inline SVG icon inside the pill
        bx1 = max(wx1, ix - 28)
        bx2 = min(wx2, ix + iw + 12)
        by1 = max(wy1, int(round(icy)) - 15)
        by2 = min(wy2, int(round(icy)) + 15)
        if 48 <= (bx2 - bx1) <= 108 and 20 <= (by2 - by1) <= 36:
            raw.append({
                "bbox": [bx1, by1, bx2 - bx1, by2 - by1],
                "isPill": True,
                "ocrText": txt,
                "src": "pill_ocr",
            })

    # Strategy B: Small square stroke-glyph icons inside action bars & code-block headers
    roi_m = mask[wy1:wy2, wx1:wx2]
    dil = cv2.dilate(roi_m, np.ones((5, 5), np.uint8), iterations=1)
    cs, _ = cv2.findContours(dil, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    for c in cs:
        x, y, w, h = cv2.boundingRect(c)
        if not (14 <= w <= 38 and 14 <= h <= 38):
            continue
        asp = w / max(1.0, float(h))
        if not (0.62 <= asp <= 1.60):
            continue
        cx, cy = wx1 + x + w // 2, wy1 + y + h // 2
        sz = 30
        bx1 = max(0, cx - sz // 2)
        by1 = max(0, cy - sz // 2)
        bx2 = min(W, bx1 + sz)
        by2 = min(H, by1 + sz)
        bb = [bx1, by1, bx2 - bx1, by2 - by1]
        # Skip icons fully subsumed inside an OCR pill button
        if any(r["isPill"] and r["bbox"][0] - 2 <= cx <= r["bbox"][0] + r["bbox"][2] + 2 and r["bbox"][1] - 2 <= cy <= r["bbox"][1] + r["bbox"][3] + 2 for r in raw):
            continue
        # Skip isolated text characters right inside long text lines (keep action-bar & code-header icons!)
        txt_hit = " ".join(
            str(it["text"]).strip() for it in ocr_items
            if bb[0] <= float(it["cx"]) <= bb[0] + bb[2] and bb[1] <= float(it["cy"]) <= bb[1] + bb[3]
        ).strip()
        raw.append({
            "bbox": bb,
            "isPill": False,
            "ocrText": txt_hit,
            "src": "icon_cc",
        })

    cands = _merge_cands(raw, iou_thr=0.45)
    # Keep only candidates that either are pills OR have at least 1 horizontal action-bar peer within 200px
    # (eliminates random single punctuation dots in prose!)
    filtered: list[dict[str, Any]] = []
    for c in cands:
        if c["isPill"]:
            filtered.append(c)
            continue
        cx, cy = c["bbox"][0] + c["bbox"][2] / 2.0, c["bbox"][1] + c["bbox"][3] / 2.0
        peers = sum(
            1 for o in cands
            if o is not c
            and abs((o["bbox"][1] + o["bbox"][3] / 2.0) - cy) <= 14.0
            and abs((o["bbox"][0] + o["bbox"][2] / 2.0) - cx) <= 220.0
        )
        if peers >= 1:
            filtered.append(c)
    return filtered


def encode_copy_icon_64d(
    cand: dict[str, Any],
    all_cands: list[dict[str, Any]],
    img_rgb: np.ndarray,
    win_frame: list[int],
    cls_idx: int,
    vit_proj_20: np.ndarray,
    ocr_items: list[dict[str, Any]] | None = None,
) -> np.ndarray:
    """Exact 64-dim encoding for [copy_idle, copy_success] (theme-invariant)."""
    vec = np.zeros(64, dtype=np.float64)
    vec[cls_idx] = 1.0  # slots 0..1

    H, W = img_rgb.shape[:2]
    x, y, w, h = [int(v) for v in cand["bbox"]]
    wx, wy, ww, wh = [int(v) for v in win_frame]
    ww, wh = max(1, ww), max(1, wh)
    x1, y1 = max(0, x), max(0, y)
    x2, y2 = min(W, x + w), min(H, y + h)
    crop = img_rgb[y1:y2, x1:x2]
    if crop.size == 0:
        crop = np.full((20, 20, 3), 240, dtype=np.uint8)
    cg = cv2.cvtColor(crop, cv2.COLOR_RGB2GRAY)
    chsv = cv2.cvtColor(crop, cv2.COLOR_RGB2HSV)

    # Estimate local bg from outer border ring
    ring = np.concatenate([cg[0, :], cg[-1, :], cg[:, 0], cg[:, -1]])
    bg_l = float(np.median(ring)) if ring.size else float(np.median(cg))
    is_dark = 1.0 if bg_l < 120.0 else 0.0
    fg_mask = np.abs(cg.astype(np.float32) - bg_l) >= 32.0
    fg_delta = float(np.mean(np.abs(cg.astype(np.float32) - bg_l))) / 255.0
    ink_density = float(np.mean(fg_mask))

    # Green checkmark / copied highlight cues
    green_m = (chsv[..., 0] >= 48) & (chsv[..., 0] <= 90) & (chsv[..., 1] >= 45) & (chsv[..., 2] >= 70)
    green_frac = float(np.mean(green_m))
    blue_frac = float(np.mean((chsv[..., 0] >= 95) & (chsv[..., 0] <= 130) & (chsv[..., 1] >= 65)))

    # Stroke directional gradients (separates rectilinear copy rectangles from curved thumbs/refresh/diagonal check!)
    gx = np.abs(cv2.Sobel(cg, cv2.CV_32F, 1, 0, ksize=3))
    gy = np.abs(cv2.Sobel(cg, cv2.CV_32F, 0, 1, ksize=3))
    mag = gx + gy + 1e-6
    strong = mag >= 80.0
    horiz_f = float(np.mean((gy > gx * 1.6) & strong))
    vert_f = float(np.mean((gx > gy * 1.6) & strong))
    diag_f = float(np.mean((np.abs(gx - gy) <= mag * 0.45) & strong))
    hv_ratio = float(min(4.0, (horiz_f + vert_f) / max(1e-4, diag_f))) / 4.0

    # Checkmark diagonal asymmetry (upper-right & lower-center ink vs upper-left empty)
    ch, cw = fg_mask.shape
    mh, mw = max(1, ch // 2), max(1, cw // 2)
    ur = float(np.mean(fg_mask[:mh, mw:]))
    ll = float(np.mean(fg_mask[mh:, :mw]))
    ul = float(np.mean(fg_mask[:mh, :mw]))
    check_asym = float(np.clip((ur - ul) + (diag_f - horiz_f), -1.0, 1.0))

    txt = str(cand.get("ocrText", "")).strip().lower()
    is_pill = 1.0 if cand.get("isPill") else 0.0
    has_copy_ocr = 1.0 if ("复制" in txt or "copy" in txt) else 0.0
    has_copied_ocr = 1.0 if ("已复制" in txt or "copied" in txt) else 0.0
    vec[2:8] = [
        min(1.0, green_frac * 5.0),
        check_asym,
        hv_ratio,
        ur - ll,
        is_pill,
        1.0 if (has_copy_ocr or has_copied_ocr) else 0.0,
    ]

    # Window-relative geometry
    rx, ry = (x - wx) / ww, (y - wy) / wh
    rw, rh = w / ww, h / wh
    aspect = min(w / max(1.0, float(h)), 4.0) / 4.0
    area_r = min((w * h) / (ww * wh), 0.1) * 10.0
    vec[8:20] = [
        rx, ry, rw, rh, rx + rw / 2.0, ry + rh / 2.0, aspect, area_r,
        float(np.clip(rx, 0, 1)), float(np.clip(1 - (rx + rw), 0, 1)),
        float(np.clip(ry, 0, 1)), float(np.clip(1 - (ry + rh), 0, 1)),
    ]

    # Theme-invariant contrast & directional stroke stats
    vec[20:28] = [
        fg_delta, ink_density, float(np.mean(chsv[..., 1])) / 255.0,
        green_frac, blue_frac, horiz_f, vert_f, diag_f,
    ]

    # Horizontal action-bar peer context (Copy is VERY frequently leftmost in action bars & code headers!)
    cx, cy = x + w / 2.0, y + h / 2.0
    row_peers = [
        o for o in all_cands
        if o is not cand
        and abs((o["bbox"][1] + o["bbox"][3] / 2.0) - cy) <= 14.0
        and abs((o["bbox"][0] + o["bbox"][2] / 2.0) - cx) <= 260.0
    ]
    left_peers = sum(1 for o in row_peers if (o["bbox"][0] + o["bbox"][2] / 2.0) < cx - 8.0)
    is_leftmost = 1.0 if (len(row_peers) >= 1 and left_peers == 0) else 0.0
    rank_norm = left_peers / max(1.0, float(len(row_peers))) if row_peers else 0.0
    near_right = 1.0 if (rx + rw) >= 0.72 else 0.0
    is_sq = 1.0 if (0.75 <= w / max(1.0, float(h)) <= 1.35) else 0.0
    vec[28:36] = [
        min(len(row_peers), 6) / 6.0,
        is_leftmost,
        rank_norm,
        near_right,
        1.0 if ry >= 0.20 else 0.0,
        is_dark,
        is_sq,
        min(1.0, ink_density * 3.0),
    ]

    # OCR context cues
    near_code_lang = 0.0
    if ocr_items:
        for it in ocr_items:
            t = str(it.get("text", "")).strip().lower()
            if abs(float(it["cy"]) - cy) <= 18.0 and t in ("shell", "bash", "env", "python", "js", "ts", "json", "sql", "code", "yaml"):
                near_code_lang = 1.0
                break
    vec[36:44] = [
        has_copy_ocr,
        has_copied_ocr,
        1.0 if any(ch in txt for ch in ("✓", "✔", "v")) and has_copied_ocr > 0 else 0.0,
        1.0 if not txt else 0.0,
        min(len(txt), 12) / 12.0,
        near_code_lang,
        1.0 if (0.10 <= (rx + rw / 2.0) <= 0.95) else 0.0,
        1.0 if (ry + rh / 2.0) >= 0.45 else 0.0,
    ]
    vec[44:64] = vit_proj_20
    return np.nan_to_num(vec, nan=0.0, posinf=1.0, neginf=-1.0)


def check_proposer_recall() -> int:
    m = json.loads((paths.MANIFESTS_DIR / "copy_icon_gt_manifest.json").read_text(encoding="utf-8"))
    for sp in ("train_copy", "val_copy"):
        hit, tot, c_tot = 0, 0, 0
        misses = []
        for fr in m["frames"]:
            if fr["split"] != sp:
                continue
            p = str(paths.resolve_repo_path(fr["path"]))
            cands = propose_copy_icons(p, fr["winFrame"])
            c_tot += len(cands)
            for t in fr["targets"]:
                if t["cls"] not in COPY_CLASSES:
                    continue
                tot += 1
                if any(_matches_copy(c["bbox"], t["bbox"]) for c in cands):
                    hit += 1
                else:
                    misses.append({"frame": fr["id"], "cls": t["cls"], "gt": t["bbox"]})
        print(f"[{sp}] TOTAL {hit}/{tot} ({100.0 * hit / max(1, tot):.1f}%) totalCands={c_tot}")
        for mm in misses:
            print("  MISS:", mm)
    return 0


if __name__ == "__main__":
    raise SystemExit(check_proposer_recall())
