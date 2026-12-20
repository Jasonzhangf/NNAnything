#!/usr/bin/env python3
"""Stage 2: Universal Pure-GUI Desktop Data Extractor.

Consumes declarative `tables/nn_extract_table.json` and Stage 1 perception outputs
(`win_frame`, `regions`, `ocr_items`, `base_controls`, `ext_widgets` with explicit `state`).
ZERO AX attributes. ZERO physical actuation. Returns structured JSON with incremental
SHA-256 fingerprint and diff.
"""

from __future__ import annotations

import hashlib
import json
import sys
from pathlib import Path
from typing import Any

import numpy as np

LIB_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(LIB_DIR))

import gui_layout
import paths
from gui_pipeline import box_iou, run_ocr

EXTRACT_TABLE_PATH = paths.resolve_table("nn_extract_table.json")
EXTRACT_TABLE: dict[str, Any] = json.loads(EXTRACT_TABLE_PATH.read_text(encoding="utf-8"))
PRIVACY_CFG: dict[str, Any] = EXTRACT_TABLE.get("privacyPolicy", {})
REDACTED_APPS: set[str] = set(PRIVACY_CFG.get("redactedApps", ["微信", "WeChat"]))
ALLOWLIST: tuple[str, ...] = tuple(PRIVACY_CFG.get("writableAllowlist", ["文件传输助手", "文件助手"]))


def _in_box(cx: float, cy: float, box: list[int], pad: int = 2) -> bool:
    x, y, w, h = box
    return (x - pad) <= cx <= (x + w + pad) and (y - pad) <= cy <= (y + h + pad)


def _group_ocr_lines(items: list[dict[str, Any]], y_tol: int = 10) -> list[dict[str, Any]]:
    """Group OCR tokens into reading-order horizontal line objects with combined bbox."""
    if not items:
        return []
    ordered = sorted(items, key=lambda it: (float(it.get("cy", 0)), float(it.get("x", 0))))
    rows: list[list[dict[str, Any]]] = []
    for it in ordered:
        cy = float(it.get("cy", 0))
        if not rows or abs(cy - float(np.mean([float(r.get("cy", 0)) for r in rows[-1]]))) > y_tol:
            rows.append([it])
        else:
            rows[-1].append(it)
    out: list[dict[str, Any]] = []
    for r in rows:
        r.sort(key=lambda it: float(it.get("x", 0)))
        txt = " ".join(str(it.get("text", "")).strip() for it in r if str(it.get("text", "")).strip()).strip()
        if not txt:
            continue
        x1 = int(min(float(it.get("x", 0)) for it in r))
        y1 = int(min(float(it.get("y", 0)) for it in r))
        x2 = int(max(float(it.get("x", 0)) + float(it.get("width", 0)) for it in r))
        y2 = int(max(float(it.get("y", 0)) + float(it.get("height", 0)) for it in r))
        out.append({"text": txt, "bbox": [x1, y1, max(1, x2 - x1), max(1, y2 - y1)], "cy": (y1 + y2) / 2.0, "tokens": r})
    return out


def _is_redacted_mode(
    app: str | None,
    redact_private: bool,
    scoped_ocr: list[dict[str, Any]],
    win_frame: list[int],
) -> bool:
    if not redact_private:
        return False
    if str(app or "").strip() not in REDACTED_APPS:
        return False
    # Check allowlist strictly in the active right-pane chat header band so sidebar entries never bypass redaction
    wx, wy, ww, _ = win_frame
    min_rel_x = float(PRIVACY_CFG.get("headerBandMinRelX", 0.30))
    max_rel_y = float(PRIVACY_CFG.get("headerBandMaxRelY", 68))
    header_ocr = [
        it for it in scoped_ocr
        if float(it.get("cx", 0)) > (wx + ww * min_rel_x) and float(it.get("cy", 9999)) < (wy + max_rel_y)
    ]
    joined = " ".join(str(it.get("text", "")) for it in header_ocr)
    return not any(k in joined for k in ALLOWLIST)


def _extract_tabs(
    ext_widgets: dict[str, Any] | None,
    ocr_items: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    tabs_raw = (ext_widgets or {}).get("widgets", {}).get("tab_item", [])
    tab_cfg = EXTRACT_TABLE.get("tabs", {})
    row_tol = float(tab_cfg.get("rowGroupTolPx", 12))
    rel_cfg = tab_cfg.get("relativePeerSelection", {})
    min_peers = int(rel_cfg.get("minPeers", 2))
    min_top_score = float(rel_cfg.get("minTopScore", 0.25))
    min_margin = float(rel_cfg.get("minMarginOverSecond", 0.75))

    out: list[dict[str, Any]] = []
    sel_scores: list[float | None] = []
    for t in sorted(tabs_raw, key=lambda it: (it["bbox"][1], it["bbox"][0])):
        bb = t["bbox"]
        txt = str(t.get("ocrText", "")).strip()
        if not txt:
            hits = [str(it["text"]).strip() for it in ocr_items if _in_box(float(it["cx"]), float(it["cy"]), bb, pad=4)]
            txt = " ".join(hits).strip()
        st = t.get("state") or {}
        sc_raw = (st.get("scores") or {}).get("selected")
        sel_scores.append(float(sc_raw) if sc_raw is not None else None)
        out.append({
            "text": txt,
            "selected": bool(st.get("selected", False)),
            "disabled": bool(st.get("disabled", False)),
            "bbox": bb,
        })

    # Apply declarative peer-relative selection on horizontal tab rows when no tab crossed the absolute threshold
    rows: list[list[int]] = []
    for idx, t in enumerate(out):
        cy = t["bbox"][1] + t["bbox"][3] / 2.0
        hit_row = next(
            (r for r in rows if abs(cy - float(np.mean([out[i]["bbox"][1] + out[i]["bbox"][3] / 2.0 for i in r]))) <= row_tol),
            None,
        )
        if hit_row is None:
            rows.append([idx])
        else:
            hit_row.append(idx)
    for r in rows:
        if len(r) < min_peers or any(out[i]["selected"] for i in r):
            continue
        scored = [(sel_scores[i], i) for i in r if sel_scores[i] is not None]
        if len(scored) < min_peers:
            continue
        scored.sort(key=lambda pair: -pair[0])
        top_sc, top_idx = scored[0]
        sec_sc = scored[1][0]
        if top_sc >= min_top_score and (top_sc - sec_sc) >= min_margin:
            out[top_idx]["selected"] = True
    return out


def _extract_menu_options(
    ext_widgets: dict[str, Any] | None,
    ocr_items: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    cfg = EXTRACT_TABLE.get("menuOptions", {})
    sc_syms = tuple(cfg.get("shortcutSymbols", ["⌘", "⌥", "⌃", "⇧", "fn"]))
    menus_raw = (ext_widgets or {}).get("widgets", {}).get("menu_item", [])
    out: list[dict[str, Any]] = []
    for m in sorted(menus_raw, key=lambda it: (it["bbox"][1], it["bbox"][0])):
        bb = m["bbox"]
        toks = [it for it in ocr_items if _in_box(float(it["cx"]), float(it["cy"]), bb, pad=3)]
        toks.sort(key=lambda it: float(it["x"]))
        label_parts: list[str] = []
        shortcut = ""
        has_sub = False
        for it in toks:
            t = str(it.get("text", "")).strip()
            if not t:
                continue
            if t == ">" or t == "›":
                has_sub = True
            elif any(sym in t for sym in sc_syms) and float(it["cx"]) > bb[0] + bb[2] * 0.55:
                shortcut = t
            else:
                label_parts.append(t)
        txt = " ".join(label_parts).strip() or str(m.get("ocrText", "")).strip()
        st = m.get("state") or {}
        dis = bool(st.get("disabled", False))
        out.append({
            "text": txt,
            "shortcut": shortcut,
            "enabled": not dis,
            "disabled": dis,
            "checked": bool(st.get("checked", False)),
            "hasSubmenu": has_sub,
            "bbox": bb,
        })
    return out


def _extract_sidebar_items(
    regions: list[dict[str, Any]],
    ocr_items: list[dict[str, Any]],
    redact_wechat: bool,
    img_rgb: np.ndarray,
) -> list[dict[str, Any]]:
    sb_regs = [r for r in regions if r["type"] == "sidebar"]
    if not sb_regs:
        return []
    sb_box = sb_regs[0]["bbox"]
    sb_ocr = [it for it in ocr_items if _in_box(float(it["cx"]), float(it["cy"]), sb_box, pad=2)]
    lines = _group_ocr_lines(sb_ocr, y_tol=10)
    H, W = img_rgb.shape[:2]
    out: list[dict[str, Any]] = []
    for idx, ln in enumerate(lines):
        bx, by, bw, bh = ln["bbox"]
        # Pure-GUI highlight cue on row strip inside sidebar (gray pill or blue active pill)
        x1, x2 = max(0, sb_box[0] + 8), min(W, sb_box[0] + sb_box[2] - 8)
        y1, y2 = max(0, by - 4), min(H, by + bh + 4)
        selected = False
        if x2 > x1 + 20 and y2 > y1 + 8:
            strip = img_rgb[y1:y2, x1:x2]
            g = strip.mean(axis=2)
            # Detect blue highlight OR neutral gray pill slightly darker than surrounding sidebar tint
            r_mean, b_mean = float(strip[..., 0].mean()), float(strip[..., 2].mean())
            is_blue = (b_mean - r_mean) >= 35.0
            row_med = float(np.median(g))
            up_y = max(0, y1 - 14)
            dn_y = min(H - 1, y2 + 10)
            ref_med = float(np.median(img_rgb[[up_y, dn_y], x1:x2].mean(axis=2)))
            is_gray_pill = (195.0 <= row_med <= 236.0) and (ref_med - row_med >= 8.0)
            selected = bool(is_blue or is_gray_pill)
        txt = "[redacted]" if redact_wechat else ln["text"]
        out.append({"index": idx, "text": txt, "selected": selected, "bbox": ln["bbox"]})
    return out


def _extract_forms(
    ext_widgets: dict[str, Any] | None,
    base_controls: dict[str, Any] | None,
    ocr_items: list[dict[str, Any]],
    regions: list[dict[str, Any]],
    win_frame: list[int],
    redact_wechat: bool,
) -> list[dict[str, Any]]:
    cfg = EXTRACT_TABLE.get("keyValueForm", {})
    max_dy = float(cfg.get("maxRowDy", 16))
    max_gap = float(cfg.get("maxHorizontalGap", 540))
    allowed_regs = set(cfg.get("regions", ["main_content", "modal_sheet", "toolbar"]))

    # Gather value widgets from Stage 1 ext_widgets + base text_input
    val_widgets: list[dict[str, Any]] = []
    for wtype in ("toggle_checkbox", "dropdown_select"):
        for w in (ext_widgets or {}).get("widgets", {}).get(wtype, []):
            reg = gui_layout.assign_region_for_bbox(w["bbox"], regions)
            if reg in allowed_regs:
                val_widgets.append({"valueType": wtype, **w})
    ti = (base_controls or {}).get("roles", {}).get("text_input")
    if isinstance(ti, dict) and ti.get("aboveThreshold") and ti.get("bbox"):
        reg = gui_layout.assign_region_for_bbox(ti["bbox"], regions)
        if reg in allowed_regs:
            val_widgets.append({"valueType": "text_input", **ti})

    # Deduplicate overlapping value widgets of the same valueType (keep higher score, then wider box)
    dedup_iou = float(cfg.get("valueDedupIoU", 0.40))
    val_widgets.sort(key=lambda w: (-float(w.get("score", 0.0)), -int(w["bbox"][2])))
    deduped_widgets: list[dict[str, Any]] = []
    for w in val_widgets:
        if any(k["valueType"] == w["valueType"] and box_iou(k["bbox"], w["bbox"]) >= dedup_iou for k in deduped_widgets):
            continue
        deduped_widgets.append(w)
    val_widgets = deduped_widgets

    # Pair each value widget with its nearest left OCR label on the same horizontal row
    val_widgets.sort(key=lambda w: (w["bbox"][1], w["bbox"][0]))
    forms: list[dict[str, Any]] = []
    for w in val_widgets:
        wx, wy, ww, wh = w["bbox"]
        wcy = wy + wh / 2.0
        st = w.get("state") or {}
        # Left labels (for square checkboxes, the label can sit directly to the RIGHT within 140px!)
        left_cands = [
            it for it in ocr_items
            if abs(float(it["cy"]) - wcy) <= max_dy
            and (float(it["x"]) + float(it["width"])) <= wx + 6
            and (wx - (float(it["x"]) + float(it["width"]))) <= max_gap
            and _in_box(float(it["cx"]), float(it["cy"]), win_frame, pad=2)
        ]
        # Exclude sidebar labels when widget is in main_content
        w_reg = gui_layout.assign_region_for_bbox(w["bbox"], regions)
        if w_reg == "main_content":
            left_cands = [it for it in left_cands if gui_layout.assign_region_for_bbox([int(it["x"]), int(it["y"]), int(it["width"]), int(it["height"])], regions) == "main_content"]
        # Pick label(s) on the left of the widget
        label = ""
        label_bbox = None
        if left_cands:
            left_cands.sort(key=lambda it: float(it["x"]))
            label = " ".join(str(it["text"]).strip() for it in left_cands if str(it["text"]).strip()).strip()
            lx1 = int(min(float(it["x"]) for it in left_cands))
            ly1 = int(min(float(it["y"]) for it in left_cands))
            lx2 = int(max(float(it["x"]) + float(it["width"]) for it in left_cands))
            ly2 = int(max(float(it["y"]) + float(it["height"]) for it in left_cands))
            label_bbox = [lx1, ly1, max(1, lx2 - lx1), max(1, ly2 - ly1)]
        elif w["valueType"] == "toggle_checkbox" and ww <= 26:
            # Square checkbox often places its label immediately to its RIGHT (e.g. 聚焦, Wi-Fi, 专注模式)
            right_cands = [
                it for it in ocr_items
                if abs(float(it["cy"]) - wcy) <= max_dy
                and float(it["x"]) >= wx + ww - 2
                and float(it["x"]) - (wx + ww) <= 180
            ]
            if right_cands:
                right_cands.sort(key=lambda it: float(it["x"]))
                it = right_cands[0]
                label = str(it["text"]).strip()
                label_bbox = [int(it["x"]), int(it["y"]), int(it["width"]), int(it["height"])]

        val_str = str(w.get("ocrText", "")).strip()
        if w["valueType"] == "dropdown_select" and not val_str:
            hits = [str(it["text"]).strip() for it in ocr_items if _in_box(float(it["cx"]), float(it["cy"]), w["bbox"], pad=4)]
            val_str = " ".join(hits).strip()
        if w["valueType"] == "toggle_checkbox":
            val_str = "on" if bool(st.get("checked", False)) else "off"

        if redact_wechat:
            if label:
                label = "[redacted]"
            if val_str and w["valueType"] != "toggle_checkbox":
                val_str = "[redacted]"

        forms.append({
            "label": label,
            "valueType": w["valueType"],
            "value": val_str,
            "checked": bool(st.get("checked", False)) if w["valueType"] == "toggle_checkbox" else None,
            "disabled": bool(st.get("disabled", False)),
            "focused": bool(st.get("focused", False)),
            "labelBbox": label_bbox,
            "valueBbox": w["bbox"],
        })
    return forms


def _extract_tables(
    regions: list[dict[str, Any]],
    ocr_items: list[dict[str, Any]],
    img_rgb: np.ndarray,
    redact_wechat: bool,
) -> list[dict[str, Any]]:
    cfg = EXTRACT_TABLE.get("tabularGrid", {})
    min_cols = int(cfg.get("minColumns", 2))
    min_rows = int(cfg.get("minRows", 3))
    col_tol = float(cfg.get("columnAlignTolPx", 48))

    mc_regs = [r for r in regions if r["type"] == "main_content"]
    if not mc_regs:
        return []
    mc_box = mc_regs[0]["bbox"]
    mc_ocr = [it for it in ocr_items if _in_box(float(it["cx"]), float(it["cy"]), mc_box, pad=2)]
    lines = _group_ocr_lines(mc_ocr, y_tol=8)
    multi_tok_rows = [ln for ln in lines if len(ln["tokens"]) >= min_cols]
    if len(multi_tok_rows) < min_rows:
        return []

    # Cluster token x-starts across multi-token rows to infer stable column buckets
    all_x = sorted(float(tok["x"]) for ln in multi_tok_rows for tok in ln["tokens"])
    col_centers: list[float] = []
    for xv in all_x:
        if not col_centers or abs(xv - col_centers[-1]) > col_tol:
            col_centers.append(xv)
        else:
            # running average smoothing
            col_centers[-1] = (col_centers[-1] * 0.8 + xv * 0.2)
    if len(col_centers) < min_cols:
        return []

    def assign_col(xv: float) -> int:
        return int(min(range(len(col_centers)), key=lambda ci: abs(xv - col_centers[ci])))

    # Check whether >= min_rows populate >= min_cols distinct columns consistently
    grid_rows: list[dict[str, Any]] = []
    H, W = img_rgb.shape[:2]
    for ln in multi_tok_rows:
        cells: dict[int, list[str]] = {}
        for tok in ln["tokens"]:
            t = str(tok.get("text", "")).strip()
            if not t:
                continue
            ci = assign_col(float(tok["x"]))
            cells.setdefault(ci, []).append(t)
        if len(cells) < min_cols:
            continue
        bx, by, bw, bh = ln["bbox"]
        # Pure-GUI row selection highlight cue (blue active row in Finder list view)
        selected = False
        x1, x2 = max(0, mc_box[0] + 8), min(W, mc_box[0] + mc_box[2] - 8)
        y1, y2 = max(0, by - 2), min(H, by + bh + 2)
        if x2 > x1 + 20 and y2 > y1 + 6:
            strip = img_rgb[y1:y2, x1:x2]
            if float(strip[..., 2].mean()) - float(strip[..., 0].mean()) >= 45.0:
                selected = True
        grid_rows.append({"cellsIdx": {ci: " ".join(v) for ci, v in sorted(cells.items())}, "bbox": ln["bbox"], "selected": selected})

    if len(grid_rows) < min_rows:
        return []

    # Check if row 0 acts as header (contains short column header tokens & distinct vertical spacing)
    header_keywords = ("名称", "修改日期", "大小", "种类", "Name", "Date", "Size", "Kind")
    r0_txt = " ".join(grid_rows[0]["cellsIdx"].values())
    has_header = any(k in r0_txt for k in header_keywords)
    active_cols = sorted({ci for r in grid_rows for ci in r["cellsIdx"]})
    if has_header:
        col_names = [grid_rows[0]["cellsIdx"].get(ci, f"col_{i}").strip(" ～|~") for i, ci in enumerate(active_cols)]
        data_rows = grid_rows[1:]
    else:
        col_names = [f"col_{i}" for i in range(len(active_cols))]
        data_rows = grid_rows

    formatted_rows = []
    for ri, r in enumerate(data_rows):
        row_cells = {}
        for ci, cname in zip(active_cols, col_names):
            val = r["cellsIdx"].get(ci, "")
            if redact_wechat and val:
                val = "[redacted]"
            row_cells[cname] = val
        formatted_rows.append({"rowIdx": ri, "cells": row_cells, "selected": r["selected"], "bbox": r["bbox"]})

    return [{
        "columns": col_names,
        "headerRowDetected": has_header,
        "rowCount": len(formatted_rows),
        "rows": formatted_rows,
    }]


def _compute_fingerprint(payload: dict[str, Any]) -> str:
    norm = json.dumps({
        "tabs": [(t["text"], t["selected"]) for t in payload.get("tabs", [])],
        "menuOptions": [(m["text"], m["disabled"], m["checked"]) for m in payload.get("menuOptions", [])],
        "forms": [(f["label"], f["valueType"], f["value"], f["checked"]) for f in payload.get("forms", [])],
    "sliders": [(s.get("label", ""), s.get("ratio"), s.get("disabled", False)) for s in payload.get("sliders", [])],
        "tables": payload.get("tables", []),
        "textBlocks": [(b["region"], b["lines"]) for b in payload.get("textBlocks", [])],
    }, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(norm.encode("utf-8")).hexdigest()[:24]


def _compute_diff(prev: dict[str, Any] | None, cur: dict[str, Any]) -> dict[str, Any]:
    if prev is None:
        return {"hasChanges": True, "addedLines": [], "removedLines": [], "changedFormKeys": [], "isInitial": True}
    prev_lines = {ln for b in prev.get("textBlocks", []) for ln in b.get("lines", [])}
    cur_lines = {ln for b in cur.get("textBlocks", []) for ln in b.get("lines", [])}
    prev_forms = {f["label"]: f["value"] for f in prev.get("forms", []) if f.get("label")}
    cur_forms = {f["label"]: f["value"] for f in cur.get("forms", []) if f.get("label")}
    changed_keys = sorted({k for k in (set(prev_forms) | set(cur_forms)) if prev_forms.get(k) != cur_forms.get(k)})
    return {
        "hasChanges": prev.get("fingerprint") != cur.get("fingerprint"),
        "addedLines": sorted(cur_lines - prev_lines)[:20],
        "removedLines": sorted(prev_lines - cur_lines)[:20],
        "changedFormKeys": changed_keys,
        "isInitial": False,
    }


def extract_window_data(
    image_path: str,
    img_rgb: np.ndarray,
    win_frame: list[int],
    regions: list[dict[str, Any]] | None = None,
    ocr_items: list[dict[str, Any]] | None = None,
    base_controls: dict[str, Any] | None = None,
    ext_widgets: dict[str, Any] | None = None,
    app: str | None = None,
    redact_private: bool = True,
    prev_extraction: dict[str, Any] | None = None,
    sliders: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Extract structured JSON data purely from Stage 1 outputs + OCR (ZERO AX, ZERO actuation)."""
    if ocr_items is None:
        ocr_items = run_ocr(image_path)
    if regions is None:
        regions = gui_layout.segment_regions(img_rgb, win_frame, ocr_items=ocr_items, is_modal=False)
    scoped_ocr = [it for it in ocr_items if _in_box(float(it["cx"]), float(it["cy"]), win_frame, pad=2)]
    redact_wechat = _is_redacted_mode(app, redact_private, scoped_ocr, win_frame)

    # Reading-order textBlocks per semantic region
    tb_cfg = EXTRACT_TABLE.get("textBlock", {})
    max_lines = int(tb_cfg.get("maxLinesPerRegion", 60))
    text_blocks: list[dict[str, Any]] = []
    total_lines = 0
    for reg in regions:
        if reg["type"] == "scroll_area":
            continue
        r_ocr = [it for it in scoped_ocr if _in_box(float(it["cx"]), float(it["cy"]), reg["bbox"], pad=2)]
        r_lines = _group_ocr_lines(r_ocr, y_tol=int(tb_cfg.get("lineGroupTolPx", 10)))[:max_lines]
        txt_lines = ["[redacted]"] * len(r_lines) if redact_wechat else [ln["text"] for ln in r_lines]
        total_lines += len(txt_lines)
        text_blocks.append({"region": reg["type"], "lineCount": len(txt_lines), "lines": txt_lines})

    tabs = _extract_tabs(ext_widgets, scoped_ocr)
    menu_options = _extract_menu_options(ext_widgets, ocr_items)  # menus can extend outside window bounds
    sidebar_items = _extract_sidebar_items(regions, scoped_ocr, redact_wechat, img_rgb)
    forms = _extract_forms(ext_widgets, base_controls, scoped_ocr, regions, win_frame, redact_wechat)
    tables = _extract_tables(regions, scoped_ocr, img_rgb, redact_wechat)
    sliders_list: list[dict[str, Any]] = []
    for sl in (sliders or {}).get("sliders", []):
        sl_lbl = "[redacted]" if (redact_wechat and sl.get("label")) else str(sl.get("label", ""))
        ratio_val = sl.get("ratio")
        val_fmt = (
            f"[{ratio_val[0]:.3f}, {ratio_val[1]:.3f}]"
            if isinstance(ratio_val, list)
            else (f"{float(ratio_val):.3f}" if ratio_val is not None else "0.000")
        )
        sl_entry = {
            "label": sl_lbl,
            "orientation": sl.get("orientation", "horizontal"),
            "bbox": sl["bbox"],
            "trackRange": sl.get("trackRange"),
            "thumbs": sl.get("thumbs", []),
            "ratio": ratio_val,
            "isDualThumb": bool(sl.get("isDualThumb", False)),
            "hasTicks": bool(sl.get("hasTicks", False)),
            "disabled": bool(sl.get("disabled", False)),
            "score": sl.get("score"),
            "modelUsed": sl.get("modelUsed"),
        }
        sliders_list.append(sl_entry)
        forms.append({
            "label": sl_lbl,
            "valueType": "slider",
            "value": val_fmt,
            "checked": None,
            "disabled": bool(sl.get("disabled", False)),
            "focused": False,
            "orientation": sl.get("orientation", "horizontal"),
            "ratio": ratio_val,
            "thumbs": sl.get("thumbs", []),
            "trackRange": sl.get("trackRange"),
            "hasTicks": bool(sl.get("hasTicks", False)),
            "labelBbox": None,
            "valueBbox": sl["bbox"],
        })

    scroll_regs = [r["parentRegion"] for r in regions if r["type"] == "scroll_area" and r.get("parentRegion")]
    widget_cnt = sum(len(v) for v in (ext_widgets or {}).get("widgets", {}).values()) + len(
        [r for r in (base_controls or {}).get("roles", {}).values() if isinstance(r, dict) and r.get("aboveThreshold")]
    ) + len(sliders_list)

    out: dict[str, Any] = {
        "schemaVersion": "nn-gui-extract.v1",
        "windowFrame": [int(v) for v in win_frame],
        "regions": [r["type"] for r in regions if r["type"] != "scroll_area"],
        "coverage": {
            "viewportOnly": True,
            "hasScrollbar": bool(scroll_regs),
            "scrollableRegions": scroll_regs,
            "lineCount": total_lines,
            "widgetCount": widget_cnt,
            "redacted": redact_wechat,
        },
        "tabs": tabs,
        "menuOptions": menu_options,
        "sidebarItems": sidebar_items,
        "forms": forms,
        "sliders": sliders_list,
        "tables": tables,
        "textBlocks": text_blocks,
    }
    out["fingerprint"] = _compute_fingerprint(out)
    out["diff"] = _compute_diff(prev_extraction, out)
    return out
