#!/usr/bin/env python3
"""Train modular single head `mac-copy-icon-v1.nnbin` (Track 7 Cross-App Relay).

Reuses frozen `dinov2-small` (`vit_cache.json`) and frozen `vit-pca-20d-v6.json`.
Leaves all existing 25 .nnbin weights 100% untouched.
Exports exact 64/64/1 NNBIN001 (`calibrated: false`, `candidateAdoption: not_applied`).
"""

from __future__ import annotations

import json
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

import cv2
import numpy as np

CU_ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(CU_ROOT / "training" / "common"))
sys.path.insert(0, str(CU_ROOT / "training"))

import paths

paths.ensure_sys_path()
import copy_icon_pipeline as cp
import nn_gui_service as svc
import update_head
from gui_pipeline import project_pca, run_ocr
from train_and_eval import forward_batch, rust_score_batch, serialize_nnbin

MANIFEST_PATH = paths.MANIFESTS_DIR / "copy_icon_gt_manifest.json"
PCA_REL = "track2_hierarchical/pca/vit-pca-20d-v6.json"
OUT_WEIGHT = paths.WEIGHTS_ROOT / "track7_relay" / "mac-copy-icon-v1.nnbin"
OUT_THR = paths.WEIGHTS_ROOT / "track7_relay" / "mac-copy-icon-v1-thresholds.json"
OUT_REPORT = paths.RESULTS_ROOT / "track7_relay" / "copy-icon-v1-eval-report.json"
OUT_VIZ = paths.RESULTS_ROOT / "track7_relay" / "copy-icon-v1-blind-viz.png"


def _max_margin_threshold(scores: np.ndarray, labels: np.ndarray) -> tuple[float, float]:
    pos_s = scores[labels == 1]
    neg_s = scores[labels == 0]
    if len(pos_s) and len(neg_s) and float(np.min(pos_s)) > float(np.max(neg_s)):
        mid = (float(np.max(neg_s)) + float(np.min(pos_s))) / 2.0
        return round(mid, 3), 1.0
    best_thr, best_f1 = 0.0, -1.0
    for thr in np.linspace(-3.0, 3.0, 121):
        pred = scores > thr
        tp = int(np.sum(pred & (labels == 1)))
        fp = int(np.sum(pred & (labels == 0)))
        fn = int(np.sum((~pred) & (labels == 1)))
        prec = tp / max(1, tp + fp)
        rec = tp / max(1, tp + fn)
        f1 = (2 * prec * rec / (prec + rec)) if (prec + rec) > 0 else 0.0
        if f1 > best_f1 + 1e-9 or (abs(f1 - best_f1) <= 1e-9 and abs(thr) < abs(best_thr)):
            best_f1 = f1
            best_thr = float(thr)
    return round(best_thr, 3), round(best_f1, 4)


def _eval_split(
    frames: list[dict[str, Any]],
    model_path: Path,
    thresholds: dict[str, float],
    feats_by_id: dict[str, dict[str, Any]],
) -> dict[str, Any]:
    out_cls: dict[str, Any] = {}
    for ci, cls_name in enumerate(cp.COPY_CLASSES):
        gt_tot, gt_hit, tp, fp, sib_fp = 0, 0, 0, 0, 0
        thr = float(thresholds[cls_name])
        for fr in frames:
            fd = feats_by_id[fr["id"]]
            cands = fd["cands"]
            X = fd["X_by_cls"][ci]
            sc = rust_score_batch(model_path, X) if len(X) else np.zeros(0)
            gt_cls = [t for t in fr["targets"] if t["cls"] == cls_name]
            gt_sib = [t for t in fr["targets"] if t["cls"] == "sibling_hard_neg"]
            matched: set[int] = set()
            for i, s in enumerate(sc):
                if float(s) <= thr:
                    continue
                bb = cands[i]["bbox"]
                m_idx = next((gi for gi, gt in enumerate(gt_cls) if cp._matches_copy(bb, gt["bbox"])), None)
                if m_idx is not None:
                    tp += 1
                    matched.add(m_idx)
                else:
                    fp += 1
                    if any(cp._matches_copy(bb, sb["bbox"]) for sb in gt_sib):
                        sib_fp += 1
            gt_tot += len(gt_cls)
            gt_hit += len(matched)
        out_cls[cls_name] = {"gtHit": gt_hit, "gtTotal": gt_tot, "tp": tp, "fp": fp, "siblingFP": sib_fp}
    return out_cls


def main() -> int:
    manifest = json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))
    pca_model = json.loads(paths.resolve_weight(PCA_REL).read_text(encoding="utf-8"))
    frames = manifest["frames"]

    t_vit = time.perf_counter()
    tot_hits, tot_calls = 0, 0
    feats_by_id: dict[str, dict[str, Any]] = {}
    for fr in frames:
        p = str(paths.resolve_repo_path(fr["path"]))
        img_rgb = cv2.cvtColor(cv2.imread(p), cv2.COLOR_BGR2RGB)
        ocr = run_ocr(p)
        cands = cp.propose_copy_icons(p, fr["winFrame"], img_rgb=img_rgb, ocr_items=ocr)
        embs, hits, calls = svc.batch_get_vit_embeddings(img_rgb, [c["bbox"] for c in cands], max_workers=1)
        tot_hits += hits
        tot_calls += calls
        projs = [project_pca(e, pca_model) for e in embs]
        X_by_cls, y_by_cls = {}, {}
        for ci, cls_name in enumerate(cp.COPY_CLASSES):
            gt_cls = [t for t in fr["targets"] if t["cls"] == cls_name]
            X_by_cls[ci] = np.stack([
                cp.encode_copy_icon_64d(c, cands, img_rgb, fr["winFrame"], ci, projs[i], ocr_items=ocr)
                for i, c in enumerate(cands)
            ], axis=0) if cands else np.zeros((0, 64))
            y_by_cls[ci] = np.array([1.0 if any(cp._matches_copy(c["bbox"], gt["bbox"]) for gt in gt_cls) else 0.0 for c in cands], dtype=np.float64)
        feats_by_id[fr["id"]] = {"cands": cands, "X_by_cls": X_by_cls, "y_by_cls": y_by_cls}
    vit_sec = round(time.perf_counter() - t_vit, 2)

    X_pos_l, X_neg_l = [], []
    for fr in frames:
        if fr["split"] != "train_copy":
            continue
        fd = feats_by_id[fr["id"]]
        for ci in range(len(cp.COPY_CLASSES)):
            X, y = fd["X_by_cls"][ci], fd["y_by_cls"][ci]
            for i in range(len(X)):
                (X_pos_l if y[i] > 0.5 else X_neg_l).append(X[i])

    X_pos = np.stack(X_pos_l, axis=0)
    X_neg = np.stack(X_neg_l, axis=0)

    params, s1 = update_head.train_head_single(X_pos, X_neg, mode="full_head", seed=42, epochs=220, lr=0.012, wd=2e-3, pos_weight=2.4)
    neg_sc = forward_batch(X_neg, params)[0]
    hard_idx = np.where(neg_sc > -1.0)[0]
    X_neg_r2 = np.vstack([X_neg, X_neg[hard_idx]]) if len(hard_idx) else X_neg
    params, s2 = update_head.train_head_single(X_pos, X_neg_r2, mode="full_head", seed=42, epochs=240, lr=0.011, wd=2e-3, pos_weight=2.4)
    elapsed_ms = round(s1["elapsedMs"] + s2["elapsedMs"], 1)

    OUT_WEIGHT.parent.mkdir(parents=True, exist_ok=True)
    serialize_nnbin(params, OUT_WEIGHT, "mac-copy-icon-v1", "1.0.0")

    val_frames = [fr for fr in frames if fr["split"] == "val_copy"]
    blind_frames = [fr for fr in frames if fr["split"] == "blind_copy"]
    val_X_all = np.vstack([feats_by_id[fr["id"]]["X_by_cls"][ci] for fr in val_frames for ci in range(len(cp.COPY_CLASSES))])
    py_val_all = forward_batch(val_X_all, params)[0]
    rs_val_all = rust_score_batch(OUT_WEIGHT, val_X_all)
    max_diff = float(np.max(np.abs(py_val_all - rs_val_all)))
    assert max_diff < 1e-5, f"Rust parity mismatch: {max_diff}"

    info_json = json.loads(subprocess.check_output([str(paths.NN_INFER_BIN), "--info", str(OUT_WEIGHT)], text=True))
    assert info_json["inputDim"] == 64 and info_json["hiddenDim"] == 64 and info_json["outputDim"] == 1
    assert info_json["metadata"]["calibrated"] is False and info_json["metadata"]["candidateAdoption"] == "not_applied"

    # Calibrate per-class thresholds strictly on val_copy
    thresholds: dict[str, float] = {}
    val_f1s: dict[str, float] = {}
    for ci, cls_name in enumerate(cp.COPY_CLASSES):
        vx = np.vstack([feats_by_id[fr["id"]]["X_by_cls"][ci] for fr in val_frames])
        vy = np.concatenate([feats_by_id[fr["id"]]["y_by_cls"][ci] for fr in val_frames])
        sc = rust_score_batch(OUT_WEIGHT, vx)
        thr, vf1 = _max_margin_threshold(sc, vy)
        thresholds[cls_name] = thr
        val_f1s[cls_name] = vf1

    OUT_THR.write_text(json.dumps({
        "schemaVersion": "nn-copy-icon-thresholds.v1",
        "modelId": "mac-copy-icon-v1",
        "calibrationSource": "val_copy",
        "valF1": val_f1s,
        "thresholds": thresholds,
    }, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    val_eval = _eval_split(val_frames, OUT_WEIGHT, thresholds, feats_by_id)
    blind_eval = _eval_split(blind_frames, OUT_WEIGHT, thresholds, feats_by_id)

    # Render blind visualization (src_clipboard_dark_idle | src_clipboard_dark_copied)
    tiles = []
    for fr in blind_frames:
        vis = cv2.imread(str(paths.resolve_repo_path(fr["path"])))
        fd = feats_by_id[fr["id"]]
        cands = fd["cands"]
        hits_lbl = []
        for ci, cls_name in enumerate(cp.COPY_CLASSES):
            sc = rust_score_batch(OUT_WEIGHT, fd["X_by_cls"][ci])
            col = (0, 220, 0) if cls_name == "copy_idle" else (255, 220, 0)
            for i, s in enumerate(sc):
                if float(s) > float(thresholds[cls_name]):
                    x, y, w, h = cands[i]["bbox"]
                    cv2.rectangle(vis, (x, y), (x + w, y + h), col, 2)
                    cv2.putText(vis, "IDLE" if cls_name == "copy_idle" else "OK", (x, y - 4), cv2.FONT_HERSHEY_SIMPLEX, 0.42, col, 1, cv2.LINE_AA)
                    hits_lbl.append(cls_name)
        tag = f"{fr['id']} (blind dark) | idle={hits_lbl.count('copy_idle')} ok={hits_lbl.count('copy_success')}"
        cv2.rectangle(vis, (0, 0), (vis.shape[1], 28), (18, 18, 18), -1)
        cv2.putText(vis, tag, (10, 20), cv2.FONT_HERSHEY_SIMPLEX, 0.62, (255, 255, 255), 1, cv2.LINE_AA)
        tiles.append(cv2.resize(vis, (640, 400)))
    OUT_VIZ.parent.mkdir(parents=True, exist_ok=True)
    cv2.imwrite(str(OUT_VIZ), np.hstack(tiles))

    report = {
        "schemaVersion": "nn-copy-icon-v1-eval-report.v1",
        "modelPath": str(OUT_WEIGHT.relative_to(paths.REPO_ROOT)),
        "pcaUsed": PCA_REL,
        "untouchedExistingModels": 25,
        "rustInfo": info_json,
        "rustParityMaxAbsDiff": max_diff,
        "vitStats": {"cacheHits": tot_hits, "newCalls": tot_calls, "sec": vit_sec},
        "trainStats": {"posCount": int(len(X_pos)), "negCount": int(len(X_neg)), "round2HardNegAdded": int(len(hard_idx)), "elapsedMs": elapsed_ms},
        "thresholds": thresholds,
        "valF1": val_f1s,
        "valEval": val_eval,
        "blindEval": blind_eval,
        "vizPath": str(OUT_VIZ.relative_to(paths.REPO_ROOT)),
    }
    OUT_REPORT.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(report, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
