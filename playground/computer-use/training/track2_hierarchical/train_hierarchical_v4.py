#!/usr/bin/env python3
"""Hierarchical v4 Trainer: Tight-Card Login/Modal/Splash + 5-Seed + Dual-Positive & Partner Backtrack.

Strict zero-leakage splits from scratch/hierarchical_samples/manifest.json:
  - train_v6 (50 frames): universal_train_v3 (27) + v4 (6) + v5 (11) + v6 (6)
  - val_v5 (12 frames):   universal_val_v3 (8) + v4 (2) + v5 (2) — 5-seed selection & threshold cal ONLY
  - blind_native_v2 (6):  100% untouched native 6-app blind holdout
  - blind_host_apps_v3 (9): 100% untouched third-party + System Settings blind holdout

All artifacts strictly under scratch/, exact 64-dim NNBIN001, Rust dist/bin/nn-infer parity < 1e-5,
calibrated: false, candidateAdoption: not_applied.
"""

from __future__ import annotations

import json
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
from train_and_eval import forward_batch, init_params, rust_info, serialize_nnbin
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
    PCA_V3_PATH,
    PCA_V4_PATH,
    POLICY_V1_PATH,
    POLICY_V2_PATH,
    THR_V1_PATH,
    THR_V2_PATH,
    THR_V3_PATH,
    UNIV_V3_BIN,
    build_conditioned_fine_button_arrays_and_pairs,
    build_conditioned_fine_input_arrays,
    group_margin_diag,
    render_grid,
)
from train_hierarchical_v3 import (
    PCA_V5_PATH,
    POLICY_V3_PATH,
    THR_V3_HIER_PATH,
    augment_rare_positives,
    build_coarse_v3_arrays,
    train_adam_cosine,
    val_f1_score,
)
from train_universal_v2 import evaluate_via_rust, fit_pca_to_path

HIER_MANIFEST = paths.HIER_CROPS_DIR / "manifest.json"
POLICY_V4_PATH = paths.resolve_table("nn_hier_policy_v4_table.json")
PCA_V6_PATH = paths.resolve_weight("track2_hierarchical/pca/vit-pca-20d-v6.json")
COARSE_V4_BIN = paths.resolve_weight("track2_hierarchical/v4/mac-coarse-v4.nnbin")
FINE_IN_V4_BIN = paths.resolve_weight("track2_hierarchical/v4/mac-fine-input-v4.nnbin")
FINE_BTN_V4_BIN = paths.resolve_weight("track2_hierarchical/v4/mac-fine-button-v4.nnbin")
THR_V4_PATH = paths.resolve_weight("track2_hierarchical/v4/mac-hier-v4-thresholds.json")
REPORT_PATH = paths.resolve_result("track2_hierarchical/hierarchical-v4-eval-report.json")
VIZ_HOST_PATH = paths.resolve_result("track2_hierarchical/hierarchical-v4-blind-viz.png")
VIZ_NATIVE_PATH = paths.resolve_result("track2_hierarchical/hierarchical-v4-native-viz.png")


def calibrate_tight_thresholds_v4(
    val_frames: list[dict[str, Any]],
    bundles: dict[str, dict[str, Any]],
) -> dict[str, Any]:
    """Tight dual-positive calibration strictly on val_v5 (zero blind touch!)."""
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
        coarse_relax[cname] = float(max(-0.25, best_t - 0.75))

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
        fine_bt[fname] = float(max(0.5, best_t))

    return {
        "calibratedOn": f"universal_val_v5 ({len(val_frames)} frames)",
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
    pol_v4 = load_policy(POLICY_V4_PATH)

    pca_v3 = json.loads(PCA_V3_PATH.read_text(encoding="utf-8"))
    pca_v4 = json.loads(PCA_V4_PATH.read_text(encoding="utf-8"))
    pca_v5 = json.loads(PCA_V5_PATH.read_text(encoding="utf-8"))
    thr_flat_v3 = {k: float(v) for k, v in json.loads(THR_V3_PATH.read_text(encoding="utf-8"))["thresholds"].items()}
    thr_v1 = json.loads(THR_V1_PATH.read_text(encoding="utf-8"))
    thr_v2 = json.loads(THR_V2_PATH.read_text(encoding="utf-8"))
    thr_v3_h = json.loads(THR_V3_HIER_PATH.read_text(encoding="utf-8"))

    train_splits = {"universal_train_v3", "universal_train_v4", "universal_train_v5", "universal_train_v6"}
    val_splits = {"universal_val_v3", "universal_val_v4", "universal_val_v5"}

    all_frames: list[dict[str, Any]] = []
    train_embs: list[np.ndarray] = []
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
            rc = t["cls"]; cf = pol_v4["fineToCoarse"][rc]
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
    val_v5 = [f for f in all_frames if f["split"] in val_splits]
    blind_native = [f for f in all_frames if f["split"] == "blind_holdout_native_v2"]
    blind_host = [f for f in all_frames if f["split"] == "blind_holdout_host_apps_v3"]
    print(f"[splits] train_v6={len(train_f)} val_v5={len(val_v5)} blind_native={len(blind_native)} blind_host={len(blind_host)}", flush=True)

    # Fit PCA v6 strictly on train_v6
    pca_v6 = fit_pca_to_path(np.stack(train_embs, axis=0), PCA_V6_PATH, out_dim=20)
    projs_v6: dict[str, list[np.ndarray]] = {}
    coarse_v6: dict[str, dict[str, np.ndarray]] = {}
    fin_in_v6: dict[str, dict[str, np.ndarray]] = {}
    for fr in all_frames:
        fid = fr["id"]
        pr = [project_pca(e, pca_v6) for e in fr["embs"]]
        projs_v6[fid] = pr
        coarse_v6[fid] = encode_coarse_matrix(fr["cands"], fr["img_rgb"], fr["winFrame"], pr, COARSE_CLASSES)
        fin_in_v6[fid] = encode_fine_matrix(fr["cands"], fr["img_rgb"], fr["winFrame"], pr, FINE_INPUT_CLASSES)

    seeds = (101, 202, 303, 404, 505)

    # --- Phase 1: 5-seed Val-Selected Coarse v4 ---
    Xc1, yc1, wc1 = build_coarse_v3_arrays(train_f, coarse_v6, seed=11)
    best_c_seed, best_c_f1, best_c_p = None, -1.0, None
    for sd in seeds:
        pc, lc = train_adam_cosine(Xc1, yc1, wc1, init_params(seed=sd), epochs=220, lr_max=0.008, lr_min=0.0003)
        f1 = val_f1_score(pc, val_v5, coarse_v6, COARSE_CLASSES, "coarse_pos", thr=0.5)
        print(f"  [coarse seed {sd}] val_v5 F1={f1:.4f} loss={lc[-1]}", flush=True)
        if f1 > best_c_f1:
            best_c_f1, best_c_seed, best_c_p = f1, sd, pc
    assert best_c_p is not None
    c_hnm1 = mine_coarse_hnm(best_c_p, train_f, coarse_v6, thr=-0.8, weight=3.5)
    Xc2, yc2, wc2 = build_coarse_v3_arrays(train_f, coarse_v6, hnm_weights=c_hnm1, seed=23)
    p_coarse, _ = train_adam_cosine(Xc2, yc2, wc2, best_c_p, epochs=60, lr_max=0.0025, lr_min=0.0002, weight_decay=2e-4)
    print(f"[phase1] selected coarse seed={best_c_seed} valF1={best_c_f1:.4f} HNM={len(c_hnm1)}", flush=True)

    # Stage-1 predicted pools & guarded button groups
    grp_thr = float(pol_v4["buttonGroupCoarseThr"])
    train_coarse_preds: dict[str, dict[str, np.ndarray]] = {}
    train_btn_groups: dict[str, list[dict[str, Any]]] = {}
    fin_btn_v6_train: dict[str, dict[str, np.ndarray]] = {}
    for fr in train_f + val_v5:
        fid = fr["id"]
        cs = {c: forward_batch(coarse_v6[fid][c], p_coarse)[0] for c in COARSE_CLASSES}
        if fr["split"] in train_splits:
            train_coarse_preds[fid] = cs
        btn_pool = [i for i, s in enumerate(cs["button"]) if float(s) > grp_thr]
        grps = cluster_button_groups(fr["cands"], btn_pool, fr["img_rgb"])
        if fr["split"] in train_splits:
            train_btn_groups[fid] = grps
        fin_btn_v6_train[fid] = encode_fine_button_relational_matrix(
            fr["cands"], fr["img_rgb"], fr["winFrame"], projs_v6[fid], FINE_BUTTON_CLASSES, grps
        )
    print(f"[phase1] guarded Stage-1 train button groups: {sum(len(v) for v in train_btn_groups.values())} groups", flush=True)

    # --- Phase 2: 5-seed Val-Selected Coarse-Conditioned Fine Specialists ---
    Xi1, yi1, wi1 = build_conditioned_fine_input_arrays(train_f, fin_in_v6, train_coarse_preds)
    Xi1_aug, yi1_aug, wi1_aug = augment_rare_positives(Xi1, yi1, wi1, seed=31, factor=1)
    best_in_seed, best_in_f1, best_in_p = None, -1.0, None
    for sd in seeds:
        pi, li = train_adam_cosine(Xi1_aug, yi1_aug, wi1_aug, init_params(seed=sd), epochs=220, lr_max=0.008, lr_min=0.0003)
        f1 = val_f1_score(pi, val_v5, fin_in_v6, FINE_INPUT_CLASSES, "fine_pos", thr=0.5)
        print(f"  [fine_in seed {sd}] val_v5 F1={f1:.4f} loss={li[-1]}", flush=True)
        if f1 > best_in_f1:
            best_in_f1, best_in_seed, best_in_p = f1, sd, pi
    assert best_in_p is not None

    Xb1, yb1, wb1, btn_pairs = build_conditioned_fine_button_arrays_and_pairs(
        train_f, fin_btn_v6_train, train_coarse_preds, train_btn_groups
    )
    best_btn_seed, best_btn_f1, best_btn_p = None, -1.0, None
    for sd in seeds:
        pb, lb = train_adam_cosine(
            Xb1, yb1, wb1, init_params(seed=sd), epochs=220, lr_max=0.008, lr_min=0.0003,
            pairs=btn_pairs, margin=2.0, lambda_grp=0.55,
        )
        f1 = val_f1_score(pb, val_v5, fin_btn_v6_train, FINE_BUTTON_CLASSES, "fine_pos", thr=0.5)
        print(f"  [fine_btn seed {sd}] val_v5 F1={f1:.4f} loss={lb[-1]}", flush=True)
        if f1 > best_btn_f1:
            best_btn_f1, best_btn_seed, best_btn_p = f1, sd, pb
    assert best_btn_p is not None

    # --- Phase 3: Error-Blame Backflow Mining on train_v6 ---
    bf_c: dict[tuple[str, str, int], float] = {}
    bf_in: dict[tuple[str, str, int], float] = {}
    bf_btn: dict[tuple[str, str, int], float] = {}
    bf_stats = {"coarse_miss": 0, "coarse_fp": 0, "fine_in_confusion": 0, "fine_btn_confusion": 0}
    for fr in train_f:
        fid = fr["id"]; cs = train_coarse_preds[fid]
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
        in_sc = {f: forward_batch(fin_in_v6[fid][f], best_in_p)[0] for f in FINE_INPUT_CLASSES}
        for f in FINE_INPUT_CLASSES:
            pos = fr["fine_pos"][f]; bi = int(np.argmax(in_sc[f]))
            if pos and bi not in pos:
                bf_in[(fid, f, bi)] = 4.5; bf_stats["fine_in_confusion"] += 1
            elif not pos and float(in_sc[f][bi]) > 0.0:
                bf_in[(fid, f, bi)] = 4.0; bf_stats["fine_in_confusion"] += 1
        btn_sc = {f: forward_batch(fin_btn_v6_train[fid][f], best_btn_p)[0] for f in FINE_BUTTON_CLASSES}
        for f in FINE_BUTTON_CLASSES:
            pos = fr["fine_pos"][f]; bi = int(np.argmax(btn_sc[f]))
            if pos and bi not in pos:
                bf_btn[(fid, f, bi)] = 4.5; bf_stats["fine_btn_confusion"] += 1
            elif not pos and float(btn_sc[f][bi]) > 0.0:
                bf_btn[(fid, f, bi)] = 4.0; bf_stats["fine_btn_confusion"] += 1
    print(f"[phase3] backflow blame stats: {bf_stats}", flush=True)

    p_fin_in, p_fin_btn = best_in_p, best_btn_p
    if bf_c:
        Xc3, yc3, wc3 = build_coarse_v3_arrays(train_f, coarse_v6, hnm_weights={**c_hnm1, **bf_c}, seed=43)
        p_coarse, _ = train_adam_cosine(Xc3, yc3, wc3, p_coarse, epochs=45, lr_max=0.002, lr_min=0.0002, weight_decay=2e-4)
    if bf_in:
        Xi2, yi2, wi2 = build_conditioned_fine_input_arrays(train_f, fin_in_v6, train_coarse_preds, hnm_weights=bf_in)
        p_fin_in, _ = train_adam_cosine(Xi2, yi2, wi2, best_in_p, epochs=45, lr_max=0.0025, lr_min=0.0002, weight_decay=2e-4)
    if bf_btn:
        Xb2, yb2, wb2, bp2 = build_conditioned_fine_button_arrays_and_pairs(
            train_f, fin_btn_v6_train, train_coarse_preds, train_btn_groups, hnm_weights=bf_btn
        )
        p_fin_btn, _ = train_adam_cosine(
            Xb2, yb2, wb2, best_btn_p, epochs=45, lr_max=0.0025, lr_min=0.0002, weight_decay=2e-4,
            pairs=bp2, margin=2.0, lambda_grp=0.55,
        )

    serialize_nnbin(p_coarse, COARSE_V4_BIN, "mac-coarse-v4", "0.3.0-hier-coarse-v4")
    serialize_nnbin(p_fin_in, FINE_IN_V4_BIN, "mac-fine-input-v4", "0.3.0-hier-fine-input-v4")
    serialize_nnbin(p_fin_btn, FINE_BTN_V4_BIN, "mac-fine-button-v4", "0.3.0-hier-fine-button-v4-rel")

    # Score val + blind sets via real Rust dist/bin/nn-infer AND verify parity < 1e-5
    eval_frames = val_v5 + blind_native + blind_host
    bundles_v4: dict[str, dict[str, Any]] = {}
    max_diff = 0.0
    for fr in eval_frames:
        fid = fr["id"]
        b = score_frame_hierarchical_v2_rust(
            pol_v4, fr["cands"], fr["img_rgb"], fr["winFrame"], projs_v6[fid], coarse_v6[fid], fin_in_v6[fid], grp_thr
        )
        bundles_v4[fid] = b
        for cname in COARSE_CLASSES:
            py_s, _ = forward_batch(coarse_v6[fid][cname], p_coarse)
            max_diff = max(max_diff, float(np.max(np.abs(b["coarse"][cname] - py_s))))
        for fname in FINE_INPUT_CLASSES:
            py_s, _ = forward_batch(fin_in_v6[fid][fname], p_fin_in)
            max_diff = max(max_diff, float(np.max(np.abs(b["fine"][fname] - py_s))))
        for fname in FINE_BUTTON_CLASSES:
            py_s, _ = forward_batch(b["fineButtonMats"][fname], p_fin_btn)
            max_diff = max(max_diff, float(np.max(np.abs(b["fine"][fname] - py_s))))
    print(f"[parity] Python-vs-Rust max abs diff across all 3 v4 models = {max_diff:.2e}", flush=True)
    if max_diff >= 1e-5:
        raise RuntimeError(f"Rust parity check FAILED: {max_diff}")

    thr_v4 = calibrate_tight_thresholds_v4(val_v5, bundles_v4)
    THR_V4_PATH.write_text(json.dumps(thr_v4, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    # Legacy baselines (Flat v3, Hier v1, v2, v3) via real Rust nn-infer
    bundles_v1, bundles_v2, bundles_v3, flat_v3_feats = {}, {}, {}, {}
    for fr in eval_frames:
        fid = fr["id"]
        pr3 = [project_pca(e, pca_v3) for e in fr["embs"]]
        bundles_v1[fid] = score_frame_hierarchical_rust(
            pol_v1,
            encode_coarse_matrix(fr["cands"], fr["img_rgb"], fr["winFrame"], pr3, COARSE_CLASSES),
            encode_fine_matrix(fr["cands"], fr["img_rgb"], fr["winFrame"], pr3, FINE_INPUT_CLASSES),
            encode_fine_matrix(fr["cands"], fr["img_rgb"], fr["winFrame"], pr3, FINE_BUTTON_CLASSES),
        )
        flat_v3_feats[fid] = {
            ri: np.stack([encode_64d(c, fr["cands"], fr["img_rgb"], fr["winFrame"], ri, pr3[i]) for i, c in enumerate(fr["cands"])], axis=0)
            for ri in range(len(CLASSES))
        }
        pr4 = [project_pca(e, pca_v4) for e in fr["embs"]]
        bundles_v2[fid] = score_frame_hierarchical_v2_rust(
            pol_v2, fr["cands"], fr["img_rgb"], fr["winFrame"], pr4,
            encode_coarse_matrix(fr["cands"], fr["img_rgb"], fr["winFrame"], pr4, COARSE_CLASSES),
            encode_fine_matrix(fr["cands"], fr["img_rgb"], fr["winFrame"], pr4, FINE_INPUT_CLASSES),
            float(pol_v2["buttonGroupCoarseThr"]),
        )
        pr5 = [project_pca(e, pca_v5) for e in fr["embs"]]
        bundles_v3[fid] = score_frame_hierarchical_v2_rust(
            pol_v3, fr["cands"], fr["img_rgb"], fr["winFrame"], pr5,
            encode_coarse_matrix(fr["cands"], fr["img_rgb"], fr["winFrame"], pr5, COARSE_CLASSES),
            encode_fine_matrix(fr["cands"], fr["img_rgb"], fr["winFrame"], pr5, FINE_INPUT_CLASSES),
            float(pol_v3["buttonGroupCoarseThr"]),
        )

    # 5-way benchmark
    flat_host = evaluate_via_rust(UNIV_V3_BIN, None, blind_host, flat_v3_feats, thr_flat_v3)
    flat_native = evaluate_via_rust(UNIV_V3_BIN, None, blind_native, flat_v3_feats, thr_flat_v3)
    h1_host = eval_hier_e2e(blind_host, bundles_v1, pol_v1, thr_v1, True)
    h1_native = eval_hier_e2e(blind_native, bundles_v1, pol_v1, thr_v1, True)
    h2_host = eval_hier_e2e(blind_host, bundles_v2, pol_v2, thr_v2, True)
    h2_native = eval_hier_e2e(blind_native, bundles_v2, pol_v2, thr_v2, True)
    h3_host = eval_hier_e2e(blind_host, bundles_v3, pol_v3, thr_v3_h, True)
    h3_native = eval_hier_e2e(blind_native, bundles_v3, pol_v3, thr_v3_h, True)

    c4_host = eval_coarse_stage(blind_host, bundles_v4, thr_v4)
    c4_native = eval_coarse_stage(blind_native, bundles_v4, thr_v4)
    h4_host_p1 = eval_hier_e2e(blind_host, bundles_v4, pol_v4, thr_v4, False)
    h4_host_bt = eval_hier_e2e(blind_host, bundles_v4, pol_v4, thr_v4, True)
    h4_native_p1 = eval_hier_e2e(blind_native, bundles_v4, pol_v4, thr_v4, False)
    h4_native_bt = eval_hier_e2e(blind_native, bundles_v4, pol_v4, thr_v4, True)
    h4_val5 = eval_hier_e2e(val_v5, bundles_v4, pol_v4, thr_v4, True)

    grp_diag_v4 = group_margin_diag(eval_frames, bundles_v4, ["maps_modal", "dlg_send_zh_holdout", "dlg_deny_en_holdout"])
    bt_unit = run_backtrack_unit_test(blind_host, bundles_v4, pol_v4, thr_v4)

    render_grid(h4_host_bt, blind_host, VIZ_HOST_PATH, "Hierarchical v4 Blind Host Apps (9 Frames, 50-Frame Train + Rust)", cols=3)
    render_grid(h4_native_bt, blind_native, VIZ_NATIVE_PATH, "Hierarchical v4 Blind Native Apps (6 Frames, 50-Frame Train + Rust)", cols=3)

    report = {
        "timestamp": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "calibrated": False,
        "candidateAdoption": "not_applied",
        "rustParityMaxAbsDiff": max_diff,
        "selectedSeeds": {"coarse": best_c_seed, "fineInput": best_in_seed, "fineButton": best_btn_seed},
        "models": {
            "coarseV4": rust_info(COARSE_V4_BIN),
            "fineInputV4": rust_info(FINE_IN_V4_BIN),
            "fineButtonV4": rust_info(FINE_BTN_V4_BIN),
        },
        "thresholdsV4": thr_v4,
        "training": {
            "trainFrames": len(train_f),
            "valFrames": len(val_v5),
            "buttonGroupsTrain": sum(len(v) for v in train_btn_groups.values()),
            "buttonMarginPairs": len(btn_pairs),
            "backflowBlameStats": bf_stats,
        },
        "buttonGroupMarginDiagnosticV4": grp_diag_v4,
        "runtimeBacktrackTest": bt_unit,
        "benchmark": {
            "blind_host_apps_v3": {
                "stage1_coarse_v4": c4_host,
                "flat_universal_v3": flat_host["summary"],
                "hier_v1_bt": h1_host["summary"],
                "hier_v2_bt": h2_host["summary"],
                "hier_v3_bt": h3_host["summary"],
                "hier_v4_pass1": h4_host_p1["summary"],
                "hier_v4_bt": h4_host_bt["summary"],
                "hier_v4_misses": h4_host_bt["misses"],
                "hier_v4_fps": h4_host_bt["falsePositives"],
            },
            "blind_native_v2": {
                "stage1_coarse_v4": c4_native,
                "flat_universal_v3": flat_native["summary"],
                "hier_v1_bt": h1_native["summary"],
                "hier_v2_bt": h2_native["summary"],
                "hier_v3_bt": h3_native["summary"],
                "hier_v4_pass1": h4_native_p1["summary"],
                "hier_v4_bt": h4_native_bt["summary"],
                "hier_v4_misses": h4_native_bt["misses"],
                "hier_v4_fps": h4_native_bt["falsePositives"],
            },
            "universal_val_v5": {
                "hier_v4_bt": h4_val5["summary"],
            },
        },
    }
    REPORT_PATH.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    print("\n=== 5-WAY ZERO-LEAKAGE RUST BENCHMARK (Flat v3 vs Hier v1..v4) ===")
    print("Stage1 Coarse v4 host   :", c4_host["top1Hit"], "FP:", c4_host["absentFP"])
    print("Stage1 Coarse v4 native :", c4_native["top1Hit"], "FP:", c4_native["absentFP"])
    for tag, h, n in [
        ("Flat v3 ", flat_host["summary"], flat_native["summary"]),
        ("Hier v1 ", h1_host["summary"], h1_native["summary"]),
        ("Hier v2 ", h2_host["summary"], h2_native["summary"]),
        ("Hier v3 ", h3_host["summary"], h3_native["summary"]),
        ("Hier v4 ", h4_host_bt["summary"], h4_native_bt["summary"]),
    ]:
        kh = "hit" if "hit" in h else "thrTop1Hit"
        hh, nh = int(h[kh].split("/")[0]), int(n[kh].split("/")[0])
        hfp, nfp = int(h["absentFP"].split("/")[0]), int(n["absentFP"].split("/")[0])
        print(f"  {tag}: host={h[kh]} FP={h['absentFP']} | native={n[kh]} FP={n['absentFP']} | TOTAL={hh+nh}/34 ({(hh+nh)/34*100:.1f}%) TOTAL_FP={hfp+nfp}/86 ({(hfp+nfp)/86*100:.1f}%)")
    print("universal_val5 Hier v4  :", h4_val5["summary"])
    print("Group Margin v4         :", grp_diag_v4)
    print("Backtrack Unit Test     :", bt_unit["passed"])
    print("THRESHOLDS v4           :", thr_v4)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
