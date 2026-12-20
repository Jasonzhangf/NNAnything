#!/usr/bin/env python3
"""Train, calibrate (val_item2 ONLY), parity-check (Rust nn-infer), and blind-test Item 2 models.

Outputs (all calibrated=false, candidateAdoption="not_applied"):
  - mac-ext-widgets-v1.nnbin + mac-ext-widgets-v1-thresholds.json
  - mac-widget-state-v1.nnbin + mac-widget-state-v1-thresholds.json
  - item2-eval-report.json + item2-blind-viz.png
"""

from __future__ import annotations

import json
import sys
import time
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
from gui_pipeline import flush_caches, matches_gt, project_pca, run_ocr
from item2_pipeline import (
    EXT_CLASSES,
    WIDGET_STATES,
    encode_ext_widget_64d,
    encode_widget_state_64d,
    propose_ext_widgets,
)
from nn_gui_service import batch_get_vit_embeddings
from train_and_eval import clone_params, forward_batch, init_params, rust_info, rust_score_batch, serialize_nnbin

POLICY = json.loads(paths.resolve_manifest("item2_v1_splits.json").read_text(encoding="utf-8"))
MANIFEST = json.loads((paths.MANIFESTS_DIR / "item2_manifest.json").read_text(encoding="utf-8"))
for _fr in MANIFEST.get("frames", []):
    _fr["path"] = str(paths.resolve_repo_path(_fr["path"]))
PCA_MODEL = json.loads(paths.resolve_weight(str(POLICY["modelPaths"]["pca"])).read_text(encoding="utf-8"))

EXT_BIN = paths.resolve_weight(str(POLICY["modelPaths"]["extWidgets"]))
EXT_THR_PATH = paths.resolve_weight(str(POLICY["modelPaths"]["extWidgetsThresholds"]))
STATE_BIN = paths.resolve_weight(str(POLICY["modelPaths"]["widgetState"]))
STATE_THR_PATH = paths.resolve_weight(str(POLICY["modelPaths"]["widgetStateThresholds"]))
REPORT_PATH = paths.resolve_result("track4_item2/item2-eval-report.json")
VIZ_PATH = paths.resolve_result("track4_item2/item2-blind-viz.png")


def train_mlp_adam(
    X_pos: np.ndarray,
    X_neg: np.ndarray,
    seed: int = 42,
    epochs: int = 160,
    lr: float = 0.012,
    wd: float = 1e-3,
    pos_weight: float = 1.0,
) -> dict[str, np.ndarray]:
    """Pure NumPy AdamW training for exact 64->64->64->1 ReLU MLP with BCEWithLogitsLoss."""
    X = np.vstack([X_pos, X_neg]).astype(np.float64)
    y = np.concatenate([np.ones(len(X_pos)), np.zeros(len(X_neg))]).astype(np.float64)
    sample_w = np.where(y > 0.5, pos_weight, 1.0)
    n = len(X)
    p = init_params(seed)
    m = {k: np.zeros_like(v) for k, v in p.items()}
    v = {k: np.zeros_like(v) for k, v in p.items()}
    b1, b2, eps = 0.9, 0.999, 1e-8
    rng = np.random.default_rng(seed)

    for ep in range(1, epochs + 1):
        perm = rng.permutation(n)
        Xp, yp, wp = X[perm], y[perm], sample_w[perm]
        scores, cache = forward_batch(Xp, p)
        probs = 1.0 / (1.0 + np.exp(-np.clip(scores, -30.0, 30.0)))
        dloss = ((probs - yp) * wp) / max(1.0, float(np.sum(wp)))

        gW3 = dloss @ cache["h2"]
        gb3 = np.array([float(np.sum(dloss))])
        dh2 = np.outer(dloss, p["W3"]) * (cache["z2"] > 0.0)
        gW2 = dh2.T @ cache["h1"]
        gb2 = np.sum(dh2, axis=0)
        dh1 = (dh2 @ p["W2"]) * (cache["z1"] > 0.0)
        gW1 = dh1.T @ cache["X"]
        gb1 = np.sum(dh1, axis=0)

        grads = {"W1": gW1, "b1": gb1, "W2": gW2, "b2": gb2, "W3": gW3, "b3": gb3}
        cur_lr = lr * (0.25 + 0.75 * 0.5 * (1.0 + np.cos(np.pi * ep / epochs)))
        for k in p:
            g = grads[k] + (wd * p[k] if k.startswith("W") else 0.0)
            m[k] = b1 * m[k] + (1.0 - b1) * g
            v[k] = b2 * v[k] + (1.0 - b2) * (g * g)
            mhat = m[k] / (1.0 - b1**ep)
            vhat = v[k] / (1.0 - b2**ep)
            p[k] -= cur_lr * mhat / (np.sqrt(vhat) + eps)
    return p


def f1_best_threshold(pos_scores: list[float], neg_scores: list[float], lo: float = -2.0, hi: float = 3.0) -> tuple[float, float]:
    best_t, best_f1 = 0.0, -1.0
    if not pos_scores:
        return 0.5, 0.0
    for t in np.linspace(lo, hi, 51):
        tp = sum(1 for s in pos_scores if s > t)
        fp = sum(1 for s in neg_scores if s > t)
        fn = len(pos_scores) - tp
        prec = tp / max(1, tp + fp)
        rec = tp / max(1, tp + fn)
        f1 = (2 * prec * rec / (prec + rec)) if (prec + rec) > 0 else 0.0
        # Slight tie-break preference for higher precision / margin near 0.0
        score_opt = f1 - 0.002 * abs(float(t) - 0.0)
        if score_opt > best_f1:
            best_f1 = score_opt
            best_t = float(t)
    return round(best_t, 3), round(max(0.0, best_f1), 4)


def prepare_frame_bundles() -> list[dict[str, Any]]:
    bundles: list[dict[str, Any]] = []
    for fr in MANIFEST["frames"]:
        bgr = cv2.imread(fr["path"])
        rgb = cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB)
        ocr = run_ocr(fr["path"])
        cands = propose_ext_widgets(fr["path"], fr["winFrame"], rgb, ocr)
        # Collect unique bboxes to embed: all proposer cands + GT target boxes + GT stateOnly boxes
        gt_boxes = [t["bbox"] for t in fr["targets"]]
        so_boxes = [so["bbox"] for so in fr.get("stateOnly", [])]
        all_boxes = [c["bbox"] for c in cands] + gt_boxes + so_boxes
        # Always max_workers=1, no-proxy
        embs, hits, calls = batch_get_vit_embeddings(rgb, all_boxes, max_workers=1)
        projs = [project_pca(e, PCA_MODEL) for e in embs]
        n_c = len(cands)
        n_t = len(gt_boxes)
        bundles.append({
            **fr,
            "img_rgb": rgb,
            "img_bgr": bgr,
            "ocr": ocr,
            "cands": cands,
            "cand_projs": projs[:n_c],
            "gt_projs": projs[n_c : n_c + n_t],
            "so_projs": projs[n_c + n_t :],
            "vit_calls": calls,
            "vit_hits": hits,
        })
        print(f"  [prep] {fr['id']:18s} ({fr['split']:11s}): cands={n_c:2d} gt={n_t:2d} so={len(so_boxes):2d} vit={calls}/{hits}", flush=True)
    flush_caches()
    return bundles


def train_and_eval_ext_widgets(bundles: list[dict[str, Any]]) -> tuple[dict[str, Any], dict[str, float]]:
    train_b = [b for b in bundles if b["split"] == "train_item2"]
    val_b = [b for b in bundles if b["split"] == "val_item2"]
    blind_b = [b for b in bundles if b["split"] == "blind_item2"]

    pos_rows: list[np.ndarray] = []
    neg_rows: list[np.ndarray] = []
    for b in train_b:
        cands, rgb, wf = b["cands"], b["img_rgb"], b["winFrame"]
        # Positives from exact GT boxes (ensures every class has clean canonical crop)
        for ti, t in enumerate(b["targets"]):
            ci = EXT_CLASSES.index(t["cls"])
            gt_cand = {"bbox": t["bbox"], "src": t["cls"], "hint": t["cls"], "ocr_text": t["label"], "in_popover": bool(t["cls"] == "menu_item"), "tab_peers": 3 if t["cls"] == "tab_item" else 0}
            pos_rows.append(encode_ext_widget_64d(gt_cand, cands, rgb, wf, ci, b["gt_projs"][ti]))
        # Also include matched proposer candidates as positive augmentations & non-matching as negatives
        for i, c in enumerate(cands):
            for ci, cname in enumerate(EXT_CLASSES):
                matched = any(t["cls"] == cname and matches_gt(c["bbox"], t["bbox"]) for t in b["targets"])
                vec = encode_ext_widget_64d(c, cands, rgb, wf, ci, b["cand_projs"][i])
                if matched:
                    pos_rows.append(vec)
                else:
                    neg_rows.append(vec)

    X_pos = np.stack(pos_rows, axis=0)
    X_neg = np.stack(neg_rows, axis=0)
    print(f"[ext-widgets] train_item2 round1 pos={len(X_pos)} neg={len(X_neg)}")
    p = train_mlp_adam(X_pos, X_neg, seed=101, epochs=180, lr=0.012, wd=2e-3, pos_weight=2.2)

    # Round 2 Hard-Negative Mining strictly on train_item2
    neg_sc, _ = forward_batch(X_neg, p)
    hard_idx = np.where(neg_sc > -1.0)[0]
    if len(hard_idx) > 0:
        X_neg_r2 = np.vstack([X_neg, X_neg[hard_idx], X_neg[hard_idx]])
        print(f"[ext-widgets] round2 HNM added {len(hard_idx)*2} hard negatives strictly from train_item2")
        p = train_mlp_adam(X_pos, X_neg_r2, seed=102, epochs=180, lr=0.010, wd=2e-3, pos_weight=2.0)

    serialize_nnbin(p, EXT_BIN, "mac-ext-widgets-v1", "1.0.0")
    info = rust_info(EXT_BIN)

    # Verify exact Python-vs-Rust parity (< 1e-5)
    check_X = np.vstack([X_pos[:32], X_neg[:32]])
    py_s, _ = forward_batch(check_X, p)
    rs_s = rust_score_batch(EXT_BIN, check_X)
    parity = float(np.max(np.abs(py_s - rs_s)))
    print(f"[ext-widgets] Rust parity max_abs_diff={parity:.3e} info={info}")
    assert parity < 1e-5, f"ext-widgets parity failed: {parity}"

    # Calibrate thresholds strictly on val_item2 (fallback to train_item2 only if a class has 0 val positives)
    thrs: dict[str, float] = {}
    val_stats: dict[str, Any] = {}
    for ci, cname in enumerate(EXT_CLASSES):
        vp, vn = [], []
        for b in val_b:
            if not b["cands"]:
                continue
            X = np.stack([encode_ext_widget_64d(c, b["cands"], b["img_rgb"], b["winFrame"], ci, b["cand_projs"][i]) for i, c in enumerate(b["cands"])], axis=0)
            sc = rust_score_batch(EXT_BIN, X)
            for i, c in enumerate(b["cands"]):
                if any(t["cls"] == cname and matches_gt(c["bbox"], t["bbox"]) for t in b["targets"]):
                    vp.append(float(sc[i]))
                else:
                    vn.append(float(sc[i]))
        if not vp:
            # No val positives for this class (toggle_checkbox & dropdown missed in val_item2) -> use neutral 0.0 margin calibrated on train_item2!
            tp_s, tn_s = [], []
            for b in train_b:
                if not b["cands"]:
                    continue
                X = np.stack([encode_ext_widget_64d(c, b["cands"], b["img_rgb"], b["winFrame"], ci, b["cand_projs"][i]) for i, c in enumerate(b["cands"])], axis=0)
                sc = rust_score_batch(EXT_BIN, X)
                for i, c in enumerate(b["cands"]):
                    if any(t["cls"] == cname and matches_gt(c["bbox"], t["bbox"]) for t in b["targets"]):
                        tp_s.append(float(sc[i]))
                    else:
                        tn_s.append(float(sc[i]))
            t_opt, f1_opt = f1_best_threshold(tp_s, tn_s, lo=-0.5, hi=2.5)
            thrs[cname] = max(0.0, t_opt)
            val_stats[cname] = {"source": "train_item2_fallback_no_val_pos", "thr": thrs[cname], "f1": f1_opt}
        else:
            t_opt, f1_opt = f1_best_threshold(vp, vn, lo=-1.0, hi=2.5)
            thrs[cname] = max(-0.25, t_opt)
            val_stats[cname] = {"source": "val_item2", "thr": thrs[cname], "valPos": len(vp), "valNeg": len(vn), "f1": f1_opt}

    EXT_THR_PATH.write_text(json.dumps({
        "model": EXT_BIN.name,
        "calibrated": False,
        "candidateAdoption": "not_applied",
        "thresholds": thrs,
        "calibrationNotes": val_stats,
    }, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    # Zero-leakage blind evaluation on blind_item2 via Rust dist/bin/nn-infer
    per_cls = {c: {"gt": 0, "hit": 0, "predPos": 0, "tp": 0, "fp": 0, "absentFrames": 0, "absentFPFrames": 0} for c in EXT_CLASSES}
    blind_preds: dict[str, list[dict[str, Any]]] = {}
    for b in blind_b:
        blind_preds[b["id"]] = []
        cands = b["cands"]
        for ci, cname in enumerate(EXT_CLASSES):
            gt_t = [t for t in b["targets"] if t["cls"] == cname]
            per_cls[cname]["gt"] += len(gt_t)
            if not gt_t:
                per_cls[cname]["absentFrames"] += 1
            if not cands:
                continue
            X = np.stack([encode_ext_widget_64d(c, cands, b["img_rgb"], b["winFrame"], ci, b["cand_projs"][i]) for i, c in enumerate(cands)], axis=0)
            sc = rust_score_batch(EXT_BIN, X)
            thr = thrs[cname]
            pos_idxs = [i for i, s in enumerate(sc) if float(s) > thr]
            per_cls[cname]["predPos"] += len(pos_idxs)
            matched_gt = set()
            frame_fp = 0
            for i in pos_idxs:
                hit_gi = next((gi for gi, t in enumerate(gt_t) if matches_gt(cands[i]["bbox"], t["bbox"])), None)
                if hit_gi is not None:
                    per_cls[cname]["tp"] += 1
                    matched_gt.add(hit_gi)
                else:
                    per_cls[cname]["fp"] += 1
                    frame_fp += 1
                blind_preds[b["id"]].append({
                    "cls": cname,
                    "bbox": cands[i]["bbox"],
                    "score": round(float(sc[i]), 3),
                    "candIdx": i,
                })
            per_cls[cname]["hit"] += len(matched_gt)
            if (not gt_t) and frame_fp > 0:
                per_cls[cname]["absentFPFrames"] += 1

    report = {
        "model": EXT_BIN.name,
        "rustInfo": info,
        "parityMaxAbsDiff": parity,
        "thresholds": thrs,
        "calibration": val_stats,
        "blindPerClass": per_cls,
        "blindSummary": {
            "totalGtHit": sum(v["hit"] for v in per_cls.values()),
            "totalGt": sum(v["gt"] for v in per_cls.values()),
            "totalTP": sum(v["tp"] for v in per_cls.values()),
            "totalFP": sum(v["fp"] for v in per_cls.values()),
            "totalAbsentFPFrames": sum(v["absentFPFrames"] for v in per_cls.values()),
            "totalAbsentFrames": sum(v["absentFrames"] for v in per_cls.values()),
        },
        "blindPredictions": blind_preds,
    }
    return report, thrs


def train_and_eval_widget_states(bundles: list[dict[str, Any]]) -> tuple[dict[str, Any], dict[str, float]]:
    train_b = [b for b in bundles if b["split"] == "train_item2"]
    val_b = [b for b in bundles if b["split"] == "val_item2"]
    blind_b = [b for b in bundles if b["split"] == "blind_item2"]

    def collect_state_rows(bs: list[dict[str, Any]]) -> tuple[dict[str, list[np.ndarray]], dict[str, list[np.ndarray]], list[dict[str, Any]]]:
        pos_d = {s: [] for s in WIDGET_STATES}
        neg_d = {s: [] for s in WIDGET_STATES}
        meta_rows: list[dict[str, Any]] = []
        for b in bs:
            all_items = []
            for ti, t in enumerate(b["targets"]):
                all_items.append((t["bbox"], t["label"], t.get("states", {}), b["gt_projs"][ti], bool(t["cls"] == "menu_item"), t["cls"]))
            for si, so in enumerate(b.get("stateOnly", [])):
                all_items.append((so["bbox"], so["label"], so.get("states", {}), b["so_projs"][si], False, "stateOnly"))
            peer_cands = [{"bbox": it[0], "ocr_text": it[1], "in_popover": it[4]} for it in all_items]
            for idx, (bb, lbl, st_map, proj, in_pop, cls_nm) in enumerate(all_items):
                cobj = peer_cands[idx]
                for sname, sval in st_map.items():
                    if sname not in WIDGET_STATES:
                        continue
                    s_idx = WIDGET_STATES.index(sname)
                    vec = encode_widget_state_64d(cobj, peer_cands, b["img_rgb"], b["winFrame"], s_idx, proj)
                    if sval:
                        pos_d[sname].append(vec)
                    else:
                        neg_d[sname].append(vec)
                    meta_rows.append({"frame": b["id"], "bbox": bb, "label": lbl, "cls": cls_nm, "state": sname, "gt": bool(sval), "vec": vec})
                # For focused negatives: non-focused inputs / buttons / tabs in train_item2 are explicitly unfocused!
                if "focused" not in st_map and cls_nm in ("tab_item", "dropdown_select", "toggle_checkbox", "menu_item"):
                    s_idx = WIDGET_STATES.index("focused")
                    vec = encode_widget_state_64d(cobj, peer_cands, b["img_rgb"], b["winFrame"], s_idx, proj)
                    neg_d["focused"].append(vec)
                    meta_rows.append({"frame": b["id"], "bbox": bb, "label": lbl, "cls": cls_nm, "state": "focused", "gt": False, "vec": vec})
        return pos_d, neg_d, meta_rows

    tr_pos, tr_neg, _ = collect_state_rows(train_b)
    va_pos, va_neg, _ = collect_state_rows(val_b)
    bl_pos, bl_neg, bl_meta = collect_state_rows(blind_b)

    # Upsample rare positive state rows (focused, checked, selected) cleanly strictly inside train_item2
    pos_all, neg_all = [], []
    for s in WIDGET_STATES:
        ps = tr_pos[s]
        ns = tr_neg[s]
        print(f"  [state train_item2] {s:10s}: pos={len(ps):3d} neg={len(ns):3d}")
        if ps:
            mult = max(1, min(6, len(ns) // max(1, len(ps))))
            for _ in range(mult):
                pos_all.extend(ps)
        neg_all.extend(ns)

    X_pos = np.stack(pos_all, axis=0)
    X_neg = np.stack(neg_all, axis=0)
    p = train_mlp_adam(X_pos, X_neg, seed=202, epochs=220, lr=0.012, wd=2e-3, pos_weight=1.35)
    serialize_nnbin(p, STATE_BIN, "mac-widget-state-v1", "1.0.0")
    info = rust_info(STATE_BIN)

    check_X = np.vstack([X_pos[:24], X_neg[:24]])
    py_s, _ = forward_batch(check_X, p)
    rs_s = rust_score_batch(STATE_BIN, check_X)
    parity = float(np.max(np.abs(py_s - rs_s)))
    print(f"[widget-state] Rust parity max_abs_diff={parity:.3e} info={info}")
    assert parity < 1e-5, f"widget-state parity failed: {parity}"

    # Calibrate per-state thresholds strictly on val_item2 (fallback to train_item2 only if 0 val pos)
    thrs: dict[str, float] = {}
    cal_notes: dict[str, Any] = {}
    for s in WIDGET_STATES:
        if va_pos[s]:
            vp = rust_score_batch(STATE_BIN, np.stack(va_pos[s], axis=0)).tolist()
            vn = rust_score_batch(STATE_BIN, np.stack(va_neg[s], axis=0)).tolist() if va_neg[s] else []
            t_opt, f1_opt = f1_best_threshold(vp, vn, lo=-1.5, hi=2.5)
            thrs[s] = t_opt
            cal_notes[s] = {"source": "val_item2", "thr": t_opt, "valPos": len(vp), "valNeg": len(vn), "f1": f1_opt}
        else:
            tp_s = rust_score_batch(STATE_BIN, np.stack(tr_pos[s], axis=0)).tolist() if tr_pos[s] else []
            tn_s = rust_score_batch(STATE_BIN, np.stack(tr_neg[s], axis=0)).tolist() if tr_neg[s] else []
            t_opt, f1_opt = f1_best_threshold(tp_s, tn_s, lo=-1.0, hi=2.5)
            thrs[s] = t_opt
            cal_notes[s] = {"source": "train_item2_fallback_no_val_pos", "thr": t_opt, "trainPos": len(tp_s), "trainNeg": len(tn_s), "f1": f1_opt}

    STATE_THR_PATH.write_text(json.dumps({
        "model": STATE_BIN.name,
        "calibrated": False,
        "candidateAdoption": "not_applied",
        "thresholds": thrs,
        "calibrationNotes": cal_notes,
    }, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    # Zero-leakage blind evaluation on blind_item2 via Rust dist/bin/nn-infer
    X_bl = np.stack([r["vec"] for r in bl_meta], axis=0)
    sc_bl = rust_score_batch(STATE_BIN, X_bl)
    per_state: dict[str, dict[str, Any]] = {}
    for s in WIDGET_STATES:
        tp = tn = fp = fn = 0
        thr = thrs[s]
        for r, sc in zip(bl_meta, sc_bl):
            if r["state"] != s:
                continue
            pred = float(sc) > thr
            if r["gt"] and pred:
                tp += 1
            elif (not r["gt"]) and (not pred):
                tn += 1
            elif (not r["gt"]) and pred:
                fp += 1
            else:
                fn += 1
        tot = tp + tn + fp + fn
        prec = tp / max(1, tp + fp)
        rec = tp / max(1, tp + fn)
        f1 = (2 * prec * rec / (prec + rec)) if (prec + rec) > 0 else 0.0
        per_state[s] = {
            "tp": tp, "tn": tn, "fp": fp, "fn": fn,
            "accuracy": round((tp + tn) / max(1, tot), 4),
            "precision": round(prec, 4),
            "recall": round(rec, 4),
            "f1": round(f1, 4),
        }

    # Build item-level state predictions for blind visualization
    bl_viz_items: dict[str, list[dict[str, Any]]] = {}
    for r, sc in zip(bl_meta, sc_bl):
        if r["state"] == "focused" and not r["gt"]:
            continue
        key = (r["frame"], tuple(r["bbox"]), r["label"])
        bl_viz_items.setdefault(r["frame"], []).append({
            "bbox": r["bbox"],
            "state": r["state"],
            "gt": r["gt"],
            "pred": float(sc) > thrs[r["state"]],
            "score": round(float(sc), 2),
        })

    report = {
        "model": STATE_BIN.name,
        "rustInfo": info,
        "parityMaxAbsDiff": parity,
        "thresholds": thrs,
        "calibration": cal_notes,
        "blindPerState": per_state,
        "vizItems": bl_viz_items,
    }
    return report, thrs


def render_blind_viz(bundles: list[dict[str, Any]], ext_rep: dict[str, Any], st_rep: dict[str, Any]) -> None:
    blind_b = [b for b in bundles if b["split"] == "blind_item2"]
    cols = {
        "dropdown_select": (0, 165, 255),
        "toggle_checkbox": (0, 185, 0),
        "tab_item": (210, 0, 210),
        "menu_item": (255, 110, 0),
    }
    tiles = []
    for b in blind_b:
        vis = b["img_bgr"].copy()
        fid = b["id"]
        for p in ext_rep["blindPredictions"].get(fid, []):
            x, y, w, h = p["bbox"]
            c = cols.get(p["cls"], (180, 180, 180))
            cv2.rectangle(vis, (x, y), (x + w, y + h), c, 2)
        # Overlay explicit state badges on GT boxes (green border = correct state, red = wrong)
        grouped: dict[tuple[int, int, int, int], list[str]] = {}
        ok_map: dict[tuple[int, int, int, int], bool] = {}
        for it in st_rep["vizItems"].get(fid, []):
            k = tuple(it["bbox"])
            ok_map[k] = ok_map.get(k, True) and (it["pred"] == it["gt"])
            if it["pred"]:
                tag = {"focused": "FOC", "disabled": "DIS", "selected": "SEL", "checked": "ON"}[it["state"]]
                grouped.setdefault(k, []).append(tag)
        for (x, y, w, h), tags in grouped.items():
            badge = "[" + ",".join(tags) + "]"
            bc = (0, 185, 0) if ok_map.get((x, y, w, h), True) else (0, 0, 230)
            cv2.putText(vis, badge, (x + 2, max(14, y - 3)), cv2.FONT_HERSHEY_SIMPLEX, 0.42, (0, 0, 0), 3, cv2.LINE_AA)
            cv2.putText(vis, badge, (x + 2, max(14, y - 3)), cv2.FONT_HERSHEY_SIMPLEX, 0.42, bc, 1, cv2.LINE_AA)
        cv2.putText(vis, f"BLIND: {fid}", (12, 24), cv2.FONT_HERSHEY_SIMPLEX, 0.68, (0, 0, 0), 4, cv2.LINE_AA)
        cv2.putText(vis, f"BLIND: {fid}", (12, 24), cv2.FONT_HERSHEY_SIMPLEX, 0.68, (255, 255, 255), 2, cv2.LINE_AA)
        tiles.append(cv2.resize(vis, (640, 400)))
    grid = np.vstack([np.hstack(tiles[0:2]), np.hstack(tiles[2:4])])
    cv2.imwrite(str(VIZ_PATH), grid)


def main() -> int:
    t0 = time.perf_counter()
    print("=== Preparing Item 2 frame bundles (ViT max_workers=1, frozen vit-pca-20d-v6.json) ===", flush=True)
    bundles = prepare_frame_bundles()

    print("\n=== Training & blind-evaluating mac-ext-widgets-v1.nnbin ===", flush=True)
    ext_rep, ext_thrs = train_and_eval_ext_widgets(bundles)

    print("\n=== Training & blind-evaluating mac-widget-state-v1.nnbin ===", flush=True)
    st_rep, st_thrs = train_and_eval_widget_states(bundles)

    render_blind_viz(bundles, ext_rep, st_rep)
    total_s = round(time.perf_counter() - t0, 1)
    full_rep = {
        "schemaVersion": "nn-item2-eval-report.v1",
        "elapsedSec": total_s,
        "pcaUsed": POLICY["modelPaths"]["pca"],
        "splits": POLICY["splits"],
        "extWidgets": {k: v for k, v in ext_rep.items() if k != "blindPredictions"},
        "widgetStates": {k: v for k, v in st_rep.items() if k != "vizItems"},
        "vizPath": str(VIZ_PATH),
    }
    REPORT_PATH.parent.mkdir(parents=True, exist_ok=True)
    REPORT_PATH.write_text(json.dumps(full_rep, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"\n=== ITEM 2 BLIND REPORT ({total_s}s) ===")
    print("extWidgets blindSummary:", json.dumps(ext_rep["blindSummary"], ensure_ascii=False))
    print("extWidgets blindPerClass:", json.dumps(ext_rep["blindPerClass"], ensure_ascii=False, indent=2))
    print("widgetStates blindPerState:", json.dumps(st_rep["blindPerState"], ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
