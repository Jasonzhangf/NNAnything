#!/usr/bin/env python3
"""Pure-GUI candidate proposer, cached square-padded DINOv2 extractor, and 64-dim encoder.

STRICT BOUNDARY: Zero Accessibility (AX) attributes enter proposal or encoding.
"""

from __future__ import annotations

import hashlib
import io
import json
import math
import subprocess
import urllib.request
from pathlib import Path
from typing import Any

import cv2
import numpy as np
from PIL import Image

import sys
_CU_LIB = str(Path(__file__).resolve().parent)
if _CU_LIB not in sys.path:
    sys.path.insert(0, _CU_LIB)
import paths
paths.ensure_sys_path()

OCR_BIN = str(paths.OCR_BIN)
OCR_CACHE_PATH = paths.OCR_CACHE_PATH
VIT_CACHE_PATH = paths.VIT_CACHE_PATH
PCA_PATH = paths.resolve_weight("track1_flat/vit-pca-20d.json")
INFER_URL = "http://127.0.0.1:8787/v1/infer"

CLASSES = [
    "search_box",
    "text_input",
    "btn_confirm_agree",
    "btn_cancel",
    "btn_deny_reject",
    "btn_send",
    "btn_close",
    "list_item",
]

KW_SEARCH = ("搜索", "搜素", "查找", "输入网站", "search", "find")
KW_AGREE = ("同意", "允许", "启用", "开启", "打开", "好", "继续", "确定", "确认", "解锁", "完成", "开始使用", "开始", "保存", "存储", "登录", "新建", "创建", "下一步", "allow", "ok", "agree", "open", "continue", "confirm", "start", "create", "sign in", "log in", "next", "done")
KW_CANCEL = ("取消", "以后", "稍后", "暂不", "以后再说", "cancel")
KW_DENY = ("拒绝", "不允许", "不同意", "deny", "don't allow", "reject")
KW_SEND = ("发送", "提交", "send", "submit")
KW_CLOSE = ("关闭", "close")


def box_iou(a: list[int], b: list[int]) -> float:
    ax1, ay1, aw, ah = a
    bx1, by1, bw, bh = b
    ix1 = max(ax1, bx1)
    iy1 = max(ay1, by1)
    ix2 = min(ax1 + aw, bx1 + bw)
    iy2 = min(ay1 + ah, by1 + bh)
    iw = max(0, ix2 - ix1)
    ih = max(0, iy2 - iy1)
    inter = iw * ih
    if inter <= 0:
        return 0.0
    union = aw * ah + bw * bh - inter
    return inter / union if union > 0 else 0.0


def center_in(inner: list[int], outer: list[int]) -> bool:
    cx = inner[0] + inner[2] / 2.0
    cy = inner[1] + inner[3] / 2.0
    return outer[0] <= cx <= outer[0] + outer[2] and outer[1] <= cy <= outer[1] + outer[3]


def matches_gt(cand: list[int], gt: list[int]) -> bool:
    if box_iou(cand, gt) >= 0.30:
        return True
    area_c = cand[2] * cand[3]
    area_g = max(1, gt[2] * gt[3])
    ratio = area_c / area_g
    if center_in(cand, gt) and 0.12 <= ratio <= 4.5:
        # Also require decent intersection over smaller box
        ix1 = max(cand[0], gt[0])
        iy1 = max(cand[1], gt[1])
        ix2 = min(cand[0] + cand[2], gt[0] + gt[2])
        iy2 = min(cand[1] + cand[3], gt[1] + gt[3])
        inter = max(0, ix2 - ix1) * max(0, iy2 - iy1)
        if inter / max(1, min(area_c, area_g)) >= 0.55:
            return True
    return False


def _load_json(path: Path) -> dict[str, Any]:
    if path.exists():
        return json.loads(path.read_text(encoding="utf-8"))
    return {}


def _save_json(path: Path, data: dict[str, Any]) -> None:
    path.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")


_OCR_CACHE: dict[str, Any] = _load_json(OCR_CACHE_PATH)
_VIT_CACHE: dict[str, list[float]] = _load_json(VIT_CACHE_PATH)


def flush_caches() -> None:
    _save_json(OCR_CACHE_PATH, _OCR_CACHE)
    _save_json(VIT_CACHE_PATH, _VIT_CACHE)


def run_ocr(image_path: str) -> list[dict[str, Any]]:
    raw = Path(image_path).read_bytes()
    key = hashlib.sha256(raw).hexdigest()
    if key in _OCR_CACHE:
        return _OCR_CACHE[key]
    out = subprocess.check_output([OCR_BIN, image_path], text=True)
    items = json.loads(out).get("items", [])
    _OCR_CACHE[key] = items
    return items


def nms_boxes(cands: list[dict[str, Any]], iou_thr: float = 0.65) -> list[dict[str, Any]]:
    # Prioritize visual pills, red dots, and expanded inputs over raw tiny fragments
    prio = {"red_dot": 5, "btn_fill": 4, "input_ring": 4, "card_box": 3, "ocr_btn": 3, "ocr_search": 3, "ocr_row": 2, "contour": 1}
    ordered = sorted(cands, key=lambda c: (-prio.get(c["src"], 0), -(c["bbox"][2] * c["bbox"][3])))
    kept: list[dict[str, Any]] = []
    for c in ordered:
        b = c["bbox"]
        dup = False
        for k in kept:
            if k["src"] == "red_dot" and c["src"] != "red_dot":
                continue
            if c["src"] == "red_dot" and k["src"] != "red_dot":
                continue
            if box_iou(b, k["bbox"]) > iou_thr:
                dup = True
                break
        if not dup:
            kept.append(c)
    return kept


def _split_merged_ocr_tokens(it: dict[str, Any]) -> list[tuple[str, float, float]]:
    """Expand wide space-separated OCR lines proportionally so merged toolbar buttons map per token."""
    txt = str(it.get("text", "")).strip()
    ix, iy, iw, ih = float(it["x"]), float(it["y"]), float(it["width"]), float(it["height"])
    cy = float(it.get("cy", iy + ih / 2.0))
    if iw < 90.0 or " " not in txt:
        return [(txt, float(it.get("cx", ix + iw / 2.0)), cy)]
    parts = [p for p in txt.split(" ") if p]
    if len(parts) <= 1:
        return [(txt, float(it.get("cx", ix + iw / 2.0)), cy)]
    total_chars = max(1, len(txt))
    out: list[tuple[str, float, float]] = []
    pos = 0
    for p in parts:
        idx = txt.find(p, pos)
        if idx < 0:
            idx = pos
        p_cx = ix + iw * ((idx + len(p) / 2.0) / total_chars)
        out.append((p, p_cx, cy))
        pos = idx + len(p)
    return out


def _attach_ocr(cands: list[dict[str, Any]], ocr_items: list[dict[str, Any]]) -> None:
    expanded: list[tuple[str, float, float]] = []
    for it in ocr_items:
        t = str(it.get("text", "")).strip()
        if not t:
            continue
        cx, cy = float(it.get("cx", -1)), float(it.get("cy", -1))
        iw = float(it.get("width", 0))
        if iw >= 90.0 and " " in t:
            expanded.extend(_split_merged_ocr_tokens(it))
        else:
            expanded.append((t, cx, cy))
    for c in cands:
        bx, by, bw, bh = c["bbox"]
        texts = []
        for t, cx, cy in expanded:
            if bx - 6 <= cx <= bx + bw + 6 and by - 6 <= cy <= by + bh + 6:
                texts.append(t)
        c["ocr_text"] = " ".join(texts).strip()


def propose_candidates(image_path: str, win_frame: list[int], max_cands: int = 135) -> tuple[list[dict[str, Any]], np.ndarray]:
    """Pure-GUI candidate proposer using cv2 + ocr_frame. Zero AX."""
    img_bgr = cv2.imread(image_path)
    if img_bgr is None:
        raise FileNotFoundError(image_path)
    H, W = img_bgr.shape[:2]
    wx, wy, ww, wh = win_frame
    wx1, wy1 = max(0, wx - 4), max(0, wy - 4)
    wx2, wy2 = min(W, wx + ww + 4), min(H, wy + wh + 4)

    crop = img_bgr[wy1:wy2, wx1:wx2]
    gray = cv2.cvtColor(crop, cv2.COLOR_BGR2GRAY)
    hsv = cv2.cvtColor(crop, cv2.COLOR_BGR2HSV)
    ocr_items = run_ocr(image_path)
    raw_cands: list[dict[str, Any]] = []

    def add_box(x: int, y: int, w: int, h: int, src: str) -> None:
        x = max(0, min(W - 8, int(x)))
        y = max(0, min(H - 8, int(y)))
        w = max(8, min(W - x, int(w)))
        h = max(8, min(H - y, int(h)))
        raw_cands.append({"bbox": [x, y, w, h], "src": src, "ocr_text": ""})

    # 1. Top-left red close dot (btn_close)
    m1 = cv2.inRange(hsv, (0, 140, 150), (10, 255, 255))
    m2 = cv2.inRange(hsv, (170, 140, 150), (180, 255, 255))
    red_mask = cv2.bitwise_or(m1, m2)
    cnts, _ = cv2.findContours(red_mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    for c in cnts:
        x, y, bw, bh = cv2.boundingRect(c)
        if 8 <= bw <= 20 and 8 <= bh <= 20 and 0.7 <= bw / max(bh, 1) <= 1.4 and cv2.contourArea(c) >= 50:
            if x < ww * 0.25 and y < wh * 0.20:
                add_box(wx1 + x, wy1 + y, bw, bh, "red_dot")

    # 2. Solid blue / cyan / green / purple default buttons & dark pills on light bg
    blue_solid = cv2.inRange(hsv, (88, 120, 130), (128, 255, 255))
    green_solid = cv2.inRange(hsv, (50, 90, 110), (88, 255, 255))
    purple_solid = cv2.inRange(hsv, (118, 90, 110), (158, 255, 255))
    for mask in (blue_solid, green_solid, purple_solid):
        cs, _ = cv2.findContours(mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
        for c in cs:
            x, y, bw, bh = cv2.boundingRect(c)
            if 40 <= bw <= 480 and 18 <= bh <= 52:
                if float(np.mean(mask[y : y + bh, x : x + bw] > 0)) > 0.50:
                    add_box(wx1 + x, wy1 + y, bw, bh, "btn_fill")

    # Solid dark/black CTA pill on light background (e.g. ChatGPT 继续登录, Books 开始使用)
    dark_mask = (gray <= 55).astype(np.uint8) * 255
    cs, _ = cv2.findContours(dark_mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    gh, gw = gray.shape[:2]
    for c in cs:
        x, y, bw, bh = cv2.boundingRect(c)
        if 60 <= bw <= 460 and 26 <= bh <= 56:
            if float(np.mean(dark_mask[y : y + bh, x : x + bw] > 0)) < 0.65:
                continue
            ox1, oy1 = max(0, x - 4), max(0, y - 4)
            ox2, oy2 = min(gw, x + bw + 4), min(gh, y + bh + 4)
            ring = np.ones((oy2 - oy1, ox2 - ox1), dtype=bool)
            ring[(y - oy1) : (y - oy1 + bh), (x - ox1) : (x - ox1 + bw)] = False
            if np.any(ring) and float(np.mean(gray[oy1:oy2, ox1:ox2][ring])) >= 180.0:
                add_box(wx1 + x, wy1 + y, bw, bh, "btn_fill")

    blue_ring = cv2.inRange(hsv, (95, 35, 145), (132, 255, 255))
    cs, _ = cv2.findContours(blue_ring, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    for c in cs:
        x, y, bw, bh = cv2.boundingRect(c)
        if bw >= 160 and 16 <= bh <= 50 and bw <= ww * 0.96:
            add_box(wx1 + x, wy1 + y, bw, bh, "input_ring")

    # 3. Light-gray pills (search bars, secondary dialog buttons, disabled send buttons)
    gray_pill = ((gray >= 210) & (gray <= 247)).astype(np.uint8) * 255
    cs, _ = cv2.findContours(gray_pill, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    for c in cs:
        x, y, bw, bh = cv2.boundingRect(c)
        if 38 <= bw <= 560 and 16 <= bh <= 46:
            aspect = bw / max(bh, 1)
            if 1.1 <= aspect <= 20.0:
                add_box(wx1 + x, wy1 + y, bw, bh, "card_box")

    # 3b. Borderless white rounded pill on tinted background (e.g. QQ / cloud login inputs)
    white_pill = (gray >= 248).astype(np.uint8) * 255
    cs, _ = cv2.findContours(white_pill, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    for c in cs:
        x, y, bw, bh = cv2.boundingRect(c)
        if 100 <= bw <= 520 and 24 <= bh <= 52:
            if float(np.mean(white_pill[y : y + bh, x : x + bw] > 0)) < 0.70:
                continue
            ox1, oy1 = max(0, x - 4), max(0, y - 4)
            ox2, oy2 = min(gw, x + bw + 4), min(gh, y + bh + 4)
            ring = np.ones((oy2 - oy1, ox2 - ox1), dtype=bool)
            ring[(y - oy1) : (y - oy1 + bh), (x - ox1) : (x - ox1 + bw)] = False
            if np.any(ring) and float(np.mean(gray[oy1:oy2, ox1:ox2][ring])) <= 244.0:
                add_box(wx1 + x, wy1 + y, bw, bh, "card_box")

    # 4. Canny edges for blank cards (WeChat input card, editor panes, bordered inputs)
    edges = cv2.Canny(gray, 20, 80)
    dil = cv2.dilate(edges, np.ones((3, 3), np.uint8), iterations=1)
    cs, _ = cv2.findContours(dil, cv2.RETR_LIST, cv2.CHAIN_APPROX_SIMPLE)
    for c in cs:
        x, y, bw, bh = cv2.boundingRect(c)
        area = bw * bh
        if area < 900 or area > ww * wh * 0.85:
            continue
        if 42 <= bw <= ww * 0.95 and 18 <= bh <= wh * 0.92:
            # Skip extreme thin slivers
            if bw / max(bh, 1) > 36 or bh / max(bw, 1) > 10:
                continue
            add_box(wx1 + x, wy1 + y, bw, bh, "contour")

    # 5. Pure-GUI structural horizontal splitter for bottom-pane blank text inputs (e.g. WeChat 4.2.1 card)
    # Detect horizontal lines near bottom half of non-dialog windows
    if ww >= 500 and wh >= 350:
        row_grad = np.mean(np.abs(np.diff(gray.astype(np.float32), axis=0)), axis=1)
        h_lines = np.where(row_grad > 2.2)[0]
        # Look for right-pane blank white region directly above bottom toolbar
        if ww >= 700 and wh >= 480:
            # Split window at ~0.34 width (typical sidebar|content split) and find horizontal divider lines
            rx1 = int(ww * 0.34)
            rgray = gray[:, rx1:]
            # Full-width horizontal divider line right above the bottom input card (e.g. WeChat y~576 -> rel ~0.775)
            r_diff = np.mean(np.abs(np.diff(rgray.astype(np.float32), axis=0)), axis=1)
            ys = [int(y) for y in np.where((r_diff > 1.2) & (np.arange(len(r_diff)) > wh * 0.72) & (np.arange(len(r_diff)) < wh * 0.86))[0]]
            if ys:
                # Prefer the strongest full-width splitter line (avoids short bottom chat bubbles)
                # Score each candidate line by horizontal gradient consistency across middle 80% of pane
                best_y = ys[0]
                best_score = -1.0
                mid_diff = np.abs(np.diff(rgray[:, int(rgray.shape[1] * 0.1) : int(rgray.shape[1] * 0.9)].astype(np.float32), axis=0))
                for y in ys:
                    cov = float(np.mean(mid_diff[y] > 0.8))
                    sc = cov * float(r_diff[y])
                    if sc > best_score:
                        best_score = sc
                        best_y = y
                add_box(wx1 + rx1 + 12, wy1 + best_y + 4, ww - rx1 - 28, min(110, wh - best_y - 44), "card_box")

    # 6. OCR-derived proposals (search pills, buttons, list rows)
    for it in ocr_items:
        ix, iy, iw, ih = int(it["x"]), int(it["y"]), int(it["width"]), int(it["height"])
        cx, cy = ix + iw / 2.0, iy + ih / 2.0
        if not (wx1 <= cx <= wx2 and wy1 <= cy <= wy2):
            continue
        txt = str(it.get("text", "")).strip()
        low = txt.lower()
        # Tight padded button proposal around any short OCR label
        if len(txt) <= 14:
            add_box(ix - 16, iy - 6, max(48, iw + 32), max(24, ih + 12), "ocr_btn")
        # Wide search-field expansion around search placeholder words (handles merged toolbar lines)
        if any(k in low for k in KW_SEARCH):
            if iw >= 110 and " " in txt:
                hit_pos = min((low.find(k) for k in KW_SEARCH if k in low), default=0)
                tx = int(round(ix + iw * (hit_pos / max(1, len(txt)))))
                add_box(tx - 10, iy - 7, min(240, max(160, ix + iw - tx + 90)), max(28, ih + 12), "ocr_search")
            else:
                add_box(ix - 16, iy - 7, min(240, max(160, iw + 120)), max(28, ih + 12), "ocr_search")
        # Sidebar / list row proposal (skip short dialog action buttons to avoid merging 取消+好)
        is_short_dialog_btn = len(txt) <= 4 and _kw_flag(low, KW_AGREE + KW_CANCEL + KW_DENY + KW_SEND) > 0.5
        if iw <= 280 and ih <= 26 and iy > wy1 + 45 and not is_short_dialog_btn:
            add_box(max(wx1 + 6, ix - 22), iy - 7, min(250, max(150, iw + 110)), max(28, ih + 14), "ocr_row")

    # 7. Attach OCR text BEFORE final NMS? Keep all, NMS, then attach OCR text
    kept = nms_boxes(raw_cands, iou_thr=0.65)
    # Keep top candidates up to max_cands while preserving all red_dot, btn_fill, input_ring, ocr_search
    must = [c for c in kept if c["src"] in ("red_dot", "btn_fill", "input_ring", "ocr_search")]
    rest = [c for c in kept if c["src"] not in ("red_dot", "btn_fill", "input_ring", "ocr_search")]
    # Prioritize button-sized & card-sized boxes in rest
    rest.sort(key=lambda c: (0 if c["src"] in ("ocr_btn", "card_box", "ocr_row") else 1, c["bbox"][2] * c["bbox"][3]))
    final = (must + rest)[:max_cands]
    _attach_ocr(final, ocr_items)
    img_rgb = cv2.cvtColor(img_bgr, cv2.COLOR_BGR2RGB)
    return final, img_rgb


def _square_pad_png_bytes(img_rgb: np.ndarray, bbox: list[int]) -> tuple[str, bytes]:
    H, W = img_rgb.shape[:2]
    x, y, w, h = bbox
    x1, y1 = max(0, x), max(0, y)
    x2, y2 = min(W, x + w), min(H, y + h)
    crop = img_rgb[y1:y2, x1:x2]
    if crop.size == 0:
        crop = np.full((24, 24, 3), 240, dtype=np.uint8)
    pil = Image.fromarray(crop)
    pw, ph = pil.size
    side = max(pw, ph, 16)
    canvas = Image.new("RGB", (side, side), (240, 240, 240))
    canvas.paste(pil, ((side - pw) // 2, (side - ph) // 2))
    buf = io.BytesIO()
    canvas.save(buf, format="PNG")
    data = buf.getvalue()
    return hashlib.sha256(data).hexdigest(), data


def get_vit_embedding(img_rgb: np.ndarray, bbox: list[int]) -> np.ndarray:
    import base64

    key, png_bytes = _square_pad_png_bytes(img_rgb, bbox)
    if key in _VIT_CACHE:
        return np.asarray(_VIT_CACHE[key], dtype=np.float64)
    payload = json.dumps({
        "task": "feature",
        "service": "dinov2-small",
        "input": {"image_base64": base64.b64encode(png_bytes).decode("ascii")},
    }).encode("utf-8")
    req = urllib.request.Request(
        INFER_URL, data=payload, headers={"Content-Type": "application/json"}, method="POST"
    )
    with urllib.request.urlopen(req, timeout=30) as resp:
        data = json.loads(resp.read().decode("utf-8"))
    emb = data.get("embedding")
    if not isinstance(emb, list) or len(emb) != 384:
        raise RuntimeError(f"Unexpected ViT response: {str(data)[:200]}")
    _VIT_CACHE[key] = [float(v) for v in emb]
    return np.asarray(_VIT_CACHE[key], dtype=np.float64)


def fit_pca_20d(embeddings: np.ndarray, out_dim: int = 20) -> dict[str, Any]:
    mean = embeddings.mean(axis=0)
    centered = embeddings - mean
    # Economy SVD
    _, s, vt = np.linalg.svd(centered, full_matrices=False)
    comps = vt[:out_dim]  # (out_dim, 384)
    proj = centered @ comps.T
    scales = np.maximum(proj.std(axis=0), 1e-6)
    model = {
        "mean": mean.tolist(),
        "components": comps.tolist(),
        "scales": scales.tolist(),
        "outDim": out_dim,
    }
    PCA_PATH.write_text(json.dumps(model), encoding="utf-8")
    return model


def project_pca(emb: np.ndarray, pca_model: dict[str, Any]) -> np.ndarray:
    mean = np.asarray(pca_model["mean"], dtype=np.float64)
    comps = np.asarray(pca_model["components"], dtype=np.float64)
    scales = np.asarray(pca_model["scales"], dtype=np.float64)
    z = (emb - mean) @ comps.T / scales
    return np.clip(z, -4.0, 4.0) / 4.0


def _kw_flag(text_low: str, kws: tuple[str, ...]) -> float:
    return 1.0 if any(k in text_low for k in kws) else 0.0


def encode_64d(
    cand: dict[str, Any],
    all_cands: list[dict[str, Any]],
    img_rgb: np.ndarray,
    win_frame: list[int],
    role_idx: int,
    vit_proj_20: np.ndarray,
) -> np.ndarray:
    """Encode a (candidate, target_role) pair into exact 64 finite floats. Zero AX."""
    vec = np.zeros(64, dtype=np.float64)
    # 0..7: target role one-hot
    vec[role_idx] = 1.0

    # 8..19: window-normalized geometry (12 dims)
    wx, wy, ww, wh = win_frame
    ww = max(1, ww)
    wh = max(1, wh)
    bx, by, bw, bh = cand["bbox"]
    rx = (bx - wx) / ww
    ry = (by - wy) / wh
    rw = bw / ww
    rh = bh / wh
    rcx = rx + rw / 2.0
    rcy = ry + rh / 2.0
    aspect = min(bw / max(bh, 1), 20.0) / 20.0
    area_ratio = min((bw * bh) / (ww * wh), 1.0)
    d_left = np.clip(rx, 0.0, 1.0)
    d_right = np.clip(1.0 - (rx + rw), 0.0, 1.0)
    d_top = np.clip(ry, 0.0, 1.0)
    d_bot = np.clip(1.0 - (ry + rh), 0.0, 1.0)
    vec[8:20] = [rx, ry, rw, rh, rcx, rcy, aspect, area_ratio, d_left, d_right, d_top, d_bot]

    # 20..27: visual / color / edge stats (8 dims)
    H, W = img_rgb.shape[:2]
    x1, y1 = max(0, bx), max(0, by)
    x2, y2 = min(W, bx + bw), min(H, by + bh)
    crop = img_rgb[y1:y2, x1:x2]
    if crop.size == 0:
        crop = np.full((8, 8, 3), 240, dtype=np.uint8)
    hsv = cv2.cvtColor(crop, cv2.COLOR_RGB2HSV)
    gray = cv2.cvtColor(crop, cv2.COLOR_RGB2GRAY)
    blue_r = float(np.mean(((hsv[..., 0] >= 95) & (hsv[..., 0] <= 128) & (hsv[..., 1] >= 100))))
    green_r = float(np.mean(((hsv[..., 0] >= 48) & (hsv[..., 0] <= 88) & (hsv[..., 1] >= 80))))
    red_r = float(np.mean((((hsv[..., 0] <= 10) | (hsv[..., 0] >= 170)) & (hsv[..., 1] >= 120))))
    gray_r = float(np.mean((hsv[..., 1] < 25) & (gray >= 200) & (gray <= 246)))
    white_r = float(np.mean(gray > 246))
    edges = cv2.Canny(gray, 30, 100)
    # Input-state pure-GUI signals (kept inside exact 64 dims):
    # 1) Focus ring or crisp vertical caret line (1-2px tall colored/dark vertical stroke)
    border_blue_green = 0.0
    if gray.shape[0] >= 12 and gray.shape[1] >= 12:
        bmask = ((hsv[..., 0] >= 95) & (hsv[..., 0] <= 130) & (hsv[..., 1] >= 40)) | ((hsv[..., 0] >= 45) & (hsv[..., 0] <= 88) & (hsv[..., 1] >= 90))
        top_b = float(np.mean(bmask[:3, :]))
        bot_b = float(np.mean(bmask[-3:, :]))
        left_b = float(np.mean(bmask[:, :3]))
        right_b = float(np.mean(bmask[:, -3:]))
        if top_b > 0.35 and bot_b > 0.35 and left_b > 0.25 and right_b > 0.25:
            border_blue_green = 1.0
        # Check crisp vertical caret inside inner crop (WeChat green caret, macOS blue/dark caret)
        inner_b = bmask[3:-3, 3:-3]
        if inner_b.size > 0:
            col_runs = np.sum(inner_b, axis=0)
            if float(np.max(col_runs)) >= 12.0 and float(np.mean(inner_b)) < 0.05:
                border_blue_green = 1.0
    # 2) Ink row fill ratio (fraction of 14px horizontal line bands containing text/edges)
    n_bands = max(1, gray.shape[0] // 14)
    band_hits = 0
    for bi in range(n_bands):
        by1 = bi * 14
        by2 = min(gray.shape[0], (bi + 1) * 14)
        if float(np.mean(edges[by1:by2, :] > 0)) > 0.015:
            band_hits += 1
    ink_row_fill = band_hits / n_bands
    # 3) Right-edge scrollbar signal (vertical mid-gray thumb bar on right 10px edge)
    scrollbar_sig = 0.0
    if gray.shape[1] >= 24 and gray.shape[0] >= 40:
        strip = gray[:, -10:]
        gray_bar = float(np.mean((strip >= 145) & (strip <= 220)))
        if 0.12 <= gray_bar <= 0.75:
            scrollbar_sig = 1.0
    sat_m = float(np.mean(hsv[..., 1])) / 255.0
    vec[20:28] = [blue_r, green_r, red_r, gray_r, white_r, ink_row_fill, border_blue_green, max(scrollbar_sig, sat_m)]

    # 28..35: pure-GUI candidate neighborhood context (8 dims)
    is_dialog_win = 1.0 if (ww <= 480 and wh <= 340) else 0.0
    sib_left = 0.0
    sib_right = 0.0
    strip_below = 0.0
    bcx = bx + bw / 2.0
    bcy = by + bh / 2.0
    for o in all_cands:
        ob = o["bbox"]
        if ob == cand["bbox"]:
            continue
        ocx = ob[0] + ob[2] / 2.0
        ocy = ob[1] + ob[3] / 2.0
        if abs(ocy - bcy) <= max(18, bh * 0.8) and 28 <= ob[2] <= 150 and 16 <= ob[3] <= 42:
            if ob[0] + ob[2] <= bx + 12 and bx - (ob[0] + ob[2]) <= 180:
                sib_left = 1.0
            if ob[0] >= bx + bw - 12 and ob[0] - (bx + bw) <= 180:
                sib_right = 1.0
        if by + bh - 4 <= ocy <= by + bh + 44 and bx - 10 <= ocx <= bx + bw + 10 and ob[2] <= 120:
            strip_below = 1.0
    in_bottom_right = 1.0 if (rcx > 0.65 and rcy > 0.72) else 0.0
    in_top_band = 1.0 if rcy < 0.22 else 0.0
    in_bottom_band = 1.0 if rcy > 0.72 else 0.0
    in_left_col = 1.0 if rcx < 0.35 else 0.0
    vec[28:36] = [is_dialog_win, sib_left, sib_right, strip_below, in_bottom_right, in_top_band, in_bottom_band, in_left_col]

    # 36..43: lightweight OCR stats & keyword buckets (8 dims)
    txt = str(cand.get("ocr_text", "")).strip()
    tlow = txt.lower()
    is_empty = 1.0 if len(txt) == 0 else 0.0
    char_len = min(len(txt), 30) / 30.0
    vec[36:44] = [
        is_empty,
        char_len,
        _kw_flag(tlow, KW_SEARCH),
        _kw_flag(tlow, KW_AGREE),
        _kw_flag(tlow, KW_CANCEL),
        _kw_flag(tlow, KW_DENY),
        _kw_flag(tlow, KW_SEND),
        _kw_flag(tlow, KW_CLOSE),
    ]

    # 44..63: 20D square-padded dinov2-small PCA projection
    vec[44:64] = vit_proj_20
    return np.nan_to_num(vec, nan=0.0, posinf=1.0, neginf=-1.0)


def check_proposer_recall() -> int:
    manifest = json.loads((paths.TRACK1_DATASET_DIR / "manifest.json").read_text(encoding="utf-8"))
    stats: dict[str, dict[str, list[int]]] = {}
    misses = []
    for fr in manifest["frames"]:
        sp = fr["split"]
        stats.setdefault(sp, {})
        fpath = Path(fr["path"])
        if not fpath.is_file():
            alt = paths.TRACK1_FRAMES_DIR / fpath.name
            fpath = alt if alt.is_file() else paths.resolve_repo_path(fr["path"])
        cands, _ = propose_candidates(str(fpath), fr["winFrame"])
        cboxes = [c["bbox"] for c in cands]
        for t in fr["targets"]:
            cls = t["cls"]
            stats[sp].setdefault(cls, [0, 0])
            stats[sp][cls][1] += 1
            hit = any(matches_gt(cb, t["bbox"]) for cb in cboxes)
            if hit:
                stats[sp][cls][0] += 1
            else:
                misses.append({"frame": fr["id"], "split": sp, "cls": cls, "gt": t["bbox"], "n_cands": len(cands)})
    flush_caches()
    print("=== PROPOSER RECALL ===")
    for sp, d in stats.items():
        tot_h = sum(v[0] for v in d.values())
        tot_n = sum(v[1] for v in d.values())
        print(f"[{sp}] TOTAL {tot_h}/{tot_n} ({100.0 * tot_h / max(1, tot_n):.1f}%)")
        for cls, (h, n) in sorted(d.items()):
            print(f"  {cls:20s}: {h}/{n}")
    if misses:
        print("=== MISSES ===")
        for m in misses[:20]:
            print(" ", m)
    return 0


if __name__ == "__main__":
    raise SystemExit(check_proposer_recall())
