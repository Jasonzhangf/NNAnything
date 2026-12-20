#!/usr/bin/env python3
"""Train modular single head `mac-slider-v1.nnbin` (Track 6 Standard UI Sliders).

Reuses frozen `dinov2-small` (`vit_cache.json`) and frozen `vit-pca-20d-v6.json`.
Leaves all existing 24 .nnbin weights 100% untouched.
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
import nn_gui_service as svc
import slider_pipeline as sp
import update_head
from gui_pipeline import project_pca, run_ocr
from train_and_eval import forward_batch, rust_score_batch, serialize_nnbin

MANIFEST_PATH = paths.MANIFESTS_DIR / "slider_gt_manifest.json"
PCA_REL = "track2_hierarchical/pca/vit-pca-20d-v6.json"
OUT_WEIGHT = paths.WEIGHTS_ROOT / "track6_sliders" / "mac-slider-v1.nnbin"
OUT_THR = paths.WEIGHTS_ROOT / "track6_sliders" / "mac-slider-v1-thresholds.json"
OUT_REPORT = paths.RESULTS_ROOT / "track6_sliders" / "slider-v1-eval-report.json"
OUT_VIZ = paths.RESULTS_ROOT / "track6_sliders" / "slider-v1-blind-viz.png"


def _best_f1_threshold(scores: np.ndarray, labels: np.ndarray) -> tuple[float, float]:
    pos_s = scores[labels == 1]
    neg_s = scores[labels == 0]
    # If val is linearly separable (F1=1.0), use the max-margin midpoint for robust unseen-theme generalization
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


def _ratio_mae(gt_sl: dict[str, Any], pred_geom: dict[str, Any]) -> float | None:
    if gt_sl.get("isDualThumb"):
        g_r = gt_sl["ratio"]
        p_r = pred_geom.get("ratio")
        if isinstance(p_r, list) and len(p_r) == 2:
            return float((abs(p_r[0] - g_r[0]) + abs(p_r[1] - g_r[1])) / 2.0)
        return None
    p_r = pred_geom.get("ratio")
    if isinstance(p_r, list):
        p_r = p_r[0]
    return float(abs(float(p_r) - float(gt_sl["ratio"])))


def _eval_split(
    frames: list[dict[str, Any]],
    model_path: Path,
    thr: float,
    feats_by_id: dict[str, dict[str, Any]],
) -> dict[str, Any]:
    gt_tot, gt_hit, tp, fp, hn_tot, hn_fp = 0, 0, 0, 0, 0, 0
    dis_ok, dis_tot = 0, 0
    maes: list[float] = []
    per_frame: list[dict[str, Any]] = []
    for fr in frames:
        fd = feats_by_id[fr["id"]]
        cands = fd["cands"]
        X = fd["X"]
        sc = rust_score_batch(model_path, X) if len(X) else np.zeros(0)
        pos_idxs = [i for i, s in enumerate(sc) if float(s) > thr]
        matched_gt: set[int] = set()
        fp_boxes: list[list[int]] = []
        tp_boxes: list[dict[str, Any]] = []
        for i in pos_idxs:
            c = cands[i]
            m_idx = next(
                (gi for gi, sl in enumerate(fr["sliders"]) if c["orientation"] == sl["orientation"] and sp._is_matching_slider(c["bbox"], sl["bbox"], sl["orientation"])),
                None,
            )
            if m_idx is not None:
                tp += 1
                if m_idx not in matched_gt:
                    matched_gt.add(m_idx)
                    mae = _ratio_mae(fr["sliders"][m_idx], c["geom"])
                    if mae is not None:
                        maes.append(mae)
                    if bool(c["geom"].get("disabledCue", False)) == bool(fr["sliders"][m_idx].get("disabled", False)):
                        dis_ok += 1
                    dis_tot += 1
                tp_boxes.append({"bbox": c["bbox"], "label": fr["sliders"][m_idx]["label"], "ratio": c["geom"]["ratio"], "disabled": c["geom"]["disabledCue"], "thumbs": c["geom"]["thumbs"], "score": round(float(sc[i]), 3)})
            else:
                fp += 1
                fp_boxes.append(c["bbox"])
        for hn in fr.get("hardNegatives", []):
            hn_tot += 1
            if any(sp.box_iou(fb, hn["bbox"]) >= 0.30 for fb in fp_boxes):
                hn_fp += 1
        gt_tot += len(fr["sliders"])
        gt_hit += len(matched_gt)
        per_frame.append({"id": fr["id"], "gt": len(fr["sliders"]), "hit": len(matched_gt), "fp": len(fp_boxes), "tpBoxes": tp_boxes, "fpBoxes": fp_boxes})
    return {
        "gtHit": gt_hit,
        "gtTotal": gt_tot,
        "tp": tp,
        "fp": fp,
        "hardNegTotal": hn_tot,
        "hardNegFP": hn_fp,
        "meanRatioMAE": round(float(np.mean(maes)), 4) if maes else None,
        "disabledAcc": round(dis_ok / max(1, dis_tot), 4),
        "perFrame": per_frame,
    }


def main() -> int:
    manifest = json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))
    pca_model = json.loads(paths.resolve_weight(PCA_REL).read_text(encoding="utf-8"))
    frames = manifest["frames"]

    # Extract proposer candidates + ViT embeddings (single worker, no proxy, reusing vit_cache.json)
    feats_by_id: dict[str, dict[str, Any]] = {}
    t_vit = time.perf_counter()
    tot_hits, tot_calls = 0, 0
    for fr in frames:
        p = str(paths.resolve_repo_path(fr["path"]))
        im_bgr = cv2.imread(p)
        assert im_bgr is not None, f"missing {p}"
        img_rgb = cv2.cvtColor(im_bgr, cv2.COLOR_BGR2RGB)
        ocr = run_ocr(p)
        cands = sp.propose_sliders(p, fr["winFrame"], img_rgb=img_rgb, ocr_items=ocr)
        embs, hits, calls = svc.batch_get_vit_embeddings(img_rgb, [c["bbox"] for c in cands], max_workers=1)
        tot_hits += hits
        tot_calls += calls
        projs = [project_pca(e, pca_model) for e in embs]
        X = np.stack([sp.encode_slider_64d(c, cands, img_rgb, fr["winFrame"], projs[i], ocr_items=ocr) for i, c in enumerate(cands)], axis=0) if cands else np.zeros((0, 64))
        # Label each proposer candidate strictly for train/val/eval bookkeeping
        labels = np.array([
            1.0 if any(c["orientation"] == sl["orientation"] and sp._is_matching_slider(c["bbox"], sl["bbox"], sl["orientation"]) for sl in fr["sliders"]) else 0.0
            for c in cands
        ], dtype=np.float64)
        feats_by_id[fr["id"]] = {"cands": cands, "X": X, "y": labels, "img_rgb": img_rgb, "ocr": ocr}
    vit_sec = round(time.perf_counter() - t_vit, 2)
    print(f"[vit] hits={tot_hits} newCalls={tot_calls} sec={vit_sec}", flush=True)

    # Build train set (include GT boxes too so positive coverage is rock-solid)
    X_pos_list, X_neg_list = [], []
    for fr in frames:
        if fr["split"] != "train_slider":
            continue
        fd = feats_by_id[fr["id"]]
        if len(fd["X"]):
            for i in range(len(fd["X"])):
                if fd["y"][i] > 0.5:
                    X_pos_list.append(fd["X"][i])
                else:
                    X_neg_list.append(fd["X"][i])
        # Also include explicit hard negatives & GT crops directly
        gt_boxes = [sl["bbox"] for sl in fr["sliders"]]
        hn_boxes = [hn["bbox"] for hn in fr.get("hardNegatives", [])]
        if gt_boxes:
            gt_embs, _, _ = svc.batch_get_vit_embeddings(fd["img_rgb"], gt_boxes, max_workers=1)
            for idx, sl in enumerate(fr["sliders"]):
                c_gt = {
                    "bbox": sl["bbox"],
                    "orientation": sl["orientation"],
                    "geom": sp.measure_slider_geometry(fd["img_rgb"], sl["bbox"], sl["orientation"]),
                    "label": sl["label"],
                    "hasReadoutNear": sp._has_readout_near(sl["bbox"], sl["orientation"], fd["ocr"]),
                    "nearEdgeScrollbar": False,
                }
                X_pos_list.append(sp.encode_slider_64d(c_gt, fd["cands"], fd["img_rgb"], fr["winFrame"], project_pca(gt_embs[idx], pca_model), ocr_items=fd["ocr"]))
        if hn_boxes:
            hn_embs, _, _ = svc.batch_get_vit_embeddings(fd["img_rgb"], hn_boxes, max_workers=1)
            for idx, hn in enumerate(fr["hardNegatives"]):
                c_hn = {
                    "bbox": hn["bbox"],
                    "orientation": "horizontal",
                    "geom": sp.measure_slider_geometry(fd["img_rgb"], hn["bbox"], "horizontal"),
                    "label": "",
                    "hasReadoutNear": sp._has_readout_near(hn["bbox"], "horizontal", fd["ocr"]),
                    "nearEdgeScrollbar": False,
                }
                X_neg_list.append(sp.encode_slider_64d(c_hn, fd["cands"], fd["img_rgb"], fr["winFrame"], project_pca(hn_embs[idx], pca_model), ocr_items=fd["ocr"]))

    X_pos = np.stack(X_pos_list, axis=0)
    X_neg = np.stack(X_neg_list, axis=0)

    # Round 1 + Round 2 hard-negative mining
    params, stats1 = update_head.train_head_single(X_pos, X_neg, mode="full_head", seed=42, epochs=220, lr=0.012, wd=2.5e-3, pos_weight=2.2)
    neg_scores = forward_batch(X_neg, params)[0]
    hard_idx = np.where(neg_scores > -1.0)[0]
    if len(hard_idx) > 0:
        X_neg_r2 = np.vstack([X_neg, X_neg[hard_idx]])
    else:
        X_neg_r2 = X_neg
    params, stats2 = update_head.train_head_single(X_pos, X_neg_r2, mode="full_head", seed=42, epochs=240, lr=0.011, wd=2.5e-3, pos_weight=2.2)
    total_ms = round(stats1["elapsedMs"] + stats2["elapsedMs"], 1)

    OUT_WEIGHT.parent.mkdir(parents=True, exist_ok=True)
    serialize_nnbin(params, OUT_WEIGHT, "mac-slider-v1", "1.0.0")

    # Verify Rust parity & --info
    val_frames = [fr for fr in frames if fr["split"] == "val_slider"]
    blind_frames = [fr for fr in frames if fr["split"] == "blind_slider"]
    val_X = np.vstack([feats_by_id[fr["id"]]["X"] for fr in val_frames])
    val_y = np.concatenate([feats_by_id[fr["id"]]["y"] for fr in val_frames])
    py_val = forward_batch(val_X, params)[0]
    rs_val = rust_score_batch(OUT_WEIGHT, val_X)
    max_diff = float(np.max(np.abs(py_val - rs_val)))
    assert max_diff < 1e-5, f"Rust parity mismatch: {max_diff}"

    info_json = json.loads(subprocess.check_output([str(paths.NN_INFER_BIN), "--info", str(OUT_WEIGHT)], text=True))
    assert info_json["inputDim"] == 64 and info_json["hiddenDim"] == 64 and info_json["outputDim"] == 1
    assert info_json["metadata"]["calibrated"] is False and info_json["metadata"]["candidateAdoption"] == "not_applied"

    # Calibrate threshold strictly on val_slider
    thr, val_f1 = _best_f1_threshold(rs_val, val_y)
    thr_payload = {
        "schemaVersion": "nn-slider-thresholds.v1",
        "modelId": "mac-slider-v1",
        "calibrationSource": "val_slider",
        "valF1": val_f1,
        "thresholds": {"slider": thr},
    }
    OUT_THR.write_text(json.dumps(thr_payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    val_eval = _eval_split(val_frames, OUT_WEIGHT, thr, feats_by_id)
    blind_eval = _eval_split(blind_frames, OUT_WEIGHT, thr, feats_by_id)

    # Render blind dark-theme visualization (wb_main_dark + wb_extra_dark)
    tiles = []
    for fr, pf in zip(blind_frames, blind_eval["perFrame"]):
        vis = cv2.imread(str(paths.resolve_repo_path(fr["path"])))
        for fb in pf["fpBoxes"]:
            x, y, w, h = fb
            cv2.rectangle(vis, (x, y), (x + w, y + h), (0, 0, 255), 2)
        for tb in pf["tpBoxes"]:
            x, y, w, h = tb["bbox"]
            col = (0, 180, 255) if tb["disabled"] else (0, 220, 0)
            cv2.rectangle(vis, (x, y), (x + w, y + h), col, 2)
            for th in tb["thumbs"]:
                cv2.circle(vis, (int(th["x"]), int(th["y"])), 9, (255, 220, 0), 2)
                cv2.circle(vis, (int(th["x"]), int(th["y"])), 2, (0, 0, 255), -1)
        tag = f"{fr['id']} (blind dark) | hit={pf['hit']}/{pf['gt']} fp={pf['fp']}"
        cv2.rectangle(vis, (0, 0), (vis.shape[1], 28), (18, 18, 18), -1)
        cv2.putText(vis, tag, (10, 20), cv2.FONT_HERSHEY_SIMPLEX, 0.62, (255, 255, 255), 1, cv2.LINE_AA)
        tiles.append(cv2.resize(vis, (640, 400)))
    grid = np.hstack(tiles)
    OUT_VIZ.parent.mkdir(parents=True, exist_ok=True)
    cv2.imwrite(str(OUT_VIZ), grid)

    report = {
        "schemaVersion": "nn-slider-v1-eval-report.v1",
        "modelPath": str(OUT_WEIGHT.relative_to(paths.REPO_ROOT)),
        "pcaUsed": PCA_REL,
        "untouchedExistingModels": 24,
        "rustInfo": info_json,
        "rustParityMaxAbsDiff": max_diff,
        "vitStats": {"cacheHits": tot_hits, "newCalls": tot_calls, "sec": vit_sec},
        "trainStats": {
            "posCount": int(len(X_pos)),
            "negCount": int(len(X_neg)),
            "round2HardNegAdded": int(len(hard_idx)),
            "elapsedMs": total_ms,
        },
        "threshold": thr,
        "valF1": val_f1,
        "valEval": {k: v for k, v in val_eval.items() if k != "perFrame"},
        "blindEval": blind_eval,
        "vizPath": str(OUT_VIZ.relative_to(paths.REPO_ROOT)),
    }
    OUT_REPORT.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(report, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
