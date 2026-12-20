#!/usr/bin/env python3
"""Hierarchical v2 Trainer: Coarse-Conditioned Fine + Button Co-occurrence Group Margin Loss.

Strict zero-leakage splits from scratch/hierarchical_samples/manifest.json:
  - train_v4 (33 frames): universal_train_v3 (27) + universal_train_v4 (6)
  - val_v3 (8 frames):    universal_val_v3 (threshold calibration ONLY)
  - blind_native_v2 (6):  untouched native 6-app blind holdout
  - blind_host_apps_v3 (9): untouched third-party + System Settings blind holdout

Upgrades over hierarchical-v1:
  1. True coarse-conditioned Stage-2 training (eliminates 1:110 trivial-bg imbalance).
  2. Multi-button co-occurrence relational encoding (slots 5..7) + Pairwise Button-Group
     Margin Loss (margin=2.0, lambda_grp=0.6) over Stage-1-predicted button groups.
  3. Real-world form text_input + multi-color splash CTA training expansion.

All artifacts remain strictly under scratch/, exact 64-dim NNBIN001, Rust dist/bin/nn-infer,
calibrated: false, candidateAdoption: not_applied.
"""

from __future__ import annotations

import json
import sys
import time
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image, ImageDraw, ImageFont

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
    predict_role_hierarchical,
    score_frame_hierarchical_rust,
    score_frame_hierarchical_v2_rust,
)
from nn_gui_service import batch_get_vit_embeddings
from train_and_eval import clone_params, forward_batch, init_params, rust_info, serialize_nnbin
from train_hierarchical_v1 import (
    COARSE_CLASSES,
    FINE_BUTTON_CLASSES,
    FINE_INPUT_CLASSES,
    build_coarse_arrays,
    calibrate_hier_thresholds,
    eval_coarse_stage,
    eval_hier_e2e,
    load_font,
    mine_coarse_hnm,
    run_backtrack_unit_test,
)
from train_universal_v2 import evaluate_via_rust, fit_pca_to_path, mirror_search_box_vec, train_adam

HIER_MANIFEST = paths.HIER_CROPS_DIR / "manifest.json"
POLICY_V1_PATH = paths.resolve_table("nn_hier_policy_table.json")
POLICY_V2_PATH = paths.resolve_table("nn_hier_policy_v2_table.json")
THR_V1_PATH = paths.resolve_weight("track2_hierarchical/v1/mac-hier-v1-thresholds.json")
PCA_V3_PATH = paths.resolve_weight("track1_flat/vit-pca-20d-v3.json")
UNIV_V3_BIN = paths.resolve_weight("track1_flat/mac-base-universal-v3.nnbin")
THR_V3_PATH = paths.resolve_weight("track1_flat/mac-base-v3-thresholds.json")

PCA_V4_PATH = paths.resolve_weight("track2_hierarchical/pca/vit-pca-20d-v4.json")
COARSE_V2_BIN = paths.resolve_weight("track2_hierarchical/v2/mac-coarse-v2.nnbin")
FINE_IN_V2_BIN = paths.resolve_weight("track2_hierarchical/v2/mac-fine-input-v2.nnbin")
FINE_BTN_V2_BIN = paths.resolve_weight("track2_hierarchical/v2/mac-fine-button-v2.nnbin")
THR_V2_PATH = paths.resolve_weight("track2_hierarchical/v2/mac-hier-v2-thresholds.json")
REPORT_PATH = paths.resolve_result("track2_hierarchical/hierarchical-v2-eval-report.json")
VIZ_HOST_PATH = paths.resolve_result("track2_hierarchical/hierarchical-v2-blind-viz.png")
VIZ_NATIVE_PATH = paths.resolve_result("track2_hierarchical/hierarchical-v2-native-viz.png")


def train_adam_with_group_margin(
    X: np.ndarray,
    y: np.ndarray,
    w: np.ndarray,
    pairs: list[tuple[int, int]],
    init_p: dict[str, np.ndarray],
    epochs: int = 130,
    lr: float = 0.008,
    weight_decay: float = 1e-4,
    margin: float = 2.0,
    lambda_grp: float = 0.6,
) -> tuple[dict[str, np.ndarray], list[float]]:
    """Weighted BCE + Pairwise Co-occurring Button-Group Hinge Margin Loss."""
    p = clone_params(init_p)
    m = {k: np.zeros_like(v) for k, v in p.items()}
    v = {k: np.zeros_like(v) for k, v in p.items()}
    beta1, beta2, eps = 0.9, 0.999, 1e-8
    w_sum = max(float(np.sum(w)), 1.0)
    pos_idx = np.asarray([a for a, _ in pairs], dtype=np.int64) if pairs else np.zeros(0, dtype=np.int64)
    neg_idx = np.asarray([b for _, b in pairs], dtype=np.int64) if pairs else np.zeros(0, dtype=np.int64)
    n_pairs = max(1, len(pairs))
    losses: list[float] = []

    for step in range(1, epochs + 1):
        scores, cache = forward_batch(X, p)
        probs = 1.0 / (1.0 + np.exp(-np.clip(scores, -30.0, 30.0)))
        bce = np.maximum(scores, 0.0) - scores * y + np.log1p(np.exp(-np.abs(scores)))
        loss = float(np.sum(w * bce) / w_sum)

        d_scores = w * (probs - y) / w_sum
        if len(pairs) > 0 and lambda_grp > 0.0:
            diffs = margin - (scores[pos_idx] - scores[neg_idx])
            active = diffs > 0.0
            if np.any(active):
                grp_loss = float(np.sum(diffs[active]) / n_pairs)
                loss += lambda_grp * grp_loss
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
            g = grads[k]
            if k.startswith("W"):
                g = g + weight_decay * p[k]
            m[k] = beta1 * m[k] + (1.0 - beta1) * g
            v[k] = beta2 * v[k] + (1.0 - beta2) * (g * g)
            m_hat = m[k] / (1.0 - beta1 ** step)
            v_hat = v[k] / (1.0 - beta2 ** step)
            p[k] = p[k] - lr * m_hat / (np.sqrt(v_hat) + eps)
    return p, losses


def build_conditioned_fine_input_arrays(
    frames: list[dict[str, Any]],
    fin_in_feats: dict[str, dict[str, np.ndarray]],
    coarse_preds: dict[str, dict[str, np.ndarray]],
    hnm_weights: dict[tuple[str, str, int], float] | None = None,
    gate_thr: float = -2.5,
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    xs, ys, ws = [], [], []
    for fr in frames:
        fid = fr["id"]
        c_sc = coarse_preds[fid]["input_field"]
        # Top-2 hardest non-input candidates per frame
        non_in = [i for i in range(len(fr["cands"])) if i not in fr["coarse_pos"]["input_field"]]
        top2_hard = set(sorted(non_in, key=lambda i: float(c_sc[i]), reverse=True)[:2])
        for fname in FINE_INPUT_CLASSES:
            X = fin_in_feats[fid][fname]
            pos = fr["fine_pos"][fname]
            sib = fr["coarse_pos"]["input_field"] - pos
            for ci in range(len(fr["cands"])):
                keep = (ci in pos) or (ci in sib) or (float(c_sc[ci]) > gate_thr) or (ci in top2_hard)
                if not keep:
                    continue
                vec = X[ci]
                if ci in pos:
                    pw = 12.0 if fname == "text_input" else 10.0
                    xs.append(vec); ys.append(1.0); ws.append(pw)
                    if fname == "search_box":
                        xs.append(mirror_search_box_vec(vec)); ys.append(1.0); ws.append(pw)
                else:
                    w = 3.5 if ci in sib else 1.8
                    if hnm_weights and (fid, fname, ci) in hnm_weights:
                        w = max(w, hnm_weights[(fid, fname, ci)])
                    xs.append(vec); ys.append(0.0); ws.append(w)
                    if fname == "search_box" and (ci in sib or float(c_sc[ci]) > gate_thr):
                        xs.append(mirror_search_box_vec(vec)); ys.append(0.0); ws.append(w)
    return np.stack(xs, axis=0), np.asarray(ys, dtype=np.float64), np.asarray(ws, dtype=np.float64)


def build_conditioned_fine_button_arrays_and_pairs(
    frames: list[dict[str, Any]],
    fin_btn_feats: dict[str, dict[str, np.ndarray]],
    coarse_preds: dict[str, dict[str, np.ndarray]],
    btn_groups_map: dict[str, list[dict[str, Any]]],
    hnm_weights: dict[tuple[str, str, int], float] | None = None,
    gate_thr: float = -2.5,
) -> tuple[np.ndarray, np.ndarray, np.ndarray, list[tuple[int, int]]]:
    """Coarse-conditioned button dataset + pairwise (positive_btn, sibling_in_same_group) pairs."""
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
        # Map member index -> list of group sibling indices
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
                    pw = 10.0 if fname in ("btn_confirm_agree", "btn_cancel", "btn_deny_reject", "btn_send") else 8.0
                    ws.append(pw)
                else:
                    ys.append(0.0)
                    w = 4.5 if ci in other_btns else (3.5 if ci in fam else 1.8)
                    if hnm_weights and (fid, fname, ci) in hnm_weights:
                        w = max(w, hnm_weights[(fid, fname, ci)])
                    ws.append(w)

            # Build pairwise co-occurrence pairs for every (positive button, sibling in same group)
            for p_ci in pos:
                if p_ci not in row_idx_of_ci:
                    continue
                for s_ci in grp_sibs.get(p_ci, ()):
                    if s_ci in pos or s_ci not in row_idx_of_ci:
                        continue
                    pairs.append((row_idx_of_ci[p_ci], row_idx_of_ci[s_ci]))
                # Also pair against any non-matching fam button in the same frame if no group sibling hit
                for s_ci in fam:
                    if s_ci in pos or s_ci in grp_sibs.get(p_ci, ()) or s_ci not in row_idx_of_ci:
                        continue
                    pairs.append((row_idx_of_ci[p_ci], row_idx_of_ci[s_ci]))

    return np.stack(xs, axis=0), np.asarray(ys, dtype=np.float64), np.asarray(ws, dtype=np.float64), pairs


def render_grid(eval_res: dict[str, Any], frames: list[dict[str, Any]], out_path: Path, title_prefix: str, cols: int = 3) -> None:
    n = len(frames)
    rows = (n + cols - 1) // cols
    tw, th, header_h = 640, 400, 54
    canvas = Image.new("RGB", (cols * tw, header_h + rows * th), (24, 26, 30))
    d_all = ImageDraw.Draw(canvas)
    f_hdr, f_title, f_lbl = load_font(19), load_font(15), load_font(12)
    s = eval_res["summary"]
    d_all.text(
        (16, 16),
        f"{title_prefix}  |  Recall {s['proposerRecall']}  Hit {s['hit']} ({s['hitRate']*100:.1f}%)  "
        f"AbsentFP {s['absentFP']} ({s['absentFPRate']*100:.1f}%)  BT-Recov:{s['backtrackRecoveries']}",
        fill=(240, 244, 248),
        font=f_hdr,
    )
    by_id = {f["id"]: f for f in eval_res["frames"]}
    sx, sy = tw / 1280.0, th / 800.0
    for idx, fr in enumerate(frames):
        r, c = divmod(idx, cols)
        ox, oy = c * tw, header_h + r * th
        tile = Image.fromarray(fr["img_rgb"]).resize((tw, th), Image.Resampling.LANCZOS)
        d = ImageDraw.Draw(tile)
        wx, wy, ww, wh = fr["winFrame"]
        d.rectangle([wx * sx, wy * sy, (wx + ww) * sx, (wy + wh) * sy], outline=(255, 215, 0), width=1)
        info = by_id[fr["id"]]
        hits = pres = fps = 0
        for role, ri in info["roles"].items():
            if ri["status"] == "present":
                pres += 1
                hits += int(ri["hit"])
                for gb in ri["gtBoxes"]:
                    x, y, bw, bh = gb
                    d.rectangle([x * sx, y * sy, (x + bw) * sx, (y + bh) * sy], outline=(0, 230, 120), width=2)
                pb = ri["predBox"]
                if pb:
                    x, y, bw, bh = pb
                    color = (0, 220, 255) if (ri["hit"] and ri["passUsed"] == 1) else ((255, 235, 80) if ri["hit"] else (255, 140, 0))
                    d.rectangle([x * sx, y * sy, (x + bw) * sx, (y + bh) * sy], outline=color, width=2)
                    pflag = "P2" if ri["passUsed"] == 2 and ri["hit"] else ("P1" if ri["hit"] else "!")
                    tag = f"{role}[{pflag}]:{ri['coarseScore']:.1f}/{ri['fineScore']:.1f}"
                    tx, ty = max(2, int(x * sx)), max(28, int(y * sy) - 14)
                    d.rectangle([tx, ty, tx + len(tag) * 6 + 6, ty + 13], fill=(20, 20, 24))
                    d.text((tx + 2, ty), tag, fill=color, font=f_lbl)
            elif ri["falsePositive"]:
                fps += 1
                pb = ri["predBox"]
                if pb:
                    x, y, bw, bh = pb
                    d.rectangle([x * sx, y * sy, (x + bw) * sx, (y + bh) * sy], outline=(255, 65, 65), width=2)
                    tag = f"FP:{role}[P{ri['passUsed']}]:{ri['coarseScore']:.1f}/{ri['fineScore']:.1f}"
                    tx, ty = max(2, int(x * sx)), min(th - 16, int((y + bh) * sy) + 2)
                    d.rectangle([tx, ty, tx + len(tag) * 6 + 6, ty + 13], fill=(80, 10, 10))
                    d.text((tx + 2, ty), tag, fill=(255, 220, 220), font=f_lbl)
        d.rectangle([0, 0, tw, 24], fill=(15, 18, 22))
        d.text(
            (8, 3),
            f"{fr['app']} | {fr['id']}  Hit:{hits}/{pres}  FP:{fps}",
            fill=(140, 255, 180) if (hits == pres and fps == 0) else (255, 220, 130),
            font=f_title,
        )
        canvas.paste(tile, (ox, oy))
    canvas.save(out_path)
    print(f"[viz] Saved {out_path} ({canvas.size[0]}x{canvas.size[1]})", flush=True)


def group_margin_diag(
    frames: list[dict[str, Any]],
    bundles: dict[str, dict[str, Any]],
    target_ids: list[str],
) -> list[dict[str, Any]]:
    """Measure fine_button score separation between true button and sibling buttons on multi-button screens."""
    out = []
    for fid in target_ids:
        fr = next((f for f in frames if f["id"] == fid), None)
        if not fr:
            continue
        b = bundles[fid]
        for role in ("btn_confirm_agree", "btn_cancel", "btn_deny_reject"):
            pos = fr["fine_pos"][role]
            if not pos:
                continue
            sc = b["fine"][role]
            pos_best = max(float(sc[i]) for i in pos)
            sibs = [i for i in fr["coarse_pos"]["button"] if i not in pos and not (fr["cands"][i]["bbox"][2] <= 24 and fr["cands"][i]["bbox"][3] <= 24)]
            if not sibs:
                continue
            sib_best = max(float(sc[i]) for i in sibs)
            out.append({
                "frame": fid,
                "role": role,
                "posBestScore": round(pos_best, 3),
                "hardestSiblingScore": round(sib_best, 3),
                "margin": round(pos_best - sib_best, 3),
                "numDetectedGroups": len(b.get("buttonGroups", [])),
            })
    return out


def main() -> int:
    hier_manifest = json.loads(HIER_MANIFEST.read_text(encoding="utf-8"))
    pol_v1 = load_policy(POLICY_V1_PATH)
    pol_v2 = load_policy(POLICY_V2_PATH)
    pca_v3 = json.loads(PCA_V3_PATH.read_text(encoding="utf-8"))
    thr_v1 = json.loads(THR_V1_PATH.read_text(encoding="utf-8"))
    thr_flat_v3 = {k: float(v) for k, v in json.loads(THR_V3_PATH.read_text(encoding="utf-8"))["thresholds"].items()}

    # Load all 56 frames + single-worker ViT embeddings
    all_frames: list[dict[str, Any]] = []
    train_embs: list[np.ndarray] = []
    for fr in hier_manifest["frames"]:
        cands, img_rgb = propose_candidates(fr["path"], fr["winFrame"])
        embs, hits, calls = batch_get_vit_embeddings(img_rgb, [c["bbox"] for c in cands], max_workers=1)
        is_train = fr["split"] in ("universal_train_v3", "universal_train_v4")
        if is_train:
            train_embs.extend(embs)
        coarse_pos: dict[str, set[int]] = {c: set() for c in COARSE_CLASSES}
        coarse_exp_neg: dict[str, set[int]] = {c: set() for c in COARSE_CLASSES}
        fine_pos: dict[str, set[int]] = {f: set() for f in CLASSES}
        other_btn_idx: set[int] = set()
        for t in fr["targets"]:
            rc = t["cls"]
            cf = pol_v2["fineToCoarse"][rc]
            for ci, c in enumerate(cands):
                if matches_gt(c["bbox"], t["bbox"]):
                    fine_pos[rc].add(ci)
                    coarse_pos[cf].add(ci)
        for ob in fr.get("otherButtons", []):
            for ci, c in enumerate(cands):
                if matches_gt(c["bbox"], ob["bbox"]):
                    coarse_pos["button"].add(ci)
                    other_btn_idx.add(ci)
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
            print(f"[prep] {fr['id']:24s} ({fr['split']:20s}) cands={len(cands):3d} hit={hits} new={calls}", flush=True)

    train_f = [f for f in all_frames if f["split"] in ("universal_train_v3", "universal_train_v4")]
    val_f = [f for f in all_frames if f["split"] == "universal_val_v3"]
    blind_native = [f for f in all_frames if f["split"] == "blind_holdout_native_v2"]
    blind_host = [f for f in all_frames if f["split"] == "blind_holdout_host_apps_v3"]
    print(f"[splits] train_v4={len(train_f)} val_v3={len(val_f)} blind_native_v2={len(blind_native)} blind_host_v3={len(blind_host)}", flush=True)

    # Fit PCA v4 strictly on train_v4 (ZERO leakage!)
    pca_v4 = fit_pca_to_path(np.stack(train_embs, axis=0), PCA_V4_PATH, out_dim=20)

    # Encode v4 matrices (coarse & fine_input; fine_button waits for Stage-1 predicted groups!)
    projs_v4: dict[str, list[np.ndarray]] = {}
    coarse_v4: dict[str, dict[str, np.ndarray]] = {}
    fin_in_v4: dict[str, dict[str, np.ndarray]] = {}
    for fr in all_frames:
        fid = fr["id"]
        pr = [project_pca(e, pca_v4) for e in fr["embs"]]
        projs_v4[fid] = pr
        coarse_v4[fid] = encode_coarse_matrix(fr["cands"], fr["img_rgb"], fr["winFrame"], pr, COARSE_CLASSES)
        fin_in_v4[fid] = encode_fine_matrix(fr["cands"], fr["img_rgb"], fr["winFrame"], pr, FINE_INPUT_CLASSES)

    # --- Phase 1: Coarse v2 ---
    Xc1, yc1, wc1 = build_coarse_arrays(train_f, coarse_v4)
    p_c1, loss_c1 = train_adam(Xc1, yc1, wc1, init_params(seed=101), epochs=125, lr=0.008, weight_decay=1e-4)
    c_hnm1 = mine_coarse_hnm(p_c1, train_f, coarse_v4, thr=-0.8, weight=3.5)
    Xc2, yc2, wc2 = build_coarse_arrays(train_f, coarse_v4, hnm_weights=c_hnm1)
    p_coarse, loss_c2 = train_adam(Xc2, yc2, wc2, p_c1, epochs=45, lr=0.003, weight_decay=2e-4)
    print(f"[phase1] coarse_v2 loss {loss_c1} -> HNM({len(c_hnm1)}) -> {loss_c2}", flush=True)

    # Score Phase-1 coarse on train_v4 to get Stage-1 admitted pools + Stage-1 predicted button groups!
    grp_thr = float(pol_v2["buttonGroupCoarseThr"])
    train_coarse_preds: dict[str, dict[str, np.ndarray]] = {}
    train_btn_groups: dict[str, list[dict[str, Any]]] = {}
    fin_btn_v4_train: dict[str, dict[str, np.ndarray]] = {}
    for fr in train_f:
        fid = fr["id"]
        cs = {c: forward_batch(coarse_v4[fid][c], p_coarse)[0] for c in COARSE_CLASSES}
        train_coarse_preds[fid] = cs
        btn_pool = [i for i, s in enumerate(cs["button"]) if float(s) > grp_thr]
        grps = cluster_button_groups(fr["cands"], btn_pool, fr["img_rgb"])
        train_btn_groups[fid] = grps
        fin_btn_v4_train[fid] = encode_fine_button_relational_matrix(
            fr["cands"], fr["img_rgb"], fr["winFrame"], projs_v4[fid], FINE_BUTTON_CLASSES, grps
        )
    print(f"[phase1] Stage-1 predicted train button groups: {sum(len(v) for v in train_btn_groups.values())} groups across {sum(1 for v in train_btn_groups.values() if v)} frames", flush=True)

    # --- Phase 2: True Coarse-Conditioned Fine Training + Pairwise Button-Group Margin Loss ---
    Xi1, yi1, wi1 = build_conditioned_fine_input_arrays(train_f, fin_in_v4, train_coarse_preds)
    p_in1, loss_in1 = train_adam(Xi1, yi1, wi1, init_params(seed=202), epochs=125, lr=0.008, weight_decay=1e-4)

    Xb1, yb1, wb1, btn_pairs = build_conditioned_fine_button_arrays_and_pairs(
        train_f, fin_btn_v4_train, train_coarse_preds, train_btn_groups
    )
    p_btn1, loss_btn1 = train_adam_with_group_margin(
        Xb1, yb1, wb1, btn_pairs, init_params(seed=303), epochs=130, lr=0.008, weight_decay=1e-4, margin=2.0, lambda_grp=0.6
    )
    print(f"[phase2] cond fine_in rows={len(Xi1)} loss={loss_in1} | cond fine_btn rows={len(Xb1)} pairs={len(btn_pairs)} loss={loss_btn1}", flush=True)

    # --- Phase 3: Error-Blame Backflow Mining on train_v4 ---
    bf_c: dict[tuple[str, str, int], float] = {}
    bf_in: dict[tuple[str, str, int], float] = {}
    bf_btn: dict[tuple[str, str, int], float] = {}
    bf_stats = {"coarse_miss": 0, "coarse_fp": 0, "fine_in_confusion": 0, "fine_btn_confusion": 0}
    for fr in train_f:
        fid = fr["id"]
        cs = train_coarse_preds[fid]
        for cname in COARSE_CLASSES:
            pos = fr["coarse_pos"][cname]
            if pos:
                for pi in pos:
                    if float(cs[cname][pi]) <= 0.5:
                        bf_stats["coarse_miss"] += 1
            else:
                bi = int(np.argmax(cs[cname]))
                if float(cs[cname][bi]) > 0.0:
                    bf_c[(fid, cname, bi)] = 4.0
                    bf_stats["coarse_fp"] += 1
        in_sc = {f: forward_batch(fin_in_v4[fid][f], p_in1)[0] for f in FINE_INPUT_CLASSES}
        for f in FINE_INPUT_CLASSES:
            pos = fr["fine_pos"][f]
            bi = int(np.argmax(in_sc[f]))
            if pos and bi not in pos:
                bf_in[(fid, f, bi)] = 4.5; bf_stats["fine_in_confusion"] += 1
            elif not pos and float(in_sc[f][bi]) > 0.0:
                bf_in[(fid, f, bi)] = 4.0; bf_stats["fine_in_confusion"] += 1
        btn_sc = {f: forward_batch(fin_btn_v4_train[fid][f], p_btn1)[0] for f in FINE_BUTTON_CLASSES}
        for f in FINE_BUTTON_CLASSES:
            pos = fr["fine_pos"][f]
            bi = int(np.argmax(btn_sc[f]))
            if pos and bi not in pos:
                bf_btn[(fid, f, bi)] = 4.5; bf_stats["fine_btn_confusion"] += 1
            elif not pos and float(btn_sc[f][bi]) > 0.0:
                bf_btn[(fid, f, bi)] = 4.0; bf_stats["fine_btn_confusion"] += 1
    print(f"[phase3] backflow blame stats: {bf_stats}", flush=True)

    loss_c3: list[float] = []
    if bf_c:
        Xc3, yc3, wc3 = build_coarse_arrays(train_f, coarse_v4, hnm_weights={**c_hnm1, **bf_c})
        p_coarse, loss_c3 = train_adam(Xc3, yc3, wc3, p_coarse, epochs=35, lr=0.002, weight_decay=2e-4)
    p_fin_in, loss_in2 = p_in1, []
    if bf_in:
        Xi2, yi2, wi2 = build_conditioned_fine_input_arrays(train_f, fin_in_v4, train_coarse_preds, hnm_weights=bf_in)
        p_fin_in, loss_in2 = train_adam(Xi2, yi2, wi2, p_in1, epochs=40, lr=0.0025, weight_decay=2e-4)
    p_fin_btn, loss_btn2 = p_btn1, []
    if bf_btn:
        Xb2, yb2, wb2, bp2 = build_conditioned_fine_button_arrays_and_pairs(
            train_f, fin_btn_v4_train, train_coarse_preds, train_btn_groups, hnm_weights=bf_btn
        )
        p_fin_btn, loss_btn2 = train_adam_with_group_margin(
            Xb2, yb2, wb2, bp2, p_btn1, epochs=40, lr=0.0025, weight_decay=2e-4, margin=2.0, lambda_grp=0.6
        )

    # Save exact 64-dim NNBIN001 binaries
    serialize_nnbin(p_coarse, COARSE_V2_BIN, "mac-coarse-v2", "0.3.0-hier-coarse-v2")
    serialize_nnbin(p_fin_in, FINE_IN_V2_BIN, "mac-fine-input-v2", "0.3.0-hier-fine-input-v2")
    serialize_nnbin(p_fin_btn, FINE_BTN_V2_BIN, "mac-fine-button-v2", "0.3.0-hier-fine-button-v2-rel")

    # Score val + blind sets via real Rust dist/bin/nn-infer AND verify parity < 1e-5
    eval_frames = val_f + blind_native + blind_host
    bundles_v2: dict[str, dict[str, Any]] = {}
    max_diff = 0.0
    for fr in eval_frames:
        fid = fr["id"]
        b = score_frame_hierarchical_v2_rust(
            pol_v2, fr["cands"], fr["img_rgb"], fr["winFrame"], projs_v4[fid], coarse_v4[fid], fin_in_v4[fid], grp_thr
        )
        bundles_v2[fid] = b
        for cname in COARSE_CLASSES:
            py_s, _ = forward_batch(coarse_v4[fid][cname], p_coarse)
            max_diff = max(max_diff, float(np.max(np.abs(b["coarse"][cname] - py_s))))
        for fname in FINE_INPUT_CLASSES:
            py_s, _ = forward_batch(fin_in_v4[fid][fname], p_fin_in)
            max_diff = max(max_diff, float(np.max(np.abs(b["fine"][fname] - py_s))))
        for fname in FINE_BUTTON_CLASSES:
            py_s, _ = forward_batch(b["fineButtonMats"][fname], p_fin_btn)
            max_diff = max(max_diff, float(np.max(np.abs(b["fine"][fname] - py_s))))
    print(f"[parity] Python-vs-Rust max abs diff across all 3 v2 models = {max_diff:.2e}", flush=True)
    if max_diff >= 1e-5:
        raise RuntimeError(f"Rust parity check FAILED: {max_diff}")

    # Phase 4: Dual-threshold calibration strictly on universal_val_v3
    thr_v2 = calibrate_hier_thresholds(val_f, bundles_v2, pol_v2)
    THR_V2_PATH.write_text(json.dumps(thr_v2, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    # Baseline v1 & flat v3 scoring on exact same eval_frames via Rust nn-infer
    bundles_v1: dict[str, dict[str, Any]] = {}
    flat_v3_feats: dict[str, dict[int, np.ndarray]] = {}
    for fr in eval_frames:
        fid = fr["id"]
        pr3 = [project_pca(e, pca_v3) for e in fr["embs"]]
        cm = encode_coarse_matrix(fr["cands"], fr["img_rgb"], fr["winFrame"], pr3, COARSE_CLASSES)
        im = encode_fine_matrix(fr["cands"], fr["img_rgb"], fr["winFrame"], pr3, FINE_INPUT_CLASSES)
        bm = encode_fine_matrix(fr["cands"], fr["img_rgb"], fr["winFrame"], pr3, FINE_BUTTON_CLASSES)
        bundles_v1[fid] = score_frame_hierarchical_rust(pol_v1, cm, im, bm)
        flat_v3_feats[fid] = {
            ri: np.stack([encode_64d(c, fr["cands"], fr["img_rgb"], fr["winFrame"], ri, pr3[i]) for i, c in enumerate(fr["cands"])], axis=0)
            for ri in range(len(CLASSES))
        }

    # 3-way comparison
    flat_host = evaluate_via_rust(UNIV_V3_BIN, None, blind_host, flat_v3_feats, thr_flat_v3)
    flat_native = evaluate_via_rust(UNIV_V3_BIN, None, blind_native, flat_v3_feats, thr_flat_v3)
    flat_val = evaluate_via_rust(UNIV_V3_BIN, None, val_f, flat_v3_feats, thr_flat_v3)

    v1_host_bt = eval_hier_e2e(blind_host, bundles_v1, pol_v1, thr_v1, allow_backtrack=True)
    v1_native_bt = eval_hier_e2e(blind_native, bundles_v1, pol_v1, thr_v1, allow_backtrack=True)
    v1_val_bt = eval_hier_e2e(val_f, bundles_v1, pol_v1, thr_v1, allow_backtrack=True)

    c2_host = eval_coarse_stage(blind_host, bundles_v2, thr_v2)
    c2_native = eval_coarse_stage(blind_native, bundles_v2, thr_v2)
    v2_host_p1 = eval_hier_e2e(blind_host, bundles_v2, pol_v2, thr_v2, allow_backtrack=False)
    v2_host_bt = eval_hier_e2e(blind_host, bundles_v2, pol_v2, thr_v2, allow_backtrack=True)
    v2_native_p1 = eval_hier_e2e(blind_native, bundles_v2, pol_v2, thr_v2, allow_backtrack=False)
    v2_native_bt = eval_hier_e2e(blind_native, bundles_v2, pol_v2, thr_v2, allow_backtrack=True)
    v2_val_bt = eval_hier_e2e(val_f, bundles_v2, pol_v2, thr_v2, allow_backtrack=True)

    # Multi-button group margin diagnostic (v1 vs v2)
    diag_ids = ["maps_modal", "dlg_send_zh_holdout", "dlg_deny_en_holdout"]
    grp_diag_v1 = group_margin_diag(eval_frames, bundles_v1, diag_ids)
    grp_diag_v2 = group_margin_diag(eval_frames, bundles_v2, diag_ids)

    bt_unit = run_backtrack_unit_test(blind_host, bundles_v2, pol_v2, thr_v2)
    render_grid(v2_host_bt, blind_host, VIZ_HOST_PATH, "Hierarchical v2 Blind Host Apps (9 Frames, Button-Group Rel + Rust)", cols=3)
    render_grid(v2_native_bt, blind_native, VIZ_NATIVE_PATH, "Hierarchical v2 Blind Native Apps (6 Frames, Button-Group Rel + Rust)", cols=3)

    report = {
        "timestamp": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "calibrated": False,
        "candidateAdoption": "not_applied",
        "rustParityMaxAbsDiff": max_diff,
        "models": {
            "coarseV2": rust_info(COARSE_V2_BIN),
            "fineInputV2": rust_info(FINE_IN_V2_BIN),
            "fineButtonV2": rust_info(FINE_BTN_V2_BIN),
        },
        "thresholdsV2": thr_v2,
        "training": {
            "trainFrames": len(train_f),
            "stage1PredictedButtonGroups": sum(len(v) for v in train_btn_groups.values()),
            "buttonMarginPairs": len(btn_pairs),
            "coarseRound1Losses": loss_c1,
            "coarseHnm1Count": len(c_hnm1),
            "coarseRound2Losses": loss_c2,
            "fineInputLosses": loss_in1,
            "fineButtonLosses": loss_btn1,
            "backflowBlameStats": bf_stats,
            "coarseBackflowLosses": loss_c3,
            "fineInputBackflowLosses": loss_in2,
            "fineButtonBackflowLosses": loss_btn2,
        },
        "buttonGroupMarginDiagnostic": {
            "hierV1": grp_diag_v1,
            "hierV2": grp_diag_v2,
        },
        "runtimeBacktrackTest": bt_unit,
        "benchmark": {
            "blind_host_apps_v3": {
                "stage1_coarse_v2": c2_host,
                "flat_universal_v3": flat_host["summary"],
                "hier_v1_bt": v1_host_bt["summary"],
                "hier_v2_pass1": v2_host_p1["summary"],
                "hier_v2_bt": v2_host_bt["summary"],
                "hier_v2_misses": v2_host_bt["misses"],
                "hier_v2_fps": v2_host_bt["falsePositives"],
            },
            "blind_native_v2": {
                "stage1_coarse_v2": c2_native,
                "flat_universal_v3": flat_native["summary"],
                "hier_v1_bt": v1_native_bt["summary"],
                "hier_v2_pass1": v2_native_p1["summary"],
                "hier_v2_bt": v2_native_bt["summary"],
                "hier_v2_misses": v2_native_bt["misses"],
                "hier_v2_fps": v2_native_bt["falsePositives"],
            },
            "universal_val_v3": {
                "flat_universal_v3": flat_val["summary"],
                "hier_v1_bt": v1_val_bt["summary"],
                "hier_v2_bt": v2_val_bt["summary"],
            },
        },
    }
    REPORT_PATH.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    print("\n=== 3-WAY RUST BENCHMARK (Flat v3 vs Hier v1 vs Hier v2) ===")
    print("Stage1 Coarse v2 host   :", c2_host["top1Hit"], "FP:", c2_host["absentFP"])
    print("Stage1 Coarse v2 native :", c2_native["top1Hit"], "FP:", c2_native["absentFP"])
    print("blind_host_v3  Flat v3  :", flat_host["summary"])
    print("blind_host_v3  Hier v1  :", v1_host_bt["summary"])
    print("blind_host_v3  Hier v2  :", v2_host_bt["summary"])
    print("blind_native   Flat v3  :", flat_native["summary"])
    print("blind_native   Hier v1  :", v1_native_bt["summary"])
    print("blind_native   Hier v2  :", v2_native_bt["summary"])
    print("universal_val  Flat v3  :", flat_val["summary"])
    print("universal_val  Hier v1  :", v1_val_bt["summary"])
    print("universal_val  Hier v2  :", v2_val_bt["summary"])
    print("Group Margin v1         :", grp_diag_v1)
    print("Group Margin v2         :", grp_diag_v2)
    print("Backtrack Unit Test     :", bt_unit["passed"])
    print("THRESHOLDS v2           :", thr_v2)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
