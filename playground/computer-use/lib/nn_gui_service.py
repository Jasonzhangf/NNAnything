#!/usr/bin/env python3
"""Unified Background Pure-JSON Perception & Action-Command Output Service.

Strictly read-only / zero actuation:
  - Runs perception across ANY number of desktop Apps/ROIs on one unified cadence.
  - Compiles action intents (including simultaneous 2+ App mouse click coordinates)
    strictly into JSON command lists for external physical executors.
  - NEVER clicks, types, presses keys, or scrolls.

Endpoints (127.0.0.1:<port>):
  GET    /v1/health
  GET    /v1/subscriptions
  POST   /v1/subscriptions
  DELETE /v1/subscriptions/<id>
  POST   /v1/cadence
  POST   /v1/tick
  GET    /v1/snapshot
  GET    /v1/events?since_seq=<int>
  POST   /v1/plan
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import io
import json
import os
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request
from collections import deque
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urlparse

import cv2
import numpy as np
from PIL import Image

_CU_LIB = str(Path(__file__).resolve().parent)
if _CU_LIB not in sys.path:
    sys.path.insert(0, _CU_LIB)
import paths
paths.ensure_sys_path()


import gui_extractor
import gui_layout
import gui_pipeline
import hier_infer
import copy_icon_pipeline
import item2_pipeline
import slider_pipeline
from gui_pipeline import (
    CLASSES,
    INFER_URL,
    PCA_PATH,
    encode_64d,
    project_pca,
    propose_candidates,
    run_ocr,
)
from nn_gui_ops import (
    _choose_candidate_from_list,
    _detect_chat_mode,
    _message_fingerprint,
    _parse_front_app,
    _parse_search_candidates_from_frame,
    op_app_state,
)
from train_and_eval import STAGE2_BIN, rust_score_batch
from wechat_bot_loop import redact_session_rows, scan_session_list
from wechat_chat_reader import (
    group_lines_text,
    ocr_in_box,
    parse_single_frame,
)

TABLE_PATH = paths.resolve_table("nn_gui_service_table.json")
FDIR = paths.TRACK1_FRAMES_DIR
EXTRA_WECHAT_DIR = paths.TRACK1_DATASET_DIR / "extra_fixtures"
VERIFY_PATH = paths.resolve_result("service_e2e/nn-gui-service-verification.json")
VIZ_PATH = paths.resolve_result("service_e2e/nn-gui-service-multiapp-viz.png")
RUNTIME_TMP_DIR = paths.RESULTS_ROOT / "_runtime_tmp"
TERMINAL_MAC = paths.TERMINAL_MAC_BIN
TERMINAL_MAC_HOME = paths.TERMINAL_MAC_HOME

TABLE: dict[str, Any] = json.loads(TABLE_PATH.read_text(encoding="utf-8"))
DEFAULTS: dict[str, Any] = TABLE["serviceDefaults"]
WRITABLE_ALLOWLIST: tuple[str, ...] = tuple(TABLE["safetyPolicy"]["writableAllowlist"])
BLOCKED_CODE: str = TABLE["safetyPolicy"]["blockedCode"]
ALLOWED_CODE: str = TABLE["safetyPolicy"]["allowedCode"]
ROUTING: dict[str, Any] = TABLE.get("modelRouting", {})
PCA_MODEL: dict[str, Any] = json.loads(
    paths.resolve_weight(str(ROUTING.get("pcaPath", "track1_flat/vit-pca-20d-v2.json"))).read_text(encoding="utf-8")
)
_THR_FILE = paths.resolve_weight(str(ROUTING.get("thresholdsPath", "")))
THRESHOLDS: dict[str, float] = (
    json.loads(_THR_FILE.read_text(encoding="utf-8")).get("thresholds", {})
    if ROUTING.get("thresholdsPath") and _THR_FILE.exists()
    else {}
)
_HIER_CFG: dict[str, Any] = ROUTING.get("hierarchical", {})
HIER_POLICY: dict[str, Any] = hier_infer.load_policy(paths.resolve_table(str(_HIER_CFG.get("policyPath", "nn_hier_policy_v4_table.json"))))
HIER_PCA: dict[str, Any] = json.loads(paths.resolve_weight(str(_HIER_CFG.get("pcaPath", "track2_hierarchical/pca/vit-pca-20d-v6.json"))).read_text(encoding="utf-8"))
HIER_THRESHOLDS: dict[str, Any] = json.loads(paths.resolve_weight(str(_HIER_CFG.get("thresholdsPath", "track2_hierarchical/v4/mac-hier-v4-thresholds.json"))).read_text(encoding="utf-8"))
FLAT_OVERRIDES: dict[str, dict[str, Any]] = ROUTING.get("flatOverridesByApp", {})

_ITEM2_CFG: dict[str, Any] = TABLE.get("item2Routing", {})
ITEM2_POLICY: dict[str, Any] = json.loads(paths.resolve_table(str(_ITEM2_CFG.get("policyPath", "nn_item2_policy_table.json"))).read_text(encoding="utf-8"))
ITEM2_PCA: dict[str, Any] = json.loads(paths.resolve_weight(str(_ITEM2_CFG.get("pcaPath", "track2_hierarchical/pca/vit-pca-20d-v6.json"))).read_text(encoding="utf-8"))
EXT_MODEL_PATH: Path = paths.resolve_weight(str(_ITEM2_CFG.get("extWidgetsModel", "track4_item2/mac-ext-widgets-v1.nnbin")))
EXT_THRESHOLDS: dict[str, float] = json.loads(paths.resolve_weight(str(_ITEM2_CFG.get("extWidgetsThresholds", "track4_item2/mac-ext-widgets-v1-thresholds.json"))).read_text(encoding="utf-8")).get("thresholds", {})
STATE_MODEL_PATH: Path = paths.resolve_weight(str(_ITEM2_CFG.get("widgetStateModel", "track4_item2/mac-widget-state-v1.nnbin")))
STATE_THRESHOLDS: dict[str, float] = json.loads(paths.resolve_weight(str(_ITEM2_CFG.get("widgetStateThresholds", "track4_item2/mac-widget-state-v1-thresholds.json"))).read_text(encoding="utf-8")).get("thresholds", {})

_SLIDER_CFG: dict[str, Any] = TABLE.get("sliderRouting", {})
SLIDER_POLICY: dict[str, Any] = json.loads(paths.resolve_table(str(_SLIDER_CFG.get("policyPath", "nn_slider_policy_v1_table.json"))).read_text(encoding="utf-8"))
SLIDER_PCA: dict[str, Any] = json.loads(paths.resolve_weight(str(_SLIDER_CFG.get("pcaPath", "track2_hierarchical/pca/vit-pca-20d-v6.json"))).read_text(encoding="utf-8"))
SLIDER_MODEL_PATH: Path = paths.resolve_weight(str(_SLIDER_CFG.get("sliderModel", "track6_sliders/mac-slider-v1.nnbin")))
_SLIDER_THR_FILE: Path = paths.resolve_weight(str(_SLIDER_CFG.get("sliderThresholds", "track6_sliders/mac-slider-v1-thresholds.json")))
SLIDER_THRESHOLD: float = float(
    json.loads(_SLIDER_THR_FILE.read_text(encoding="utf-8")).get("thresholds", {}).get("slider", 0.0)
    if _SLIDER_THR_FILE.exists()
    else 0.0
)

_RELAY_CFG: dict[str, Any] = TABLE.get("relayRouting", {})
RELAY_POLICY: dict[str, Any] = json.loads(paths.resolve_table(str(_RELAY_CFG.get("policyPath", "nn_relay_table.json"))).read_text(encoding="utf-8"))
RELAY_PCA: dict[str, Any] = json.loads(paths.resolve_weight(str(_RELAY_CFG.get("pcaPath", "track2_hierarchical/pca/vit-pca-20d-v6.json"))).read_text(encoding="utf-8"))
COPY_ICON_MODEL_PATH: Path = paths.resolve_weight(str(_RELAY_CFG.get("copyIconModel", "track7_relay/mac-copy-icon-v1.nnbin")))
_COPY_THR_FILE: Path = paths.resolve_weight(str(_RELAY_CFG.get("copyIconThresholds", "track7_relay/mac-copy-icon-v1-thresholds.json")))
COPY_ICON_THRESHOLDS: dict[str, float] = (
    json.loads(_COPY_THR_FILE.read_text(encoding="utf-8")).get("thresholds", {})
    if _COPY_THR_FILE.exists()
    else {}
)


def score_copy_icons_in_window(
    image_path: str,
    img_rgb: np.ndarray,
    win_frame: list[int],
    max_workers: int = 1,
    ocr_items: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Detect copy_idle and copy_success icons/pills via 64-dim NNBIN001 + Rust nn-infer."""
    t0 = time.perf_counter()
    if not COPY_ICON_MODEL_PATH.exists():
        return {"engine": "track7-copy-v1", "modelUsed": None, "icons": {"copy_idle": [], "copy_success": []}, "candidateCount": 0, "vitCacheHits": 0, "vitCalls": 0, "ms": 0.0}
    cands = copy_icon_pipeline.propose_copy_icons(image_path, win_frame, img_rgb=img_rgb, ocr_items=ocr_items)
    if not cands:
        return {"engine": "track7-copy-v1", "modelUsed": COPY_ICON_MODEL_PATH.name, "icons": {"copy_idle": [], "copy_success": []}, "candidateCount": 0, "vitCacheHits": 0, "vitCalls": 0, "ms": round((time.perf_counter() - t0) * 1000, 1)}
    embs, hits, calls = batch_get_vit_embeddings(img_rgb, [c["bbox"] for c in cands], max_workers=max_workers)
    projs = [project_pca(e, RELAY_PCA) for e in embs]
    icons_out: dict[str, list[dict[str, Any]]] = {}
    for ci, cls_name in enumerate(copy_icon_pipeline.COPY_CLASSES):
        X = np.stack([
            copy_icon_pipeline.encode_copy_icon_64d(c, cands, img_rgb, win_frame, ci, projs[i], ocr_items=ocr_items)
            for i, c in enumerate(cands)
        ], axis=0)
        sc = rust_score_batch(COPY_ICON_MODEL_PATH, X)
        thr = float(COPY_ICON_THRESHOLDS.get(cls_name, 0.0))
        hits_list = []
        for i, c in enumerate(cands):
            if float(sc[i]) > thr:
                bb = c["bbox"]
                hits_list.append({
                    "state": cls_name,
                    "bbox": bb,
                    "clickTarget": [int(bb[0] + bb[2] // 2), int(bb[1] + bb[3] // 2)],
                    "isPill": bool(c.get("isPill", False)),
                    "ocrText": str(c.get("ocrText", "")),
                    "score": round(float(sc[i]), 4),
                    "threshold": thr,
                    "modelUsed": COPY_ICON_MODEL_PATH.name,
                })
        hits_list.sort(key=lambda h: (h["bbox"][1], h["bbox"][0]))
        icons_out[cls_name] = hits_list
    return {
        "engine": "track7-copy-v1",
        "modelUsed": COPY_ICON_MODEL_PATH.name,
        "icons": icons_out,
        "candidateCount": len(cands),
        "vitCacheHits": hits,
        "vitCalls": calls,
        "ms": round((time.perf_counter() - t0) * 1000, 1),
    }


def verify_copy_bbox_state(
    image_path: str,
    img_rgb: np.ndarray,
    win_frame: list[int],
    icon_bbox: list[int],
    max_workers: int = 1,
    ocr_items: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Classify a specific clicked Copy icon bbox as copy_idle vs copy_success."""
    if not COPY_ICON_MODEL_PATH.exists():
        return {"ok": False, "copySucceeded": False, "iconState": "unknown", "scores": {}}
    cands = copy_icon_pipeline.propose_copy_icons(image_path, win_frame, img_rgb=img_rgb, ocr_items=ocr_items)
    target = {"bbox": [int(v) for v in icon_bbox], "isPill": bool(icon_bbox[2] >= 48), "ocrText": ""}
    if cands:
        matched = next((c for c in cands if copy_icon_pipeline._matches_copy(c["bbox"], icon_bbox)), None)
        if matched is not None:
            target = matched
    embs, _, _ = batch_get_vit_embeddings(img_rgb, [target["bbox"]], max_workers=max_workers)
    proj = project_pca(embs[0], RELAY_PCA)
    X = np.stack([
        copy_icon_pipeline.encode_copy_icon_64d(target, cands, img_rgb, win_frame, ci, proj, ocr_items=ocr_items)
        for ci in range(len(copy_icon_pipeline.COPY_CLASSES))
    ], axis=0)
    sc = rust_score_batch(COPY_ICON_MODEL_PATH, X)
    scores = {cls_name: round(float(sc[ci]), 4) for ci, cls_name in enumerate(copy_icon_pipeline.COPY_CLASSES)}
    thr_ok = float(COPY_ICON_THRESHOLDS.get("copy_success", 0.0))
    thr_idle = float(COPY_ICON_THRESHOLDS.get("copy_idle", 0.0))
    # Confirm copy_success strictly when copy_success exceeds threshold and beats copy_idle
    is_success = bool(scores["copy_success"] > thr_ok and scores["copy_success"] > scores["copy_idle"])
    icon_state = "copy_success" if is_success else ("copy_idle" if scores["copy_idle"] > thr_idle else "unknown")
    return {
        "ok": True,
        "copySucceeded": is_success,
        "iconState": icon_state,
        "matchedBbox": target["bbox"],
        "scores": scores,
        "thresholds": {"copy_idle": thr_idle, "copy_success": thr_ok},
        "modelUsed": COPY_ICON_MODEL_PATH.name,
    }


def format_relay_message(
    prefix: str,
    copied_text: str,
    separator: str | None = None,
    quote_mode: str = "inline",
    space_after_sep: bool | None = None,
) -> str:
    """Deterministically compose `<prefix><sep><copied_text>` from declarative nn_relay_table.json."""
    fmt_cfg = RELAY_POLICY.get("formatPolicy", {})
    sep = str(fmt_cfg.get("defaultSeparator", ":") if separator is None else separator)
    sp_after = bool(fmt_cfg.get("spaceAfterSep", False) if space_after_sep is None else space_after_sep)
    modes = fmt_cfg.get("quoteModes", {})
    tmpl = str(modes.get(quote_mode, "{prefix}{sep}{space}{text}"))
    pf = str(prefix or "").strip()
    tx = str(copied_text or "").strip()
    if not pf:
        return tx
    return tmpl.format(prefix=pf, sep=sep, space=(" " if sp_after else ""), text=tx)


def _score_chat_composer_fallback(
    image_path: str,
    img_rgb: np.ndarray,
    win_frame: list[int],
    max_workers: int = 1,
) -> dict[str, dict[str, Any] | None]:
    """Declarative composerRouting fallback for bottom chat composers via existing Rust nn-infer."""
    cfg = RELAY_POLICY.get("composerRouting", {})
    model_p = paths.resolve_weight(str(cfg.get("fallbackModel", "track1_flat/mac-base-wechat-v2.nnbin")))
    pca_p = paths.resolve_weight(str(cfg.get("fallbackPca", "track1_flat/vit-pca-20d-v2.json")))
    thr_p = paths.resolve_weight(str(cfg.get("fallbackThresholds", "track1_flat/mac-base-v2-thresholds.json")))
    max_h_ratio = float(cfg.get("maxInputHeightRatio", 0.45))
    if not (model_p.exists() and pca_p.exists()):
        return {"text_input": None, "btn_send": None}
    pca_m = json.loads(pca_p.read_text(encoding="utf-8"))
    thrs = json.loads(thr_p.read_text(encoding="utf-8")).get("thresholds", {}) if thr_p.exists() else {}
    cands, _ = propose_candidates(image_path, win_frame)
    if not cands:
        return {"text_input": None, "btn_send": None}
    embs, _, _ = batch_get_vit_embeddings(img_rgb, [c["bbox"] for c in cands], max_workers=max_workers)
    projs = [project_pca(e, pca_m) for e in embs]
    out: dict[str, dict[str, Any] | None] = {"text_input": None, "btn_send": None}
    max_in_h = win_frame[3] * max_h_ratio
    for role in ("text_input", "btn_send"):
        ri = CLASSES.index(role)
        thr = float(thrs.get(role, 0.0))
        X = np.stack([encode_64d(c, cands, img_rgb, win_frame, ri, projs[i]) for i, c in enumerate(cands)], axis=0)
        sc = rust_score_batch(model_p, X)
        best_i, best_s = None, -1e9
        for i, c in enumerate(cands):
            if role == "text_input" and c["bbox"][3] > max_in_h:
                continue
            if float(sc[i]) > best_s:
                best_s = float(sc[i])
                best_i = i
        if best_i is not None and best_s > thr:
            bb = cands[best_i]["bbox"]
            out[role] = {
                "aboveThreshold": True,
                "bbox": bb,
                "clickTarget": [int(bb[0] + bb[2] // 2), int(bb[1] + bb[3] // 2)],
                "score": round(best_s, 4),
                "threshold": thr,
                "modelUsed": model_p.name,
            }
    return out


def score_sliders_in_window(
    image_path: str,
    img_rgb: np.ndarray,
    win_frame: list[int],
    max_workers: int = 1,
    regions: list[dict[str, Any]] | None = None,
    ocr_items: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Detect standard OS/form UI sliders + linear thumb geometry via 64-dim NNBIN001 + Rust nn-infer."""
    t0 = time.perf_counter()
    if not SLIDER_MODEL_PATH.exists():
        return {"engine": "track6-slider-v1", "modelUsed": None, "sliders": [], "candidateCount": 0, "vitCacheHits": 0, "vitCalls": 0, "ms": 0.0}
    cands = slider_pipeline.propose_sliders(image_path, win_frame, img_rgb=img_rgb, ocr_items=ocr_items)
    if not cands:
        return {"engine": "track6-slider-v1", "modelUsed": SLIDER_MODEL_PATH.name, "sliders": [], "candidateCount": 0, "vitCacheHits": 0, "vitCalls": 0, "ms": round((time.perf_counter() - t0) * 1000, 1)}
    embs, hits, calls = batch_get_vit_embeddings(img_rgb, [c["bbox"] for c in cands], max_workers=max_workers)
    projs = [project_pca(e, SLIDER_PCA) for e in embs]
    X = np.stack([slider_pipeline.encode_slider_64d(c, cands, img_rgb, win_frame, projs[i], ocr_items=ocr_items) for i, c in enumerate(cands)], axis=0)
    scores = rust_score_batch(SLIDER_MODEL_PATH, X)
    sliders_out: list[dict[str, Any]] = []
    for i, c in enumerate(cands):
        sc_val = float(scores[i])
        if sc_val <= SLIDER_THRESHOLD:
            continue
        geom = c["geom"]
        sliders_out.append({
            "bbox": c["bbox"],
            "orientation": geom["orientation"],
            "trackRange": geom["trackRange"],
            "thumbs": geom["thumbs"],
            "ratio": geom["ratio"],
            "isDualThumb": bool(geom["isDualThumb"]),
            "hasTicks": bool(geom["hasTicks"]),
            "disabled": bool(geom["disabledCue"]),
            "enabled": not bool(geom["disabledCue"]),
            "label": str(c.get("label", "")),
            "region": gui_layout.assign_region_for_bbox(c["bbox"], regions or []),
            "score": round(sc_val, 4),
            "threshold": SLIDER_THRESHOLD,
            "modelUsed": SLIDER_MODEL_PATH.name,
        })
    sliders_out.sort(key=lambda s: (s["bbox"][1], s["bbox"][0]))
    return {
        "engine": "track6-slider-v1",
        "modelUsed": SLIDER_MODEL_PATH.name,
        "sliders": sliders_out,
        "candidateCount": len(cands),
        "vitCacheHits": hits,
        "vitCalls": calls,
        "ms": round((time.perf_counter() - t0) * 1000, 1),
    }


def _ratio_to_coord(slider: dict[str, Any], target_ratio: float) -> tuple[int, int]:
    """Map normalized ratio [0..1] onto linear track coordinates (vertical: bottom=0, top=1)."""
    r = float(max(0.0, min(1.0, target_ratio)))
    bx, by, bw, bh = slider["bbox"]
    t_start, t_end = slider["trackRange"]
    if slider["orientation"] == "horizontal":
        pad = 9 if (t_end - t_start) >= 150 else 8
        lo, hi = t_start + pad, t_end - pad
        return int(round(lo + r * max(1, hi - lo))), int(round(by + bh / 2.0))
    pad = 10
    lo, hi = t_start + pad, t_end - pad
    return int(round(bx + bw / 2.0)), int(round(hi - r * max(1, hi - lo)))


def predict_widget_states_rust(
    cands: list[dict[str, Any]],
    img_rgb: np.ndarray,
    win_frame: list[int],
    projs: list[np.ndarray],
) -> list[dict[str, Any]]:
    """Run 64-dim NNBIN001 `mac-widget-state-v1.nnbin` via Rust dist/bin/nn-infer for every candidate."""
    if not cands or not STATE_MODEL_PATH.exists():
        return []
    states_list = list(item2_pipeline.WIDGET_STATES)
    n = len(cands)
    X_rows = []
    for i, c in enumerate(cands):
        for s_idx in range(len(states_list)):
            X_rows.append(item2_pipeline.encode_widget_state_64d(c, cands, img_rgb, win_frame, s_idx, projs[i]))
    X = np.stack(X_rows, axis=0)
    scores = rust_score_batch(STATE_MODEL_PATH, X)
    out: list[dict[str, Any]] = []
    k = len(states_list)
    for i in range(n):
        sc_map = {states_list[j]: float(scores[i * k + j]) for j in range(k)}
        flags = {s: bool(sc_map[s] > float(STATE_THRESHOLDS.get(s, 0.0))) for s in states_list}
        out.append({
            "focused": flags["focused"],
            "disabled": flags["disabled"],
            "enabled": not flags["disabled"],
            "selected": flags["selected"],
            "checked": flags["checked"],
            "scores": {s: round(sc_map[s], 4) for s in states_list},
            "modelUsed": STATE_MODEL_PATH.name,
        })
    return out


def score_ext_widgets_in_window(
    image_path: str,
    img_rgb: np.ndarray,
    win_frame: list[int],
    types: list[str] | None = None,
    max_workers: int = 1,
    regions: list[dict[str, Any]] | None = None,
    ocr_items: list[dict[str, Any]] | None = None,
    failed_bboxes: list[list[int]] | None = None,
) -> dict[str, Any]:
    """Detect all instances of [dropdown_select, toggle_checkbox, tab_item, menu_item] + explicit states via Rust."""
    t0 = time.perf_counter()
    target_types = [t for t in (types or list(item2_pipeline.EXT_CLASSES)) if t in item2_pipeline.EXT_CLASSES]
    cands = item2_pipeline.propose_ext_widgets(image_path, win_frame, img_rgb=img_rgb, ocr_items=ocr_items)
    if not cands:
        return {"engine": "item2-ext-v1", "modelUsed": EXT_MODEL_PATH.name, "widgets": {t: [] for t in target_types}, "candidateCount": 0, "vitCacheHits": 0, "vitCalls": 0, "ms": 0.0}
    embs, hits, calls = batch_get_vit_embeddings(img_rgb, [c["bbox"] for c in cands], max_workers=max_workers)
    projs = [project_pca(e, ITEM2_PCA) for e in embs]
    state_list = predict_widget_states_rust(cands, img_rgb, win_frame, projs)
    widgets_out: dict[str, list[dict[str, Any]]] = {}
    for cls_name in target_types:
        ci = item2_pipeline.EXT_CLASSES.index(cls_name)
        X = np.stack([item2_pipeline.encode_ext_widget_64d(c, cands, img_rgb, win_frame, ci, projs[i]) for i, c in enumerate(cands)], axis=0)
        sc = rust_score_batch(EXT_MODEL_PATH, X)
        thr = float(EXT_THRESHOLDS.get(cls_name, 0.0))
        hits_list: list[dict[str, Any]] = []
        for i, c in enumerate(cands):
            bb = c["bbox"]
            if failed_bboxes and any([int(bb[j]) for j in range(4)] == [int(eb[j]) for j in range(4)] for eb in failed_bboxes):
                continue
            if float(sc[i]) > thr:
                hits_list.append({
                    "type": cls_name,
                    "bbox": bb,
                    "clickTarget": [int(bb[0] + bb[2] // 2), int(bb[1] + bb[3] // 2)],
                    "score": round(float(sc[i]), 4),
                    "threshold": thr,
                    "ocrText": str(c.get("ocr_text", "")),
                    "region": gui_layout.assign_region_for_bbox(bb, regions or []),
                    "state": state_list[i] if i < len(state_list) else None,
                    "modelUsed": EXT_MODEL_PATH.name,
                })
        hits_list.sort(key=lambda h: -h["score"])
        widgets_out[cls_name] = hits_list
    return {
        "engine": "item2-ext-v1",
        "modelUsed": EXT_MODEL_PATH.name,
        "stateModelUsed": STATE_MODEL_PATH.name,
        "widgets": widgets_out,
        "candidateCount": len(cands),
        "vitCacheHits": hits,
        "vitCalls": calls,
        "ms": round((time.perf_counter() - t0) * 1000, 1),
    }


def _is_flat_override_app(app: str | None) -> bool:
    return str(app or "").strip() in FLAT_OVERRIDES


def _resolve_model_for_app(app: str | None) -> Path:
    if not ROUTING:
        return STAGE2_BIN
    key = str(app or "").strip()
    if key in FLAT_OVERRIDES:
        p = paths.resolve_weight(str(FLAT_OVERRIDES[key]["model"]))
        return p if p.exists() else STAGE2_BIN
    by_app = ROUTING.get("byApp", {})
    name = by_app.get(key, ROUTING.get("default", STAGE2_BIN.name))
    p = paths.resolve_weight(str(name))
    return p if p.exists() else STAGE2_BIN

_NO_PROXY_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))
_VIT_LOCK = threading.Lock()


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _capture_desktop_readonly() -> str:
    """Read-only desktop screenshot via terminal-mac. ZERO mouse/keyboard actuation."""
    RUNTIME_TMP_DIR.mkdir(parents=True, exist_ok=True)
    fd, path = tempfile.mkstemp(prefix="nnsvc-", suffix=".png", dir=str(RUNTIME_TMP_DIR))
    os.close(fd)
    env = {**os.environ, "TERMINAL_MAC_HOME": TERMINAL_MAC_HOME}
    res = subprocess.run(
        [TERMINAL_MAC, "action", "default", "screenshot", "--output", path],
        capture_output=True,
        text=True,
        check=False,
        env=env,
    )
    if res.returncode != 0:
        Path(path).unlink(missing_ok=True)
        raise RuntimeError(f"screenshot failed ({res.returncode}): {res.stderr.strip()}")
    return path


def _pad_square_png_b64(img_rgb: np.ndarray, bbox: list[int]) -> tuple[str, str]:
    H, W = img_rgb.shape[:2]
    x, y, w, h = bbox
    x1, y1 = max(0, int(x) - 2), max(0, int(y) - 2)
    x2, y2 = min(W, int(x + w) + 2), min(H, int(y + h) + 2)
    crop = img_rgb[y1:y2, x1:x2]
    if crop.size == 0:
        crop = np.full((32, 32, 3), 240, dtype=np.uint8)
    ch, cw = crop.shape[:2]
    side = max(ch, cw, 16)
    canvas = np.full((side, side, 3), 245, dtype=np.uint8)
    oy, ox = (side - ch) // 2, (side - cw) // 2
    canvas[oy : oy + ch, ox : ox + cw] = crop
    buf = io.BytesIO()
    Image.fromarray(canvas).save(buf, format="PNG")
    raw = buf.getvalue()
    key = hashlib.sha256(raw).hexdigest()
    return key, base64.b64encode(raw).decode("ascii")


def _fetch_vit_one(key_b64: tuple[str, str]) -> tuple[str, list[float]]:
    key, b64 = key_b64
    req = urllib.request.Request(
        INFER_URL,
        data=json.dumps({
            "task": "feature",
            "service": "dinov2-small",
            "input": {"image_base64": b64},
        }).encode("utf-8"),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    with _NO_PROXY_OPENER.open(req, timeout=20) as resp:
        d = json.loads(resp.read().decode("utf-8"))
    emb = d.get("embedding")
    if not isinstance(emb, list) or len(emb) != 384:
        raise RuntimeError(f"dinov2-small returned invalid embedding len={len(emb) if isinstance(emb, list) else type(emb)}")
    return key, emb


def batch_get_vit_embeddings(
    img_rgb: np.ndarray,
    bboxes: list[list[int]],
    max_workers: int = 4,
) -> tuple[list[np.ndarray], int, int]:
    """Thread-safe batched dinov2-small embedding extraction with no-proxy HTTP pool."""
    keys: list[str] = []
    missing: dict[str, str] = {}
    with _VIT_LOCK:
        cache = gui_pipeline._VIT_CACHE
        for bb in bboxes:
            k, b64 = _pad_square_png_b64(img_rgb, bb)
            keys.append(k)
            if k not in cache and k not in missing:
                missing[k] = b64
    cache_hits = len(keys) - len(missing)
    if missing:
        with ThreadPoolExecutor(max_workers=max(1, min(max_workers, len(missing)))) as ex:
            fetched = list(ex.map(_fetch_vit_one, missing.items()))
        with _VIT_LOCK:
            for k, emb in fetched:
                gui_pipeline._VIT_CACHE[k] = emb
            gui_pipeline.flush_caches()
    with _VIT_LOCK:
        out = [np.asarray(gui_pipeline._VIT_CACHE[k], dtype=np.float32) for k in keys]
    return out, cache_hits, len(missing)


def score_roles_in_window(
    image_path: str,
    img_rgb: np.ndarray,
    win_frame: list[int],
    roles: list[str],
    max_workers: int = 1,
    app: str | None = None,
    failed_bboxes: list[list[int]] | None = None,
    regions: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    t0 = time.perf_counter()
    cands, _ = propose_candidates(image_path, win_frame)
    use_flat = _is_flat_override_app(app)
    if not cands:
        mname = _resolve_model_for_app(app).name if use_flat else str(HIER_POLICY["modelPaths"]["coarse"])
        return {
            "engine": "flat-wechat-v2" if use_flat else "hierarchical-v4",
            "modelUsed": mname,
            "roles": {},
            "candidateCount": 0,
            "buttonGroupsCount": 0,
            "vitCacheHits": 0,
            "vitCalls": 0,
            "ms": 0.0,
        }

    embs, hits, calls = batch_get_vit_embeddings(img_rgb, [c["bbox"] for c in cands], max_workers=max_workers)
    state_projs = [project_pca(e, ITEM2_PCA) for e in embs]
    cand_states = predict_widget_states_rust(cands, img_rgb, win_frame, state_projs)
    role_out: dict[str, Any] = {}

    if use_flat:
        model_path = _resolve_model_for_app(app)
        projs = [project_pca(e, PCA_MODEL) for e in embs]
        for role in roles:
            if role not in CLASSES:
                continue
            r_idx = CLASSES.index(role)
            X = np.stack(
                [encode_64d(c, cands, img_rgb, win_frame, r_idx, projs[i]) for i, c in enumerate(cands)],
                axis=0,
            )
            scores = rust_score_batch(model_path, X)
            if failed_bboxes:
                for i, c in enumerate(cands):
                    bb = c["bbox"]
                    if any(int(bb[k]) == int(eb[k]) for eb in failed_bboxes for k in (0,)) and any(
                        [int(bb[j]) for j in range(4)] == [int(eb[j]) for j in range(4)] for eb in failed_bboxes
                    ):
                        scores[i] = -1e9
            best_i = int(np.argmax(scores))
            best_s = float(scores[best_i])
            thr = float(THRESHOLDS.get(role, 0.0))
            bb = cands[best_i]["bbox"]
            role_out[role] = {
                "engine": "flat-wechat-v2",
                "bbox": bb,
                "clickTarget": [int(bb[0] + bb[2] // 2), int(bb[1] + bb[3] // 2)],
                "score": round(best_s, 4),
                "threshold": thr,
                "aboveThreshold": best_s > thr,
                "modelUsed": model_path.name,
                "src": cands[best_i]["src"],
                "region": gui_layout.assign_region_for_bbox(bb, regions or []),
                "state": cand_states[best_i] if best_i < len(cand_states) else None,
            }
        return {
            "engine": "flat-wechat-v2",
            "modelUsed": model_path.name,
            "roles": role_out,
            "candidateCount": len(cands),
            "buttonGroupsCount": 0,
            "vitCacheHits": hits,
            "vitCalls": calls,
            "ms": round((time.perf_counter() - t0) * 1000, 1),
        }

    # Hierarchical-v4 Coarse -> Fine -> Bounded Backtrack via Rust dist/bin/nn-infer
    projs = [project_pca(e, HIER_PCA) for e in embs]
    coarse_mats = hier_infer.encode_coarse_matrix(cands, img_rgb, win_frame, projs, HIER_POLICY["coarseClasses"])
    fine_in_mats = hier_infer.encode_fine_matrix(cands, img_rgb, win_frame, projs, HIER_POLICY["coarseToFine"]["input_field"])
    scores_bundle = hier_infer.score_frame_hierarchical_v2_rust(
        HIER_POLICY,
        cands,
        img_rgb,
        win_frame,
        projs,
        coarse_mats,
        fine_in_mats,
        button_group_coarse_thr=float(HIER_POLICY.get("buttonGroupCoarseThr", -0.5)),
    )
    btn_grp_cnt = len(scores_bundle.get("buttonGroups", []))
    mp = HIER_POLICY["modelPaths"]
    model_label = f"{mp['coarse']}+{mp['fineInput']}+{mp['fineButton']}"
    for role in roles:
        if role not in HIER_POLICY["fineToCoarse"]:
            continue
        pred = hier_infer.predict_role_hierarchical(
            role,
            cands,
            scores_bundle,
            HIER_POLICY,
            HIER_THRESHOLDS,
            failed_bboxes=failed_bboxes,
        )
        bb = pred.get("predBox")
        # If rejected, still expose top Pass-1 / Pass-2 bbox metadata if present for caller inspection
        top_box = bb
        if top_box is None and pred.get("trace"):
            for st in reversed(pred["trace"]):
                if st.get("topBox"):
                    top_box = st["topBox"]
                    break
        f_thr = float(
            HIER_THRESHOLDS["fineStrictThr"][role]
            if pred.get("passUsed", 1) == 1
            else HIER_THRESHOLDS["fineBacktrackThr"][role]
        )
        f_score = pred.get("fineScore")
        pi = pred.get("predIdx")
        role_out[role] = {
            "engine": "hierarchical-v4",
            "bbox": bb if bb is not None else top_box,
            "clickTarget": [int(bb[0] + bb[2] // 2), int(bb[1] + bb[3] // 2)] if bb is not None else None,
            "score": f_score if f_score is not None else -99.0,
            "threshold": f_thr,
            "aboveThreshold": bool(pred["accepted"]),
            "modelUsed": model_label,
            "src": pred.get("predSrc"),
            "coarseFamily": pred.get("coarseFamily"),
            "coarseScore": pred.get("coarseScore"),
            "fineScore": f_score,
            "passUsed": pred.get("passUsed"),
            "status": pred.get("status"),
            "region": gui_layout.assign_region_for_bbox(bb, regions or []) if bb is not None else None,
            "state": cand_states[pi] if (pi is not None and 0 <= pi < len(cand_states)) else None,
            "trace": pred.get("trace", []),
        }
    return {
        "engine": "hierarchical-v4",
        "modelUsed": model_label,
        "roles": role_out,
        "candidateCount": len(cands),
        "buttonGroupsCount": btn_grp_cnt,
        "vitCacheHits": hits,
        "vitCalls": calls,
        "ms": round((time.perf_counter() - t0) * 1000, 1),
    }


def _crop_roi(img_rgb: np.ndarray, bbox: list[int]) -> np.ndarray:
    H, W = img_rgb.shape[:2]
    x, y, w, h = bbox
    return img_rgb[max(0, int(y)) : min(H, int(y + h)), max(0, int(x)) : min(W, int(x + w))]


def _roi_diff_mad(prev_crop: np.ndarray | None, cur_crop: np.ndarray) -> float:
    if prev_crop is None or prev_crop.shape != cur_crop.shape or cur_crop.size == 0:
        return 255.0
    return float(np.mean(np.abs(cur_crop.astype(np.float32) - prev_crop.astype(np.float32))))


def _is_allowlisted(title: str) -> bool:
    return any(k in (title or "") for k in WRITABLE_ALLOWLIST)


def _match_text_in_ocr(
    ocr_items: list[dict[str, Any]],
    win_frame: list[int],
    query_text: str,
) -> tuple[bool, str, dict[str, Any] | None, int]:
    scoped = ocr_in_box(ocr_items, win_frame, pad=2)
    needle = query_text.strip()
    exact = [it for it in scoped if str(it.get("text", "")).strip() == needle]
    if len(exact) == 1:
        it = exact[0]
        return True, "EXACT_MATCH", {
            "text": str(it["text"]).strip(),
            "bbox": [int(it["x"]), int(it["y"]), int(it["width"]), int(it["height"])],
            "clickTarget": [int(round(float(it["cx"]))), int(round(float(it["cy"])))],
        }, 1
    if len(exact) > 1:
        return False, "AMBIGUOUS_TEXT_MATCH", None, len(exact)

    sub = [it for it in scoped if needle.lower() in str(it.get("text", "")).lower()]
    if len(sub) == 1:
        it = sub[0]
        return True, "UNIQUE_SUBSTRING_MATCH", {
            "text": str(it["text"]).strip(),
            "bbox": [int(it["x"]), int(it["y"]), int(it["width"]), int(it["height"])],
            "clickTarget": [int(round(float(it["cx"]))), int(round(float(it["cy"])))],
        }, 1
    if len(sub) > 1:
        return False, "AMBIGUOUS_TEXT_MATCH", None, len(sub)
    return False, "NO_TEXT_MATCH", None, 0


class PerceptionEngine:
    """Unified single-cadence background perception engine (ZERO actuation)."""

    def __init__(
        self,
        cadence_ms: int | None = None,
        diff_mad_threshold: float | None = None,
        frame_provider: Any = None,
    ) -> None:
        self.cadence_ms = int(cadence_ms or DEFAULTS["cadenceMs"])
        self.diff_mad_threshold = float(diff_mad_threshold if diff_mad_threshold is not None else DEFAULTS["diffMadThreshold"])
        self.vit_workers = int(DEFAULTS["vitWorkers"])
        self.max_events = int(DEFAULTS["maxEvents"])
        self._frame_provider = frame_provider

        self._lock = threading.RLock()
        self._tick_lock = threading.Lock()
        self._subscriptions: dict[str, dict[str, Any]] = {}
        self._prev_crops: dict[str, np.ndarray] = {}
        self._latest_sub_results: dict[str, dict[str, Any]] = {}
        self._latest_cursors: dict[str, str | None] = {}
        self._latest_extractions: dict[str, dict[str, Any]] = {}
        self._latest_windows: list[dict[str, Any]] = []
        self._events: deque[dict[str, Any]] = deque(maxlen=self.max_events)
        self._event_seq = 0
        self._frame_seq = 0
        self._front_app = ""
        self._last_tick_stats: dict[str, Any] = {}
        self._cadence_enabled = False
        self._stop_event = threading.Event()
        self._thread: threading.Thread | None = None

    def _emit_event(self, event_type: str, sub_id: str, app: str, frame_seq: int, payload: dict[str, Any]) -> None:
        self._event_seq += 1
        self._events.append({
            "eventSeq": self._event_seq,
            "frameSeq": frame_seq,
            "ts": _now_iso(),
            "type": event_type,
            "subId": sub_id,
            "app": app,
            "payload": payload,
        })

    def list_subscriptions(self) -> list[dict[str, Any]]:
        with self._lock:
            return [dict(v) for v in self._subscriptions.values()]

    def _match_detected_window(
        self,
        detected_windows: list[dict[str, Any]],
        app: str | None = None,
        window_index: int | None = None,
        img_shape: tuple[int, int] = (800, 1280),
    ) -> dict[str, Any]:
        if detected_windows:
            if window_index is not None and 0 <= int(window_index) < len(detected_windows):
                return detected_windows[int(window_index)]
            app_q = str(app or "").strip().lower()
            if app_q and app_q != "unknown":
                for w in detected_windows:
                    th = str(w.get("titleHint", "")).strip().lower()
                    if th and (app_q in th or th in app_q):
                        return w
            # Fallback to frontmost active window (zIndex 0)
            return detected_windows[0]
        return {
            "windowId": "win_full",
            "zIndex": 0,
            "winFrame": [0, 0, int(img_shape[1]), int(img_shape[0])],
            "active": True,
            "isModal": False,
            "occludedBy": [],
            "visibleAreaRatio": 1.0,
            "titleHint": "",
            "detectionMethod": "fullscreen_fallback",
        }

    def add_subscription(self, spec: dict[str, Any]) -> dict[str, Any]:
        sub_id = str(spec.get("subId", "")).strip() or f"sub_{int(time.time() * 1000)}"
        wf = spec.get("windowFrame")
        auto_win = bool(spec.get("autoWindow", wf is None or wf == "auto"))
        if auto_win:
            norm_wf: list[int] | None = None
        else:
            if not isinstance(wf, list) or len(wf) != 4:
                raise ValueError("windowFrame must be [x, y, w, h], 'auto', or omitted")
            norm_wf = [int(v) for v in wf]
        sub = {
            "subId": sub_id,
            "app": str(spec.get("app", "unknown")).strip() or "unknown",
            "autoWindow": auto_win,
            "windowIndex": int(spec["windowIndex"]) if spec.get("windowIndex") is not None else None,
            "windowFrame": norm_wf,
            "parsers": list(spec.get("parsers", ["layout", "pixel_change", "ocr_region", "base_controls"])),
            "roles": list(spec.get("roles", TABLE["parsers"]["base_controls"]["roles"])),
            "redactPrivate": bool(spec.get("redactPrivate", DEFAULTS["defaultRedactPrivate"])),
            "botAliases": list(spec.get("botAliases", ["Jason", "所有人"])),
        }
        with self._lock:
            self._subscriptions[sub_id] = sub
            self._prev_crops.pop(sub_id, None)
            self._latest_sub_results.pop(sub_id, None)
        return sub

    def delete_subscription(self, sub_id: str) -> bool:
        with self._lock:
            existed = sub_id in self._subscriptions
            self._subscriptions.pop(sub_id, None)
            self._prev_crops.pop(sub_id, None)
            self._latest_sub_results.pop(sub_id, None)
            self._latest_cursors.pop(sub_id, None)
            self._latest_extractions.pop(sub_id, None)
            return existed

    def start_cadence(self, cadence_ms: int | None = None) -> None:
        with self._lock:
            if cadence_ms is not None:
                self.cadence_ms = max(250, int(cadence_ms))
            self._cadence_enabled = True
            self._stop_event.clear()
            if self._thread is None or not self._thread.is_alive():
                self._thread = threading.Thread(target=self._loop, daemon=True)
                self._thread.start()

    def stop_cadence(self) -> None:
        with self._lock:
            self._cadence_enabled = False
            self._stop_event.set()
        if self._thread is not None and self._thread.is_alive() and self._thread is not threading.current_thread():
            self._thread.join(timeout=3.0)

    def _loop(self) -> None:
        while not self._stop_event.is_set():
            t0 = time.perf_counter()
            try:
                self.tick(force=False)
            except Exception as exc:
                with self._lock:
                    self._last_tick_stats = {"ok": False, "error": str(exc), "ts": _now_iso()}
            elapsed = (time.perf_counter() - t0) * 1000.0
            wait_sec = max(0.05, (self.cadence_ms - elapsed) / 1000.0)
            self._stop_event.wait(timeout=wait_sec)

    def tick(self, force: bool = False, image_path: str | None = None) -> dict[str, Any]:
        with self._tick_lock:
            t_total0 = time.perf_counter()
            owned = False
            path = image_path or ""
            try:
                t0 = time.perf_counter()
                if not path:
                    if self._frame_provider is not None:
                        path, owned = self._frame_provider()
                    else:
                        path = _capture_desktop_readonly()
                        owned = True
                screenshot_ms = round((time.perf_counter() - t0) * 1000, 1)

                img_bgr = cv2.imread(path)
                if img_bgr is None:
                    raise RuntimeError(f"failed to load image: {path}")
                img_rgb = cv2.cvtColor(img_bgr, cv2.COLOR_BGR2RGB)

                with self._lock:
                    self._frame_seq += 1
                    frame_seq = self._frame_seq
                    subs = [dict(s) for s in self._subscriptions.values()]
                    prev_crops = {k: self._prev_crops.get(k) for k in self._subscriptions}

                # Stage 0: Optional shared OCR + pure-GUI multi-window detection when any subscription needs autoWindow or layout
                need_layout = any(s.get("autoWindow") or ("layout" in s["parsers"]) for s in subs)
                ocr_items: list[dict[str, Any]] = []
                ocr_ran = False
                detected_windows: list[dict[str, Any]] = []
                layout_ms = 0.0
                ocr_ms = 0.0
                if need_layout:
                    t_o = time.perf_counter()
                    ocr_items = run_ocr(path)
                    ocr_ran = True
                    front_app, _ = _parse_front_app(ocr_items)
                    with self._lock:
                        self._front_app = front_app
                    ocr_ms += (time.perf_counter() - t_o) * 1000

                    t_l = time.perf_counter()
                    detected_windows = gui_layout.detect_windows(path, img_rgb, ocr_items)
                    layout_ms = round((time.perf_counter() - t_l) * 1000, 1)
                    with self._lock:
                        self._latest_windows = detected_windows

                # Resolve concrete windowFrame + matchedWindow per subscription
                resolved_wins: dict[str, tuple[list[int], dict[str, Any] | None]] = {}
                for sub in subs:
                    sid = sub["subId"]
                    if sub.get("autoWindow") or sub.get("windowFrame") is None:
                        mw = self._match_detected_window(detected_windows, app=sub["app"], window_index=sub.get("windowIndex"), img_shape=img_rgb.shape[:2])
                        resolved_wins[sid] = (list(mw["winFrame"]), mw)
                    else:
                        resolved_wins[sid] = (list(sub["windowFrame"]), None)

                # Stage 1: Per-ROI frame-diff gate
                t0 = time.perf_counter()
                dirty_subs: list[tuple[dict[str, Any], float, bool]] = []
                skipped_count = 0
                cur_crops: dict[str, np.ndarray] = {}
                for sub in subs:
                    sid = sub["subId"]
                    wf, _ = resolved_wins[sid]
                    crop = _crop_roi(img_rgb, wf)
                    cur_crops[sid] = crop
                    prev = prev_crops.get(sid)
                    is_init = prev is None
                    mad = _roi_diff_mad(prev, crop)
                    if (not force) and (not is_init) and mad < self.diff_mad_threshold:
                        skipped_count += 1
                        with self._lock:
                            if sid in self._latest_sub_results:
                                self._latest_sub_results[sid]["skippedUnchanged"] = True
                                self._latest_sub_results[sid]["diffMad"] = round(mad, 3)
                                self._latest_sub_results[sid]["lastCheckedFrameSeq"] = frame_seq
                    else:
                        dirty_subs.append((sub, mad, is_init))
                diff_gate_ms = round((time.perf_counter() - t0) * 1000, 1)

                # Stage 2: Shared full-screen OCR (runs AT MOST ONCE per tick)
                need_ocr = (not ocr_ran) and any(
                    any(TABLE["parsers"].get(p, {}).get("requiresOcr", False) for p in s["parsers"])
                    for s, _, _ in dirty_subs
                )
                if need_ocr:
                    t0 = time.perf_counter()
                    ocr_items = run_ocr(path)
                    front_app, _ = _parse_front_app(ocr_items)
                    with self._lock:
                        self._front_app = front_app
                    ocr_ms += (time.perf_counter() - t0) * 1000
                ocr_ms = round(ocr_ms, 1)

                # Stage 3: Per-dirty-subscription parsing (layout + base_controls + optional domain plugins)
                vit_infer_ms = 0.0
                domain_ms = 0.0
                vit_calls_total = 0
                vit_hits_total = 0

                for sub, mad, is_init in dirty_subs:
                    sid = sub["subId"]
                    wf, matched_win = resolved_wins[sid]
                    parsers = sub["parsers"]
                    redact = sub["redactPrivate"]
                    regions = gui_layout.segment_regions(
                        img_rgb,
                        wf,
                        ocr_items=ocr_items if ocr_items else None,
                        is_modal=bool(matched_win["isModal"]) if matched_win else False,
                    )
                    res: dict[str, Any] = {
                        "subId": sid,
                        "app": sub["app"],
                        "windowFrame": wf,
                        "autoWindow": bool(sub.get("autoWindow")),
                        "matchedWindow": matched_win,
                        "regions": regions,
                        "frameSeq": frame_seq,
                        "lastCheckedFrameSeq": frame_seq,
                        "ts": _now_iso(),
                        "diffMad": round(mad, 3),
                        "skippedUnchanged": False,
                        "parsers": {},
                    }
                    if "layout" in parsers:
                        res["parsers"]["layout"] = {
                            "windowCount": len(detected_windows),
                            "matchedWindow": matched_win,
                            "regions": regions,
                        }
                    if "pixel_change" in parsers:
                        res["parsers"]["pixel_change"] = {"diffMad": round(mad, 3), "changed": is_init or mad >= self.diff_mad_threshold}

                    if "ocr_region" in parsers:
                        t_d = time.perf_counter()
                        reg_ocr = ocr_in_box(ocr_items, wf, pad=2)
                        lines = group_lines_text(reg_ocr)
                        if redact and sub["app"] in ("微信", "WeChat"):
                            res["parsers"]["ocr_region"] = {"lineCount": len(lines), "itemCount": len(reg_ocr), "lines": ["[redacted]"] if lines else []}
                        else:
                            res["parsers"]["ocr_region"] = {"lineCount": len(lines), "itemCount": len(reg_ocr), "lines": lines[:40]}
                        domain_ms += (time.perf_counter() - t_d) * 1000

                    if "base_controls" in parsers:
                        bc = score_roles_in_window(
                            path,
                            img_rgb,
                            wf,
                            sub["roles"],
                            max_workers=self.vit_workers,
                            app=sub["app"],
                            regions=regions,
                        )
                        vit_infer_ms += bc["ms"]
                        vit_calls_total += bc["vitCalls"]
                        vit_hits_total += bc["vitCacheHits"]
                        res["parsers"]["base_controls"] = bc

                    if "ext_widgets" in parsers:
                        ew = score_ext_widgets_in_window(
                            path,
                            img_rgb,
                            wf,
                            types=sub.get("extRoles"),
                            max_workers=self.vit_workers,
                            regions=regions,
                            ocr_items=ocr_items if ocr_items else None,
                        )
                        vit_infer_ms += ew["ms"]
                        vit_calls_total += ew["vitCalls"]
                        vit_hits_total += ew["vitCacheHits"]
                        res["parsers"]["ext_widgets"] = ew

                    if "data_extract" in parsers:
                        t_ex = time.perf_counter()
                        with self._lock:
                            prev_ext = self._latest_extractions.get(sid)
                        ext_data = gui_extractor.extract_window_data(
                            path,
                            img_rgb,
                            wf,
                            regions=regions,
                            ocr_items=ocr_items if ocr_items else None,
                            base_controls=res["parsers"].get("base_controls"),
                            ext_widgets=res["parsers"].get("ext_widgets"),
                            app=sub["app"],
                            redact_private=redact,
                            prev_extraction=prev_ext,
                        )
                        with self._lock:
                            self._latest_extractions[sid] = ext_data
                            if (not is_init) and ext_data["diff"]["hasChanges"]:
                                self._emit_event("DATA_CHANGED", sid, sub["app"], frame_seq, {
                                    "fingerprint": ext_data["fingerprint"],
                                    "changedFormKeys": ext_data["diff"]["changedFormKeys"],
                                    "addedLineCount": len(ext_data["diff"]["addedLines"]),
                                })
                        res["parsers"]["data_extract"] = ext_data
                        domain_ms += (time.perf_counter() - t_ex) * 1000

                    # Optional WeChat domain plugins
                    if any(p.startswith("wechat_") for p in parsers):
                        t_d = time.perf_counter()
                        if "wechat_state" in parsers:
                            st = op_app_state(app="微信", imagePath=path, redactPrivate=redact)["data"]
                            res["parsers"]["wechat_state"] = {
                                "isTargetFront": st["isTargetFront"],
                                "uiState": st["uiState"],
                                "isMainReady": st["isMainReady"],
                                "writable": st["writable"],
                                "chatMode": st.get("chatMode"),
                                "chatTitle": st.get("chatTitle"),
                            }
                        if "wechat_mentions" in parsers or "wechat_messages" in parsers:
                            pf = parse_single_frame(path, wf, f"svc_{sid}_{frame_seq}", bot_aliases=tuple(sub["botAliases"]))
                            writable = bool(pf["writable"])
                            eff_redact = redact and (not writable)
                            if "wechat_mentions" in parsers:
                                sess = scan_session_list(path, wf)
                                srows = redact_session_rows(sess["rows"]) if redact else sess["rows"]
                                res["parsers"]["wechat_mentions"] = {
                                    "sessionMentionedCount": sess["mentionedRowCount"],
                                    "sessionUnreadCount": sess["unreadRowCount"],
                                    "mentionedSessions": [r for r in srows if r["isMentioned"]],
                                    "inChatMentionSummary": pf["mentionSummary"],
                                    "jumpBannerFound": bool(pf["jumpBanner"]["found"]),
                                }
                                if sess["mentionedRowCount"] > 0 or pf["mentionSummary"]["mentionToMeCount"] > 0:
                                    with self._lock:
                                        self._emit_event("MENTION_DETECTED", sid, sub["app"], frame_seq, {
                                            "sessionMentionedCount": sess["mentionedRowCount"],
                                            "inChatMentionToMeCount": pf["mentionSummary"]["mentionToMeCount"],
                                        })
                            if "wechat_messages" in parsers:
                                raw_msgs = [e for e in pf["entries"] if e.get("kind") == "message"]
                                next_cur = _message_fingerprint(raw_msgs[-1]) if raw_msgs else None
                                with self._lock:
                                    prev_cur = self._latest_cursors.get(sid)
                                    self._latest_cursors[sid] = next_cur
                                has_new = bool(next_cur and next_cur != prev_cur)
                                latest_out = None
                                if raw_msgs:
                                    lm = raw_msgs[-1]
                                    ltxt = str(lm.get("text") or lm.get("filename") or "")
                                    latest_out = {
                                        "fingerprint": next_cur,
                                        "sender": lm.get("sender"),
                                        "speakerId": lm.get("speakerId"),
                                        "msgType": lm.get("msgType"),
                                        "paired": bool(lm.get("avatarBbox")),
                                        "isMentionToMe": bool(lm.get("isMentionToMe", False)),
                                        "text": "[redacted]" if (eff_redact and ltxt) else ltxt,
                                        "textLen": len(ltxt),
                                    }
                                res["parsers"]["wechat_messages"] = {
                                    "chatMode": _detect_chat_mode(pf),
                                    "writable": writable,
                                    "messageCount": len(raw_msgs),
                                    "pairedMessageCount": pf["pairedMessageCount"],
                                    "hasNew": has_new,
                                    "nextCursor": next_cur,
                                    "latestMessage": latest_out,
                                }
                                if (not is_init) and has_new:
                                    with self._lock:
                                        self._emit_event("NEW_MESSAGE", sid, sub["app"], frame_seq, {"chatMode": _detect_chat_mode(pf), "nextCursor": next_cur})
                        if "wechat_search" in parsers:
                            sc = _parse_search_candidates_from_frame(path, wf, redact_private=redact)
                            res["parsers"]["wechat_search"] = {
                                "dropdownOpen": sc["dropdownOpen"],
                                "candidateCount": sc["candidateCount"],
                                "localCandidateCount": sc["localCandidateCount"],
                                "webCandidateCount": sc["webCandidateCount"],
                                "localCandidates": sc["localCandidates"],
                                "webCandidates": sc["webCandidates"],
                            }
                        domain_ms += (time.perf_counter() - t_d) * 1000

                    with self._lock:
                        self._prev_crops[sid] = cur_crops[sid]
                        self._latest_sub_results[sid] = res
                        ev_type = "SUBSCRIPTION_INITIALIZED" if is_init else "WINDOW_CHANGED"
                        self._emit_event(ev_type, sid, sub["app"], frame_seq, {"diffMad": round(mad, 3)})

                total_ms = round((time.perf_counter() - t_total0) * 1000, 1)
                stats = {
                    "ok": True,
                    "frameSeq": frame_seq,
                    "ts": _now_iso(),
                    "subscriptionCount": len(subs),
                    "dirtyCount": len(dirty_subs),
                    "skippedCount": skipped_count,
                    "screenshotMs": screenshot_ms,
                    "layoutMs": layout_ms,
                    "diffGateMs": diff_gate_ms,
                    "ocrMs": ocr_ms,
                    "vitAndInferMs": round(vit_infer_ms, 1),
                    "domainParseMs": round(domain_ms, 1),
                    "totalMs": total_ms,
                    "vitCacheHits": vit_hits_total,
                    "vitCalls": vit_calls_total,
                    "actuationsPerformed": 0,
                }
                with self._lock:
                    self._last_tick_stats = stats
                return stats
            finally:
                if owned and path:
                    Path(path).unlink(missing_ok=True)

    def snapshot(self) -> dict[str, Any]:
        with self._lock:
            return {
                "frameSeq": self._frame_seq,
                "frontApp": self._front_app,
                "cadenceEnabled": self._cadence_enabled,
                "cadenceMs": self.cadence_ms,
                "diffMadThreshold": self.diff_mad_threshold,
                "readOnlyNoActuation": True,
                "windows": list(self._latest_windows),
                "lastTick": dict(self._last_tick_stats),
                "subscriptions": {k: dict(v) for k, v in self._latest_sub_results.items()},
            }

    def events_since(self, since_seq: int = 0) -> dict[str, Any]:
        with self._lock:
            evs = [e for e in self._events if int(e["eventSeq"]) > since_seq]
            return {
                "sinceSeq": since_seq,
                "latestEventSeq": self._event_seq,
                "count": len(evs),
                "events": evs,
            }

    def extract_data(self, requests: list[dict[str, Any]], image_path: str | None = None) -> dict[str, Any]:
        """Stage 2 pure-GUI structured data extraction over 1..N windows (ZERO actuation)."""
        t0 = time.perf_counter()
        owned = False
        path = image_path or ""
        try:
            if not path:
                path = _capture_desktop_readonly()
                owned = True
            img_bgr = cv2.imread(path)
            if img_bgr is None:
                raise RuntimeError(f"failed to load image: {path}")
            img_rgb = cv2.cvtColor(img_bgr, cv2.COLOR_BGR2RGB)
            ocr_items = run_ocr(path)
            need_auto = any(r.get("windowFrame") is None or r.get("windowFrame") == "auto" for r in requests)
            detected_windows = gui_layout.detect_windows(path, img_rgb, ocr_items) if need_auto else []
            with self._lock:
                self._frame_seq += 1
                frame_seq = self._frame_seq

            results: list[dict[str, Any]] = []
            for idx, req in enumerate(requests):
                req_id = str(req.get("reqId", f"ext_{idx}"))
                app = str(req.get("app", "unknown"))
                wf_raw = req.get("windowFrame")
                matched_win = None
                if wf_raw is None or wf_raw == "auto":
                    matched_win = self._match_detected_window(detected_windows, app=app, window_index=req.get("windowIndex"), img_shape=img_rgb.shape[:2])
                    wf = list(matched_win["winFrame"])
                else:
                    wf = [int(v) for v in wf_raw]
                is_modal = bool(matched_win["isModal"]) if matched_win else bool(req.get("isModal", False))
                regions = gui_layout.segment_regions(img_rgb, wf, ocr_items=ocr_items, is_modal=is_modal)
                redact = bool(req.get("redactPrivate", DEFAULTS["defaultRedactPrivate"]))
                bc = score_roles_in_window(path, img_rgb, wf, ["search_box", "text_input", "btn_confirm_agree", "btn_cancel", "btn_deny_reject", "btn_send"], max_workers=self.vit_workers, app=app, regions=regions)
                ew = score_ext_widgets_in_window(path, img_rgb, wf, max_workers=self.vit_workers, regions=regions, ocr_items=ocr_items)
                sl_res = score_sliders_in_window(path, img_rgb, wf, max_workers=self.vit_workers, regions=regions, ocr_items=ocr_items)
                prev_ext = req.get("prevExtraction")
                if prev_ext is None:
                    with self._lock:
                        prev_ext = self._latest_extractions.get(req_id)
                ext = gui_extractor.extract_window_data(
                    path,
                    img_rgb,
                    wf,
                    regions=regions,
                    ocr_items=ocr_items,
                    base_controls=bc,
                    ext_widgets=ew,
                    app=app,
                    redact_private=redact,
                    prev_extraction=prev_ext,
                    sliders=sl_res,
                )
                with self._lock:
                    self._latest_extractions[req_id] = ext
                results.append({"reqId": req_id, "app": app, "ok": True, "data": ext})

            return {
                "ok": True,
                "frameSeq": frame_seq,
                "ts": _now_iso(),
                "actuationsPerformed": 0,
                "totalMs": round((time.perf_counter() - t0) * 1000, 1),
                "results": results,
            }
        finally:
            if owned and path:
                Path(path).unlink(missing_ok=True)

    def plan_actions(self, requests: list[dict[str, Any]], image_path: str | None = None) -> dict[str, Any]:
        """Compile 1..N action intents across different Apps strictly into JSON command lists."""
        t0 = time.perf_counter()
        owned = False
        path = image_path or ""
        try:
            if not path:
                path = _capture_desktop_readonly()
                owned = True
            img_bgr = cv2.imread(path)
            if img_bgr is None:
                raise RuntimeError(f"failed to load image: {path}")
            img_rgb = cv2.cvtColor(img_bgr, cv2.COLOR_BGR2RGB)
            ocr_items = run_ocr(path)
            with self._lock:
                self._frame_seq += 1
                frame_seq = self._frame_seq

            results: list[dict[str, Any]] = []
            need_auto = any(r.get("windowFrame") is None or r.get("windowFrame") == "auto" for r in requests)
            detected_windows = gui_layout.detect_windows(path, img_rgb, ocr_items) if need_auto else []
            for idx, req in enumerate(requests):
                req_id = str(req.get("reqId", f"req_{idx}"))
                app = str(req.get("app", "unknown"))
                wf_raw = req.get("windowFrame")
                matched_win = None
                if wf_raw is None or wf_raw == "auto":
                    matched_win = self._match_detected_window(
                        detected_windows,
                        app=app,
                        window_index=req.get("windowIndex"),
                        img_shape=img_rgb.shape[:2],
                    )
                    wf = list(matched_win["winFrame"])
                else:
                    wf = [int(v) for v in wf_raw]
                regions = gui_layout.segment_regions(
                    img_rgb,
                    wf,
                    ocr_items=ocr_items,
                    is_modal=bool(matched_win["isModal"]) if matched_win else False,
                )
                intent = str(req.get("intent", "")).strip()
                redact = bool(req.get("redactPrivate", True))

                if intent == "click_xy":
                    x, y = int(req["x"]), int(req["y"])
                    wx, wy, ww, wh = wf
                    inside = wx <= x <= wx + ww and wy <= y <= wy + wh
                    if not inside:
                        results.append({"reqId": req_id, "app": app, "intent": intent, "ok": False, "code": "COORD_OUT_OF_WINDOW", "actions": []})
                    else:
                        results.append({
                            "reqId": req_id,
                            "app": app,
                            "intent": intent,
                            "ok": True,
                            "code": "PLANNED",
                            "actions": [{"type": "mouse.click", "button": str(req.get("button", "left")), "clicks": int(req.get("clicks", 1)), "x": x, "y": y, "targetApp": app, "frameSeq": frame_seq}],
                        })

                elif intent == "click_text":
                    ok_t, code_t, hit, cnt = _match_text_in_ocr(ocr_items, wf, str(req.get("text", "")))
                    if not ok_t or hit is None:
                        results.append({"reqId": req_id, "app": app, "intent": intent, "ok": False, "code": code_t, "matchCount": cnt, "actions": []})
                    else:
                        cx, cy = hit["clickTarget"]
                        results.append({
                            "reqId": req_id,
                            "app": app,
                            "intent": intent,
                            "ok": True,
                            "code": "PLANNED",
                            "matchedText": hit["text"],
                            "matchedBbox": hit["bbox"],
                            "actions": [{"type": "mouse.click", "button": str(req.get("button", "left")), "clicks": 1, "x": cx, "y": cy, "targetApp": app, "frameSeq": frame_seq}],
                        })

                elif intent == "click_role":
                    role = str(req.get("role", "")).strip()
                    failed_bboxes = req.get("failedBboxes") or None
                    if role in item2_pipeline.EXT_CLASSES:
                        ew = score_ext_widgets_in_window(
                            path,
                            img_rgb,
                            wf,
                            types=[role],
                            max_workers=self.vit_workers,
                            regions=regions,
                            ocr_items=ocr_items,
                            failed_bboxes=failed_bboxes,
                        )
                        cands_hit = ew["widgets"].get(role, [])
                        match_txt = str(req.get("matchText", "") or "").strip()
                        if match_txt:
                            cands_hit = [h for h in cands_hit if match_txt.lower() in str(h.get("ocrText", "")).lower()]
                        idx_sel = int(req.get("index", 0))
                        if not cands_hit or idx_sel >= len(cands_hit):
                            results.append({"reqId": req_id, "app": app, "intent": intent, "ok": False, "code": "ROLE_BELOW_THRESHOLD", "engine": "item2-ext-v1", "modelUsed": ew["modelUsed"], "windowFrame": wf, "actions": []})
                        else:
                            chosen = cands_hit[idx_sel]
                            cx, cy = chosen["clickTarget"]
                            results.append({
                                "reqId": req_id,
                                "app": app,
                                "intent": intent,
                                "ok": True,
                                "code": "PLANNED",
                                "engine": "item2-ext-v1",
                                "role": role,
                                "score": chosen["score"],
                                "threshold": chosen["threshold"],
                                "region": chosen["region"],
                                "state": chosen["state"],
                                "ocrText": chosen["ocrText"],
                                "windowFrame": wf,
                                "modelUsed": chosen["modelUsed"],
                                "matchedBbox": chosen["bbox"],
                                "actions": [{
                                    "type": "mouse.click",
                                    "button": str(req.get("button", "left")),
                                    "clicks": 1,
                                    "x": cx,
                                    "y": cy,
                                    "targetApp": app,
                                    "frameSeq": frame_seq,
                                    "role": role,
                                    "score": chosen["score"],
                                    "engine": "item2-ext-v1",
                                    "modelUsed": chosen["modelUsed"],
                                    "state": chosen["state"],
                                }],
                            })
                        continue
                    if role not in CLASSES:
                        results.append({"reqId": req_id, "app": app, "intent": intent, "ok": False, "code": "UNKNOWN_ROLE", "actions": []})
                        continue
                    scored = score_roles_in_window(
                        path,
                        img_rgb,
                        wf,
                        [role],
                        max_workers=self.vit_workers,
                        app=app,
                        failed_bboxes=failed_bboxes,
                        regions=regions,
                    )
                    info = scored["roles"].get(role)
                    if not info or not info["aboveThreshold"] or info.get("clickTarget") is None:
                        results.append({
                            "reqId": req_id,
                            "app": app,
                            "intent": intent,
                            "ok": False,
                            "code": "ROLE_BELOW_THRESHOLD",
                            "engine": scored.get("engine"),
                            "modelUsed": scored.get("modelUsed"),
                            "windowFrame": wf,
                            "roleInfo": info,
                            "actions": [],
                        })
                    else:
                        cx, cy = info["clickTarget"]
                        results.append({
                            "reqId": req_id,
                            "app": app,
                            "intent": intent,
                            "ok": True,
                            "code": "PLANNED",
                            "engine": info.get("engine", scored.get("engine")),
                            "role": role,
                            "score": info["score"],
                            "threshold": info["threshold"],
                            "coarseFamily": info.get("coarseFamily"),
                            "coarseScore": info.get("coarseScore"),
                            "fineScore": info.get("fineScore"),
                            "passUsed": info.get("passUsed"),
                            "status": info.get("status"),
                            "region": info.get("region"),
                            "state": info.get("state"),
                            "trace": info.get("trace"),
                            "windowFrame": wf,
                            "modelUsed": info["modelUsed"],
                            "matchedBbox": info["bbox"],
                            "actions": [{
                                "type": "mouse.click",
                                "button": str(req.get("button", "left")),
                                "clicks": 1,
                                "x": cx,
                                "y": cy,
                                "targetApp": app,
                                "frameSeq": frame_seq,
                                "role": role,
                                "score": info["score"],
                                "engine": info.get("engine", scored.get("engine")),
                                "passUsed": info.get("passUsed"),
                                "modelUsed": info["modelUsed"],
                            }],
                        })

                elif intent == "wechat.open_mentioned_session":
                    sess = scan_session_list(path, wf)
                    m_rows = [r for r in sess["rows"] if r["isMentioned"]]
                    if not m_rows:
                        results.append({"reqId": req_id, "app": app, "intent": intent, "ok": False, "code": "NO_MENTIONED_SESSION", "actions": []})
                    else:
                        target = m_rows[0]
                        cx, cy = target["clickTarget"]
                        results.append({
                            "reqId": req_id,
                            "app": app,
                            "intent": intent,
                            "ok": True,
                            "code": "PLANNED",
                            "rowIdx": target["rowIdx"],
                            "actions": [{"type": "mouse.click", "button": "left", "clicks": 1, "x": int(cx), "y": int(cy), "targetApp": app, "frameSeq": frame_seq}],
                        })

                elif intent == "wechat.select_search_candidate":
                    parsed = _parse_search_candidates_from_frame(path, wf, redact_private=False)
                    if not parsed["dropdownOpen"]:
                        results.append({"reqId": req_id, "app": app, "intent": intent, "ok": False, "code": "DROPDOWN_CLOSED", "actions": []})
                        continue
                    ok_s, code_s, chosen, matches = _choose_candidate_from_list(
                        parsed["candidates"],
                        matchTitle=req.get("matchTitle"),
                        index=req.get("index"),
                        section=req.get("section"),
                        excludeWebSearch=bool(req.get("excludeWebSearch", True)),
                    )
                    if not ok_s or chosen is None:
                        results.append({"reqId": req_id, "app": app, "intent": intent, "ok": False, "code": code_s, "matchCount": len(matches), "actions": []})
                    else:
                        cx, cy = chosen["clickTarget"]
                        title_out = chosen["title"] if (chosen["isFileHelper"] or chosen["isWebSearch"] or not redact) else "[redacted]"
                        results.append({
                            "reqId": req_id,
                            "app": app,
                            "intent": intent,
                            "ok": True,
                            "code": "PLANNED",
                            "section": chosen["section"],
                            "title": title_out,
                            "actions": [{"type": "mouse.click", "button": "left", "clicks": 1, "x": int(cx), "y": int(cy), "targetApp": app, "frameSeq": frame_seq}],
                        })

                elif intent == "wechat.reply_message":
                    pf = parse_single_frame(path, wf, f"plan_reply_{req_id}")
                    if not (pf["writable"] and _is_allowlisted(str(pf["chatTitle"]))):
                        results.append({
                            "reqId": req_id,
                            "app": app,
                            "intent": intent,
                            "ok": False,
                            "code": BLOCKED_CODE,
                            "chatMode": _detect_chat_mode(pf),
                            "actions": [],
                        })
                    else:
                        ti = pf["controls"]["text_input"]["bbox"]
                        bs = pf["controls"]["btn_send"]["bbox"]
                        tx, ty = int(ti[0] + ti[2] // 2), int(ti[1] + ti[3] // 2)
                        sx, sy = int(bs[0] + bs[2] // 2), int(bs[1] + bs[3] // 2)
                        reply_text = str(req.get("text", ""))
                        results.append({
                            "reqId": req_id,
                            "app": app,
                            "intent": intent,
                            "ok": True,
                            "code": ALLOWED_CODE,
                            "actions": [
                                {"type": "mouse.click", "button": "left", "clicks": 1, "x": tx, "y": ty, "targetApp": app, "frameSeq": frame_seq, "role": "text_input"},
                                {"type": "key.combo", "keys": ["cmd", "a"], "targetApp": app, "frameSeq": frame_seq},
                                {"type": "key.tap", "key": "backspace", "targetApp": app, "frameSeq": frame_seq},
                                {"type": "text.input", "text": reply_text, "mode": "paste_or_type", "targetApp": app, "frameSeq": frame_seq},
                                {"type": "mouse.click", "button": "left", "clicks": 1, "x": sx, "y": sy, "targetApp": app, "frameSeq": frame_seq, "role": "btn_send"},
                            ],
                        })

                elif intent == "wechat.copy_latest_bubble":
                    pf = parse_single_frame(path, wf, f"plan_copy_{req_id}")
                    msgs = [e for e in pf["entries"] if e.get("kind") == "message"]
                    if not msgs:
                        results.append({"reqId": req_id, "app": app, "intent": intent, "ok": False, "code": "NO_MESSAGES", "actions": []})
                    else:
                        bx, by, bw, bh = msgs[-1]["bbox"]
                        cx = int(bx + min(26, max(12, bw // 4)))
                        cy = int(by + min(16, max(10, bh // 2)))
                        results.append({
                            "reqId": req_id,
                            "app": app,
                            "intent": intent,
                            "ok": True,
                            "code": "PLANNED",
                            "bubbleBbox": msgs[-1]["bbox"],
                            "actions": [{"type": "mouse.click", "button": "right", "clicks": 1, "x": cx, "y": cy, "targetApp": app, "frameSeq": frame_seq}],
                        })

                elif intent == "slider.set_value":
                    sl_res = score_sliders_in_window(path, img_rgb, wf, max_workers=self.vit_workers, regions=regions, ocr_items=ocr_items)
                    cands_sl = sl_res["sliders"]
                    match_lbl = str(req.get("label", "") or req.get("matchText", "") or "").strip()
                    idx_sel = req.get("index")
                    chosen_sl = None
                    if match_lbl:
                        chosen_sl = next((s for s in cands_sl if match_lbl.lower() in s["label"].lower()), None)
                    elif idx_sel is not None and 0 <= int(idx_sel) < len(cands_sl):
                        chosen_sl = cands_sl[int(idx_sel)]
                    elif cands_sl:
                        chosen_sl = cands_sl[0]
                    if chosen_sl is None:
                        results.append({"reqId": req_id, "app": app, "intent": intent, "ok": False, "code": SLIDER_POLICY.get("notFoundCode", "SLIDER_NOT_FOUND"), "actions": []})
                    elif chosen_sl["disabled"]:
                        results.append({
                            "reqId": req_id,
                            "app": app,
                            "intent": intent,
                            "ok": False,
                            "code": SLIDER_POLICY.get("disabledBlockedCode", "BLOCKED_DISABLED_SLIDER"),
                            "slider": chosen_sl,
                            "actions": [],
                        })
                    else:
                        drag_cfg = SLIDER_POLICY.get("dragDefaults", {})
                        steps = int(req.get("steps", drag_cfg.get("steps", 12)))
                        drag_btn = str(drag_cfg.get("button", "left"))
                        actions_out: list[dict[str, Any]] = []
                        if chosen_sl["isDualThumb"] and isinstance(req.get("targetRange"), list) and len(req["targetRange"]) == 2 and len(chosen_sl["thumbs"]) >= 2:
                            t_lo, t_hi = float(req["targetRange"][0]), float(req["targetRange"][1])
                            if t_lo > t_hi:
                                t_lo, t_hi = t_hi, t_lo
                            cur_lo = chosen_sl["thumbs"][0]
                            cur_hi = chosen_sl["thumbs"][1]
                            ex_lo, ey_lo = _ratio_to_coord(chosen_sl, t_lo)
                            ex_hi, ey_hi = _ratio_to_coord(chosen_sl, t_hi)
                            # Move thumbs in non-crossing order
                            pair_lo = {"type": "mouse.drag", "button": drag_btn, "startX": int(cur_lo["x"]), "startY": int(cur_lo["y"]), "endX": ex_lo, "endY": ey_lo, "steps": steps, "targetApp": app, "frameSeq": frame_seq, "thumb": "low", "targetRatio": round(t_lo, 3)}
                            pair_hi = {"type": "mouse.drag", "button": drag_btn, "startX": int(cur_hi["x"]), "startY": int(cur_hi["y"]), "endX": ex_hi, "endY": ey_hi, "steps": steps, "targetApp": app, "frameSeq": frame_seq, "thumb": "high", "targetRatio": round(t_hi, 3)}
                            actions_out = [pair_hi, pair_lo] if t_lo >= float(cur_hi["ratio"]) else [pair_lo, pair_hi]
                        else:
                            if req.get("targetEndpoint") is not None:
                                ep = str(req["targetEndpoint"]).lower()
                                target_r = 0.0 if ep in ("start", "min", "left", "bottom", "0", "0.0") else 1.0
                            elif req.get("targetTickIndex") is not None and req.get("tickCount") is not None:
                                tc = max(2, int(req["tickCount"]))
                                ti_idx = max(0, min(tc - 1, int(req["targetTickIndex"])))
                                target_r = ti_idx / float(tc - 1)
                            else:
                                target_r = float(req.get("targetRatio", 0.5))
                            target_r = max(0.0, min(1.0, target_r))
                            if chosen_sl["thumbs"]:
                                sx, sy = int(chosen_sl["thumbs"][0]["x"]), int(chosen_sl["thumbs"][0]["y"])
                            else:
                                sx, sy = _ratio_to_coord(chosen_sl, float(chosen_sl["ratio"]) if not isinstance(chosen_sl["ratio"], list) else 0.5)
                            ex, ey = _ratio_to_coord(chosen_sl, target_r)
                            actions_out.append({
                                "type": "mouse.drag",
                                "button": drag_btn,
                                "startX": sx,
                                "startY": sy,
                                "endX": ex,
                                "endY": ey,
                                "steps": steps,
                                "targetApp": app,
                                "frameSeq": frame_seq,
                                "targetRatio": round(target_r, 3),
                                "modelUsed": chosen_sl["modelUsed"],
                            })
                        results.append({
                            "reqId": req_id,
                            "app": app,
                            "intent": intent,
                            "ok": True,
                            "code": "PLANNED",
                            "slider": chosen_sl,
                            "actions": actions_out,
                        })

                elif intent == "relay.click_copy":
                    cp_res = score_copy_icons_in_window(path, img_rgb, wf, max_workers=self.vit_workers, ocr_items=ocr_items)
                    idle_hits = cp_res["icons"].get("copy_idle", [])
                    which = str(req.get("which", "latest")).lower()
                    if not idle_hits:
                        results.append({
                            "reqId": req_id,
                            "app": app,
                            "intent": intent,
                            "ok": False,
                            "code": RELAY_POLICY.get("sendVerifyPolicy", {}).get("copyNotFoundCode", "COPY_ICON_NOT_FOUND"),
                            "actions": [],
                        })
                    else:
                        chosen = idle_hits[-1] if which == "latest" else (idle_hits[0] if which == "first" else idle_hits[min(len(idle_hits) - 1, max(0, int(req.get("index", 0))))])
                        cx, cy = chosen["clickTarget"]
                        results.append({
                            "reqId": req_id,
                            "app": app,
                            "intent": intent,
                            "ok": True,
                            "code": "PLANNED",
                            "icon": chosen,
                            "allIdleCount": len(idle_hits),
                            "actions": [{
                                "type": "mouse.click",
                                "button": "left",
                                "clicks": 1,
                                "x": int(cx),
                                "y": int(cy),
                                "targetApp": app,
                                "frameSeq": frame_seq,
                                "role": "copy_idle",
                                "modelUsed": chosen["modelUsed"],
                            }],
                        })

                elif intent == "relay.verify_copy_success":
                    ib = req.get("iconBbox")
                    if not ib or len(ib) != 4:
                        results.append({"reqId": req_id, "app": app, "intent": intent, "ok": False, "code": "MISSING_ICON_BBOX", "actions": []})
                    else:
                        vr = verify_copy_bbox_state(path, img_rgb, wf, [int(v) for v in ib], max_workers=self.vit_workers, ocr_items=ocr_items)
                        results.append({
                            "reqId": req_id,
                            "app": app,
                            "intent": intent,
                            "ok": bool(vr["ok"]),
                            "code": "COPY_CONFIRMED" if vr["copySucceeded"] else "COPY_NOT_CONFIRMED",
                            **vr,
                            "actions": [],
                        })

                elif intent == "relay.compose_and_send":
                    # Safety guard: enforce WeChat read-only chat blocking identically to wechat.reply_message
                    if app in ("微信", "WeChat"):
                        pf = parse_single_frame(path, wf, f"plan_relay_{req_id}")
                        if not (pf["writable"] and _is_allowlisted(str(pf["chatTitle"]))):
                            results.append({
                                "reqId": req_id,
                                "app": app,
                                "intent": intent,
                                "ok": False,
                                "code": BLOCKED_CODE,
                                "chatMode": _detect_chat_mode(pf),
                                "actions": [],
                            })
                            continue
                    copied_text = str(req.get("copiedText", "") or "").strip()
                    if not copied_text:
                        results.append({
                            "reqId": req_id,
                            "app": app,
                            "intent": intent,
                            "ok": False,
                            "code": RELAY_POLICY.get("sendVerifyPolicy", {}).get("emptyTextCode", "EMPTY_COPIED_TEXT"),
                            "actions": [],
                        })
                        continue
                    formatted = format_relay_message(
                        prefix=str(req.get("prefix", "")),
                        copied_text=copied_text,
                        separator=req.get("separator"),
                        quote_mode=str(req.get("quoteMode", "inline")),
                        space_after_sep=req.get("spaceAfterSep"),
                    )
                    scored = score_roles_in_window(path, img_rgb, wf, ["text_input", "btn_send"], max_workers=self.vit_workers, app=app, regions=regions)
                    ti_info = scored["roles"].get("text_input")
                    bs_info = scored["roles"].get("btn_send")
                    max_in_h = wf[3] * float(RELAY_POLICY.get("composerRouting", {}).get("maxInputHeightRatio", 0.45))
                    if (not ti_info or not ti_info["aboveThreshold"] or ti_info["bbox"][3] > max_in_h):
                        fb = _score_chat_composer_fallback(path, img_rgb, wf, max_workers=self.vit_workers)
                        if fb.get("text_input") is not None:
                            ti_info = fb["text_input"]
                        if (not bs_info or not bs_info["aboveThreshold"]) and fb.get("btn_send") is not None:
                            bs_info = fb["btn_send"]
                    if not ti_info or not ti_info["aboveThreshold"] or ti_info.get("clickTarget") is None:
                        results.append({
                            "reqId": req_id,
                            "app": app,
                            "intent": intent,
                            "ok": False,
                            "code": RELAY_POLICY.get("sendVerifyPolicy", {}).get("targetInputNotFoundCode", "TARGET_INPUT_NOT_FOUND"),
                            "actions": [],
                        })
                        continue
                    bx, by, bw, bh = ti_info["bbox"]
                    # Avoid hitting btn_send if a composer container box spans both input and send button
                    tx, ty = ti_info["clickTarget"]
                    if bs_info and bs_info["aboveThreshold"] and bs_info.get("bbox"):
                        sb = bs_info["bbox"]
                        if sb[0] < (bx + bw) and (sb[0] + sb[2]) > bx and abs((sb[1] + sb[3] / 2) - (by + bh / 2)) <= bh:
                            tx = int(bx + min(bw // 3, 220))
                            ty = int(by + bh // 2)
                    actions_out = [
                        {"type": "mouse.click", "button": "left", "clicks": 1, "x": int(tx), "y": int(ty), "targetApp": app, "frameSeq": frame_seq, "role": "text_input"},
                        {"type": "key.combo", "keys": ["cmd", "a"], "targetApp": app, "frameSeq": frame_seq},
                        {"type": "key.tap", "key": "backspace", "targetApp": app, "frameSeq": frame_seq},
                        {"type": "text.input", "text": formatted, "mode": "clipboard_paste", "targetApp": app, "frameSeq": frame_seq},
                    ]
                    if bs_info and bs_info["aboveThreshold"] and bs_info.get("clickTarget") is not None:
                        sx, sy = bs_info["clickTarget"]
                        actions_out.append({"type": "mouse.click", "button": "left", "clicks": 1, "x": int(sx), "y": int(sy), "targetApp": app, "frameSeq": frame_seq, "role": "btn_send"})
                    else:
                        actions_out.append({"type": "key.tap", "key": "return", "targetApp": app, "frameSeq": frame_seq})
                    results.append({
                        "reqId": req_id,
                        "app": app,
                        "intent": intent,
                        "ok": True,
                        "code": "PLANNED",
                        "formattedText": formatted,
                        "textInputBbox": ti_info["bbox"],
                        "sendBtnBbox": bs_info["bbox"] if (bs_info and bs_info["aboveThreshold"]) else None,
                        "actions": actions_out,
                    })
                else:
                    results.append({"reqId": req_id, "app": app, "intent": intent, "ok": False, "code": "UNKNOWN_INTENT", "actions": []})

            return {
                "ok": all(r["ok"] for r in results),
                "frameSeq": frame_seq,
                "ts": _now_iso(),
                "actuationsPerformed": 0,
                "totalMs": round((time.perf_counter() - t0) * 1000, 1),
                "results": results,
            }
        finally:
            if owned and path:
                Path(path).unlink(missing_ok=True)


def make_http_server(engine: PerceptionEngine, host: str = "127.0.0.1", port: int = 8799) -> ThreadingHTTPServer:
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
            return

        def _send_json(self, status: int, obj: dict[str, Any]) -> None:
            raw = json.dumps(obj, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def _read_json(self) -> dict[str, Any]:
            n = int(self.headers.get("Content-Length", "0"))
            return json.loads(self.rfile.read(n).decode("utf-8")) if n > 0 else {}

        def do_GET(self) -> None:  # noqa: N802
            u = urlparse(self.path)
            if u.path == "/v1/health":
                snap = engine.snapshot()
                self._send_json(200, {"status": "ok", "readOnlyNoActuation": True, "frameSeq": snap["frameSeq"], "cadenceEnabled": snap["cadenceEnabled"], "cadenceMs": snap["cadenceMs"]})
            elif u.path == "/v1/subscriptions":
                self._send_json(200, {"subscriptions": engine.list_subscriptions()})
            elif u.path == "/v1/snapshot":
                self._send_json(200, engine.snapshot())
            elif u.path == "/v1/events":
                qs = parse_qs(u.query)
                since = int(qs.get("since_seq", ["0"])[0])
                self._send_json(200, engine.events_since(since))
            else:
                self._send_json(404, {"error": "not_found"})

        def do_POST(self) -> None:  # noqa: N802
            u = urlparse(self.path)
            try:
                body = self._read_json()
                if u.path == "/v1/subscriptions":
                    sub = engine.add_subscription(body)
                    self._send_json(201, {"ok": True, "subscription": sub})
                elif u.path == "/v1/cadence":
                    if body.get("enabled"):
                        engine.start_cadence(body.get("cadenceMs"))
                    else:
                        engine.stop_cadence()
                    self._send_json(200, {"ok": True, "cadenceEnabled": bool(body.get("enabled")), "cadenceMs": engine.cadence_ms})
                elif u.path == "/v1/tick":
                    stats = engine.tick(force=bool(body.get("force", False)), image_path=body.get("imagePath"))
                    self._send_json(200, stats)
                elif u.path == "/v1/plan":
                    reqs = body.get("requests", [])
                    out = engine.plan_actions(reqs, image_path=body.get("imagePath"))
                    self._send_json(200, out)
                elif u.path == "/v1/extract":
                    reqs = body.get("requests", [])
                    out = engine.extract_data(reqs, image_path=body.get("imagePath"))
                    self._send_json(200, out)
                else:
                    self._send_json(404, {"error": "not_found"})
            except Exception as exc:
                self._send_json(500, {"ok": False, "error": str(exc)})

        def do_DELETE(self) -> None:  # noqa: N802
            u = urlparse(self.path)
            if u.path.startswith("/v1/subscriptions/"):
                sub_id = u.path.split("/v1/subscriptions/", 1)[1]
                removed = engine.delete_subscription(sub_id)
                self._send_json(200 if removed else 404, {"ok": removed, "subId": sub_id})
            else:
                self._send_json(404, {"error": "not_found"})

    return ThreadingHTTPServer((host, port), Handler)


def _http_json(url: str, method: str = "GET", payload: dict[str, Any] | None = None) -> dict[str, Any]:
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    headers = {"Content-Type": "application/json"} if payload is not None else {}
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    with _NO_PROXY_OPENER.open(req, timeout=60) as resp:
        return json.loads(resp.read().decode("utf-8"))


def _render_multiapp_viz(image_path: str, subs: list[dict[str, Any]], plan_resp: dict[str, Any], out_path: Path) -> None:
    img = cv2.imread(image_path)
    H, W = img.shape[:2]

    def blur_rect(x1: int, y1: int, x2: int, y2: int, k: int = 45) -> None:
        rx1, ry1, rx2, ry2 = max(0, x1), max(0, y1), min(W, x2), min(H, y2)
        if rx2 - rx1 >= 2 and ry2 - ry1 >= 2:
            img[ry1:ry2, rx1:rx2] = cv2.GaussianBlur(img[ry1:ry2, rx1:rx2], (k, k), 16)

    # Privacy blur for non-文件助手 WeChat session list rows (keep 文件助手 row 0 at y=136..204 clear)
    blur_rect(260, 205, 496, 675, 45)

    roi_colors = [(0, 155, 0), (200, 100, 20), (140, 60, 180)]
    for i, s in enumerate(subs):
        x, y, w, h = s["windowFrame"]
        col = roi_colors[i % len(roi_colors)]
        cv2.rectangle(img, (x, y), (x + w, y + h), col, 2)
        cv2.putText(img, f"{s['subId']}", (x + 6, max(18, y + 18)), cv2.FONT_HERSHEY_SIMPLEX, 0.50, col, 2, cv2.LINE_AA)

    for i, r in enumerate(plan_resp.get("results", [])):
        if not r.get("ok"):
            continue
        for act in r.get("actions", []):
            if act.get("type") == "mouse.click":
                cx, cy = int(act["x"]), int(act["y"])
                col = (0, 0, 230) if i == 0 else (0, 120, 255)
                cv2.circle(img, (cx, cy), 14, col, 3)
                cv2.line(img, (cx - 22, cy), (cx + 22, cy), col, 2)
                cv2.line(img, (cx, cy - 22), (cx, cy + 22), col, 2)
                lbl = f"CLICK#{i+1} ({cx},{cy})"
                (tw, th), _ = cv2.getTextSize(lbl, cv2.FONT_HERSHEY_SIMPLEX, 0.48, 2)
                lx = max(10, min(W - tw - 12, cx - tw // 2))
                ly = max(22, cy - 20)
                cv2.rectangle(img, (lx - 3, ly - th - 4), (lx + tw + 4, ly + 4), col, -1)
                cv2.putText(img, lbl, (lx, ly), cv2.FONT_HERSHEY_SIMPLEX, 0.48, (255, 255, 255), 1, cv2.LINE_AA)
    cv2.imwrite(str(out_path), img)


def run_self_test() -> dict[str, Any]:
    frame_a = str(FDIR / "wechat_multi_msg_01.png")
    frame_b = str(FDIR / "wechat_in_04_filled_multiline.png")
    cycle_frames = [frame_a, frame_b, frame_a]
    cycle_idx = {"i": 0}

    def _replay_provider() -> tuple[str, bool]:
        p = cycle_frames[cycle_idx["i"] % len(cycle_frames)]
        cycle_idx["i"] += 1
        return p, False

    engine = PerceptionEngine(cadence_ms=500, diff_mad_threshold=1.5, frame_provider=_replay_provider)
    server = make_http_server(engine, host="127.0.0.1", port=0)
    port = int(server.server_address[1])
    base = f"http://127.0.0.1:{port}"
    srv_thread = threading.Thread(target=server.serve_forever, daemon=True)
    srv_thread.start()

    try:
        report: dict[str, Any] = {
            "ts": _now_iso(),
            "servicePort": port,
            "readOnlyNoActuation": True,
            "frameSourceMode": "captured_real_vm_frames_vm_stopped",
        }

        # S1: Unified cadence multi-App perception + selective per-App diff gate
        subs_spec = [
            {"subId": "terminal", "app": "终端", "windowFrame": [52, 92, 160, 490], "parsers": ["pixel_change", "ocr_region"], "redactPrivate": False},
            {"subId": "widget", "app": "日历小组件", "windowFrame": [12, 80, 140, 210], "parsers": ["pixel_change", "ocr_region"], "redactPrivate": False},
            {
                "subId": "wechat",
                "app": "微信",
                "windowFrame": [200, 80, 880, 640],
                "parsers": ["pixel_change", "base_controls", "wechat_messages", "wechat_mentions"],
                "roles": ["search_box", "text_input", "btn_send", "btn_close"],
                "redactPrivate": True,
            },
        ]
        for s in subs_spec:
            _http_json(f"{base}/v1/subscriptions", "POST", s)

        t1 = _http_json(f"{base}/v1/tick", "POST", {"imagePath": frame_a, "force": False})
        snap1 = _http_json(f"{base}/v1/snapshot")
        t2 = _http_json(f"{base}/v1/tick", "POST", {"imagePath": frame_a, "force": False})
        t3 = _http_json(f"{base}/v1/tick", "POST", {"imagePath": frame_b, "force": False})
        report["S1_multiAppUnifiedCadence"] = {
            "passed": (
                t1["dirtyCount"] == 3
                and len(snap1["subscriptions"]) == 3
                and t2["dirtyCount"] == 0
                and t2["skippedCount"] == 3
                and t2["totalMs"] < 500.0
                and t3["dirtyCount"] == 1
                and t3["skippedCount"] == 2
            ),
            "tick1Initial3Apps": t1,
            "tick2StaticAllSkipped": t2,
            "tick3SelectiveWechatOnly": t3,
        }

        # S2: Simultaneous 2-App mouse click coordinate JSON output (ZERO actuation)
        term_lines = snap1["subscriptions"]["terminal"]["parsers"]["ocr_region"]["lines"]
        term_target_text = "Last login" if any("Last login" in ln for ln in term_lines) else (term_lines[0].split()[0] if term_lines else "test")
        s2_plan = _http_json(f"{base}/v1/plan", "POST", {
            "imagePath": frame_a,
            "requests": [
                {"reqId": "r_terminal", "app": "终端", "windowFrame": [52, 92, 160, 490], "intent": "click_text", "text": term_target_text},
                {"reqId": "r_wechat_search", "app": "微信", "windowFrame": [200, 80, 880, 640], "intent": "click_role", "role": "search_box"},
                {"reqId": "r_wechat_input", "app": "微信", "windowFrame": [200, 80, 880, 640], "intent": "click_role", "role": "text_input"},
            ],
        })
        _render_multiapp_viz(frame_a, subs_spec, s2_plan, VIZ_PATH)
        coords = []
        for r in s2_plan["results"]:
            if r["ok"] and r["actions"]:
                coords.append((r["actions"][0]["x"], r["actions"][0]["y"]))
        distinct_xy = len(coords) == 3 and len(set(coords)) == 3
        report["S2_simultaneousTwoAppClickJson"] = {
            "passed": bool(s2_plan["ok"] and s2_plan["actuationsPerformed"] == 0 and distinct_xy),
            "terminalTargetText": term_target_text,
            "planResponse": s2_plan,
            "vizPath": str(VIZ_PATH),
        }

        # S3: Replay action-plan compilation tests (zero actuation)
        p_reply_ok = _http_json(f"{base}/v1/plan", "POST", {
            "imagePath": frame_a,
            "requests": [{"reqId": "rep_ok", "app": "微信", "windowFrame": [200, 80, 880, 640], "intent": "wechat.reply_message", "text": "NN_PLAN_ONLY"}],
        })["results"][0]
        p_reply_blk = _http_json(f"{base}/v1/plan", "POST", {
            "imagePath": str(FDIR / "wechat_real_group3_01.png"),
            "requests": [{"reqId": "rep_blk", "app": "微信", "windowFrame": [200, 80, 880, 640], "intent": "wechat.reply_message", "text": "MUST_BLOCK"}],
        })["results"][0]
        p_copy = _http_json(f"{base}/v1/plan", "POST", {
            "imagePath": frame_a,
            "requests": [{"reqId": "copy1", "app": "微信", "windowFrame": [200, 80, 880, 640], "intent": "wechat.copy_latest_bubble"}],
        })["results"][0]
        p_mention = _http_json(f"{base}/v1/plan", "POST", {
            "imagePath": str(EXTRA_WECHAT_DIR / "wechat-mention-synth-input.png"),
            "requests": [{"reqId": "ment1", "app": "微信", "windowFrame": [200, 80, 880, 640], "intent": "wechat.open_mentioned_session"}],
        })["results"][0]
        p_search = _http_json(f"{base}/v1/plan", "POST", {
            "imagePath": str(EXTRA_WECHAT_DIR / "wechat-rpa-01-search.png"),
            "requests": [{"reqId": "srch1", "app": "微信", "windowFrame": [200, 80, 880, 640], "intent": "wechat.select_search_candidate", "matchTitle": "文件传输助手", "excludeWebSearch": True}],
        })["results"][0]

        report["S3_replayActionPlans"] = {
            "passed": bool(
                p_reply_ok["ok"] and len(p_reply_ok["actions"]) == 5
                and (not p_reply_blk["ok"]) and p_reply_blk["code"] == BLOCKED_CODE and len(p_reply_blk["actions"]) == 0
                and p_copy["ok"] and p_copy["actions"][0]["button"] == "right"
                and p_mention["ok"] and p_mention["actions"][0]["button"] == "left"
                and p_search["ok"] and p_search["section"] == "功能" and p_search["title"] == "文件传输助手"
            ),
            "replyAllowlistedStepCount": len(p_reply_ok["actions"]),
            "replyReadOnlyCode": p_reply_blk["code"],
            "copyRightClick": p_copy["actions"][0] if p_copy["ok"] else None,
            "openMentionClick": p_mention["actions"][0] if p_mention["ok"] else None,
            "selectSearchClick": p_search["actions"][0] if p_search["ok"] else None,
            "selectSearchSection": p_search.get("section"),
        }

        # S4: Background auto-cadence thread + unified event stream
        seq_before = _http_json(f"{base}/v1/health")["frameSeq"]
        _http_json(f"{base}/v1/cadence", "POST", {"enabled": True, "cadenceMs": 500})
        deadline = time.monotonic() + 12.0
        seq_after = seq_before
        while time.monotonic() < deadline:
            time.sleep(0.4)
            seq_after = _http_json(f"{base}/v1/health")["frameSeq"]
            if (seq_after - seq_before) >= 2:
                break
        _http_json(f"{base}/v1/cadence", "POST", {"enabled": False})
        evs = _http_json(f"{base}/v1/events?since_seq=0")
        ev_types = sorted({e["type"] for e in evs["events"]})
        report["S4_backgroundCadenceAndEvents"] = {
            "passed": (seq_after - seq_before) >= 2 and "SUBSCRIPTION_INITIALIZED" in ev_types and "WINDOW_CHANGED" in ev_types,
            "seqBefore": seq_before,
            "seqAfter": seq_after,
            "autoTicks": seq_after - seq_before,
            "eventCount": evs["count"],
            "sampleEventTypes": ev_types,
        }

        report["overallPassed"] = all(
            report[k]["passed"]
            for k in (
                "S1_multiAppUnifiedCadence",
                "S2_simultaneousTwoAppClickJson",
                "S3_replayActionPlans",
                "S4_backgroundCadenceAndEvents",
            )
        )
        VERIFY_PATH.parent.mkdir(parents=True, exist_ok=True)
        VERIFY_PATH.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
        return report
    finally:
        engine.stop_cadence()
        server.shutdown()
        server.server_close()


def _verify_port_closed(port: int) -> bool:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.settimeout(0.3)
        return s.connect_ex(("127.0.0.1", port)) != 0


def main() -> int:
    parser = argparse.ArgumentParser(description="Unified pure-JSON GUI perception & action-command service")
    parser.add_argument("--serve", action="store_true")
    parser.add_argument("--port", type=int, default=8799)
    parser.add_argument("--cadence-ms", type=int, default=int(DEFAULTS["cadenceMs"]))
    parser.add_argument("--run-self-test", action="store_true")
    args = parser.parse_args()

    if args.run_self_test:
        out = run_self_test()
        out["portClosedCleanly"] = _verify_port_closed(int(out["servicePort"]))
        out.setdefault("actuationsPerformed", 0)
        VERIFY_PATH.parent.mkdir(parents=True, exist_ok=True)
        VERIFY_PATH.write_text(json.dumps(out, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        print(json.dumps(out, ensure_ascii=False, indent=2))
        return 0 if out["overallPassed"] and out["portClosedCleanly"] and out["actuationsPerformed"] == 0 else 1

    if args.serve:
        engine = PerceptionEngine(cadence_ms=args.cadence_ms)
        server = make_http_server(engine, host=DEFAULTS["host"], port=args.port)
        print(json.dumps({"status": "serving", "host": DEFAULTS["host"], "port": args.port, "readOnlyNoActuation": True}), flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass
        finally:
            engine.stop_cadence()
            server.server_close()
        return 0

    parser.print_help()
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
