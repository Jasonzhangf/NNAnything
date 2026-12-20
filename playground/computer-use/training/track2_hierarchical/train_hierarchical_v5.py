#!/usr/bin/env python3
"""Hierarchical v5 Trainer: Real Native Tahoe Apps/Alerts + Balanced Solo-CTA & Group Margin + Dual GT Eval.

Strict zero-leakage splits from scratch/hierarchical_samples/manifest.json:
  - train_v7 (58 frames): universal_train_v3..v7 (incl. 8 genuine native Tahoe alerts/apps!)
  - val_v5 (12 frames):   universal_val_v3..v5 (5-seed selection & threshold calibration ONLY)
  - blind_native_v2 (6):  100% untouched native 6-app blind holdout
  - blind_host_apps_v3 (9): 100% untouched third-party + System Settings blind holdout

Evaluates ALL 6 architectures (Flat v3, Hier v1..v5) via real Rust dist/bin/nn-infer on BOTH:
  1. Legacy partial GT (exact apples-to-apples comparison with v1..v4)
  2. Full visible-row list_item GT (from scratch/blind_full_listitem_gt.json)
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
from train_hierarchical_v4 import PCA_V6_PATH, POLICY_V4_PATH, THR_V4_PATH
from train_universal_v2 import evaluate_via_rust, fit_pca_to_path

HIER_MANIFEST = paths.HIER_CROPS_DIR / "manifest.json"
FULL_LIST_GT_PATH = paths.MANIFESTS_DIR / "blind_full_listitem_gt.json"
POLICY_V5_PATH = paths.resolve_table("nn_hier_policy_v5_table.json")
PCA_V7_PATH = paths.resolve_weight("track2_hierarchical/pca/vit-pca-20d-v7.json")
COARSE_V5_BIN = paths.resolve_weight("track2_hierarchical/v5/mac-coarse-v5.nnbin")
FINE_IN_V5_BIN = paths.resolve_weight("track2_hierarchical/v5/mac-fine-input-v5.nnbin")
FINE_BTN_V5_BIN = paths.resolve_weight("track2_hierarchical/v5/mac-fine-button-v5.nnbin")
THR_V5_PATH = paths.resolve_weight("track2_hierarchical/v5/mac-hier-v5-thresholds.json")
REPORT_PATH = paths.resolve_result("track2_hierarchical/hierarchical-v5-eval-report.json")
VIZ_HOST_PATH = paths.resolve_result("track2_hierarchical/hierarchical-v5-blind-viz.png")
VIZ_NATIVE_PATH = paths.resolve_result("track2_hierarchical/hierarchical-v5-native-viz.png")


def build_balanced_fine_button_arrays_and_pairs(
    frames: list[dict[str, Any]],
    fin_btn_feats: dict[str, dict[str, np.ndarray]],
    coarse_preds: dict[str, dict[str, np.ndarray]],
    btn_groups_map: dict[str, list[dict[str, Any]]],
    hnm_weights: dict[tuple[str, str, int], float] | None = None,
    gate_thr: float = -2.5,
) -> tuple[np.ndarray, np.ndarray, np.ndarray, list[tuple[int, int]]]:
    """Balanced Solo-CTA + Grouped-Button pairwise margin dataset."""
    xs: list[np.ndarray] = []
    ys: list[float] = []
    ws: list[float] = []
    pairs: list[tuple[int, int]] = []

    for fr in frames:
        fid = fr["id"]
        c_sc = coarse_preds[fid]["button"]
        non_btn = [i for i in range(len(fr["cands"])) if i not in fr["coarse_pos"]["button"]]
        top2_hard = set(sorted(non_btn, key=lambda i: float(c_sc[i]), reverse=True)[:2])
        groups = btn_groups_map[fid]
        grp_sibs: dict[int, set[int]] = {}
        for g in groups:
            mems = g["memberIndices"]
            for m in mems:
                grp_sibs.setdefault(m, set()).update(o for o in mems if o != m)

        for fname in FINE_BUTTON_CLASSES:
            X = fin_btn_feats[fid][fname]
            pos = fr["fine_pos"][fname]
            fam = fr["coarse_pos"]["button"]
            other_btns = fr["other_btn_idx"]
            row_idx_of_ci: dict[int, int] = {}

            for ci in range(len(fr["cands"])):
                keep = (ci in pos) or (ci in fam) or (float(c_sc[ci]) > gate_thr) or (ci in top2_hard) or (ci in grp_sibs)
                if not keep:
                    continue
                row_idx_of_ci[ci] = len(xs)
                xs.append(X[ci])
                if ci in pos:
                    ys.append(1.0)
                    pw = 14.0 if fname in ("btn_confirm_agree", "btn_cancel", "btn_deny_reject", "btn_send") else 8.0
                    ws.append(pw)
                else:
                    ys.append(0.0)
                    w = 4.5 if ci in other_btns else (3.5 if ci in fam else 1.6)
                    if hnm_weights and (fid, fname, ci) in hnm_weights:
                        w = max(w, hnm_weights[(fid, fname, ci)])
                    ws.append(w)

            for p_ci in pos:
                if p_ci not in row_idx_of_ci:
                    continue
                sibs = [s for s in grp_sibs.get(p_ci, ()) if s not in pos and s in row_idx_of_ci]
                for s_ci in sibs:
                    pairs.append((row_idx_of_ci[p_ci], row_idx_of_ci[s_ci]))
                # Also pair solo CTAs against hardest non-matching candidate in the frame!
                if not sibs and fname == "btn_confirm_agree":
                    hard_negs = [
                        ci for ci in row_idx_of_ci
                        if ci not in pos and ci not in fam
                    ]
                    if hard_negs:
                        h_ci = max(hard_negs, key=lambda i: float(c_sc[i]))
                        pairs.append((row_idx_of_ci[p_ci], row_idx_of_ci[h_ci]))
                for s_ci in fam:
                    if s_ci in pos or s_ci in grp_sibs.get(p_ci, ()) or s_ci not in row_idx_of_ci:
                        continue
                    pairs.append((row_idx_of_ci[p_ci], row_idx_of_ci[s_ci]))

    return np.stack(xs, axis=0), np.asarray(ys, dtype=np.float64), np.asarray(ws, dtype=np.float64), pairs


def calibrate_v5_thresholds(val_frames: list[dict[str, Any]], bundles: dict[str, dict[str, Any]]) -> dict[str, Any]:
    grid = [0.25, 0.5, 0.75, 1.0, 1.25]
    coarse_strict, coarse_relax = {}, {}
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

    fine_strict, fine_bt = {}, {}
    for fname in CLASSES:
        pos_s, abs_s = [], []
        for fr in val_frames:
            sc = bundles[fr["id"]]["fine"][fname]
            pos = fr["fine_pos"][fname]
            bi = int(np.argmax(sc)); bs = float(sc[bi])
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
        fine_bt[fname] = float(max(0.25, best_t - 0.25))

    return {
        "calibratedOn": f"universal_val_v5 ({len(val_frames)} frames)",
        "blindNativeV2Touched": False,
        "blindHostAppsV3Touched": False,
        "coarseStrictThr": coarse_strict,
        "coarseRelaxThr": coarse_relax,
        "fineStrictThr": fine_strict,
        "fineBacktrackThr": fine_bt,
    }


def apply_full_listitem_gt(frames: list[dict[str, Any]], full_gt_map: dict[str, list[list[int]]]) -> list[dict[str, Any]]:
    out = []
    for fr in frames:
        fid = fr["id"]
        if fid in full_gt_map:
            other_targets = [t for t in fr["targets"] if t["cls"] != "list_item"]
            extra_rows = [{"cls": "list_item", "bbox": bb} for bb in full_gt_map[fid]]
            out.append({**fr, "targets": other_targets + extra_rows})
        else:
            out.append(fr)
    return out


def main() -> int:
    hier_manifest = json.loads(HIER_MANIFEST.read_text(encoding="utf-8"))
    full_list_gt = json.loads(FULL_LIST_GT_PATH.read_text(encoding="utf-8"))

    pol_v1 = load_policy(POLICY_V1_PATH)
    pol_v2 = load_policy(POLICY_V2_PATH)
    pol_v3 = load_policy(POLICY_V3_PATH)
    pol_v4 = load_policy(POLICY_V4_PATH)
    pol_v5 = load_policy(POLICY_V5_PATH)

    pca_v3 = json.loads(PCA_V3_PATH.read_text(encoding="utf-8"))
    pca_v4 = json.loads(PCA_V4_PATH.read_text(encoding="utf-8"))
    pca_v5 = json.loads(PCA_V5_PATH.read_text(encoding="utf-8"))
    pca_v6 = json.loads(PCA_V6_PATH.read_text(encoding="utf-8"))
    thr_flat_v3 = {k: float(v) for k, v in json.loads(THR_V3_PATH.read_text(encoding="utf-8"))["thresholds"].items()}
    thr_v1 = json.loads(THR_V1_PATH.read_text(encoding="utf-8"))
    thr_v2 = json.loads(THR_V2_PATH.read_text(encoding="utf-8"))
    thr_v3 = json.loads(THR_V3_HIER_PATH.read_text(encoding="utf-8"))
    thr_v4 = json.loads(THR_V4_PATH.read_text(encoding="utf-8"))

    train_splits = {"universal_train_v3", "universal_train_v4", "universal_train_v5", "universal_train_v6", "universal_train_v7"}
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
            rc = t["cls"]; cf = pol_v5["fineToCoarse"][rc]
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
            print(f"[prep] {fr['id']:28s} ({fr['split']:20s}) cands={len(cands):3d} hit={hits} new={calls}", flush=True)

    train_f = [f for f in all_frames if f["split"] in train_splits]
    val_v5 = [f for f in all_frames if f["split"] in val_splits]
    blind_native = [f for f in all_frames if f["split"] == "blind_holdout_native_v2"]
    blind_host = [f for f in all_frames if f["split"] == "blind_holdout_host_apps_v3"]
    print(f"[splits] train_v7={len(train_f)} val_v5={len(val_v5)} blind_native={len(blind_native)} blind_host={len(blind_host)}", flush=True)

    pca_v7 = fit_pca_to_path(np.stack(train_embs, axis=0), PCA_V7_PATH, out_dim=20)
    projs_v7, coarse_v7, fin_in_v7 = {}, {}, {}
    for fr in all_frames:
        fid = fr["id"]
        pr = [project_pca(e, pca_v7) for e in fr["embs"]]
        projs_v7[fid] = pr
        coarse_v7[fid] = encode_coarse_matrix(fr["cands"], fr["img_rgb"], fr["winFrame"], pr, COARSE_CLASSES)
        fin_in_v7[fid] = encode_fine_matrix(fr["cands"], fr["img_rgb"], fr["winFrame"], pr, FINE_INPUT_CLASSES)

    seeds = (101, 202, 303, 404, 505)

    # --- Phase 1: 5-seed Val-Selected Coarse v5 ---
    Xc1, yc1, wc1 = build_coarse_v3_arrays(train_f, coarse_v7, seed=19)
    best_c_seed, best_c_f1, best_c_p = None, -1.0, None
    for sd in seeds:
        pc, lc = train_adam_cosine(Xc1, yc1, wc1, init_params(seed=sd), epochs=220, lr_max=0.008, lr_min=0.0003)
        f1 = val_f1_score(pc, val_v5, coarse_v7, COARSE_CLASSES, "coarse_pos", thr=0.5)
        print(f"  [coarse seed {sd}] val_v5 F1={f1:.4f} loss={lc[-1]}", flush=True)
        if f1 > best_c_f1:
            best_c_f1, best_c_seed, best_c_p = f1, sd, pc
    assert best_c_p is not None
    c_hnm1 = mine_coarse_hnm(best_c_p, train_f, coarse_v7, thr=-0.8, weight=3.5)
    Xc2, yc2, wc2 = build_coarse_v3_arrays(train_f, coarse_v7, hnm_weights=c_hnm1, seed=37)
    p_coarse, _ = train_adam_cosine(Xc2, yc2, wc2, best_c_p, epochs=60, lr_max=0.0025, lr_min=0.0002, weight_decay=2e-4)
    print(f"[phase1] selected coarse seed={best_c_seed} valF1={best_c_f1:.4f} HNM={len(c_hnm1)}", flush=True)

    # Stage-1 predicted pools & button groups
    grp_thr = float(pol_v5["buttonGroupCoarseThr"])
    train_coarse_preds, train_btn_groups, fin_btn_v7_train = {}, {}, {}
    for fr in train_f + val_v5:
        fid = fr["id"]
        cs = {c: forward_batch(coarse_v7[fid][c], p_coarse)[0] for c in COARSE_CLASSES}
        if fr["split"] in train_splits:
            train_coarse_preds[fid] = cs
        btn_pool = [i for i, s in enumerate(cs["button"]) if float(s) > grp_thr]
        grps = cluster_button_groups(fr["cands"], btn_pool, fr["img_rgb"])
        if fr["split"] in train_splits:
            train_btn_groups[fid] = grps
        fin_btn_v7_train[fid] = encode_fine_button_relational_matrix(
            fr["cands"], fr["img_rgb"], fr["winFrame"], projs_v7[fid], FINE_BUTTON_CLASSES, grps
        )
    print(f"[phase1] Stage-1 train button groups: {sum(len(v) for v in train_btn_groups.values())} groups", flush=True)

    # --- Phase 2: Balanced Solo-CTA + Grouped-Button Margin Training ---
    Xi1, yi1, wi1 = build_conditioned_fine_input_arrays(train_f, fin_in_v7, train_coarse_preds)
    Xi1_aug, yi1_aug, wi1_aug = augment_rare_positives(Xi1, yi1, wi1, seed=41, factor=1)
    best_in_seed, best_in_f1, best_in_p = None, -1.0, None
    for sd in seeds:
        pi, li = train_adam_cosine(Xi1_aug, yi1_aug, wi1_aug, init_params(seed=sd), epochs=220, lr_max=0.008, lr_min=0.0003)
        f1 = val_f1_score(pi, val_v5, fin_in_v7, FINE_INPUT_CLASSES, "fine_pos", thr=0.5)
        print(f"  [fine_in seed {sd}] val_v5 F1={f1:.4f} loss={li[-1]}", flush=True)
        if f1 > best_in_f1:
            best_in_f1, best_in_seed, best_in_p = f1, sd, pi
    assert best_in_p is not None

    Xb1, yb1, wb1, btn_pairs = build_balanced_fine_button_arrays_and_pairs(
        train_f, fin_btn_v7_train, train_coarse_preds, train_btn_groups
    )
    best_btn_seed, best_btn_f1, best_btn_p = None, -1.0, None
    for sd in seeds:
        pb, lb = train_adam_cosine(
            Xb1, yb1, wb1, init_params(seed=sd), epochs=220, lr_max=0.008, lr_min=0.0003,
            pairs=btn_pairs, margin=2.0, lambda_grp=0.55,
        )
        f1 = val_f1_score(pb, val_v5, fin_btn_v7_train, FINE_BUTTON_CLASSES, "fine_pos", thr=0.5)
        print(f"  [fine_btn seed {sd}] val_v5 F1={f1:.4f} loss={lb[-1]}", flush=True)
        if f1 > best_btn_f1:
            best_btn_f1, best_btn_seed, best_btn_p = f1, sd, pb
    assert best_btn_p is not None

    # --- Phase 3: Error-Blame Backflow Mining on train_v7 ---
    bf_c, bf_in, bf_btn = {}, {}, {}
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
        in_sc = {f: forward_batch(fin_in_v7[fid][f], best_in_p)[0] for f in FINE_INPUT_CLASSES}
        for f in FINE_INPUT_CLASSES:
            pos = fr["fine_pos"][f]; bi = int(np.argmax(in_sc[f]))
            if pos and bi not in pos:
                bf_in[(fid, f, bi)] = 4.5; bf_stats["fine_in_confusion"] += 1
            elif not pos and float(in_sc[f][bi]) > 0.0:
                bf_in[(fid, f, bi)] = 4.0; bf_stats["fine_in_confusion"] += 1
        btn_sc = {f: forward_batch(fin_btn_v7_train[fid][f], best_btn_p)[0] for f in FINE_BUTTON_CLASSES}
        for f in FINE_BUTTON_CLASSES:
            pos = fr["fine_pos"][f]; bi = int(np.argmax(btn_sc[f]))
            if pos and bi not in pos:
                bf_btn[(fid, f, bi)] = 4.5; bf_stats["fine_btn_confusion"] += 1
            elif not pos and float(btn_sc[f][bi]) > 0.0:
                bf_btn[(fid, f, bi)] = 4.0; bf_stats["fine_btn_confusion"] += 1
    print(f"[phase3] backflow blame stats: {bf_stats}", flush=True)

    p_fin_in, p_fin_btn = best_in_p, best_btn_p
    if bf_c:
        Xc3, yc3, wc3 = build_coarse_v3_arrays(train_f, coarse_v7, hnm_weights={**c_hnm1, **bf_c}, seed=47)
        p_coarse, _ = train_adam_cosine(Xc3, yc3, wc3, p_coarse, epochs=45, lr_max=0.002, lr_min=0.0002, weight_decay=2e-4)
    if bf_in:
        Xi2, yi2, wi2 = build_conditioned_fine_input_arrays(train_f, fin_in_v7, train_coarse_preds, hnm_weights=bf_in)
        p_fin_in, _ = train_adam_cosine(Xi2, yi2, wi2, best_in_p, epochs=45, lr_max=0.0025, lr_min=0.0002, weight_decay=2e-4)
    if bf_btn:
        Xb2, yb2, wb2, bp2 = build_balanced_fine_button_arrays_and_pairs(
            train_f, fin_btn_v7_train, train_coarse_preds, train_btn_groups, hnm_weights=bf_btn
        )
        p_fin_btn, _ = train_adam_cosine(
            Xb2, yb2, wb2, best_btn_p, epochs=45, lr_max=0.0025, lr_min=0.0002, weight_decay=2e-4,
            pairs=bp2, margin=2.0, lambda_grp=0.55,
        )

    serialize_nnbin(p_coarse, COARSE_V5_BIN, "mac-coarse-v5", "0.3.0-hier-coarse-v5")
    serialize_nnbin(p_fin_in, FINE_IN_V5_BIN, "mac-fine-input-v5", "0.3.0-hier-fine-input-v5")
    serialize_nnbin(p_fin_btn, FINE_BTN_V5_BIN, "mac-fine-button-v5", "0.3.0-hier-fine-button-v5-rel")

    # Score val + blind via real Rust dist/bin/nn-infer + assert parity < 1e-5
    eval_frames = val_v5 + blind_native + blind_host
    bundles_v5, max_diff = {}, 0.0
    for fr in eval_frames:
        fid = fr["id"]
        b = score_frame_hierarchical_v2_rust(
            pol_v5, fr["cands"], fr["img_rgb"], fr["winFrame"], projs_v7[fid], coarse_v7[fid], fin_in_v7[fid], grp_thr
        )
        bundles_v5[fid] = b
        for cname in COARSE_CLASSES:
            py_s, _ = forward_batch(coarse_v7[fid][cname], p_coarse)
            max_diff = max(max_diff, float(np.max(np.abs(b["coarse"][cname] - py_s))))
        for fname in FINE_INPUT_CLASSES:
            py_s, _ = forward_batch(fin_in_v7[fid][fname], p_fin_in)
            max_diff = max(max_diff, float(np.max(np.abs(b["fine"][fname] - py_s))))
        for fname in FINE_BUTTON_CLASSES:
            py_s, _ = forward_batch(b["fineButtonMats"][fname], p_fin_btn)
            max_diff = max(max_diff, float(np.max(np.abs(b["fine"][fname] - py_s))))
    print(f"[parity] Python-vs-Rust max abs diff across all 3 v5 models = {max_diff:.2e}", flush=True)
    if max_diff >= 1e-5:
        raise RuntimeError(f"Rust parity check FAILED: {max_diff}")

    thr_v5 = calibrate_v5_thresholds(val_v5, bundles_v5)
    THR_V5_PATH.write_text(json.dumps(thr_v5, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    # Legacy baselines (Flat v3, Hier v1..v4) via real Rust nn-infer
    bundles_v1, bundles_v2, bundles_v3, bundles_v4, flat_v3_feats = {}, {}, {}, {}, {}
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
        pr6 = [project_pca(e, pca_v6) for e in fr["embs"]]
        bundles_v4[fid] = score_frame_hierarchical_v2_rust(
            pol_v4, fr["cands"], fr["img_rgb"], fr["winFrame"], pr6,
            encode_coarse_matrix(fr["cands"], fr["img_rgb"], fr["winFrame"], pr6, COARSE_CLASSES),
            encode_fine_matrix(fr["cands"], fr["img_rgb"], fr["winFrame"], pr6, FINE_INPUT_CLASSES),
            float(pol_v4["buttonGroupCoarseThr"]),
        )

    # Full visible-row GT variant of blind_host (evaluated across ALL 6 architectures!)
    blind_host_full = apply_full_listitem_gt(blind_host, full_list_gt)

    def run_6way(host_set: list[dict[str, Any]], native_set: list[dict[str, Any]]) -> dict[str, Any]:
        rows = {}
        for tag, mode in [
            ("flat_v3", "flat"),
            ("hier_v1", (bundles_v1, pol_v1, thr_v1)),
            ("hier_v2", (bundles_v2, pol_v2, thr_v2)),
            ("hier_v3", (bundles_v3, pol_v3, thr_v3)),
            ("hier_v4", (bundles_v4, pol_v4, thr_v4)),
            ("hier_v5", (bundles_v5, pol_v5, thr_v5)),
        ]:
            if mode == "flat":
                rh = evaluate_via_rust(UNIV_V3_BIN, None, host_set, flat_v3_feats, thr_flat_v3)
                rn = evaluate_via_rust(UNIV_V3_BIN, None, native_set, flat_v3_feats, thr_flat_v3)
                sh, sn = rh["summary"], rn["summary"]
                hh, nh = int(sh["thrTop1Hit"].split("/")[0]), int(sn["thrTop1Hit"].split("/")[0])
                hfp, nfp = int(sh["absentFP"].split("/")[0]), int(sn["absentFP"].split("/")[0])
                rows[tag] = {"host": sh["thrTop1Hit"], "hostFP": sh["absentFP"], "native": sn["thrTop1Hit"], "nativeFP": sn["absentFP"], "total": f"{hh+nh}/34", "totalRate": round((hh+nh)/34, 4), "totalFP": f"{hfp+nfp}/86"}
            else:
                b, pol, thr = mode
                rh = eval_hier_e2e(host_set, b, pol, thr, True)
                rn = eval_hier_e2e(native_set, b, pol, thr, True)
                sh, sn = rh["summary"], rn["summary"]
                hh, nh = int(sh["hit"].split("/")[0]), int(sn["hit"].split("/")[0])
                hfp, nfp = int(sh["absentFP"].split("/")[0]), int(sn["absentFP"].split("/")[0])
                rows[tag] = {"host": sh["hit"], "hostFP": sh["absentFP"], "native": sn["hit"], "nativeFP": sn["absentFP"], "total": f"{hh+nh}/34", "totalRate": round((hh+nh)/34, 4), "totalFP": f"{hfp+nfp}/86", "btRecov": sh["backtrackRecoveries"] + sn["backtrackRecoveries"], "host_misses": rh["misses"], "native_misses": rn["misses"], "host_fps": rh["falsePositives"], "native_fps": rn["falsePositives"]}
        return rows

    legacy_6way = run_6way(blind_host, blind_native)
    full_gt_6way = run_6way(blind_host_full, blind_native)

    c5_host = eval_coarse_stage(blind_host, bundles_v5, thr_v5)
    c5_native = eval_coarse_stage(blind_native, bundles_v5, thr_v5)
    h5_val5 = eval_hier_e2e(val_v5, bundles_v5, pol_v5, thr_v5, True)
    h5_host_full_res = eval_hier_e2e(blind_host_full, bundles_v5, pol_v5, thr_v5, True)
    h5_native_res = eval_hier_e2e(blind_native, bundles_v5, pol_v5, thr_v5, True)

    grp_diag_v5 = group_margin_diag(eval_frames, bundles_v5, ["maps_modal", "dlg_send_zh_holdout", "dlg_deny_en_holdout"])
    bt_unit = run_backtrack_unit_test(blind_host, bundles_v5, pol_v5, thr_v5)

    render_grid(h5_host_full_res, blind_host_full, VIZ_HOST_PATH, "Hierarchical v5 Blind Host Apps (9 Frames, 58-Frame Train, Full List GT)", cols=3)
    render_grid(h5_native_res, blind_native, VIZ_NATIVE_PATH, "Hierarchical v5 Blind Native Apps (6 Frames, 58-Frame Train + Rust)", cols=3)

    report = {
        "timestamp": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "calibrated": False,
        "candidateAdoption": "not_applied",
        "rustParityMaxAbsDiff": max_diff,
        "selectedSeeds": {"coarse": best_c_seed, "fineInput": best_in_seed, "fineButton": best_btn_seed},
        "models": {
            "coarseV5": rust_info(COARSE_V5_BIN),
            "fineInputV5": rust_info(FINE_IN_V5_BIN),
            "fineButtonV5": rust_info(FINE_BTN_V5_BIN),
        },
        "thresholdsV5": thr_v5,
        "training": {
            "trainFrames": len(train_f),
            "valFrames": len(val_v5),
            "buttonGroupsTrain": sum(len(v) for v in train_btn_groups.values()),
            "buttonMarginPairs": len(btn_pairs),
            "backflowBlameStats": bf_stats,
        },
        "stage1Coarse": {"host": c5_host, "native": c5_native},
        "universalValV5": h5_val5["summary"],
        "buttonGroupMarginDiagnosticV5": grp_diag_v5,
        "runtimeBacktrackTest": bt_unit,
        "legacyPartialGT_6Way": {k: {kk: vv for kk, vv in v.items() if not kk.endswith("_misses") and not kk.endswith("_fps")} for k, v in legacy_6way.items()},
        "fullVisibleListGT_6Way": {k: {kk: vv for kk, vv in v.items() if not kk.endswith("_misses") and not kk.endswith("_fps")} for k, v in full_gt_6way.items()},
        "hierV5Detail": {
            "hostLegacyMisses": legacy_6way["hier_v5"]["host_misses"],
            "hostFullGTMisses": full_gt_6way["hier_v5"]["host_misses"],
            "nativeMisses": legacy_6way["hier_v5"]["native_misses"],
            "hostFPs": legacy_6way["hier_v5"]["host_fps"],
            "nativeFPs": legacy_6way["hier_v5"]["native_fps"],
        },
    }
    REPORT_PATH.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    print("\n=== 6-WAY BENCHMARK: LEGACY PARTIAL GT (APPLES-TO-APPLES) ===")
    for k, v in report["legacyPartialGT_6Way"].items():
        print(f"  {k:8s}: host={v['host']} (FP {v['hostFP']}) | native={v['native']} (FP {v['nativeFP']}) | TOTAL={v['total']} ({v['totalRate']*100:.1f}%) FP={v['totalFP']}")
    print("\n=== 6-WAY BENCHMARK: FULL VISIBLE-ROW LIST_ITEM GT ===")
    for k, v in report["fullVisibleListGT_6Way"].items():
        print(f"  {k:8s}: host={v['host']} (FP {v['hostFP']}) | native={v['native']} (FP {v['nativeFP']}) | TOTAL={v['total']} ({v['totalRate']*100:.1f}%) FP={v['totalFP']}")
    print("\nuniversal_val_v5 Hier v5:", h5_val5["summary"])
    print("Stage1 Coarse v5 host/native:", c5_host["top1Hit"], c5_host["absentFP"], "/", c5_native["top1Hit"], c5_native["absentFP"])
    print("Group Margin v5:", grp_diag_v5)
    print("Backtrack Unit Test:", bt_unit["passed"])
    print("THRESHOLDS v5:", thr_v5)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
