#!/usr/bin/env python3
"""Hierarchical v3 Trainer: Expanded Samples + Jitter Aug + Multi-Seed Val Selection + Bounded Calibration.

Strict zero-leakage splits from scratch/hierarchical_samples/manifest.json:
  - train_v5 (44 frames): universal_train_v3 (27) + universal_train_v4 (6) + universal_train_v5 (11)
  - val_v4 (10 frames):   universal_val_v3 (8) + universal_val_v4 (2) — seed selection & threshold cal ONLY
  - blind_native_v2 (6):  100% untouched native 6-app blind holdout
  - blind_host_apps_v3 (9): 100% untouched third-party + System Settings blind holdout

All artifacts strictly under scratch/, exact 64-dim NNBIN001, Rust dist/bin/nn-infer parity < 1e-5,
calibrated: false, candidateAdoption: not_applied.
"""

from __future__ import annotations

import json
import math
import sys
import time
from pathlib import Path
from typing import Any

import numpy as np

_CU_LIB = str(Path(__file__).resolve().parents[2] / "lib")
if _CU_LIB not in sys.path:
    sys.path.insert(0, _CU_LIB)
import paths
paths.ensure_sys_path()


from gui_pipeline import CLASSES, encode_64d, matches_gt, project_pca, propose_candidates
from hier_infer import (
    cluster_button_groups,
    encode_coarse_matrix,
    encode_fine_button_relational_matrix,
    encode_fine_matrix,
    load_policy,
    score_frame_hierarchical_rust,
    score_frame_hierarchical_v2_rust,
)
from nn_gui_service import batch_get_vit_embeddings
from train_and_eval import clone_params, forward_batch, init_params, rust_info, serialize_nnbin
from train_hierarchical_v1 import (
    COARSE_CLASSES,
    FINE_BUTTON_CLASSES,
    FINE_INPUT_CLASSES,
    eval_coarse_stage,
    eval_hier_e2e,
    mine_coarse_hnm,
    run_backtrack_unit_test,
)
from train_hierarchical_v2 import (
    COARSE_V2_BIN,
    FINE_BTN_V2_BIN,
    FINE_IN_V2_BIN,
    PCA_V4_PATH,
    POLICY_V1_PATH,
    POLICY_V2_PATH,
    THR_V1_PATH,
    THR_V2_PATH,
    UNIV_V3_BIN,
    PCA_V3_PATH,
    THR_V3_PATH,
    build_conditioned_fine_button_arrays_and_pairs,
    build_conditioned_fine_input_arrays,
    group_margin_diag,
    render_grid,
)
from train_universal_v2 import evaluate_via_rust, fit_pca_to_path, mirror_search_box_vec

HIER_MANIFEST = paths.HIER_CROPS_DIR / "manifest.json"
POLICY_V3_PATH = paths.resolve_table("nn_hier_policy_v3_table.json")
PCA_V5_PATH = paths.resolve_weight("track2_hierarchical/pca/vit-pca-20d-v5.json")
COARSE_V3_BIN = paths.resolve_weight("track2_hierarchical/v3/mac-coarse-v3.nnbin")
FINE_IN_V3_BIN = paths.resolve_weight("track2_hierarchical/v3/mac-fine-input-v3.nnbin")
FINE_BTN_V3_BIN = paths.resolve_weight("track2_hierarchical/v3/mac-fine-button-v3.nnbin")
THR_V3_HIER_PATH = paths.resolve_weight("track2_hierarchical/v3/mac-hier-v3-thresholds.json")
REPORT_PATH = paths.resolve_result("track2_hierarchical/hierarchical-v3-eval-report.json")
VIZ_HOST_PATH = paths.resolve_result("track2_hierarchical/hierarchical-v3-blind-viz.png")
VIZ_NATIVE_PATH = paths.resolve_result("track2_hierarchical/hierarchical-v3-native-viz.png")


def jitter_geom(vec: np.ndarray, rng: np.random.Generator, scale: float = 0.02) -> np.ndarray:
    """Gentle ±2% window-normalized geometry jitter on dims 8..19 while keeping invariants consistent."""
    j = vec.copy()
    rx = float(np.clip(j[8] + rng.uniform(-scale, scale), 0.0, 0.99))
    ry = float(np.clip(j[9] + rng.uniform(-scale, scale), 0.0, 0.99))
    rw = float(np.clip(j[10] + rng.uniform(-scale, scale), 0.005, 1.0 - rx))
    rh = float(np.clip(j[11] + rng.uniform(-scale, scale), 0.005, 1.0 - ry))
    j[8], j[9], j[10], j[11] = rx, ry, rw, rh
    j[12] = rx + rw / 2.0
    j[13] = ry + rh / 2.0
    j[16] = rx
    j[17] = max(0.0, 1.0 - (rx + rw))
    j[18] = ry
    j[19] = max(0.0, 1.0 - (ry + rh))
    return j


def train_adam_cosine(
    X: np.ndarray,
    y: np.ndarray,
    w: np.ndarray,
    init_p: dict[str, np.ndarray],
    epochs: int = 200,
    lr_max: float = 0.008,
    lr_min: float = 0.0004,
    weight_decay: float = 1.5e-4,
    pairs: list[tuple[int, int]] | None = None,
    margin: float = 2.0,
    lambda_grp: float = 0.5,
) -> tuple[dict[str, np.ndarray], list[float]]:
    p = clone_params(init_p)
    m = {k: np.zeros_like(v) for k, v in p.items()}
    v = {k: np.zeros_like(v) for k, v in p.items()}
    beta1, beta2, eps = 0.9, 0.999, 1e-8
    w_sum = max(float(np.sum(w)), 1.0)
    use_pairs = bool(pairs) and lambda_grp > 0.0
    if use_pairs:
        assert pairs is not None
        pos_idx = np.asarray([a for a, _ in pairs], dtype=np.int64)
        neg_idx = np.asarray([b for _, b in pairs], dtype=np.int64)
        n_pairs = max(1, len(pairs))
    losses: list[float] = []

    for step in range(1, epochs + 1):
        cos_t = 0.5 * (1.0 + math.cos(math.pi * (step - 1) / max(1, epochs - 1)))
        lr = lr_min + (lr_max - lr_min) * cos_t
        scores, cache = forward_batch(X, p)
        probs = 1.0 / (1.0 + np.exp(-np.clip(scores, -30.0, 30.0)))
        bce = np.maximum(scores, 0.0) - scores * y + np.log1p(np.exp(-np.abs(scores)))
        loss = float(np.sum(w * bce) / w_sum)
        d_scores = w * (probs - y) / w_sum

        if use_pairs:
            diffs = margin - (scores[pos_idx] - scores[neg_idx])
            active = diffs > 0.0
            if np.any(active):
                loss += lambda_grp * float(np.sum(diffs[active]) / n_pairs)
                coef = lambda_grp / n_pairs
                np.add.at(d_scores, pos_idx[active], -coef)
                np.add.at(d_scores, neg_idx[active], coef)

        if step in (1, epochs // 4, epochs // 2, (3 * epochs) // 4, epochs):
            losses.append(round(loss, 5))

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
            g = grads[k] + (weight_decay * p[k] if k.startswith("W") else 0.0)
            m[k] = beta1 * m[k] + (1.0 - beta1) * g
            v[k] = beta2 * v[k] + (1.0 - beta2) * (g * g)
            m_hat = m[k] / (1.0 - beta1 ** step)
            v_hat = v[k] / (1.0 - beta2 ** step)
            p[k] = p[k] - lr * m_hat / (np.sqrt(v_hat) + eps)
    return p, losses


def build_coarse_v3_arrays(
    frames: list[dict[str, Any]],
    coarse_feats: dict[str, dict[str, np.ndarray]],
    hnm_weights: dict[tuple[str, str, int], float] | None = None,
    seed: int = 7,
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    rng = np.random.default_rng(seed)
    xs, ys, ws = [], [], []
    hard_srcs = {"card_box", "btn_fill", "ocr_btn", "contour", "red_dot", "ocr_search", "input_ring"}
    for fr in frames:
        fid = fr["id"]
        for cname in COARSE_CLASSES:
            X = coarse_feats[fid][cname]
            pos = fr["coarse_pos"][cname]
            exp_neg = fr["coarse_exp_neg"][cname]
            is_abs = len(pos) == 0
            for ci, c in enumerate(fr["cands"]):
                v = X[ci]
                if ci in pos:
                    pw = 11.0 if cname == "input_field" else (9.0 if cname == "button" else 7.5)
                    xs.append(v); ys.append(1.0); ws.append(pw)
                    # Gentle jitter aug on input_field & button positives
                    if cname == "input_field":
                        xs.append(jitter_geom(v, rng, 0.02)); ys.append(1.0); ws.append(pw * 0.7)
                        if ci in fr["fine_pos"]["search_box"]:
                            xs.append(mirror_search_box_vec(v)); ys.append(1.0); ws.append(pw)
                else:
                    w = 4.5 if ci in exp_neg else (1.8 if (is_abs and c["src"] in hard_srcs) else (1.2 if is_abs else 1.0))
                    if hnm_weights and (fid, cname, ci) in hnm_weights:
                        w = max(w, hnm_weights[(fid, cname, ci)])
                    xs.append(v); ys.append(0.0); ws.append(w)
                    if cname == "input_field" and is_abs and c["src"] in ("card_box", "ocr_search", "input_ring", "btn_fill"):
                        xs.append(mirror_search_box_vec(v)); ys.append(0.0); ws.append(w)
    return np.stack(xs, axis=0), np.asarray(ys, dtype=np.float64), np.asarray(ws, dtype=np.float64)


def augment_rare_positives(
    X: np.ndarray, y: np.ndarray, w: np.ndarray, seed: int = 13, factor: int = 1
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    rng = np.random.default_rng(seed)
    xs, ys, ws = [X], [y], [w]
    pos_idx = np.where(y > 0.5)[0]
    for _ in range(factor):
        if len(pos_idx) == 0:
            break
        jp = np.stack([jitter_geom(X[i], rng, 0.02) for i in pos_idx], axis=0)
        xs.append(jp)
        ys.append(np.ones(len(pos_idx), dtype=np.float64))
        ws.append(w[pos_idx] * 0.65)
    return np.concatenate(xs, axis=0), np.concatenate(ys, axis=0), np.concatenate(ws, axis=0)


def val_f1_score(
    p: dict[str, np.ndarray],
    val_frames: list[dict[str, Any]],
    feats_map: dict[str, dict[str, np.ndarray]],
    classes: list[str],
    pos_key: str,
    thr: float = 0.5,
) -> float:
    tp = fp = fn = 0
    for fr in val_frames:
        fid = fr["id"]
        for cls in classes:
            sc, _ = forward_batch(feats_map[fid][cls], p)
            pos = fr[pos_key][cls]
            bi = int(np.argmax(sc))
            bs = float(sc[bi])
            if pos:
                if bi in pos and bs > thr:
                    tp += 1
                else:
                    fn += 1
            else:
                if bs > thr:
                    fp += 1
    return (2.0 * tp) / max(1.0, 2.0 * tp + fp + fn)


def calibrate_bounded_thresholds(
    val_frames: list[dict[str, Any]],
    bundles: dict[str, dict[str, Any]],
) -> dict[str, Any]:
    """Bounded dual-threshold calibration strictly on val_v4 (zero blind touch!)."""
    grid = [0.25, 0.5, 0.75, 1.0, 1.25, 1.5]
    coarse_strict: dict[str, float] = {}
    coarse_relax: dict[str, float] = {}
    for cname in COARSE_CLASSES:
        pos_s, abs_s = [], []
        for fr in val_frames:
            sc = bundles[fr["id"]]["coarse"][cname]
            pos = fr["coarse_pos"][cname]
            if pos:
                pos_s.append(max(float(sc[i]) for i in pos))
            else:
                abs_s.append(float(np.max(sc)))
        best_t, best_obj = 0.5, -1e9
        for t in grid:
            obj = sum(1 for s in pos_s if s > t) - 0.8 * sum(1 for s in abs_s if s > t)
            if obj > best_obj or (obj == best_obj and abs(t - 0.5) < abs(best_t - 0.5)):
                best_obj, best_t = obj, t
        coarse_strict[cname] = float(best_t)
        coarse_relax[cname] = float(min(0.0, best_t - 1.5))

    fine_strict: dict[str, float] = {}
    fine_bt: dict[str, float] = {}
    for fname in CLASSES:
        pos_s, abs_s = [], []
        for fr in val_frames:
            sc = bundles[fr["id"]]["fine"][fname]
            pos = fr["fine_pos"][fname]
            bi = int(np.argmax(sc))
            bs = float(sc[bi])
            if pos:
                if bi in pos:
                    pos_s.append(bs)
            else:
                abs_s.append(bs)
        best_t, best_obj = 0.5, -1e9
        for t in grid:
            obj = sum(1 for s in pos_s if s > t) - 0.8 * sum(1 for s in abs_s if s > t)
            if obj > best_obj or (obj == best_obj and abs(t - 0.5) < abs(best_t - 0.5)):
                best_obj, best_t = obj, t
        fine_strict[fname] = float(best_t)
        fine_bt[fname] = float(max(-0.5, best_t - 0.75))

    return {
        "calibratedOn": f"universal_val_v4 ({len(val_frames)} frames)",
        "blindNativeV2Touched": False,
        "blindHostAppsV3Touched": False,
        "coarseStrictThr": coarse_strict,
        "coarseRelaxThr": coarse_relax,
        "fineStrictThr": fine_strict,
        "fineBacktrackThr": fine_bt,
    }


def main() -> int:
    hier_manifest = json.loads(HIER_MANIFEST.read_text(encoding="utf-8"))
    pol_v1 = load_policy(POLICY_V1_PATH)
    pol_v2 = load_policy(POLICY_V2_PATH)
    pol_v3 = load_policy(POLICY_V3_PATH)
    pca_v3 = json.loads(PCA_V3_PATH.read_text(encoding="utf-8"))
    pca_v4 = json.loads(PCA_V4_PATH.read_text(encoding="utf-8"))
    thr_flat_v3 = {k: float(v) for k, v in json.loads(THR_V3_PATH.read_text(encoding="utf-8"))["thresholds"].items()}
    thr_v1 = json.loads(THR_V1_PATH.read_text(encoding="utf-8"))
    thr_v2 = json.loads(THR_V2_PATH.read_text(encoding="utf-8"))

    # Load all 69 frames + single-worker ViT embeddings
    all_frames: list[dict[str, Any]] = []
    train_embs: list[np.ndarray] = []
    train_splits = {"universal_train_v3", "universal_train_v4", "universal_train_v5"}
    val_splits = {"universal_val_v3", "universal_val_v4"}
    for fr in hier_manifest["frames"]:
        cands, img_rgb = propose_candidates(fr["path"], fr["winFrame"])
        embs, hits, calls = batch_get_vit_embeddings(img_rgb, [c["bbox"] for c in cands], max_workers=1)
        if fr["split"] in train_splits:
            train_embs.extend(embs)
        coarse_pos = {c: set() for c in COARSE_CLASSES}
        coarse_exp_neg = {c: set() for c in COARSE_CLASSES}
        fine_pos = {f: set() for f in CLASSES}
        other_btn_idx: set[int] = set()
        for t in fr["targets"]:
            rc = t["cls"]
            cf = pol_v3["fineToCoarse"][rc]
            for ci, c in enumerate(cands):
                if matches_gt(c["bbox"], t["bbox"]):
                    fine_pos[rc].add(ci); coarse_pos[cf].add(ci)
        for ob in fr.get("otherButtons", []):
            for ci, c in enumerate(cands):
                if matches_gt(c["bbox"], ob["bbox"]):
                    coarse_pos["button"].add(ci); other_btn_idx.add(ci)
        for ng in fr.get("explicitNegatives", []):
            for ci, c in enumerate(cands):
                if matches_gt(c["bbox"], ng["bbox"]):
                    coarse_exp_neg[ng["coarse"]].add(ci)
        all_frames.append({
            **fr,
            "cands": cands,
            "img_rgb": img_rgb,
            "embs": embs,
            "coarse_pos": coarse_pos,
            "coarse_exp_neg": coarse_exp_neg,
            "fine_pos": fine_pos,
            "other_btn_idx": other_btn_idx,
        })
        if calls > 0:
            print(f"[prep] {fr['id']:27s} ({fr['split']:20s}) cands={len(cands):3d} hit={hits} new={calls}", flush=True)

    train_f = [f for f in all_frames if f["split"] in train_splits]
    val_v4 = [f for f in all_frames if f["split"] in val_splits]
    val_v3_only = [f for f in all_frames if f["split"] == "universal_val_v3"]
    blind_native = [f for f in all_frames if f["split"] == "blind_holdout_native_v2"]
    blind_host = [f for f in all_frames if f["split"] == "blind_holdout_host_apps_v3"]
    print(f"[splits] train_v5={len(train_f)} val_v4={len(val_v4)} blind_native={len(blind_native)} blind_host={len(blind_host)}", flush=True)

    # Fit PCA v5 strictly on train_v5 (ZERO leakage!)
    pca_v5 = fit_pca_to_path(np.stack(train_embs, axis=0), PCA_V5_PATH, out_dim=20)
    projs_v5: dict[str, list[np.ndarray]] = {}
    coarse_v5: dict[str, dict[str, np.ndarray]] = {}
    fin_in_v5: dict[str, dict[str, np.ndarray]] = {}
    for fr in all_frames:
        fid = fr["id"]
        pr = [project_pca(e, pca_v5) for e in fr["embs"]]
        projs_v5[fid] = pr
        coarse_v5[fid] = encode_coarse_matrix(fr["cands"], fr["img_rgb"], fr["winFrame"], pr, COARSE_CLASSES)
        fin_in_v5[fid] = encode_fine_matrix(fr["cands"], fr["img_rgb"], fr["winFrame"], pr, FINE_INPUT_CLASSES)

    # --- Phase 1: Multi-seed Val-Selected Coarse v3 ---
    Xc1, yc1, wc1 = build_coarse_v3_arrays(train_f, coarse_v5, seed=7)
    best_c_seed, best_c_f1, best_c_p, best_c_loss = None, -1.0, None, []
    for sd in (101, 202, 303):
        pc, lc = train_adam_cosine(Xc1, yc1, wc1, init_params(seed=sd), epochs=200, lr_max=0.008, lr_min=0.0004)
        f1 = val_f1_score(pc, val_v4, coarse_v5, COARSE_CLASSES, "coarse_pos", thr=0.5)
        print(f"  [coarse seed {sd}] val_v4 F1={f1:.4f} loss={lc}", flush=True)
        if f1 > best_c_f1:
            best_c_f1, best_c_seed, best_c_p, best_c_loss = f1, sd, pc, lc
    assert best_c_p is not None
    c_hnm1 = mine_coarse_hnm(best_c_p, train_f, coarse_v5, thr=-0.8, weight=3.5)
    Xc2, yc2, wc2 = build_coarse_v3_arrays(train_f, coarse_v5, hnm_weights=c_hnm1, seed=17)
    p_coarse, loss_c2 = train_adam_cosine(Xc2, yc2, wc2, best_c_p, epochs=60, lr_max=0.0025, lr_min=0.0003, weight_decay=2e-4)
    print(f"[phase1] selected coarse seed={best_c_seed} valF1={best_c_f1:.4f} HNM={len(c_hnm1)} r2={loss_c2}", flush=True)

    # Stage-1 predicted pools & guarded button groups on train_v5 + val_v4
    grp_thr = float(pol_v3["buttonGroupCoarseThr"])
    train_coarse_preds: dict[str, dict[str, np.ndarray]] = {}
    train_btn_groups: dict[str, list[dict[str, Any]]] = {}
    fin_btn_v5_train: dict[str, dict[str, np.ndarray]] = {}
    for fr in train_f + val_v4:
        fid = fr["id"]
        cs = {c: forward_batch(coarse_v5[fid][c], p_coarse)[0] for c in COARSE_CLASSES}
        if fr["split"] in train_splits:
            train_coarse_preds[fid] = cs
        btn_pool = [i for i, s in enumerate(cs["button"]) if float(s) > grp_thr]
        grps = cluster_button_groups(fr["cands"], btn_pool, fr["img_rgb"])
        if fr["split"] in train_splits:
            train_btn_groups[fid] = grps
        fin_btn_v5_train[fid] = encode_fine_button_relational_matrix(
            fr["cands"], fr["img_rgb"], fr["winFrame"], projs_v5[fid], FINE_BUTTON_CLASSES, grps
        )
    print(f"[phase1] guarded Stage-1 train button groups: {sum(len(v) for v in train_btn_groups.values())} groups", flush=True)

    # --- Phase 2: Multi-seed Val-Selected Coarse-Conditioned Fine Specialists ---
    Xi1, yi1, wi1 = build_conditioned_fine_input_arrays(train_f, fin_in_v5, train_coarse_preds)
    Xi1_aug, yi1_aug, wi1_aug = augment_rare_positives(Xi1, yi1, wi1, seed=29, factor=1)
    best_in_seed, best_in_f1, best_in_p, best_in_loss = None, -1.0, None, []
    for sd in (101, 202, 303):
        pi, li = train_adam_cosine(Xi1_aug, yi1_aug, wi1_aug, init_params(seed=sd), epochs=200, lr_max=0.008, lr_min=0.0004)
        f1 = val_f1_score(pi, val_v4, fin_in_v5, FINE_INPUT_CLASSES, "fine_pos", thr=0.5)
        print(f"  [fine_in seed {sd}] val_v4 F1={f1:.4f} loss={li}", flush=True)
        if f1 > best_in_f1:
            best_in_f1, best_in_seed, best_in_p, best_in_loss = f1, sd, pi, li
    assert best_in_p is not None

    Xb1, yb1, wb1, btn_pairs = build_conditioned_fine_button_arrays_and_pairs(
        train_f, fin_btn_v5_train, train_coarse_preds, train_btn_groups
    )
    best_btn_seed, best_btn_f1, best_btn_p, best_btn_loss = None, -1.0, None, []
    for sd in (101, 202, 303):
        pb, lb = train_adam_cosine(
            Xb1, yb1, wb1, init_params(seed=sd), epochs=200, lr_max=0.008, lr_min=0.0004,
            pairs=btn_pairs, margin=2.0, lambda_grp=0.5,
        )
        f1 = val_f1_score(pb, val_v4, fin_btn_v5_train, FINE_BUTTON_CLASSES, "fine_pos", thr=0.5)
        print(f"  [fine_btn seed {sd}] val_v4 F1={f1:.4f} loss={lb}", flush=True)
        if f1 > best_btn_f1:
            best_btn_f1, best_btn_seed, best_btn_p, best_btn_loss = f1, sd, pb, lb
    assert best_btn_p is not None

    # --- Phase 3: Error-Blame Backflow Mining on train_v5 ---
    bf_c: dict[tuple[str, str, int], float] = {}
    bf_in: dict[tuple[str, str, int], float] = {}
    bf_btn: dict[tuple[str, str, int], float] = {}
    bf_stats = {"coarse_miss": 0, "coarse_fp": 0, "fine_in_confusion": 0, "fine_btn_confusion": 0}
    for fr in train_f:
        fid = fr["id"]
        cs = train_coarse_preds[fid]
        for cname in COARSE_CLASSES:
            pos = fr["coarse_pos"][cname]
            if not pos:
                bi = int(np.argmax(cs[cname]))
                if float(cs[cname][bi]) > 0.0:
                    bf_c[(fid, cname, bi)] = 4.0; bf_stats["coarse_fp"] += 1
            else:
                for pi in pos:
                    if float(cs[cname][pi]) <= 0.5:
                        bf_stats["coarse_miss"] += 1
        in_sc = {f: forward_batch(fin_in_v5[fid][f], best_in_p)[0] for f in FINE_INPUT_CLASSES}
        for f in FINE_INPUT_CLASSES:
            pos = fr["fine_pos"][f]; bi = int(np.argmax(in_sc[f]))
            if pos and bi not in pos:
                bf_in[(fid, f, bi)] = 4.5; bf_stats["fine_in_confusion"] += 1
            elif not pos and float(in_sc[f][bi]) > 0.0:
                bf_in[(fid, f, bi)] = 4.0; bf_stats["fine_in_confusion"] += 1
        btn_sc = {f: forward_batch(fin_btn_v5_train[fid][f], best_btn_p)[0] for f in FINE_BUTTON_CLASSES}
        for f in FINE_BUTTON_CLASSES:
            pos = fr["fine_pos"][f]; bi = int(np.argmax(btn_sc[f]))
            if pos and bi not in pos:
                bf_btn[(fid, f, bi)] = 4.5; bf_stats["fine_btn_confusion"] += 1
            elif not pos and float(btn_sc[f][bi]) > 0.0:
                bf_btn[(fid, f, bi)] = 4.0; bf_stats["fine_btn_confusion"] += 1
    print(f"[phase3] backflow blame stats: {bf_stats}", flush=True)

    p_fin_in = best_in_p
    p_fin_btn = best_btn_p
    if bf_c:
        Xc3, yc3, wc3 = build_coarse_v3_arrays(train_f, coarse_v5, hnm_weights={**c_hnm1, **bf_c}, seed=41)
        p_coarse, _ = train_adam_cosine(Xc3, yc3, wc3, p_coarse, epochs=45, lr_max=0.002, lr_min=0.0002, weight_decay=2e-4)
    if bf_in:
        Xi2, yi2, wi2 = build_conditioned_fine_input_arrays(train_f, fin_in_v5, train_coarse_preds, hnm_weights=bf_in)
        p_fin_in, _ = train_adam_cosine(Xi2, yi2, wi2, best_in_p, epochs=45, lr_max=0.0025, lr_min=0.0003, weight_decay=2e-4)
    if bf_btn:
        Xb2, yb2, wb2, bp2 = build_conditioned_fine_button_arrays_and_pairs(
            train_f, fin_btn_v5_train, train_coarse_preds, train_btn_groups, hnm_weights=bf_btn
        )
        p_fin_btn, _ = train_adam_cosine(
            Xb2, yb2, wb2, best_btn_p, epochs=45, lr_max=0.0025, lr_min=0.0003, weight_decay=2e-4,
            pairs=bp2, margin=2.0, lambda_grp=0.5,
        )

    serialize_nnbin(p_coarse, COARSE_V3_BIN, "mac-coarse-v3", "0.3.0-hier-coarse-v3")
    serialize_nnbin(p_fin_in, FINE_IN_V3_BIN, "mac-fine-input-v3", "0.3.0-hier-fine-input-v3")
    serialize_nnbin(p_fin_btn, FINE_BTN_V3_BIN, "mac-fine-button-v3", "0.3.0-hier-fine-button-v3-rel")

    # Score val + blind sets via real Rust dist/bin/nn-infer AND verify parity < 1e-5
    eval_frames = val_v4 + blind_native + blind_host
    bundles_v3: dict[str, dict[str, Any]] = {}
    max_diff = 0.0
    for fr in eval_frames:
        fid = fr["id"]
        b = score_frame_hierarchical_v2_rust(
            pol_v3, fr["cands"], fr["img_rgb"], fr["winFrame"], projs_v5[fid], coarse_v5[fid], fin_in_v5[fid], grp_thr
        )
        bundles_v3[fid] = b
        for cname in COARSE_CLASSES:
            py_s, _ = forward_batch(coarse_v5[fid][cname], p_coarse)
            max_diff = max(max_diff, float(np.max(np.abs(b["coarse"][cname] - py_s))))
        for fname in FINE_INPUT_CLASSES:
            py_s, _ = forward_batch(fin_in_v5[fid][fname], p_fin_in)
            max_diff = max(max_diff, float(np.max(np.abs(b["fine"][fname] - py_s))))
        for fname in FINE_BUTTON_CLASSES:
            py_s, _ = forward_batch(b["fineButtonMats"][fname], p_fin_btn)
            max_diff = max(max_diff, float(np.max(np.abs(b["fine"][fname] - py_s))))
    print(f"[parity] Python-vs-Rust max abs diff across all 3 v3 models = {max_diff:.2e}", flush=True)
    if max_diff >= 1e-5:
        raise RuntimeError(f"Rust parity check FAILED: {max_diff}")

    # Phase 4: Bounded Dual-Threshold Calibration strictly on val_v4
    thr_v3_h = calibrate_bounded_thresholds(val_v4, bundles_v3)
    THR_V3_HIER_PATH.write_text(json.dumps(thr_v3_h, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    # Legacy baselines (Flat v3, Hier v1, Hier v2) via real Rust nn-infer
    bundles_v1, bundles_v2, flat_v3_feats = {}, {}, {}
    for fr in eval_frames:
        fid = fr["id"]
        pr3 = [project_pca(e, pca_v3) for e in fr["embs"]]
        cm1 = encode_coarse_matrix(fr["cands"], fr["img_rgb"], fr["winFrame"], pr3, COARSE_CLASSES)
        im1 = encode_fine_matrix(fr["cands"], fr["img_rgb"], fr["winFrame"], pr3, FINE_INPUT_CLASSES)
        bm1 = encode_fine_matrix(fr["cands"], fr["img_rgb"], fr["winFrame"], pr3, FINE_BUTTON_CLASSES)
        bundles_v1[fid] = score_frame_hierarchical_rust(pol_v1, cm1, im1, bm1)
        flat_v3_feats[fid] = {
            ri: np.stack([encode_64d(c, fr["cands"], fr["img_rgb"], fr["winFrame"], ri, pr3[i]) for i, c in enumerate(fr["cands"])], axis=0)
            for ri in range(len(CLASSES))
        }
        pr4 = [project_pca(e, pca_v4) for e in fr["embs"]]
        cm2 = encode_coarse_matrix(fr["cands"], fr["img_rgb"], fr["winFrame"], pr4, COARSE_CLASSES)
        im2 = encode_fine_matrix(fr["cands"], fr["img_rgb"], fr["winFrame"], pr4, FINE_INPUT_CLASSES)
        bundles_v2[fid] = score_frame_hierarchical_v2_rust(
            pol_v2, fr["cands"], fr["img_rgb"], fr["winFrame"], pr4, cm2, im2, float(pol_v2["buttonGroupCoarseThr"])
        )

    # 4-way benchmark
    flat_host = evaluate_via_rust(UNIV_V3_BIN, None, blind_host, flat_v3_feats, thr_flat_v3)
    flat_native = evaluate_via_rust(UNIV_V3_BIN, None, blind_native, flat_v3_feats, thr_flat_v3)
    flat_val3 = evaluate_via_rust(UNIV_V3_BIN, None, val_v3_only, flat_v3_feats, thr_flat_v3)

    h1_host = eval_hier_e2e(blind_host, bundles_v1, pol_v1, thr_v1, True)
    h1_native = eval_hier_e2e(blind_native, bundles_v1, pol_v1, thr_v1, True)
    h2_host = eval_hier_e2e(blind_host, bundles_v2, pol_v2, thr_v2, True)
    h2_native = eval_hier_e2e(blind_native, bundles_v2, pol_v2, thr_v2, True)

    c3_host = eval_coarse_stage(blind_host, bundles_v3, thr_v3_h)
    c3_native = eval_coarse_stage(blind_native, bundles_v3, thr_v3_h)
    h3_host_p1 = eval_hier_e2e(blind_host, bundles_v3, pol_v3, thr_v3_h, False)
    h3_host_bt = eval_hier_e2e(blind_host, bundles_v3, pol_v3, thr_v3_h, True)
    h3_native_p1 = eval_hier_e2e(blind_native, bundles_v3, pol_v3, thr_v3_h, False)
    h3_native_bt = eval_hier_e2e(blind_native, bundles_v3, pol_v3, thr_v3_h, True)
    h3_val3 = eval_hier_e2e(val_v3_only, bundles_v3, pol_v3, thr_v3_h, True)
    h3_val4 = eval_hier_e2e(val_v4, bundles_v3, pol_v3, thr_v3_h, True)

    grp_diag_v3 = group_margin_diag(eval_frames, bundles_v3, ["maps_modal", "dlg_send_zh_holdout", "dlg_deny_en_holdout"])
    bt_unit = run_backtrack_unit_test(blind_host, bundles_v3, pol_v3, thr_v3_h)

    render_grid(h3_host_bt, blind_host, VIZ_HOST_PATH, "Hierarchical v3 Blind Host Apps (9 Frames, 44-Frame Train + Rust)", cols=3)
    render_grid(h3_native_bt, blind_native, VIZ_NATIVE_PATH, "Hierarchical v3 Blind Native Apps (6 Frames, 44-Frame Train + Rust)", cols=3)

    report = {
        "timestamp": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "calibrated": False,
        "candidateAdoption": "not_applied",
        "rustParityMaxAbsDiff": max_diff,
        "selectedSeeds": {"coarse": best_c_seed, "fineInput": best_in_seed, "fineButton": best_btn_seed},
        "models": {
            "coarseV3": rust_info(COARSE_V3_BIN),
            "fineInputV3": rust_info(FINE_IN_V3_BIN),
            "fineButtonV3": rust_info(FINE_BTN_V3_BIN),
        },
        "thresholdsV3": thr_v3_h,
        "training": {
            "trainFrames": len(train_f),
            "valFrames": len(val_v4),
            "buttonGroupsTrain": sum(len(v) for v in train_btn_groups.values()),
            "buttonMarginPairs": len(btn_pairs),
            "backflowBlameStats": bf_stats,
        },
        "buttonGroupMarginDiagnosticV3": grp_diag_v3,
        "runtimeBacktrackTest": bt_unit,
        "benchmark": {
            "blind_host_apps_v3": {
                "stage1_coarse_v3": c3_host,
                "flat_universal_v3": flat_host["summary"],
                "hier_v1_bt": h1_host["summary"],
                "hier_v2_bt": h2_host["summary"],
                "hier_v3_pass1": h3_host_p1["summary"],
                "hier_v3_bt": h3_host_bt["summary"],
                "hier_v3_misses": h3_host_bt["misses"],
                "hier_v3_fps": h3_host_bt["falsePositives"],
            },
            "blind_native_v2": {
                "stage1_coarse_v3": c3_native,
                "flat_universal_v3": flat_native["summary"],
                "hier_v1_bt": h1_native["summary"],
                "hier_v2_bt": h2_native["summary"],
                "hier_v3_pass1": h3_native_p1["summary"],
                "hier_v3_bt": h3_native_bt["summary"],
                "hier_v3_misses": h3_native_bt["misses"],
                "hier_v3_fps": h3_native_bt["falsePositives"],
            },
            "universal_val_v3": {
                "flat_universal_v3": flat_val3["summary"],
                "hier_v3_bt": h3_val3["summary"],
            },
            "universal_val_v4": {
                "hier_v3_bt": h3_val4["summary"],
            },
        },
    }
    REPORT_PATH.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    print("\n=== 4-WAY ZERO-LEAKAGE RUST BENCHMARK (Flat v3 vs Hier v1 vs v2 vs v3) ===")
    print("Stage1 Coarse v3 host   :", c3_host["top1Hit"], "FP:", c3_host["absentFP"])
    print("Stage1 Coarse v3 native :", c3_native["top1Hit"], "FP:", c3_native["absentFP"])
    print("blind_host_v3  Flat v3  :", flat_host["summary"])
    print("blind_host_v3  Hier v1  :", h1_host["summary"])
    print("blind_host_v3  Hier v2  :", h2_host["summary"])
    print("blind_host_v3  Hier v3  :", h3_host_bt["summary"])
    print("blind_native   Flat v3  :", flat_native["summary"])
    print("blind_native   Hier v1  :", h1_native["summary"])
    print("blind_native   Hier v2  :", h2_native["summary"])
    print("blind_native   Hier v3  :", h3_native_bt["summary"])
    print("universal_val4 Hier v3  :", h3_val4["summary"])
    print("Group Margin v3         :", grp_diag_v3)
    print("Backtrack Unit Test     :", bt_unit["passed"])
    print("THRESHOLDS v3           :", thr_v3_h)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
