#!/usr/bin/env python3
"""Train Item 2 v2 (ONLY Head 3 ext_widgets & Head 4 widget_state) with modular partial update.

Leaves Head 1 (mac-coarse-v4.nnbin), Head 2 (mac-fine-input-v4 / mac-fine-button-v4),
WeChat (mac-base-wechat-v2.nnbin), frozen PCA (vit-pca-20d-v6.json), and v1 weights 100% UNTOUCHED.

Trains & compares BOTH modes strictly on `val_item2_v2` (zero blind peeking for selection!),
then evaluates `v1` vs `v2_warm_anchor` vs `v2_full_head` side-by-side on unchanged `blind_item2`
via Rust `dist/bin/nn-infer` (asserting parity < 1e-5).
"""

from __future__ import annotations

import argparse
import json
import sys
import tempfile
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
from gui_pipeline import flush_caches, matches_gt, project_pca, run_ocr
from item2_pipeline import (
    EXT_CLASSES,
    WIDGET_STATES,
    encode_ext_widget_64d,
    encode_widget_state_64d,
    propose_ext_widgets,
)
from nn_gui_service import batch_get_vit_embeddings
from train_and_eval import forward_batch, rust_info, rust_score_batch, serialize_nnbin
from update_head import train_head_single

MANIFEST_V2 = paths.MANIFESTS_DIR / "item2_v2_manifest.json"
PCA_PATH = paths.resolve_weight("track2_hierarchical/pca/vit-pca-20d-v6.json")

EXT_V1_BIN = paths.resolve_weight("track4_item2/mac-ext-widgets-v1.nnbin")
EXT_V1_THR = paths.resolve_weight("track4_item2/mac-ext-widgets-v1-thresholds.json")
STATE_V1_BIN = paths.resolve_weight("track4_item2/mac-widget-state-v1.nnbin")
STATE_V1_THR = paths.resolve_weight("track4_item2/mac-widget-state-v1-thresholds.json")

EXT_V2_BIN = paths.resolve_weight("track4_item2/mac-ext-widgets-v2.nnbin")
EXT_V2_THR = paths.resolve_weight("track4_item2/mac-ext-widgets-v2-thresholds.json")
STATE_V2_BIN = paths.resolve_weight("track4_item2/mac-widget-state-v2.nnbin")
STATE_V2_THR = paths.resolve_weight("track4_item2/mac-widget-state-v2-thresholds.json")

REPORT_PATH = paths.resolve_result("track4_item2/item2-v2-eval-report.json")
VIZ_PATH = paths.resolve_result("track4_item2/item2-v2-blind-viz.png")


def f1_best_threshold(pos_s: list[float], neg_s: list[float], lo: float = -1.5, hi: float = 2.5) -> tuple[float, float]:
    if not pos_s:
        return 0.5, 0.0
    best_t, best_score, best_f1 = 0.0, -1e9, 0.0
    for t in np.linspace(lo, hi, 41):
        tp = sum(1 for s in pos_s if s > t)
        fp = sum(1 for s in neg_s if s > t)
        fn = len(pos_s) - tp
        prec = tp / max(1, tp + fp)
        rec = tp / max(1, tp + fn)
        f1 = (2 * prec * rec / (prec + rec)) if (prec + rec) > 0 else 0.0
        opt = f1 - 0.002 * abs(float(t) - 0.0)
        if opt > best_score:
            best_score, best_t, best_f1 = opt, float(t), f1
    return round(best_t, 3), round(best_f1, 4)


def prepare_bundles(manifest: dict[str, Any], pca_model: dict[str, Any]) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    t0 = time.perf_counter()
    bundles: list[dict[str, Any]] = []
    tot_calls = 0
    tot_hits = 0
    for fr in manifest["frames"]:
        abs_p = str(paths.resolve_repo_path(fr["path"]))
        bgr = cv2.imread(abs_p)
        if bgr is None:
            raise FileNotFoundError(abs_p)
        rgb = cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB)
        ocr = run_ocr(abs_p)
        cands = propose_ext_widgets(abs_p, fr["winFrame"], rgb, ocr)
        gt_boxes = [t["bbox"] for t in fr["targets"]]
        so_boxes = [so["bbox"] for so in fr.get("stateOnly", [])]
        all_boxes = [c["bbox"] for c in cands] + gt_boxes + so_boxes
        embs, hits, calls = batch_get_vit_embeddings(rgb, all_boxes, max_workers=1)
        tot_calls += calls
        tot_hits += hits
        projs = [project_pca(e, pca_model) for e in embs]
        nc, nt = len(cands), len(gt_boxes)
        bundles.append({
            **fr,
            "abs_path": abs_p,
            "img_bgr": bgr,
            "img_rgb": rgb,
            "cands": cands,
            "cand_projs": projs[:nc],
            "gt_projs": projs[nc : nc + nt],
            "so_projs": projs[nc + nt :],
        })
        print(f"  [prep] {fr['id']:28s} ({fr['split']:14s}) cands={nc:2d} gt={nt:2d} so={len(so_boxes):2d} newVit={calls} hit={hits}", flush=True)
    flush_caches()
    return bundles, {"newVitCalls": tot_calls, "vitCacheHits": tot_hits, "vitExtractSec": round(time.perf_counter() - t0, 2)}


def _build_ext_train_arrays(train_b: list[dict[str, Any]]) -> tuple[np.ndarray, np.ndarray]:
    pos_rows, neg_rows = [], []
    for b in train_b:
        cands, rgb, wf = b["cands"], b["img_rgb"], b["winFrame"]
        for ti, t in enumerate(b["targets"]):
            ci = EXT_CLASSES.index(t["cls"])
            gt_cand = {
                "bbox": t["bbox"],
                "src": t["cls"],
                "hint": t["cls"],
                "ocr_text": t["label"],
                "in_popover": bool(t["cls"] == "menu_item"),
                "tab_peers": 3 if t["cls"] == "tab_item" else 0,
            }
            pos_rows.append(encode_ext_widget_64d(gt_cand, cands, rgb, wf, ci, b["gt_projs"][ti]))
        for i, c in enumerate(cands):
            for ci, cname in enumerate(EXT_CLASSES):
                matched = any(t["cls"] == cname and matches_gt(c["bbox"], t["bbox"]) for t in b["targets"])
                vec = encode_ext_widget_64d(c, cands, rgb, wf, ci, b["cand_projs"][i])
                if matched:
                    pos_rows.append(vec)
                else:
                    neg_rows.append(vec)
    return np.stack(pos_rows, axis=0), np.stack(neg_rows, axis=0)


def _calibrate_ext(model_path: Path, val_b: list[dict[str, Any]]) -> tuple[dict[str, float], float, dict[str, Any]]:
    thrs: dict[str, float] = {}
    notes: dict[str, Any] = {}
    f1s: list[float] = []
    for ci, cname in enumerate(EXT_CLASSES):
        vp, vn = [], []
        for b in val_b:
            if not b["cands"]:
                continue
            X = np.stack([encode_ext_widget_64d(c, b["cands"], b["img_rgb"], b["winFrame"], ci, b["cand_projs"][i]) for i, c in enumerate(b["cands"])], axis=0)
            sc = rust_score_batch(model_path, X)
            for i, c in enumerate(b["cands"]):
                if any(t["cls"] == cname and matches_gt(c["bbox"], t["bbox"]) for t in b["targets"]):
                    vp.append(float(sc[i]))
                else:
                    vn.append(float(sc[i]))
        t_opt, f1_opt = f1_best_threshold(vp, vn, lo=-1.0, hi=2.5)
        thrs[cname] = t_opt
        f1s.append(f1_opt)
        notes[cname] = {"source": "val_item2_v2", "thr": t_opt, "valPos": len(vp), "valNeg": len(vn), "f1": f1_opt}
    return thrs, round(float(np.mean(f1s)), 4), notes


def _eval_ext_blind(model_path: Path, thrs: dict[str, float], blind_b: list[dict[str, Any]]) -> tuple[dict[str, Any], dict[str, list[dict[str, Any]]]]:
    per_cls = {c: {"gt": 0, "hit": 0, "tp": 0, "fp": 0, "absentFrames": 0, "absentFPFrames": 0} for c in EXT_CLASSES}
    preds: dict[str, list[dict[str, Any]]] = {}
    for b in blind_b:
        preds[b["id"]] = []
        cands = b["cands"]
        for ci, cname in enumerate(EXT_CLASSES):
            gt_t = [t for t in b["targets"] if t["cls"] == cname]
            per_cls[cname]["gt"] += len(gt_t)
            if not gt_t:
                per_cls[cname]["absentFrames"] += 1
            if not cands:
                continue
            X = np.stack([encode_ext_widget_64d(c, cands, b["img_rgb"], b["winFrame"], ci, b["cand_projs"][i]) for i, c in enumerate(cands)], axis=0)
            sc = rust_score_batch(model_path, X)
            thr = thrs[cname]
            matched_gt = set()
            frame_fp = 0
            for i, s in enumerate(sc):
                if float(s) <= thr:
                    continue
                gi = next((g for g, t in enumerate(gt_t) if matches_gt(cands[i]["bbox"], t["bbox"])), None)
                if gi is not None:
                    per_cls[cname]["tp"] += 1
                    matched_gt.add(gi)
                else:
                    per_cls[cname]["fp"] += 1
                    frame_fp += 1
                preds[b["id"]].append({"cls": cname, "bbox": cands[i]["bbox"], "score": round(float(s), 3)})
            per_cls[cname]["hit"] += len(matched_gt)
            if (not gt_t) and frame_fp > 0:
                per_cls[cname]["absentFPFrames"] += 1
    summary = {
        "totalGtHit": sum(v["hit"] for v in per_cls.values()),
        "totalGt": sum(v["gt"] for v in per_cls.values()),
        "totalTP": sum(v["tp"] for v in per_cls.values()),
        "totalFP": sum(v["fp"] for v in per_cls.values()),
        "totalAbsentFPFrames": sum(v["absentFPFrames"] for v in per_cls.values()),
        "totalAbsentFrames": sum(v["absentFrames"] for v in per_cls.values()),
    }
    return {"perClass": per_cls, "summary": summary}, preds


def _collect_state_rows(bs: list[dict[str, Any]]) -> tuple[dict[str, list[np.ndarray]], dict[str, list[np.ndarray]], list[dict[str, Any]]]:
    pos_d = {s: [] for s in WIDGET_STATES}
    neg_d = {s: [] for s in WIDGET_STATES}
    meta: list[dict[str, Any]] = []
    for b in bs:
        all_items = []
        for ti, t in enumerate(b["targets"]):
            all_items.append((t["bbox"], t["label"], t.get("states", {}), b["gt_projs"][ti], bool(t["cls"] == "menu_item"), t["cls"]))
        for si, so in enumerate(b.get("stateOnly", [])):
            all_items.append((so["bbox"], so["label"], so.get("states", {}), b["so_projs"][si], False, "stateOnly"))
        peer_cands = [{"bbox": it[0], "ocr_text": it[1], "in_popover": it[4]} for it in all_items]
        for idx, (bb, lbl, st_map, proj, _in_pop, cls_nm) in enumerate(all_items):
            cobj = peer_cands[idx]
            for sname, sval in st_map.items():
                if sname not in WIDGET_STATES:
                    continue
                s_idx = WIDGET_STATES.index(sname)
                vec = encode_widget_state_64d(cobj, peer_cands, b["img_rgb"], b["winFrame"], s_idx, proj)
                (pos_d[sname] if sval else neg_d[sname]).append(vec)
                meta.append({"frame": b["id"], "bbox": bb, "label": lbl, "cls": cls_nm, "state": sname, "gt": bool(sval), "vec": vec})
            if "focused" not in st_map and cls_nm in ("tab_item", "dropdown_select", "toggle_checkbox", "menu_item"):
                s_idx = WIDGET_STATES.index("focused")
                vec = encode_widget_state_64d(cobj, peer_cands, b["img_rgb"], b["winFrame"], s_idx, proj)
                neg_d["focused"].append(vec)
                meta.append({"frame": b["id"], "bbox": bb, "label": lbl, "cls": cls_nm, "state": "focused", "gt": False, "vec": vec})
    return pos_d, neg_d, meta


def _calibrate_state(model_path: Path, va_pos: dict[str, list[np.ndarray]], va_neg: dict[str, list[np.ndarray]], tr_pos: dict[str, list[np.ndarray]], tr_neg: dict[str, list[np.ndarray]]) -> tuple[dict[str, float], float, dict[str, Any]]:
    thrs: dict[str, float] = {}
    notes: dict[str, Any] = {}
    f1s: list[float] = []
    for s in WIDGET_STATES:
        if va_pos[s]:
            vp = rust_score_batch(model_path, np.stack(va_pos[s], axis=0)).tolist()
            vn = rust_score_batch(model_path, np.stack(va_neg[s], axis=0)).tolist() if va_neg[s] else []
            t_opt, f1_opt = f1_best_threshold(vp, vn, lo=-1.5, hi=2.5)
            thrs[s] = t_opt
            f1s.append(f1_opt)
            notes[s] = {"source": "val_item2_v2", "thr": t_opt, "valPos": len(vp), "valNeg": len(vn), "f1": f1_opt}
        else:
            tp_s = rust_score_batch(model_path, np.stack(tr_pos[s], axis=0)).tolist() if tr_pos[s] else []
            tn_s = rust_score_batch(model_path, np.stack(tr_neg[s], axis=0)).tolist() if tr_neg[s] else []
            t_opt, f1_opt = f1_best_threshold(tp_s, tn_s, lo=-1.0, hi=2.5)
            thrs[s] = t_opt
            notes[s] = {"source": "train_item2_v2_fallback_no_val_pos", "thr": t_opt, "trainPos": len(tp_s), "trainNeg": len(tn_s), "f1": f1_opt}
    return thrs, round(float(np.mean(f1s)) if f1s else 0.0, 4), notes


def _eval_state_blind(model_path: Path, thrs: dict[str, float], bl_meta: list[dict[str, Any]]) -> tuple[dict[str, Any], dict[str, list[dict[str, Any]]]]:
    X_bl = np.stack([r["vec"] for r in bl_meta], axis=0)
    sc_bl = rust_score_batch(model_path, X_bl)
    per_state: dict[str, Any] = {}
    viz: dict[str, list[dict[str, Any]]] = {}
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
        per_state[s] = {"tp": tp, "tn": tn, "fp": fp, "fn": fn, "accuracy": round((tp + tn) / max(1, tot), 4), "precision": round(prec, 4), "recall": round(rec, 4), "f1": round(f1, 4)}
    for r, sc in zip(bl_meta, sc_bl):
        if r["state"] == "focused" and not r["gt"]:
            continue
        viz.setdefault(r["frame"], []).append({"bbox": r["bbox"], "state": r["state"], "gt": r["gt"], "pred": float(sc) > thrs[r["state"]]})
    return per_state, viz


def render_blind_viz(blind_b: list[dict[str, Any]], ext_preds: dict[str, list[dict[str, Any]]], st_viz: dict[str, list[dict[str, Any]]]) -> None:
    cols = {"dropdown_select": (0, 165, 255), "toggle_checkbox": (0, 185, 0), "tab_item": (210, 0, 210), "menu_item": (255, 110, 0)}
    tiles = []
    for b in blind_b:
        vis = b["img_bgr"].copy()
        fid = b["id"]
        for p in ext_preds.get(fid, []):
            x, y, w, h = p["bbox"]
            cv2.rectangle(vis, (x, y), (x + w, y + h), cols.get(p["cls"], (180, 180, 180)), 2)
        grouped: dict[tuple[int, int, int, int], list[str]] = {}
        ok_map: dict[tuple[int, int, int, int], bool] = {}
        for it in st_viz.get(fid, []):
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
        cv2.putText(vis, f"BLIND v2: {fid}", (12, 24), cv2.FONT_HERSHEY_SIMPLEX, 0.65, (0, 0, 0), 4, cv2.LINE_AA)
        cv2.putText(vis, f"BLIND v2: {fid}", (12, 24), cv2.FONT_HERSHEY_SIMPLEX, 0.65, (255, 255, 255), 2, cv2.LINE_AA)
        tiles.append(cv2.resize(vis, (640, 400)))
    VIZ_PATH.parent.mkdir(parents=True, exist_ok=True)
    cv2.imwrite(str(VIZ_PATH), np.vstack([np.hstack(tiles[0:2]), np.hstack(tiles[2:4])]))


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--only-head", choices=["both", "ext_widgets", "widget_state"], default="both")
    parser.add_argument("--mode", choices=["compare_both", "full_head", "warm_anchor"], default="compare_both")
    args = parser.parse_args()

    manifest = json.loads(MANIFEST_V2.read_text(encoding="utf-8"))
    pca_model = json.loads(PCA_PATH.read_text(encoding="utf-8"))
    print("=== Preparing item2-v2 bundles (reusing vit_cache.json + frozen vit-pca-20d-v6.json) ===", flush=True)
    bundles, vit_stats = prepare_bundles(manifest, pca_model)
    print("ViT stats:", vit_stats, flush=True)

    train_b = [b for b in bundles if b["split"] == "train_item2_v2"]
    val_b = [b for b in bundles if b["split"] == "val_item2_v2"]
    blind_b = [b for b in bundles if b["split"] == "blind_item2"]

    ext_v1_thr = json.loads(EXT_V1_THR.read_text(encoding="utf-8"))["thresholds"]
    st_v1_thr = json.loads(STATE_V1_THR.read_text(encoding="utf-8"))["thresholds"]

    modes = ["warm_anchor", "full_head"] if args.mode == "compare_both" else [args.mode]

    report: dict[str, Any] = {
        "schemaVersion": "nn-item2-v2-eval-report.v1",
        "untouchedHeads": ["mac-coarse-v4.nnbin", "mac-fine-input-v4.nnbin", "mac-fine-button-v4.nnbin", "mac-base-wechat-v2.nnbin"],
        "pcaUsed": "track2_hierarchical/pca/vit-pca-20d-v6.json",
        "vitStats": vit_stats,
        "splits": {k: len(v) for k, v in manifest["splits"].items()},
    }

    # --- HEAD 3: ext_widgets ---
    chosen_ext_preds: dict[str, list[dict[str, Any]]] = {}
    if args.only_head in ("both", "ext_widgets"):
        X_pos, X_neg = _build_ext_train_arrays(train_b)
        ext_v1_blind, _ = _eval_ext_blind(EXT_V1_BIN, ext_v1_thr, blind_b)
        ext_candidates: dict[str, Any] = {}
        best_mode, best_val_f1 = None, -1.0
        with tempfile.TemporaryDirectory() as td:
            for md in modes:
                p_head, t_stats = train_head_single(
                    X_pos, X_neg,
                    mode=md,
                    init_from=EXT_V1_BIN if md == "warm_anchor" else None,
                    anchor_lambda=0.04,
                    seed=201,
                    epochs=190,
                    lr=0.012,
                    wd=2e-3,
                    pos_weight=2.2,
                )
                # Round-2 HNM strictly inside train_item2_v2
                neg_sc, _ = forward_batch(X_neg, p_head)
                hard_idx = np.where(neg_sc > -1.0)[0]
                if len(hard_idx) > 0:
                    X_neg_r2 = np.vstack([X_neg, X_neg[hard_idx], X_neg[hard_idx]])
                    tmp_init = Path(td) / f"ext_{md}_r1.nnbin"
                    serialize_nnbin(p_head, tmp_init, f"mac-ext-widgets-v2-{md}-r1", "2.0.0")
                    p_head, t_stats2 = train_head_single(
                        X_pos, X_neg_r2,
                        mode="warm_anchor" if md == "warm_anchor" else "full_head",
                        init_from=tmp_init if md == "warm_anchor" else None,
                        anchor_lambda=0.03,
                        seed=202,
                        epochs=180,
                        lr=0.010,
                        wd=2e-3,
                        pos_weight=2.0,
                    )
                    t_stats["round2HardNegAdded"] = int(len(hard_idx) * 2)
                    t_stats["elapsedMs"] = round(t_stats["elapsedMs"] + t_stats2["elapsedMs"], 1)

                tmp_bin = Path(td) / f"ext_{md}.nnbin"
                serialize_nnbin(p_head, tmp_bin, f"mac-ext-widgets-v2-{md}", "2.0.0")
                chk_X = np.vstack([X_pos[:24], X_neg[:24]])
                py_s, _ = forward_batch(chk_X, p_head)
                rs_s = rust_score_batch(tmp_bin, chk_X)
                parity = float(np.max(np.abs(py_s - rs_s)))
                assert parity < 1e-5, f"ext_widgets {md} parity failed: {parity}"

                thrs, val_mean_f1, cal_notes = _calibrate_ext(tmp_bin, val_b)
                bl_eval, bl_preds = _eval_ext_blind(tmp_bin, thrs, blind_b)
                ext_candidates[md] = {
                    "trainStats": t_stats,
                    "parityMaxAbsDiff": parity,
                    "valMeanF1": val_mean_f1,
                    "thresholds": thrs,
                    "calibration": cal_notes,
                    "blind": bl_eval,
                    "_params": p_head,
                    "_preds": bl_preds,
                }
                print(f"[ext_widgets:{md:11s}] trainMs={t_stats['elapsedMs']}ms valMeanF1={val_mean_f1} blind={bl_eval['summary']} parity={parity:.2e}")
                # Select winner strictly by val_item2_v2 mean F1 (ZERO blind peeking!)
                if val_mean_f1 > best_val_f1:
                    best_val_f1 = val_mean_f1
                    best_mode = md

        win = ext_candidates[best_mode]
        serialize_nnbin(win["_params"], EXT_V2_BIN, "mac-ext-widgets-v2", "2.0.0")
        EXT_V2_THR.write_text(json.dumps({
            "model": EXT_V2_BIN.name,
            "selectedModeByVal": best_mode,
            "calibrated": False,
            "candidateAdoption": "not_applied",
            "thresholds": win["thresholds"],
            "calibrationNotes": win["calibration"],
        }, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        chosen_ext_preds = win["_preds"]
        report["extWidgets"] = {
            "selectedModeByVal": best_mode,
            "rustInfo": rust_info(EXT_V2_BIN),
            "v1Blind": ext_v1_blind,
            "modes": {md: {k: v for k, v in d.items() if not k.startswith("_")} for md, d in ext_candidates.items()},
        }

    # --- HEAD 4: widget_state ---
    chosen_st_viz: dict[str, list[dict[str, Any]]] = {}
    if args.only_head in ("both", "widget_state"):
        tr_pos, tr_neg, _ = _collect_state_rows(train_b)
        va_pos, va_neg, _ = _collect_state_rows(val_b)
        _bp, _bn, bl_meta = _collect_state_rows(blind_b)
        pos_all, neg_all = [], []
        for s in WIDGET_STATES:
            ps, ns = tr_pos[s], tr_neg[s]
            print(f"  [state train_v2] {s:10s}: pos={len(ps):3d} neg={len(ns):3d}")
            if ps:
                mult = max(1, min(6, len(ns) // max(1, len(ps))))
                for _ in range(mult):
                    pos_all.extend(ps)
            neg_all.extend(ns)
        Xs_pos = np.stack(pos_all, axis=0)
        Xs_neg = np.stack(neg_all, axis=0)
        st_v1_blind, _ = _eval_state_blind(STATE_V1_BIN, st_v1_thr, bl_meta)
        st_candidates: dict[str, Any] = {}
        best_sm, best_sf1 = None, -1.0
        with tempfile.TemporaryDirectory() as td:
            for md in modes:
                p_st, t_stats = train_head_single(
                    Xs_pos, Xs_neg,
                    mode=md,
                    init_from=STATE_V1_BIN if md == "warm_anchor" else None,
                    anchor_lambda=0.04,
                    seed=302,
                    epochs=220,
                    lr=0.012,
                    wd=2e-3,
                    pos_weight=1.4,
                )
                tmp_bin = Path(td) / f"st_{md}.nnbin"
                serialize_nnbin(p_st, tmp_bin, f"mac-widget-state-v2-{md}", "2.0.0")
                chk_X = np.vstack([Xs_pos[:24], Xs_neg[:24]])
                py_s, _ = forward_batch(chk_X, p_st)
                rs_s = rust_score_batch(tmp_bin, chk_X)
                parity = float(np.max(np.abs(py_s - rs_s)))
                assert parity < 1e-5, f"widget_state {md} parity failed: {parity}"

                thrs, val_mean_f1, cal_notes = _calibrate_state(tmp_bin, va_pos, va_neg, tr_pos, tr_neg)
                bl_eval, bl_viz = _eval_state_blind(tmp_bin, thrs, bl_meta)
                st_candidates[md] = {
                    "trainStats": t_stats,
                    "parityMaxAbsDiff": parity,
                    "valMeanF1": val_mean_f1,
                    "thresholds": thrs,
                    "calibration": cal_notes,
                    "blind": bl_eval,
                    "_params": p_st,
                    "_viz": bl_viz,
                }
                print(f"[widget_state:{md:11s}] trainMs={t_stats['elapsedMs']}ms valMeanF1={val_mean_f1} parity={parity:.2e}")
                if val_mean_f1 > best_sf1:
                    best_sf1 = val_mean_f1
                    best_sm = md

        swin = st_candidates[best_sm]
        serialize_nnbin(swin["_params"], STATE_V2_BIN, "mac-widget-state-v2", "2.0.0")
        STATE_V2_THR.write_text(json.dumps({
            "model": STATE_V2_BIN.name,
            "selectedModeByVal": best_sm,
            "calibrated": False,
            "candidateAdoption": "not_applied",
            "thresholds": swin["thresholds"],
            "calibrationNotes": swin["calibration"],
        }, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        chosen_st_viz = swin["_viz"]
        report["widgetStates"] = {
            "selectedModeByVal": best_sm,
            "rustInfo": rust_info(STATE_V2_BIN),
            "v1Blind": st_v1_blind,
            "modes": {md: {k: v for k, v in d.items() if not k.startswith("_")} for md, d in st_candidates.items()},
        }

    if chosen_ext_preds or chosen_st_viz:
        render_blind_viz(blind_b, chosen_ext_preds, chosen_st_viz)
        report["vizPath"] = str(VIZ_PATH)

    REPORT_PATH.parent.mkdir(parents=True, exist_ok=True)
    REPORT_PATH.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print("\n=== SIDE-BY-SIDE BLIND SUMMARY (UNCHANGED blind_item2) ===")
    if "extWidgets" in report:
        print("extWidgets v1:", json.dumps(report["extWidgets"]["v1Blind"]["summary"]))
        print("extWidgets v1 perClass:", json.dumps(report["extWidgets"]["v1Blind"]["perClass"]))
        sel = report["extWidgets"]["selectedModeByVal"]
        print(f"extWidgets v2 ({sel}):", json.dumps(report["extWidgets"]["modes"][sel]["blind"]["summary"]))
        print(f"extWidgets v2 ({sel}) perClass:", json.dumps(report["extWidgets"]["modes"][sel]["blind"]["perClass"]))
    if "widgetStates" in report:
        print("widgetStates v1:", json.dumps(report["widgetStates"]["v1Blind"]))
        sel = report["widgetStates"]["selectedModeByVal"]
        print(f"widgetStates v2 ({sel}):", json.dumps(report["widgetStates"]["modes"][sel]["blind"]))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
