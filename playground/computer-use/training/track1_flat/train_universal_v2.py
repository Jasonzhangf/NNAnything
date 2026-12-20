#!/usr/bin/env python3
"""Zero-leakage two-branch 64-dim NNBIN001 v2 trainer, calibrator & blind evaluator.

- Keeps legacy `vit-pca-20d.json`, `mac-base-stage1.nnbin`, `mac-base-stage2-wechat.nnbin` untouched.
- Produces:
    - `vit-pca-20d-v2.json` (fit strictly on universal_train)
    - `mac-base-universal-v2.nnbin` (2-round training with search_box mirror aug + absent-role HNM)
    - `mac-base-wechat-v2.nnbin` (decoupled MAP-anchored WeChat specialization)
    - `mac-base-v2-thresholds.json` (per-class thresholds calibrated strictly on universal_val)
    - `universal-v2-eval-report.json` (before vs after comparison on Rust dist/bin/nn-infer)
    - `universal-v2-blind-viz.png` (annotated 6-app unseen_blind_v2 grid)
"""

from __future__ import annotations

import json
import sys
from pathlib import Path
from typing import Any

import cv2
import numpy as np

_CU_LIB = str(Path(__file__).resolve().parents[1] / "common")
if _CU_LIB not in sys.path:
    sys.path.insert(0, _CU_LIB)
import paths
paths.ensure_sys_path()


import gui_pipeline
from gui_pipeline import CLASSES, encode_64d, matches_gt, project_pca, propose_candidates
from nn_gui_service import batch_get_vit_embeddings
from train_and_eval import (
    MANIFEST_PATH,
    STAGE1_BIN,
    STAGE2_BIN,
    clone_params,
    forward_batch,
    init_params,
    rust_info,
    rust_score_batch,
    serialize_nnbin,
)

UNSEEN_DIR = paths.TRACK1_UNSEEN_DIR
PCA_V1_PATH = paths.resolve_weight("track1_flat/vit-pca-20d.json")
PCA_V2_PATH = paths.resolve_weight("track1_flat/vit-pca-20d-v2.json")
UNIV_V2_BIN = paths.resolve_weight("track1_flat/mac-base-universal-v2.nnbin")
WECHAT_V2_BIN = paths.resolve_weight("track1_flat/mac-base-wechat-v2.nnbin")
THR_PATH = paths.resolve_weight("track1_flat/mac-base-v2-thresholds.json")
REPORT_PATH = paths.resolve_result("track1_flat/universal-v2-eval-report.json")
BLIND_VIZ_PATH = paths.resolve_result("track1_flat/universal-v2-blind-viz.png")

NEW_APP_SPECS: list[dict[str, Any]] = [
    # Added to universal_train (6 apps)
    {
        "id": "dictionary",
        "split": "universal_train",
        "path": str(UNSEEN_DIR / "dictionary.png"),
        "winFrame": [298, 49, 684, 622],
        "targets": [
            {"cls": "btn_close", "bbox": [314, 69, 14, 14]},
            {"cls": "search_box", "bbox": [730, 56, 244, 38]},
        ],
    },
    {
        "id": "fontbook",
        "split": "universal_train",
        "path": str(UNSEEN_DIR / "fontbook.png"),
        "winFrame": [140, 56, 1000, 660],
        "targets": [
            {"cls": "btn_close", "bbox": [159, 78, 14, 14]},
            {"cls": "search_box", "bbox": [884, 67, 242, 36]},
            {"cls": "list_item", "bbox": [158, 130, 130, 32]},
            {"cls": "list_item", "bbox": [158, 163, 130, 32]},
            {"cls": "list_item", "bbox": [158, 226, 130, 32]},
            {"cls": "list_item", "bbox": [158, 258, 130, 32]},
        ],
    },
    {
        "id": "activity_monitor",
        "split": "universal_train",
        "path": str(UNSEEN_DIR / "activity_monitor.png"),
        "winFrame": [160, 94, 960, 641],
        "targets": [
            {"cls": "btn_close", "bbox": [179, 114, 14, 14]},
            {"cls": "search_box", "bbox": [832, 101, 270, 36]},
        ],
    },
    {
        "id": "calculator",
        "split": "universal_train",
        "path": str(UNSEEN_DIR / "calculator.png"),
        "winFrame": [191, 367, 229, 370],
        "targets": [
            {"cls": "btn_close", "bbox": [209, 387, 14, 14]},
        ],
    },
    {
        "id": "console",
        "split": "universal_train",
        "path": str(UNSEEN_DIR / "console.png"),
        "winFrame": [140, 162, 1000, 504],
        "targets": [
            {"cls": "btn_close", "bbox": [159, 184, 14, 14]},
            {"cls": "search_box", "bbox": [930, 173, 198, 36]},
            {"cls": "list_item", "bbox": [156, 237, 164, 30]},
            {"cls": "list_item", "bbox": [156, 302, 164, 30]},
            {"cls": "list_item", "bbox": [156, 366, 164, 30]},
            {"cls": "list_item", "bbox": [156, 398, 164, 30]},
            {"cls": "list_item", "bbox": [156, 430, 164, 30]},
            {"cls": "list_item", "bbox": [156, 462, 164, 30]},
        ],
    },
    {
        "id": "disk_utility",
        "split": "universal_train",
        "path": str(UNSEEN_DIR / "disk_utility.png"),
        "winFrame": [86, 169, 1108, 514],
        "targets": [
            {"cls": "btn_close", "bbox": [105, 189, 14, 14]},
            {"cls": "list_item", "bbox": [104, 256, 236, 28]},
            {"cls": "list_item", "bbox": [104, 288, 236, 28]},
            {"cls": "list_item", "bbox": [104, 320, 236, 30]},
            {"cls": "list_item", "bbox": [104, 352, 236, 30]},
        ],
    },
    # STRICT ZERO-LEAKAGE BLIND HOLDOUT (6 apps — never in train, PCA, or threshold calibration)
    {
        "id": "contacts",
        "split": "unseen_blind_v2",
        "path": str(UNSEEN_DIR / "contacts.png"),
        "winFrame": [146, 297, 932, 439],
        "targets": [
            {"cls": "btn_close", "bbox": [163, 318, 14, 14]},
            {"cls": "search_box", "bbox": [888, 307, 174, 34]},
            {"cls": "list_item", "bbox": [154, 362, 440, 52]},
        ],
    },
    {
        "id": "maps_modal",
        "split": "unseen_blind_v2",
        "path": str(UNSEEN_DIR / "maps.png"),
        "winFrame": [401, 86, 478, 597],
        "targets": [
            {"cls": "btn_cancel", "bbox": [720, 636, 48, 29]},
            {"cls": "btn_confirm_agree", "bbox": [781, 636, 80, 29]},
        ],
    },
    {
        "id": "shortcuts",
        "split": "unseen_blind_v2",
        "path": str(UNSEEN_DIR / "shortcuts.png"),
        "winFrame": [140, 49, 1000, 628],
        "targets": [
            {"cls": "btn_close", "bbox": [159, 69, 14, 14]},
            {"cls": "search_box", "bbox": [930, 56, 196, 36]},
            {"cls": "list_item", "bbox": [158, 104, 196, 30]},
            {"cls": "list_item", "bbox": [158, 134, 196, 30]},
            {"cls": "list_item", "bbox": [158, 198, 196, 32]},
            {"cls": "list_item", "bbox": [158, 232, 196, 30]},
            {"cls": "list_item", "bbox": [158, 264, 196, 30]},
        ],
    },
    {
        "id": "clock",
        "split": "unseen_blind_v2",
        "path": str(UNSEEN_DIR / "clock.png"),
        "winFrame": [128, 30, 1024, 704],
        "targets": [
            {"cls": "btn_close", "bbox": [147, 49, 14, 14]},
        ],
    },
    {
        "id": "books",
        "split": "unseen_blind_v2",
        "path": str(UNSEEN_DIR / "books.png"),
        "winFrame": [400, 86, 480, 597],
        "targets": [
            {"cls": "btn_confirm_agree", "bbox": [606, 612, 78, 34]},
        ],
    },
    {
        "id": "freeform",
        "split": "unseen_blind_v2",
        "path": str(UNSEEN_DIR / "freeform.png"),
        "winFrame": [195, 42, 890, 694],
        "targets": [
            {"cls": "btn_confirm_agree", "bbox": [483, 646, 313, 38]},
        ],
    },
]


def fit_pca_to_path(embeddings: np.ndarray, out_path: Path, out_dim: int = 20) -> dict[str, Any]:
    mean = embeddings.mean(axis=0)
    centered = embeddings - mean
    _, _, vt = np.linalg.svd(centered, full_matrices=False)
    comps = vt[:out_dim]
    proj = centered @ comps.T
    scales = np.maximum(proj.std(axis=0), 1e-6)
    model = {
        "mean": mean.tolist(),
        "components": comps.tolist(),
        "scales": scales.tolist(),
        "outDim": out_dim,
    }
    out_path.write_text(json.dumps(model), encoding="utf-8")
    return model


def mirror_search_box_vec(v: np.ndarray) -> np.ndarray:
    """Horizontally mirror normalized geometry & context dims so top-left/top-right search_box are symmetric."""
    m = v.copy()
    rx, rw, rcy = float(m[8]), float(m[10]), float(m[13])
    rx_new = 1.0 - (rx + rw)
    rcx_new = rx_new + rw / 2.0
    m[8] = rx_new
    m[12] = rcx_new
    m[16], m[17] = m[17], m[16]  # d_left <-> d_right
    m[29], m[30] = m[30], m[29]  # sib_left <-> sib_right
    m[32] = 1.0 if (rcx_new > 0.65 and rcy > 0.72) else 0.0  # in_bottom_right
    m[35] = 1.0 if rcx_new < 0.35 else 0.0  # in_left_col
    return m


def encode_all_frames(frames: list[dict[str, Any]], pca_model: dict[str, Any]) -> dict[str, dict[int, np.ndarray]]:
    out: dict[str, dict[int, np.ndarray]] = {}
    for fr in frames:
        projs = [project_pca(e, pca_model) for e in fr["embs"]]
        by_role: dict[int, np.ndarray] = {}
        for r_idx in range(len(CLASSES)):
            rows = [
                encode_64d(c, fr["cands"], fr["img_rgb"], fr["winFrame"], r_idx, projs[i])
                for i, c in enumerate(fr["cands"])
            ]
            by_role[r_idx] = np.stack(rows, axis=0) if rows else np.zeros((0, 64), dtype=np.float64)
        out[fr["id"]] = by_role
    return out


def build_dataset_arrays(
    frames: list[dict[str, Any]],
    feats_map: dict[str, dict[int, np.ndarray]],
    mirror_search_aug: bool = False,
    hnm_weights: dict[tuple[str, int, int], float] | None = None,
    frame_boost: dict[str, float] | None = None,
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    xs: list[np.ndarray] = []
    ys: list[float] = []
    ws: list[float] = []
    hard_srcs = {"card_box", "btn_fill", "ocr_btn", "contour", "red_dot", "ocr_search", "input_ring"}
    search_idx = CLASSES.index("search_box")

    for fr in frames:
        fid = fr["id"]
        f_boost = frame_boost.get(fid, 1.0) if frame_boost else 1.0
        present_roles = {CLASSES.index(t["cls"]) for t in fr["targets"]}
        for r_idx in range(len(CLASSES)):
            X = feats_map[fid][r_idx]
            is_absent = r_idx not in present_roles
            for ci, c in enumerate(fr["cands"]):
                is_pos = r_idx in fr["cand_roles"][ci]
                vec = X[ci]
                if is_pos:
                    # Strong positive weight balanced for rare roles
                    pw = (14.0 if r_idx in (CLASSES.index("search_box"), CLASSES.index("btn_send"), CLASSES.index("btn_confirm_agree"), CLASSES.index("btn_cancel")) else 10.0) * f_boost
                    xs.append(vec)
                    ys.append(1.0)
                    ws.append(pw)
                    if mirror_search_aug and r_idx == search_idx:
                        xs.append(mirror_search_box_vec(vec))
                        ys.append(1.0)
                        ws.append(pw)
                else:
                    w = 1.8 if (is_absent and c["src"] in hard_srcs) else (1.2 if is_absent else 1.0)
                    if hnm_weights and (fid, r_idx, ci) in hnm_weights:
                        w = max(w, hnm_weights[(fid, r_idx, ci)])
                    xs.append(vec)
                    ys.append(0.0)
                    ws.append(w * f_boost)
                    if mirror_search_aug and r_idx == search_idx and is_absent and c["src"] in ("card_box", "ocr_search", "input_ring", "btn_fill"):
                        xs.append(mirror_search_box_vec(vec))
                        ys.append(0.0)
                        ws.append(w * f_boost)
    return np.stack(xs, axis=0), np.asarray(ys, dtype=np.float64), np.asarray(ws, dtype=np.float64)


def train_adam(
    X: np.ndarray,
    y: np.ndarray,
    w: np.ndarray,
    init_p: dict[str, np.ndarray],
    epochs: int = 120,
    lr: float = 0.008,
    weight_decay: float = 1e-4,
    anchor_p: dict[str, np.ndarray] | None = None,
    anchor_lambda: float = 0.0,
) -> tuple[dict[str, np.ndarray], list[float]]:
    p = clone_params(init_p)
    m = {k: np.zeros_like(v) for k, v in p.items()}
    v = {k: np.zeros_like(v) for k, v in p.items()}
    beta1, beta2, eps = 0.9, 0.999, 1e-8
    w_sum = max(float(np.sum(w)), 1.0)
    losses: list[float] = []

    for step in range(1, epochs + 1):
        scores, cache = forward_batch(X, p)
        # Numerically stable weighted BCE loss
        probs = 1.0 / (1.0 + np.exp(-np.clip(scores, -30.0, 30.0)))
        bce = np.maximum(scores, 0.0) - scores * y + np.log1p(np.exp(-np.abs(scores)))
        loss = float(np.sum(w * bce) / w_sum)
        if anchor_p is not None and anchor_lambda > 0.0:
            anc = sum(float(np.sum((p[k] - anchor_p[k]) ** 2)) for k in p)
            loss += 0.5 * anchor_lambda * anc
        if step in (1, epochs // 4, epochs // 2, (3 * epochs) // 4, epochs):
            losses.append(round(loss, 5))

        d_scores = w * (probs - y) / w_sum
        dW3 = cache["h2"].T @ d_scores
        db3 = np.asarray([float(np.sum(d_scores))])
        dh2 = np.outer(d_scores, p["W3"])
        dz2 = dh2 * (cache["z2"] > 0.0)
        dW2 = dz2.T @ cache["h1"]
        db2 = np.sum(dz2, axis=0)
        dh1 = dz2 @ p["W2"]
        dz1 = dh1 * (cache["z1"] > 0.0)
        dW1 = dz1.T @ cache["X"]
        db1 = np.sum(dz1, axis=0)
        grads = {"W1": dW1, "b1": db1, "W2": dW2, "b2": db2, "W3": dW3, "b3": db3}

        for k in p:
            g = grads[k]
            if k.startswith("W"):
                g = g + weight_decay * p[k]
            if anchor_p is not None and anchor_lambda > 0.0:
                g = g + anchor_lambda * (p[k] - anchor_p[k])
            m[k] = beta1 * m[k] + (1.0 - beta1) * g
            v[k] = beta2 * v[k] + (1.0 - beta2) * (g * g)
            m_hat = m[k] / (1.0 - beta1 ** step)
            v_hat = v[k] / (1.0 - beta2 ** step)
            p[k] = p[k] - lr * m_hat / (np.sqrt(v_hat) + eps)
    return p, losses


def mine_hard_absent_negatives(
    p: dict[str, np.ndarray],
    frames: list[dict[str, Any]],
    feats_map: dict[str, dict[int, np.ndarray]],
    score_thr: float = -1.0,
    boost_weight: float = 3.5,
) -> dict[tuple[str, int, int], float]:
    hnm: dict[tuple[str, int, int], float] = {}
    for fr in frames:
        fid = fr["id"]
        present_roles = {CLASSES.index(t["cls"]) for t in fr["targets"]}
        for r_idx in range(len(CLASSES)):
            if r_idx in present_roles:
                continue
            X = feats_map[fid][r_idx]
            if len(X) == 0:
                continue
            scores, _ = forward_batch(X, p)
            for ci, s in enumerate(scores):
                if float(s) > score_thr:
                    hnm[(fid, r_idx, ci)] = boost_weight
    return hnm


def evaluate_via_rust(
    model_path: Path,
    params_for_parity: dict[str, np.ndarray] | None,
    frames: list[dict[str, Any]],
    feats_map: dict[str, dict[int, np.ndarray]],
    thresholds: dict[str, float] | None = None,
) -> dict[str, Any]:
    thr_map = thresholds or {c: 0.0 for c in CLASSES}
    per_role = {
        c: {"presentFrames": 0, "recalled": 0, "rawTop1Hit": 0, "thrTop1Hit": 0, "absentFrames": 0, "absentFP": 0}
        for c in CLASSES
    }
    misses: list[dict[str, Any]] = []
    fps: list[dict[str, Any]] = []
    frame_results: list[dict[str, Any]] = []
    max_diff = 0.0

    for fr in frames:
        fid = fr["id"]
        present_map: dict[str, list[list[int]]] = {}
        for t in fr["targets"]:
            present_map.setdefault(t["cls"], []).append(t["bbox"])
        roles_out: dict[str, Any] = {}
        for r_idx, cls in enumerate(CLASSES):
            X = feats_map[fid][r_idx]
            scores = rust_score_batch(model_path, X)
            if params_for_parity is not None and len(X) > 0:
                py_scores, _ = forward_batch(X, params_for_parity)
                max_diff = max(max_diff, float(np.max(np.abs(scores - py_scores))))
            best_i = int(np.argmax(scores))
            best_s = float(scores[best_i])
            best_c = fr["cands"][best_i]
            thr = float(thr_map.get(cls, 0.0))

            if cls in present_map:
                gt_boxes = present_map[cls]
                recalled = any(matches_gt(c["bbox"], g) for c in fr["cands"] for g in gt_boxes)
                raw_hit = any(matches_gt(best_c["bbox"], g) for g in gt_boxes)
                thr_hit = raw_hit and (best_s > thr)
                per_role[cls]["presentFrames"] += 1
                per_role[cls]["recalled"] += int(recalled)
                per_role[cls]["rawTop1Hit"] += int(raw_hit)
                per_role[cls]["thrTop1Hit"] += int(thr_hit)
                roles_out[cls] = {
                    "status": "present",
                    "recalled": recalled,
                    "rawTop1Hit": raw_hit,
                    "thrTop1Hit": thr_hit,
                    "threshold": thr,
                    "predScore": round(best_s, 4),
                    "predBox": best_c["bbox"],
                    "predSrc": best_c["src"],
                    "gtBoxes": gt_boxes,
                }
                if not thr_hit:
                    misses.append({"app": fid, "role": cls, "recalled": recalled, "rawTop1Hit": raw_hit, "score": round(best_s, 4), "thr": thr, "src": best_c["src"], "predBox": best_c["bbox"], "gtBoxes": gt_boxes})
            else:
                fp = best_s > thr
                per_role[cls]["absentFrames"] += 1
                per_role[cls]["absentFP"] += int(fp)
                roles_out[cls] = {
                    "status": "absent",
                    "falsePositive": fp,
                    "threshold": thr,
                    "predScore": round(best_s, 4),
                    "predBox": best_c["bbox"] if fp else None,
                    "predSrc": best_c["src"] if fp else None,
                }
                if fp:
                    fps.append({"app": fid, "role": cls, "score": round(best_s, 4), "thr": thr, "src": best_c["src"], "predBox": best_c["bbox"]})
        frame_results.append({"id": fid, "candidateCount": len(fr["cands"]), "roles": roles_out})

    tp = sum(v["presentFrames"] for v in per_role.values())
    tr = sum(v["recalled"] for v in per_role.values())
    traw = sum(v["rawTop1Hit"] for v in per_role.values())
    tthr = sum(v["thrTop1Hit"] for v in per_role.values())
    ta = sum(v["absentFrames"] for v in per_role.values())
    tfp = sum(v["absentFP"] for v in per_role.values())
    return {
        "model": model_path.name,
        "rustParityMaxAbsDiff": max_diff if params_for_parity is not None else None,
        "summary": {
            "frames": len(frames),
            "presentTotal": tp,
            "proposerRecall": f"{tr}/{tp}",
            "rawTop1Hit": f"{traw}/{tp}",
            "rawTop1Rate": round(traw / max(1, tp), 4),
            "thrTop1Hit": f"{tthr}/{tp}",
            "thrTop1Rate": round(tthr / max(1, tp), 4),
            "absentTotal": ta,
            "absentFP": f"{tfp}/{ta}",
            "absentFPRate": round(tfp / max(1, ta), 4),
        },
        "perRole": per_role,
        "misses": misses,
        "falsePositives": fps,
        "frames": frame_results,
    }


def calibrate_thresholds_on_val(
    model_path: Path,
    val_frames: list[dict[str, Any]],
    feats_map: dict[str, dict[int, np.ndarray]],
) -> dict[str, float]:
    """Calibrate per-class rejection threshold strictly on universal_val (NEVER blind holdout)."""
    grid = [-0.5, -0.25, 0.0, 0.25, 0.5, 0.75, 1.0, 1.25, 1.5, 1.75, 2.0, 2.25, 2.5]
    thresholds: dict[str, float] = {}
    for r_idx, cls in enumerate(CLASSES):
        pos_hits: list[float] = []
        abs_scores: list[float] = []
        for fr in val_frames:
            gt_boxes = [t["bbox"] for t in fr["targets"] if t["cls"] == cls]
            scores = rust_score_batch(model_path, feats_map[fr["id"]][r_idx])
            best_i = int(np.argmax(scores))
            best_s = float(scores[best_i])
            if gt_boxes:
                if any(matches_gt(fr["cands"][best_i]["bbox"], g) for g in gt_boxes):
                    pos_hits.append(best_s)
            else:
                abs_scores.append(best_s)
        if not pos_hits and not abs_scores:
            thresholds[cls] = 0.5
            continue
        best_t = 0.5
        best_obj = -1e9
        for t in grid:
            ph = sum(1 for s in pos_hits if s > t)
            fp = sum(1 for s in abs_scores if s > t)
            obj = ph - 0.5 * fp
            if obj > best_obj or (obj == best_obj and abs(t - 0.5) < abs(best_t - 0.5)):
                best_obj = obj
                best_t = t
        thresholds[cls] = float(best_t)
    return thresholds


def render_blind_grid(eval_after: dict[str, Any], blind_frames: list[dict[str, Any]], out_path: Path) -> None:
    tiles = []
    tw, th = 460, 340
    for fr, fd in zip(blind_frames, eval_after["frames"]):
        img = cv2.imread(fr["path"])
        H, W = img.shape[:2]
        wx, wy, ww, wh = fr["winFrame"]
        for role, info in fd["roles"].items():
            if info["status"] == "present":
                for gt in info["gtBoxes"]:
                    cv2.rectangle(img, (gt[0], gt[1]), (gt[0] + gt[2], gt[1] + gt[3]), (220, 180, 0), 2)
                pb = info["predBox"]
                col = (0, 180, 0) if info["thrTop1Hit"] else (0, 0, 230)
                cv2.rectangle(img, (pb[0], pb[1]), (pb[0] + pb[2], pb[1] + pb[3]), col, 3)
                cv2.putText(img, f"{role} ({info['predScore']:.1f})", (pb[0], max(wy + 16, pb[1] - 4)), cv2.FONT_HERSHEY_SIMPLEX, 0.45, col, 2, cv2.LINE_AA)
            elif info["falsePositive"]:
                pb = info["predBox"]
                cv2.rectangle(img, (pb[0], pb[1]), (pb[0] + pb[2], pb[1] + pb[3]), (0, 0, 230), 2)
                cv2.putText(img, f"FP:{role} ({info['predScore']:.1f})", (max(wx + 2, pb[0]), min(wy + wh - 6, pb[1] + pb[3] + 14)), cv2.FONT_HERSHEY_SIMPLEX, 0.42, (0, 0, 230), 2, cv2.LINE_AA)

        crop = img[max(0, wy - 8) : min(H, wy + wh + 8), max(0, wx - 8) : min(W, wx + ww + 8)]
        ch, cw = crop.shape[:2]
        sc = min((tw - 16) / max(1, cw), (th - 36) / max(1, ch))
        nw, nh = max(1, int(cw * sc)), max(1, int(ch * sc))
        res = cv2.resize(crop, (nw, nh), interpolation=cv2.INTER_AREA)
        tile = np.full((th, tw, 3), 245, dtype=np.uint8)
        ox, oy = (tw - nw) // 2, 28 + (th - 34 - nh) // 2
        tile[oy : oy + nh, ox : ox + nw] = res
        nhit = sum(1 for r in fd["roles"].values() if r["status"] == "present" and r["thrTop1Hit"])
        npres = sum(1 for r in fd["roles"].values() if r["status"] == "present")
        nfp = sum(1 for r in fd["roles"].values() if r["status"] == "absent" and r["falsePositive"])
        cv2.putText(tile, f"{fr['id']} | hit={nhit}/{npres} | absentFP={nfp}", (10, 20), cv2.FONT_HERSHEY_SIMPLEX, 0.52, (30, 30, 30), 1, cv2.LINE_AA)
        cv2.rectangle(tile, (0, 0), (tw - 1, th - 1), (190, 190, 190), 1)
        tiles.append(tile)
    row1 = np.hstack(tiles[:3])
    row2 = np.hstack(tiles[3:6])
    cv2.imwrite(str(out_path), np.vstack([row1, row2]))


def main() -> int:
    manifest = json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))
    raw_frames: list[dict[str, Any]] = []
    for fr in manifest["frames"]:
        sp_map = {
            "stage1_train": "universal_train",
            "stage1_holdout": "universal_val",
            "stage2_wechat_train": "wechat_train",
            "stage2_wechat_holdout": "wechat_holdout",
        }
        raw_frames.append({**fr, "split": sp_map[fr["split"]]})
    raw_frames.extend(NEW_APP_SPECS)

    # Extract candidates + single-worker ViT embeddings once for all 45 frames
    all_frames: list[dict[str, Any]] = []
    univ_train_embs: list[np.ndarray] = []
    for fr in raw_frames:
        cands, img_rgb = propose_candidates(fr["path"], fr["winFrame"])
        embs, hits, calls = batch_get_vit_embeddings(img_rgb, [c["bbox"] for c in cands], max_workers=1)
        if fr["split"] == "universal_train":
            univ_train_embs.extend(embs)
        cand_roles: list[set[int]] = [set() for _ in cands]
        for t in fr["targets"]:
            r_idx = CLASSES.index(t["cls"])
            for ci, c in enumerate(cands):
                if matches_gt(c["bbox"], t["bbox"]):
                    cand_roles[ci].add(r_idx)
        all_frames.append({**fr, "cands": cands, "img_rgb": img_rgb, "embs": embs, "cand_roles": cand_roles})
        if calls > 0:
            print(f"extracted {fr['id']} ({fr['split']}): cands={len(cands)} vit_hits={hits} vit_calls={calls}")

    univ_train = [f for f in all_frames if f["split"] == "universal_train"]
    univ_val = [f for f in all_frames if f["split"] == "universal_val"]
    blind_v2 = [f for f in all_frames if f["split"] == "unseen_blind_v2"]
    wc_train = [f for f in all_frames if f["split"] == "wechat_train"]
    wc_hold = [f for f in all_frames if f["split"] == "wechat_holdout"]

    print(f"Splits: univ_train={len(univ_train)}, univ_val={len(univ_val)}, blind_v2={len(blind_v2)}, wc_train={len(wc_train)}, wc_hold={len(wc_hold)}")

    # BEFORE baseline (old Stage 1 & Stage 2 + old PCA + t=0)
    pca_v1 = json.loads(PCA_V1_PATH.read_text(encoding="utf-8"))
    feats_v1 = encode_all_frames(univ_val + blind_v2 + wc_hold, pca_v1)
    before_s1_val = evaluate_via_rust(STAGE1_BIN, None, univ_val, feats_v1)
    before_s1_blind = evaluate_via_rust(STAGE1_BIN, None, blind_v2, feats_v1)
    before_s2_blind = evaluate_via_rust(STAGE2_BIN, None, blind_v2, feats_v1)
    before_s2_wechat = evaluate_via_rust(STAGE2_BIN, None, wc_hold, feats_v1)

    # Fit v2 20D PCA strictly on universal_train (ZERO leakage!)
    pca_v2 = fit_pca_to_path(np.stack(univ_train_embs, axis=0), PCA_V2_PATH, out_dim=20)
    feats_v2 = encode_all_frames(all_frames, pca_v2)

    # Round 1: Universal v2 with horizontal search_box mirror aug + absent-role negatives
    X1, y1, w1 = build_dataset_arrays(univ_train, feats_v2, mirror_search_aug=True)
    p1, losses_r1 = train_adam(X1, y1, w1, init_params(seed=42), epochs=120, lr=0.008, weight_decay=1e-4)

    # Round 2: Hard-negative mining on universal_train absent roles
    hnm = mine_hard_absent_negatives(p1, univ_train, feats_v2, score_thr=-1.0, boost_weight=3.5)
    print(f"Round-2 HNM mined {len(hnm)} hard absent-role negatives (score > -1.0) in universal_train")
    X2, y2, w2 = build_dataset_arrays(univ_train, feats_v2, mirror_search_aug=True, hnm_weights=hnm)
    p_univ, losses_r2 = train_adam(X2, y2, w2, p1, epochs=45, lr=0.003, weight_decay=2e-4)

    serialize_nnbin(p_univ, UNIV_V2_BIN, "mac-base-universal-v2", "0.3.0-universal-v2")

    # Calibrate per-class thresholds strictly on universal_val (NEVER blind_v2!)
    thresholds = calibrate_thresholds_on_val(UNIV_V2_BIN, univ_val, feats_v2)
    THR_PATH.write_text(json.dumps({
        "calibratedOn": "universal_val (stage1_holdout, 7 frames)",
        "blindSetTouched": False,
        "thresholds": thresholds,
    }, ensure_ascii=False, indent=2), encoding="utf-8")

    # Branch 2: Decoupled MAP-anchored WeChat specialization starting from universal-v2
    replay_subset = [f for f in univ_train if f["id"] in ("dlg_agree_zh", "dlg_send_zh", "app_finder", "app_settings_general", "dictionary", "calculator")]
    wc_boost = {f["id"]: 3.5 for f in wc_train}
    Xw, yw, ww = build_dataset_arrays(wc_train + replay_subset, feats_v2, mirror_search_aug=False, frame_boost=wc_boost)
    p_wc, losses_wc = train_adam(
        Xw, yw, ww, p_univ, epochs=90, lr=0.005, weight_decay=1e-4, anchor_p=p_univ, anchor_lambda=0.015
    )
    serialize_nnbin(p_wc, WECHAT_V2_BIN, "mac-base-wechat-v2", "0.3.0-wechat-v2")

    # AFTER evaluation via Rust dist/bin/nn-infer
    after_univ_val_t0 = evaluate_via_rust(UNIV_V2_BIN, p_univ, univ_val, feats_v2, thresholds=None)
    after_univ_val_cal = evaluate_via_rust(UNIV_V2_BIN, p_univ, univ_val, feats_v2, thresholds=thresholds)
    after_univ_blind_t0 = evaluate_via_rust(UNIV_V2_BIN, p_univ, blind_v2, feats_v2, thresholds=None)
    after_univ_blind_cal = evaluate_via_rust(UNIV_V2_BIN, p_univ, blind_v2, feats_v2, thresholds=thresholds)
    after_wc_hold_t0 = evaluate_via_rust(WECHAT_V2_BIN, p_wc, wc_hold, feats_v2, thresholds=None)
    after_wc_hold_cal = evaluate_via_rust(WECHAT_V2_BIN, p_wc, wc_hold, feats_v2, thresholds=thresholds)

    render_blind_grid(after_univ_blind_cal, blind_v2, BLIND_VIZ_PATH)

    report = {
        "splits": {
            "universal_train": [f["id"] for f in univ_train],
            "universal_val": [f["id"] for f in univ_val],
            "unseen_blind_v2": [f["id"] for f in blind_v2],
            "wechat_train": [f["id"] for f in wc_train],
            "wechat_holdout": [f["id"] for f in wc_hold],
        },
        "artifacts": {
            "pcaV2": str(PCA_V2_PATH),
            "universalV2": str(UNIV_V2_BIN),
            "universalV2Info": rust_info(UNIV_V2_BIN),
            "wechatV2": str(WECHAT_V2_BIN),
            "wechatV2Info": rust_info(WECHAT_V2_BIN),
            "thresholds": thresholds,
            "blindViz": str(BLIND_VIZ_PATH),
        },
        "training": {
            "round1Losses": losses_r1,
            "hnmMinedCount": len(hnm),
            "round2Losses": losses_r2,
            "wechatLosses": losses_wc,
        },
        "before": {
            "stage1_val": before_s1_val["summary"],
            "stage1_blind_v2": before_s1_blind["summary"],
            "stage2_blind_v2": before_s2_blind["summary"],
            "stage2_wechat_holdout": before_s2_wechat["summary"],
        },
        "after": {
            "universal_v2_val_t0": after_univ_val_t0["summary"],
            "universal_v2_val_cal": after_univ_val_cal["summary"],
            "universal_v2_blind_v2_t0": after_univ_blind_t0["summary"],
            "universal_v2_blind_v2_cal": after_univ_blind_cal["summary"],
            "universal_v2_blind_v2_cal_detail": {
                "perRole": after_univ_blind_cal["perRole"],
                "misses": after_univ_blind_cal["misses"],
                "falsePositives": after_univ_blind_cal["falsePositives"],
            },
            "wechat_v2_holdout_t0": after_wc_hold_t0["summary"],
            "wechat_v2_holdout_cal": after_wc_hold_cal["summary"],
            "wechat_v2_holdout_cal_misses": after_wc_hold_cal["misses"],
            "rustParityMaxAbsDiff": max(
                float(after_univ_blind_cal["rustParityMaxAbsDiff"] or 0.0),
                float(after_wc_hold_cal["rustParityMaxAbsDiff"] or 0.0),
            ),
        },
    }
    REPORT_PATH.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    print("\n=== BEFORE vs AFTER SUMMARY ===")
    print("BEFORE stage1 on blind_v2 :", before_s1_blind["summary"])
    print("BEFORE stage2 on blind_v2 :", before_s2_blind["summary"])
    print("AFTER univ_v2 (t=0) blind :", after_univ_blind_t0["summary"])
    print("AFTER univ_v2 (cal) blind :", after_univ_blind_cal["summary"])
    print("AFTER univ_v2 (cal) val   :", after_univ_val_cal["summary"])
    print("AFTER wechat_v2 (t=0) wc  :", after_wc_hold_t0["summary"])
    print("AFTER wechat_v2 (cal) wc  :", after_wc_hold_cal["summary"])
    print("THRESHOLDS:", thresholds)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
