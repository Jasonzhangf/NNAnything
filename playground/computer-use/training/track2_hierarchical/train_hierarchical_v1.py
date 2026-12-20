#!/usr/bin/env python3
"""4-Phase Hierarchical (Coarse -> Fine -> Error-Blame Backflow) Trainer & Zero-Leakage Benchmark.

Trains strictly on `universal_train_v3` from `hierarchical_samples/manifest.json`:
  Phase 1: mac-coarse-v1.nnbin       (input_field, button [incl. other_button], list_item)
  Phase 2: mac-fine-input-v1.nnbin   (search_box, text_input)
           mac-fine-button-v1.nnbin  (btn_confirm_agree, btn_cancel, btn_deny_reject, btn_send, btn_close;
                                      other_button = explicit fine negative)
  Phase 3: Error-Blame Backflow Mining on universal_train_v3 -> bounded Round-2 refinement
  Phase 4: Dual-threshold calibration strictly on universal_val_v3 (8 frames, zero blind touch!)

Benchmarks strictly via Rust `dist/bin/nn-infer` (verifying parity max abs diff < 1e-5) against
flat `mac-base-universal-v3.nnbin` on:
  - blind_host_apps_v3 (9 unseen frames)
  - blind_native_v2 (6 unseen frames)
  - universal_val_v3 (8 val frames)
Plus runs a concrete runtime Error-Feedback Backtrack test (`failed_bboxes`).
"""

from __future__ import annotations

import json
import sys
import time
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image, ImageDraw, ImageFont

_CU_LIB = str(Path(__file__).resolve().parents[1] / "common")
if _CU_LIB not in sys.path:
    sys.path.insert(0, _CU_LIB)
import paths
paths.ensure_sys_path()


from gui_pipeline import CLASSES, matches_gt, project_pca, propose_candidates
from hier_infer import (
    POLICY_PATH,
    encode_coarse_matrix,
    encode_fine_matrix,
    load_policy,
    predict_role_hierarchical,
    score_frame_hierarchical_rust,
)
from nn_gui_service import batch_get_vit_embeddings
from train_and_eval import forward_batch, init_params, rust_info, rust_score_batch, serialize_nnbin
from train_universal_v2 import evaluate_via_rust, mirror_search_box_vec, train_adam

HIER_MANIFEST = paths.HIER_CROPS_DIR / "manifest.json"
PCA_V3_PATH = paths.resolve_weight("track1_flat/vit-pca-20d-v3.json")
UNIV_V3_BIN = paths.resolve_weight("track1_flat/mac-base-universal-v3.nnbin")
THR_V3_PATH = paths.resolve_weight("track1_flat/mac-base-v3-thresholds.json")

COARSE_BIN = paths.resolve_weight("track2_hierarchical/v1/mac-coarse-v1.nnbin")
FINE_IN_BIN = paths.resolve_weight("track2_hierarchical/v1/mac-fine-input-v1.nnbin")
FINE_BTN_BIN = paths.resolve_weight("track2_hierarchical/v1/mac-fine-button-v1.nnbin")
THR_HIER_PATH = paths.resolve_weight("track2_hierarchical/v1/mac-hier-v1-thresholds.json")
REPORT_PATH = paths.resolve_result("track2_hierarchical/hierarchical-v1-eval-report.json")
VIZ_PATH = paths.resolve_result("track2_hierarchical/hierarchical-v1-blind-viz.png")

COARSE_CLASSES = ["input_field", "button", "list_item"]
FINE_INPUT_CLASSES = ["search_box", "text_input"]
FINE_BUTTON_CLASSES = ["btn_confirm_agree", "btn_cancel", "btn_deny_reject", "btn_send", "btn_close"]


def build_coarse_arrays(
    frames: list[dict[str, Any]],
    coarse_feats: dict[str, dict[str, np.ndarray]],
    hnm_weights: dict[tuple[str, str, int], float] | None = None,
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    xs, ys, ws = [], [], []
    hard_srcs = {"card_box", "btn_fill", "ocr_btn", "contour", "red_dot", "ocr_search", "input_ring"}
    for fr in frames:
        fid = fr["id"]
        for cname in COARSE_CLASSES:
            X = coarse_feats[fid][cname]
            pos_set = fr["coarse_pos"][cname]
            exp_neg_set = fr["coarse_exp_neg"][cname]
            is_absent = len(pos_set) == 0
            for ci, c in enumerate(fr["cands"]):
                vec = X[ci]
                if ci in pos_set:
                    pw = 10.0 if cname == "input_field" else (8.0 if cname == "button" else 7.0)
                    xs.append(vec); ys.append(1.0); ws.append(pw)
                    # Mirror aug on search_box positives inside input_field
                    if cname == "input_field" and ci in fr["fine_pos"]["search_box"]:
                        xs.append(mirror_search_box_vec(vec)); ys.append(1.0); ws.append(pw)
                else:
                    w = 4.0 if ci in exp_neg_set else (1.8 if (is_absent and c["src"] in hard_srcs) else (1.2 if is_absent else 1.0))
                    if hnm_weights and (fid, cname, ci) in hnm_weights:
                        w = max(w, hnm_weights[(fid, cname, ci)])
                    xs.append(vec); ys.append(0.0); ws.append(w)
                    if cname == "input_field" and is_absent and c["src"] in ("card_box", "ocr_search", "input_ring", "btn_fill"):
                        xs.append(mirror_search_box_vec(vec)); ys.append(0.0); ws.append(w)
    return np.stack(xs, axis=0), np.asarray(ys, dtype=np.float64), np.asarray(ws, dtype=np.float64)


def build_fine_arrays(
    frames: list[dict[str, Any]],
    fine_feats: dict[str, dict[str, np.ndarray]],
    fine_classes: list[str],
    coarse_family: str,
    hnm_weights: dict[tuple[str, str, int], float] | None = None,
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Train within-coarse subtype specialist: positives + sibling subtypes + other_button + top bg negs."""
    xs, ys, ws = [], [], []
    for fr in frames:
        fid = fr["id"]
        family_cands = fr["coarse_pos"][coarse_family]
        for fname in fine_classes:
            X = fine_feats[fid][fname]
            pos_set = fr["fine_pos"][fname]
            other_btn_set = fr["other_btn_idx"] if coarse_family == "button" else set()
            is_absent = len(pos_set) == 0
            for ci, c in enumerate(fr["cands"]):
                vec = X[ci]
                if ci in pos_set:
                    pw = 16.0 if fname in ("search_box", "text_input", "btn_send", "btn_confirm_agree", "btn_cancel") else 12.0
                    xs.append(vec); ys.append(1.0); ws.append(pw)
                    if fname == "search_box":
                        xs.append(mirror_search_box_vec(vec)); ys.append(1.0); ws.append(pw)
                else:
                    # Explicit negative weight boost for sibling subtypes and generic other_button!
                    if ci in other_btn_set:
                        w = 5.0
                    elif ci in family_cands:
                        w = 3.5
                    elif is_absent and c["src"] in ("btn_fill", "ocr_btn", "card_box", "ocr_search", "contour"):
                        w = 1.6
                    else:
                        w = 1.0
                    if hnm_weights and (fid, fname, ci) in hnm_weights:
                        w = max(w, hnm_weights[(fid, fname, ci)])
                    xs.append(vec); ys.append(0.0); ws.append(w)
                    if fname == "search_box" and (ci in family_cands or (is_absent and c["src"] in ("card_box", "ocr_search", "input_ring"))):
                        xs.append(mirror_search_box_vec(vec)); ys.append(0.0); ws.append(w)
    return np.stack(xs, axis=0), np.asarray(ys, dtype=np.float64), np.asarray(ws, dtype=np.float64)


def mine_coarse_hnm(
    p_coarse: dict[str, np.ndarray],
    frames: list[dict[str, Any]],
    coarse_feats: dict[str, dict[str, np.ndarray]],
    thr: float = -0.8,
    weight: float = 3.5,
) -> dict[tuple[str, str, int], float]:
    out: dict[tuple[str, str, int], float] = {}
    for fr in frames:
        fid = fr["id"]
        for cname in COARSE_CLASSES:
            pos = fr["coarse_pos"][cname]
            X = coarse_feats[fid][cname]
            if len(X) == 0:
                continue
            sc, _ = forward_batch(X, p_coarse)
            for ci, s in enumerate(sc):
                if ci not in pos and float(s) > thr:
                    out[(fid, cname, ci)] = weight
    return out


def mine_backflow_blame(
    policy: dict[str, Any],
    train_frames: list[dict[str, Any]],
    coarse_feats: dict[str, dict[str, np.ndarray]],
    fin_in_feats: dict[str, dict[str, np.ndarray]],
    fin_btn_feats: dict[str, dict[str, np.ndarray]],
    p_coarse: dict[str, np.ndarray],
    p_fin_in: dict[str, np.ndarray],
    p_fin_btn: dict[str, np.ndarray],
) -> tuple[dict[tuple[str, str, int], float], dict[tuple[str, str, int], float], dict[tuple[str, str, int], float], dict[str, int]]:
    """Phase 3: Run Stage 1 -> Stage 2 on universal_train_v3 and blame errors back to exact stage."""
    c_hnm: dict[tuple[str, str, int], float] = {}
    in_hnm: dict[tuple[str, str, int], float] = {}
    btn_hnm: dict[tuple[str, str, int], float] = {}
    stats = {"coarse_miss": 0, "coarse_fp": 0, "fine_in_confusion": 0, "fine_btn_confusion": 0}

    for fr in train_frames:
        fid = fr["id"]
        c_sc = {c: forward_batch(coarse_feats[fid][c], p_coarse)[0] for c in COARSE_CLASSES}
        in_sc = {f: forward_batch(fin_in_feats[fid][f], p_fin_in)[0] for f in FINE_INPUT_CLASSES}
        btn_sc = {f: forward_batch(fin_btn_feats[fid][f], p_fin_btn)[0] for f in FINE_BUTTON_CLASSES}

        # Check coarse misses & FPs
        for cname in COARSE_CLASSES:
            pos = fr["coarse_pos"][cname]
            if pos:
                for pi in pos:
                    if float(c_sc[cname][pi]) <= 0.5:
                        stats["coarse_miss"] += 1
            else:
                bi = int(np.argmax(c_sc[cname]))
                if float(c_sc[cname][bi]) > 0.0:
                    c_hnm[(fid, cname, bi)] = 4.0
                    stats["coarse_fp"] += 1

        # Check fine confusions within each family
        for fname in FINE_INPUT_CLASSES:
            pos = fr["fine_pos"][fname]
            if not pos:
                bi = int(np.argmax(in_sc[fname]))
                if float(in_sc[fname][bi]) > 0.0:
                    in_hnm[(fid, fname, bi)] = 4.0
                    stats["fine_in_confusion"] += 1
            else:
                bi = int(np.argmax(in_sc[fname]))
                if bi not in pos:
                    in_hnm[(fid, fname, bi)] = 4.5
                    stats["fine_in_confusion"] += 1

        for fname in FINE_BUTTON_CLASSES:
            pos = fr["fine_pos"][fname]
            if not pos:
                bi = int(np.argmax(btn_sc[fname]))
                if float(btn_sc[fname][bi]) > 0.0:
                    btn_hnm[(fid, fname, bi)] = 4.0
                    stats["fine_btn_confusion"] += 1
            else:
                bi = int(np.argmax(btn_sc[fname]))
                if bi not in pos:
                    btn_hnm[(fid, fname, bi)] = 4.5
                    stats["fine_btn_confusion"] += 1

    return c_hnm, in_hnm, btn_hnm, stats


def calibrate_hier_thresholds(
    val_frames: list[dict[str, Any]],
    bundles: dict[str, dict[str, Any]],
    policy: dict[str, Any],
) -> dict[str, Any]:
    """Calibrate coarse & fine strict/relax thresholds strictly on universal_val_v3."""
    grid_strict = [-0.5, 0.0, 0.25, 0.5, 1.0, 1.5, 2.0, 2.5]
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
        for t in grid_strict:
            obj = sum(1 for s in pos_s if s > t) - 0.8 * sum(1 for s in abs_s if s > t)
            if obj > best_obj or (obj == best_obj and abs(t - 0.5) < abs(best_t - 0.5)):
                best_obj, best_t = obj, t
        coarse_strict[cname] = float(best_t)
        coarse_relax[cname] = float(max(-1.5, best_t - 1.5))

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
        for t in grid_strict:
            obj = sum(1 for s in pos_s if s > t) - 0.8 * sum(1 for s in abs_s if s > t)
            if obj > best_obj or (obj == best_obj and abs(t - 0.5) < abs(best_t - 0.5)):
                best_obj, best_t = obj, t
        fine_strict[fname] = float(best_t)
        fine_bt[fname] = float(max(-0.5, best_t - 0.75))

    return {
        "calibratedOn": "universal_val_v3 (8 frames)",
        "blindNativeV2Touched": False,
        "blindHostAppsV3Touched": False,
        "coarseStrictThr": coarse_strict,
        "coarseRelaxThr": coarse_relax,
        "fineStrictThr": fine_strict,
        "fineBacktrackThr": fine_bt,
    }


def eval_coarse_stage(
    frames: list[dict[str, Any]],
    bundles: dict[str, dict[str, Any]],
    thresholds: dict[str, Any],
) -> dict[str, Any]:
    tp = hit = ta = fp = 0
    per_c = {c: {"present": 0, "hit": 0, "absent": 0, "fp": 0} for c in COARSE_CLASSES}
    for fr in frames:
        for cname in COARSE_CLASSES:
            sc = bundles[fr["id"]]["coarse"][cname]
            pos = fr["coarse_pos"][cname]
            thr = float(thresholds["coarseStrictThr"][cname])
            bi = int(np.argmax(sc))
            bs = float(sc[bi])
            if pos:
                tp += 1; per_c[cname]["present"] += 1
                if bi in pos and bs > thr:
                    hit += 1; per_c[cname]["hit"] += 1
            else:
                ta += 1; per_c[cname]["absent"] += 1
                if bs > thr:
                    fp += 1; per_c[cname]["fp"] += 1
    return {
        "frames": len(frames),
        "presentTotal": tp,
        "top1Hit": f"{hit}/{tp}",
        "top1Rate": round(hit / max(1, tp), 4),
        "absentTotal": ta,
        "absentFP": f"{fp}/{ta}",
        "absentFPRate": round(fp / max(1, ta), 4),
        "perCoarse": per_c,
    }


def eval_hier_e2e(
    frames: list[dict[str, Any]],
    bundles: dict[str, dict[str, Any]],
    policy: dict[str, Any],
    thresholds: dict[str, Any],
    allow_backtrack: bool = True,
) -> dict[str, Any]:
    pol = dict(policy)
    pol["backtrackPolicy"] = dict(policy["backtrackPolicy"])
    if not allow_backtrack:
        pol["backtrackPolicy"]["maxBacktrackPasses"] = 0

    tp = tr = t_hit = ta = t_fp = bt_rec = 0
    misses, fps, frame_out = [], [], []
    for fr in frames:
        fid = fr["id"]
        roles_out: dict[str, Any] = {}
        for role in CLASSES:
            gt_boxes = [t["bbox"] for t in fr["targets"] if t["cls"] == role]
            pred = predict_role_hierarchical(role, fr["cands"], bundles[fid], pol, thresholds)
            if pred["status"] == "PASS2_BACKTRACK_RECOVERED":
                bt_rec += 1
            if gt_boxes:
                tp += 1
                recalled = any(matches_gt(c["bbox"], g) for c in fr["cands"] for g in gt_boxes)
                tr += int(recalled)
                hit = bool(pred["accepted"] and pred["predBox"] and any(matches_gt(pred["predBox"], g) for g in gt_boxes))
                t_hit += int(hit)
                roles_out[role] = {
                    "status": "present",
                    "hit": hit,
                    "recalled": recalled,
                    "predStatus": pred["status"],
                    "passUsed": pred["passUsed"],
                    "predBox": pred["predBox"],
                    "predSrc": pred["predSrc"],
                    "coarseScore": pred["coarseScore"],
                    "fineScore": pred["fineScore"],
                    "gtBoxes": gt_boxes,
                }
                if not hit:
                    misses.append({
                        "app": fid, "role": role, "status": pred["status"],
                        "passUsed": pred["passUsed"], "coarseScore": pred["coarseScore"],
                        "fineScore": pred["fineScore"], "src": pred["predSrc"],
                        "predBox": pred["predBox"], "gtBoxes": gt_boxes,
                    })
            else:
                ta += 1
                fp = bool(pred["accepted"])
                t_fp += int(fp)
                roles_out[role] = {
                    "status": "absent",
                    "falsePositive": fp,
                    "predStatus": pred["status"],
                    "passUsed": pred["passUsed"],
                    "predBox": pred["predBox"] if fp else None,
                    "predSrc": pred["predSrc"] if fp else None,
                    "coarseScore": pred["coarseScore"],
                    "fineScore": pred["fineScore"],
                }
                if fp:
                    fps.append({
                        "app": fid, "role": role, "status": pred["status"],
                        "passUsed": pred["passUsed"], "coarseScore": pred["coarseScore"],
                        "fineScore": pred["fineScore"], "src": pred["predSrc"],
                        "predBox": pred["predBox"],
                    })
        frame_out.append({"id": fid, "app": fr["app"], "roles": roles_out})

    return {
        "summary": {
            "frames": len(frames),
            "presentTotal": tp,
            "proposerRecall": f"{tr}/{tp}",
            "hit": f"{t_hit}/{tp}",
            "hitRate": round(t_hit / max(1, tp), 4),
            "absentTotal": ta,
            "absentFP": f"{t_fp}/{ta}",
            "absentFPRate": round(t_fp / max(1, ta), 4),
            "backtrackRecoveries": bt_rec,
        },
        "misses": misses,
        "falsePositives": fps,
        "frames": frame_out,
    }


def load_font(size: int) -> ImageFont.ImageFont:
    for path in (
        "/System/Library/Fonts/PingFang.ttc",
        "/System/Library/Fonts/STHeiti Medium.ttc",
        "/System/Library/Fonts/Helvetica.ttc",
    ):
        if Path(path).is_file():
            try:
                return ImageFont.truetype(path, size)
            except Exception:
                continue
    return ImageFont.load_default()


def render_hier_blind_grid(eval_res: dict[str, Any], frames: list[dict[str, Any]], out_path: Path) -> None:
    tw, th, cols, rows, header_h = 640, 400, 3, 3, 54
    canvas = Image.new("RGB", (cols * tw, header_h + rows * th), (24, 26, 30))
    d_all = ImageDraw.Draw(canvas)
    f_hdr, f_title, f_lbl = load_font(19), load_font(15), load_font(12)
    s = eval_res["summary"]
    d_all.text(
        (16, 16),
        f"Hierarchical v1 Blind Holdout (Coarse -> Fine -> Backtrack, Rust nn-infer)  |  "
        f"Recall {s['proposerRecall']}  Hit {s['hit']} ({s['hitRate']*100:.1f}%)  "
        f"AbsentFP {s['absentFP']} ({s['absentFPRate']*100:.1f}%)  BT-Recov:{s['backtrackRecoveries']}",
        fill=(240, 244, 248),
        font=f_hdr,
    )
    by_id = {f["id"]: f for f in eval_res["frames"]}
    sx, sy = tw / 1280.0, th / 800.0
    for idx, fr in enumerate(frames[:9]):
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


def run_backtrack_unit_test(
    frames: list[dict[str, Any]],
    bundles: dict[str, dict[str, Any]],
    policy: dict[str, Any],
    thresholds: dict[str, Any],
) -> dict[str, Any]:
    """Verify caller error feedback (`failed_bboxes`) excludes Pass 1 pick and backtracks cleanly."""
    # Test 1: sys_settings_network list_item -> reject Pass 1 pick, verify recovery of another valid list_item
    net = next(f for f in frames if f["id"] == "sys_settings_network")
    p1 = predict_role_hierarchical("list_item", net["cands"], bundles[net["id"]], policy, thresholds)
    p2 = predict_role_hierarchical("list_item", net["cands"], bundles[net["id"]], policy, thresholds, failed_bboxes=[p1["predBox"]])
    net_gt = [t["bbox"] for t in net["targets"] if t["cls"] == "list_item"]
    t1_ok = bool(p1["accepted"] and p2["accepted"] and p2["predBox"] != p1["predBox"] and any(matches_gt(p2["predBox"], g) for g in net_gt))

    # Test 2: qq_login btn_close (only 1 close dot exists) -> reject Pass 1 dot, verify REJECTED_ABSENT!
    qq = next(f for f in frames if f["id"] == "qq_login")
    q1 = predict_role_hierarchical("btn_close", qq["cands"], bundles[qq["id"]], policy, thresholds)
    q2 = predict_role_hierarchical("btn_close", qq["cands"], bundles[qq["id"]], policy, thresholds, failed_bboxes=[q1["predBox"]])
    t2_ok = bool(q1["accepted"] and not q2["accepted"] and q2["status"] == "REJECTED_ABSENT")

    return {
        "passed": t1_ok and t2_ok,
        "case1_network_list_item_fallback": {
            "passed": t1_ok,
            "pass1Box": p1["predBox"],
            "pass2Status": p2["status"],
            "pass2Box": p2["predBox"],
            "pass2Trigger": p2.get("trigger"),
        },
        "case2_qq_close_exhausted": {
            "passed": t2_ok,
            "pass1Box": q1["predBox"],
            "pass2Status": q2["status"],
            "pass2Trigger": q2.get("trigger"),
        },
    }


def main() -> int:
    hier_manifest = json.loads(HIER_MANIFEST.read_text(encoding="utf-8"))
    policy = load_policy(POLICY_PATH)
    pca_v3 = json.loads(PCA_V3_PATH.read_text(encoding="utf-8"))

    # Load all 50 frames + cached single-worker ViT embeddings
    all_frames: list[dict[str, Any]] = []
    coarse_feats: dict[str, dict[str, np.ndarray]] = {}
    fin_in_feats: dict[str, dict[str, np.ndarray]] = {}
    fin_btn_feats: dict[str, dict[str, np.ndarray]] = {}
    flat_v3_feats: dict[str, dict[int, np.ndarray]] = {}

    from gui_pipeline import encode_64d

    for fr in hier_manifest["frames"]:
        cands, img_rgb = propose_candidates(fr["path"], fr["winFrame"])
        embs, _, _ = batch_get_vit_embeddings(img_rgb, [c["bbox"] for c in cands], max_workers=1)
        projs = [project_pca(e, pca_v3) for e in embs]

        coarse_pos: dict[str, set[int]] = {c: set() for c in COARSE_CLASSES}
        coarse_exp_neg: dict[str, set[int]] = {c: set() for c in COARSE_CLASSES}
        fine_pos: dict[str, set[int]] = {f: set() for f in CLASSES}
        other_btn_idx: set[int] = set()

        for t in fr["targets"]:
            rc = t["cls"]
            cf = policy["fineToCoarse"][rc]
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

        fid = fr["id"]
        coarse_feats[fid] = encode_coarse_matrix(cands, img_rgb, fr["winFrame"], projs, COARSE_CLASSES)
        fin_in_feats[fid] = encode_fine_matrix(cands, img_rgb, fr["winFrame"], projs, FINE_INPUT_CLASSES)
        fin_btn_feats[fid] = encode_fine_matrix(cands, img_rgb, fr["winFrame"], projs, FINE_BUTTON_CLASSES)
        flat_v3_feats[fid] = {
            ri: np.stack([encode_64d(c, cands, img_rgb, fr["winFrame"], ri, projs[i]) for i, c in enumerate(cands)], axis=0)
            for ri in range(len(CLASSES))
        }

        all_frames.append({
            **fr,
            "cands": cands,
            "img_rgb": img_rgb,
            "coarse_pos": coarse_pos,
            "coarse_exp_neg": coarse_exp_neg,
            "fine_pos": fine_pos,
            "other_btn_idx": other_btn_idx,
        })

    train_f = [f for f in all_frames if f["split"] == "universal_train_v3"]
    val_f = [f for f in all_frames if f["split"] == "universal_val_v3"]
    blind_native = [f for f in all_frames if f["split"] == "blind_holdout_native_v2"]
    blind_host = [f for f in all_frames if f["split"] == "blind_holdout_host_apps_v3"]
    print(f"[splits] train={len(train_f)} val={len(val_f)} blind_native={len(blind_native)} blind_host={len(blind_host)}", flush=True)

    # --- Phase 1: Coarse pre-training ---
    Xc1, yc1, wc1 = build_coarse_arrays(train_f, coarse_feats)
    p_c1, loss_c1 = train_adam(Xc1, yc1, wc1, init_params(seed=101), epochs=120, lr=0.008, weight_decay=1e-4)
    c_hnm1 = mine_coarse_hnm(p_c1, train_f, coarse_feats, thr=-0.8, weight=3.5)
    Xc2, yc2, wc2 = build_coarse_arrays(train_f, coarse_feats, hnm_weights=c_hnm1)
    p_coarse, loss_c2 = train_adam(Xc2, yc2, wc2, p_c1, epochs=45, lr=0.003, weight_decay=2e-4)
    print(f"[phase1] coarse loss {loss_c1} -> HNM({len(c_hnm1)}) -> {loss_c2}", flush=True)

    # --- Phase 2: Within-coarse fine specialists ---
    Xi1, yi1, wi1 = build_fine_arrays(train_f, fin_in_feats, FINE_INPUT_CLASSES, "input_field")
    p_in1, loss_in1 = train_adam(Xi1, yi1, wi1, init_params(seed=202), epochs=120, lr=0.008, weight_decay=1e-4)
    Xb1, yb1, wb1 = build_fine_arrays(train_f, fin_btn_feats, FINE_BUTTON_CLASSES, "button")
    p_btn1, loss_btn1 = train_adam(Xb1, yb1, wb1, init_params(seed=303), epochs=120, lr=0.008, weight_decay=1e-4)
    print(f"[phase2] fine_input loss {loss_in1} | fine_button loss {loss_btn1}", flush=True)

    # --- Phase 3: Error-Blame Backflow Mining & bounded Round-2 refinement (train only!) ---
    bf_c, bf_in, bf_btn, bf_stats = mine_backflow_blame(
        policy, train_f, coarse_feats, fin_in_feats, fin_btn_feats, p_coarse, p_in1, p_btn1
    )
    print(f"[phase3] backflow blame stats: {bf_stats}", flush=True)
    if bf_c:
        merged_c = {**c_hnm1, **bf_c}
        Xc3, yc3, wc3 = build_coarse_arrays(train_f, coarse_feats, hnm_weights=merged_c)
        p_coarse, loss_c3 = train_adam(Xc3, yc3, wc3, p_coarse, epochs=35, lr=0.002, weight_decay=2e-4)
    else:
        loss_c3 = []
    if bf_in:
        Xi2, yi2, wi2 = build_fine_arrays(train_f, fin_in_feats, FINE_INPUT_CLASSES, "input_field", hnm_weights=bf_in)
        p_fin_in, loss_in2 = train_adam(Xi2, yi2, wi2, p_in1, epochs=40, lr=0.0025, weight_decay=2e-4)
    else:
        p_fin_in, loss_in2 = p_in1, []
    if bf_btn:
        Xb2, yb2, wb2 = build_fine_arrays(train_f, fin_btn_feats, FINE_BUTTON_CLASSES, "button", hnm_weights=bf_btn)
        p_fin_btn, loss_btn2 = train_adam(Xb2, yb2, wb2, p_btn1, epochs=40, lr=0.0025, weight_decay=2e-4)
    else:
        p_fin_btn, loss_btn2 = p_btn1, []

    # Save exact 64-dim NNBIN001 binaries (calibrated: false, candidateAdoption: not_applied)
    serialize_nnbin(p_coarse, COARSE_BIN, "mac-coarse-v1", "0.3.0-hier-coarse-v1")
    serialize_nnbin(p_fin_in, FINE_IN_BIN, "mac-fine-input-v1", "0.3.0-hier-fine-input-v1")
    serialize_nnbin(p_fin_btn, FINE_BTN_BIN, "mac-fine-button-v1", "0.3.0-hier-fine-button-v1")

    # Score val + blind sets via real Rust dist/bin/nn-infer AND verify parity < 1e-5
    eval_frames = val_f + blind_native + blind_host
    bundles: dict[str, dict[str, Any]] = {}
    max_diff = 0.0
    for fr in eval_frames:
        fid = fr["id"]
        b = score_frame_hierarchical_rust(policy, coarse_feats[fid], fin_in_feats[fid], fin_btn_feats[fid])
        bundles[fid] = b
        for cname in COARSE_CLASSES:
            py_s, _ = forward_batch(coarse_feats[fid][cname], p_coarse)
            max_diff = max(max_diff, float(np.max(np.abs(b["coarse"][cname] - py_s))))
        for fname in FINE_INPUT_CLASSES:
            py_s, _ = forward_batch(fin_in_feats[fid][fname], p_fin_in)
            max_diff = max(max_diff, float(np.max(np.abs(b["fine"][fname] - py_s))))
        for fname in FINE_BUTTON_CLASSES:
            py_s, _ = forward_batch(fin_btn_feats[fid][fname], p_fin_btn)
            max_diff = max(max_diff, float(np.max(np.abs(b["fine"][fname] - py_s))))
    print(f"[parity] Python-vs-Rust max abs diff across all 3 models = {max_diff:.2e}", flush=True)
    if max_diff >= 1e-5:
        raise RuntimeError(f"Rust parity check FAILED: {max_diff}")

    # --- Phase 4: Independent validation dual-threshold calibration ---
    hier_thr = calibrate_hier_thresholds(val_f, bundles, policy)
    THR_HIER_PATH.write_text(json.dumps(hier_thr, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    # --- Head-to-head Rust benchmark vs flat universal-v3 ---
    thr_v3 = {k: float(v) for k, v in json.loads(THR_V3_PATH.read_text(encoding="utf-8"))["thresholds"].items()}
    flat_host = evaluate_via_rust(UNIV_V3_BIN, None, blind_host, flat_v3_feats, thr_v3)
    flat_native = evaluate_via_rust(UNIV_V3_BIN, None, blind_native, flat_v3_feats, thr_v3)
    flat_val = evaluate_via_rust(UNIV_V3_BIN, None, val_f, flat_v3_feats, thr_v3)

    coarse_host = eval_coarse_stage(blind_host, bundles, hier_thr)
    coarse_native = eval_coarse_stage(blind_native, bundles, hier_thr)

    h_host_p1 = eval_hier_e2e(blind_host, bundles, policy, hier_thr, allow_backtrack=False)
    h_host_bt = eval_hier_e2e(blind_host, bundles, policy, hier_thr, allow_backtrack=True)
    h_native_p1 = eval_hier_e2e(blind_native, bundles, policy, hier_thr, allow_backtrack=False)
    h_native_bt = eval_hier_e2e(blind_native, bundles, policy, hier_thr, allow_backtrack=True)
    h_val_bt = eval_hier_e2e(val_f, bundles, policy, hier_thr, allow_backtrack=True)

    bt_unit = run_backtrack_unit_test(blind_host, bundles, policy, hier_thr)
    render_hier_blind_grid(h_host_bt, blind_host, VIZ_PATH)

    report = {
        "timestamp": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "calibrated": False,
        "candidateAdoption": "not_applied",
        "rustParityMaxAbsDiff": max_diff,
        "models": {
            "coarse": rust_info(COARSE_BIN),
            "fineInput": rust_info(FINE_IN_BIN),
            "fineButton": rust_info(FINE_BTN_BIN),
        },
        "thresholds": hier_thr,
        "training": {
            "coarseRound1Losses": loss_c1,
            "coarseHnm1Count": len(c_hnm1),
            "coarseRound2Losses": loss_c2,
            "fineInputRound1Losses": loss_in1,
            "fineButtonRound1Losses": loss_btn1,
            "backflowBlameStats": bf_stats,
            "coarseBackflowLosses": loss_c3,
            "fineInputBackflowLosses": loss_in2,
            "fineButtonBackflowLosses": loss_btn2,
        },
        "runtimeBacktrackTest": bt_unit,
        "benchmark": {
            "blind_host_apps_v3": {
                "stage1_coarse_only": coarse_host,
                "flat_universal_v3": flat_host["summary"],
                "hier_pass1_only": h_host_p1["summary"],
                "hier_with_backtrack": h_host_bt["summary"],
                "hier_misses": h_host_bt["misses"],
                "hier_fps": h_host_bt["falsePositives"],
            },
            "blind_native_v2": {
                "stage1_coarse_only": coarse_native,
                "flat_universal_v3": flat_native["summary"],
                "hier_pass1_only": h_native_p1["summary"],
                "hier_with_backtrack": h_native_bt["summary"],
                "hier_misses": h_native_bt["misses"],
                "hier_fps": h_native_bt["falsePositives"],
            },
            "universal_val_v3": {
                "flat_universal_v3": flat_val["summary"],
                "hier_with_backtrack": h_val_bt["summary"],
            },
        },
    }
    REPORT_PATH.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    print("\n=== HEAD-TO-HEAD RUST BENCHMARK (Hierarchical v1 vs Flat Universal v3) ===")
    print("Stage1 Coarse blind_host_v3 :", coarse_host["top1Hit"], "FP:", coarse_host["absentFP"])
    print("Stage1 Coarse blind_native  :", coarse_native["top1Hit"], "FP:", coarse_native["absentFP"])
    print("blind_host_v3  Flat v3      :", flat_host["summary"])
    print("blind_host_v3  Hier Pass1   :", h_host_p1["summary"])
    print("blind_host_v3  Hier + BT    :", h_host_bt["summary"])
    print("blind_native   Flat v3      :", flat_native["summary"])
    print("blind_native   Hier Pass1   :", h_native_p1["summary"])
    print("blind_native   Hier + BT    :", h_native_bt["summary"])
    print("universal_val  Flat v3      :", flat_val["summary"])
    print("universal_val  Hier + BT    :", h_val_bt["summary"])
    print("Backtrack Unit Test         :", bt_unit)
    print("Thresholds                  :", hier_thr)
    print("Report:", REPORT_PATH)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
