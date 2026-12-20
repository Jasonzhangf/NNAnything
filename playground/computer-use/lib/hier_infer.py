#!/usr/bin/env python3
"""Declarative Coarse -> Fine -> Bounded Backtrack inference engine via Rust dist/bin/nn-infer.

Reads `nn_hier_policy_table.json` and `mac-hier-v1-thresholds.json`.
Max 1 backtrack pass (acyclic DAG):
  Pass 1: Strict coarse gate (with cross-family mutual exclusion) -> Fine score -> PASS1_HIT
  Pass 2: On PASS1_COARSE_EMPTY / PASS1_FINE_REJECTED / CALLER_ERROR_FEEDBACK,
          backtrack to Stage 1 coarse scores with relaxed gate (keeping mutual exclusion),
          re-score Stage 2 fine model -> PASS2_BACKTRACK_RECOVERED or REJECTED_ABSENT.
"""

from __future__ import annotations

import json
import sys
from pathlib import Path
from typing import Any

import cv2
import numpy as np

_CU_LIB = str(Path(__file__).resolve().parent)
if _CU_LIB not in sys.path:
    sys.path.insert(0, _CU_LIB)
import paths
paths.ensure_sys_path()


from gui_pipeline import encode_64d
from train_and_eval import rust_score_batch

POLICY_PATH = paths.resolve_table("nn_hier_policy_table.json")


def load_policy(path: Path = POLICY_PATH) -> dict[str, Any]:
    return json.loads(path.read_text(encoding="utf-8"))


def _encode_base_with_onehot(
    cand: dict[str, Any],
    all_cands: list[dict[str, Any]],
    img_rgb: np.ndarray,
    win_frame: list[int],
    vit_proj_20: np.ndarray,
    slot_idx: int,
) -> np.ndarray:
    vec = encode_64d(cand, all_cands, img_rgb, win_frame, 0, vit_proj_20)
    vec[:8] = 0.0
    vec[slot_idx] = 1.0
    return vec


def encode_coarse_matrix(
    cands: list[dict[str, Any]],
    img_rgb: np.ndarray,
    win_frame: list[int],
    projs: list[np.ndarray],
    coarse_classes: list[str],
) -> dict[str, np.ndarray]:
    out: dict[str, np.ndarray] = {}
    for ci, cname in enumerate(coarse_classes):
        rows = [
            _encode_base_with_onehot(c, cands, img_rgb, win_frame, projs[i], ci)
            for i, c in enumerate(cands)
        ]
        out[cname] = np.stack(rows, axis=0) if rows else np.zeros((0, 64), dtype=np.float64)
    return out


def encode_fine_matrix(
    cands: list[dict[str, Any]],
    img_rgb: np.ndarray,
    win_frame: list[int],
    projs: list[np.ndarray],
    fine_classes: list[str],
) -> dict[str, np.ndarray]:
    out: dict[str, np.ndarray] = {}
    for fi, fname in enumerate(fine_classes):
        rows = [
            _encode_base_with_onehot(c, cands, img_rgb, win_frame, projs[i], fi)
            for i, c in enumerate(cands)
        ]
        out[fname] = np.stack(rows, axis=0) if rows else np.zeros((0, 64), dtype=np.float64)
    return out


def _bbox_eq(a: list[int], b: list[int]) -> bool:
    return int(a[0]) == int(b[0]) and int(a[1]) == int(b[1]) and int(a[2]) == int(b[2]) and int(a[3]) == int(b[3])


def _button_accent_score(img_rgb: np.ndarray, bbox: list[int]) -> float:
    h, w = img_rgb.shape[:2]
    x, y, bw, bh = bbox
    x1, y1 = max(0, x), max(0, y)
    x2, y2 = min(w, x + bw), min(h, y + bh)
    crop = img_rgb[y1:y2, x1:x2]
    if crop.size == 0:
        return 0.0
    hsv = cv2.cvtColor(crop, cv2.COLOR_RGB2HSV)
    gray = cv2.cvtColor(crop, cv2.COLOR_RGB2GRAY)
    blue_r = float(np.mean((hsv[..., 0] >= 90) & (hsv[..., 0] <= 128) & (hsv[..., 1] >= 80)))
    green_r = float(np.mean((hsv[..., 0] >= 48) & (hsv[..., 0] <= 88) & (hsv[..., 1] >= 80)))
    purple_r = float(np.mean((hsv[..., 0] >= 118) & (hsv[..., 0] <= 158) & (hsv[..., 1] >= 80)))
    # Dark button pill on light background contrast signal
    ox1, oy1 = max(0, x1 - 4), max(0, y1 - 4)
    ox2, oy2 = min(w, x2 + 4), min(h, y2 + 4)
    ring = np.ones((oy2 - oy1, ox2 - ox1), dtype=bool)
    ring[(y1 - oy1) : (y2 - oy1), (x1 - ox1) : (x2 - ox1)] = False
    dark_on_light = 0.0
    if np.any(ring):
        in_mean = float(np.mean(gray))
        out_mean = float(np.mean(cv2.cvtColor(img_rgb[oy1:oy2, ox1:ox2], cv2.COLOR_RGB2GRAY)[ring]))
        if in_mean <= 70.0 and out_mean >= 180.0:
            dark_on_light = 0.85
    return float(min(1.5, blue_r + green_r + purple_r + dark_on_light))


def _has_visual_button_box(img_rgb: np.ndarray, bbox: list[int]) -> bool:
    """Reject bare text links (like '账密登录 | 注册账号') from button-group clustering."""
    h, w = img_rgb.shape[:2]
    x, y, bw, bh = bbox
    x1, y1 = max(0, x), max(0, y)
    x2, y2 = min(w, x + bw), min(h, y + bh)
    if x2 <= x1 or y2 <= y1:
        return False
    if _button_accent_score(img_rgb, bbox) >= 0.25:
        return True
    ox1, oy1 = max(0, x1 - 4), max(0, y1 - 4)
    ox2, oy2 = min(w, x2 + 4), min(h, y2 + 4)
    g_out = cv2.cvtColor(img_rgb[oy1:oy2, ox1:ox2], cv2.COLOR_RGB2GRAY)
    g_in = g_out[(y1 - oy1) : (y2 - oy1), (x1 - ox1) : (x2 - ox1)]
    ring = np.ones(g_out.shape, dtype=bool)
    ring[(y1 - oy1) : (y2 - oy1), (x1 - ox1) : (x2 - ox1)] = False
    if not np.any(ring):
        return False
    # Check interior vs exterior contrast (excluding dark text strokes by taking 75th percentile)
    in_bg = float(np.percentile(g_in, 75))
    out_bg = float(np.percentile(g_out[ring], 50))
    return abs(in_bg - out_bg) >= 8.0


def cluster_button_groups(
    cands: list[dict[str, Any]],
    button_indices: list[int],
    img_rgb: np.ndarray,
) -> list[dict[str, Any]]:
    """Cluster co-occurring rectangular buttons (excl. <=22x22 close dots & bare text links) into groups (>=2)."""
    rect_idxs = []
    for i in button_indices:
        bb = cands[i]["bbox"]
        if (bb[2] <= 24 and bb[3] <= 24) or not (36 <= bb[2] <= 480 and 18 <= bb[3] <= 58):
            continue
        src = cands[i].get("src", "")
        if src in ("btn_fill", "card_box", "contour", "gt", "gt_other") or _has_visual_button_box(img_rgb, bb):
            rect_idxs.append(i)
    if len(rect_idxs) < 2:
        return []
    # Deduplicate heavily overlapping proposals inside the button pool before grouping
    kept: list[int] = []
    for i in sorted(rect_idxs, key=lambda idx: (0 if cands[idx]["src"] == "btn_fill" else 1, -(cands[idx]["bbox"][2] * cands[idx]["bbox"][3]))):
        bi = cands[i]["bbox"]
        dup = False
        for j in kept:
            bj = cands[j]["bbox"]
            ix1, iy1 = max(bi[0], bj[0]), max(bi[1], bj[1])
            ix2, iy2 = min(bi[0] + bi[2], bj[0] + bj[2]), min(bi[1] + bi[3], bj[1] + bj[3])
            inter = max(0, ix2 - ix1) * max(0, iy2 - iy1)
            union = bi[2] * bi[3] + bj[2] * bj[3] - inter
            if union > 0 and inter / union >= 0.45:
                dup = True
                break
        if not dup:
            kept.append(i)
    if len(kept) < 2:
        return []

    n = len(kept)
    parent = list(range(n))

    def find(a: int) -> int:
        while parent[a] != a:
            parent[a] = parent[parent[a]]
            a = parent[a]
        return a

    def union(a: int, b: int) -> None:
        ra, rb = find(a), find(b)
        if ra != rb:
            parent[ra] = rb

    for a in range(n):
        ba = cands[kept[a]]["bbox"]
        acx, acy = ba[0] + ba[2] / 2.0, ba[1] + ba[3] / 2.0
        for b in range(a + 1, n):
            bb = cands[kept[b]]["bbox"]
            bcx, bcy = bb[0] + bb[2] / 2.0, bb[1] + bb[3] / 2.0
            hgap = max(0.0, max(ba[0], bb[0]) - min(ba[0] + ba[2], bb[0] + bb[2]))
            vgap = max(0.0, max(ba[1], bb[1]) - min(ba[1] + ba[3], bb[1] + bb[3]))
            horiz = abs(acy - bcy) <= 20.0 and hgap <= 180.0
            vert = abs(acx - bcx) <= 40.0 and vgap <= 75.0
            if horiz or vert:
                union(a, b)

    comps: dict[int, list[int]] = {}
    for pos, idx in enumerate(kept):
        comps.setdefault(find(pos), []).append(idx)

    groups: list[dict[str, Any]] = []
    for members in comps.values():
        if len(members) < 2:
            continue
        ys = [cands[m]["bbox"][1] + cands[m]["bbox"][3] / 2.0 for m in members]
        xs = [cands[m]["bbox"][0] + cands[m]["bbox"][2] / 2.0 for m in members]
        orientation = "horizontal" if (max(xs) - min(xs)) >= (max(ys) - min(ys)) else "vertical"
        if orientation == "horizontal":
            members.sort(key=lambda m: cands[m]["bbox"][0])
        else:
            members.sort(key=lambda m: cands[m]["bbox"][1])
        accents = [_button_accent_score(img_rgb, cands[m]["bbox"]) for m in members]
        groups.append({"orientation": orientation, "memberIndices": members, "accents": accents})
    return groups


def compute_button_relational_features(
    cands: list[dict[str, Any]],
    groups: list[dict[str, Any]],
    img_rgb: np.ndarray,
) -> list[tuple[float, float, float]]:
    """Return [group_size_norm, rel_accent_vs_group, rel_pos_in_group] per candidate index."""
    feats: list[tuple[float, float, float]] = [(0.0, 0.0, 0.5) for _ in cands]
    for grp in groups:
        members = grp["memberIndices"]
        accents = grp["accents"]
        orient = grp["orientation"]
        k = len(members)
        size_norm = min(k - 1, 3) / 3.0
        for rank, m in enumerate(members):
            other_acc = [accents[j] for j in range(k) if j != rank]
            mean_other = sum(other_acc) / max(1, len(other_acc))
            rel_acc = float(np.clip(accents[rank] - mean_other, -1.0, 1.0))
            if k <= 1:
                rel_pos = 0.5
            elif orient == "horizontal":
                rel_pos = rank / float(k - 1)  # 0.0 left -> 1.0 right
            else:
                rel_pos = 1.0 - (rank / float(k - 1))  # 1.0 top -> 0.0 bottom
            feats[m] = (size_norm, rel_acc, rel_pos)
            # Also propagate group context to overlapping duplicate proposals (e.g. ocr_btn inside btn_fill)
            bm = cands[m]["bbox"]
            for ci, c in enumerate(cands):
                if ci == m:
                    continue
                bc = c["bbox"]
                if bc[2] <= 24 and bc[3] <= 24:
                    continue
                ccx, ccy = bc[0] + bc[2] / 2.0, bc[1] + bc[3] / 2.0
                if bm[0] - 4 <= ccx <= bm[0] + bm[2] + 4 and bm[1] - 4 <= ccy <= bm[1] + bm[3] + 4:
                    if feats[ci][0] == 0.0:
                        feats[ci] = (size_norm, rel_acc, rel_pos)
    return feats


def encode_fine_button_relational_matrix(
    cands: list[dict[str, Any]],
    img_rgb: np.ndarray,
    win_frame: list[int],
    projs: list[np.ndarray],
    fine_classes: list[str],
    groups: list[dict[str, Any]],
) -> dict[str, np.ndarray]:
    """Encode exact 64 dims with slots 5..7 = [group_size_norm, rel_accent_vs_group, rel_pos_in_group]."""
    rel = compute_button_relational_features(cands, groups, img_rgb)
    out: dict[str, np.ndarray] = {}
    for fi, fname in enumerate(fine_classes):
        rows = []
        for i, c in enumerate(cands):
            v = _encode_base_with_onehot(c, cands, img_rgb, win_frame, projs[i], fi)
            v[5], v[6], v[7] = rel[i]
            rows.append(v)
        out[fname] = np.stack(rows, axis=0) if rows else np.zeros((0, 64), dtype=np.float64)
    return out


def score_frame_hierarchical_rust(
    policy: dict[str, Any],
    coarse_mats: dict[str, np.ndarray],
    fine_input_mats: dict[str, np.ndarray],
    fine_button_mats: dict[str, np.ndarray],
) -> dict[str, Any]:
    mp = policy["modelPaths"]
    coarse_path = paths.resolve_weight(mp["coarse"])
    fin_in_path = paths.resolve_weight(mp["fineInput"])
    fin_btn_path = paths.resolve_weight(mp["fineButton"])

    coarse_scores = {c: rust_score_batch(coarse_path, coarse_mats[c]) for c in policy["coarseClasses"]}
    fine_scores: dict[str, np.ndarray] = {}
    for f in policy["coarseToFine"]["input_field"]:
        fine_scores[f] = rust_score_batch(fin_in_path, fine_input_mats[f])
    for f in policy["coarseToFine"]["button"]:
        fine_scores[f] = rust_score_batch(fin_btn_path, fine_button_mats[f])
    # Single-member coarse family shares coarse score directly
    fine_scores["list_item"] = coarse_scores["list_item"]
    return {"coarse": coarse_scores, "fine": fine_scores}


def score_frame_hierarchical_v2_rust(
    policy: dict[str, Any],
    cands: list[dict[str, Any]],
    img_rgb: np.ndarray,
    win_frame: list[int],
    projs: list[np.ndarray],
    coarse_mats: dict[str, np.ndarray],
    fine_input_mats: dict[str, np.ndarray],
    button_group_coarse_thr: float = -1.0,
) -> dict[str, Any]:
    """Two-stage Rust scoring with purely Stage-1-predicted button co-occurrence groups (zero GT leakage)."""
    mp = policy["modelPaths"]
    coarse_path = paths.resolve_weight(mp["coarse"])
    fin_in_path = paths.resolve_weight(mp["fineInput"])
    fin_btn_path = paths.resolve_weight(mp["fineButton"])

    coarse_scores = {c: rust_score_batch(coarse_path, coarse_mats[c]) for c in policy["coarseClasses"]}
    btn_pool = [i for i, s in enumerate(coarse_scores["button"]) if float(s) > button_group_coarse_thr]
    groups = cluster_button_groups(cands, btn_pool, img_rgb)
    fine_button_mats = encode_fine_button_relational_matrix(
        cands, img_rgb, win_frame, projs, policy["coarseToFine"]["button"], groups
    )

    fine_scores: dict[str, np.ndarray] = {}
    for f in policy["coarseToFine"]["input_field"]:
        fine_scores[f] = rust_score_batch(fin_in_path, fine_input_mats[f])
    for f in policy["coarseToFine"]["button"]:
        fine_scores[f] = rust_score_batch(fin_btn_path, fine_button_mats[f])
    fine_scores["list_item"] = coarse_scores["list_item"]
    return {"coarse": coarse_scores, "fine": fine_scores, "buttonGroups": groups, "fineButtonMats": fine_button_mats}


def _gate_indices(
    cands: list[dict[str, Any]],
    coarse_scores: dict[str, np.ndarray],
    target_coarse: str,
    coarse_classes: list[str],
    coarse_thr: float,
    mutex_margin: float,
    excluded_bboxes: list[list[int]],
) -> list[int]:
    n = len(cands)
    c_arr = coarse_scores[target_coarse]
    others = [coarse_scores[c] for c in coarse_classes if c != target_coarse]
    out: list[int] = []
    for i in range(n):
        bb = cands[i]["bbox"]
        if any(_bbox_eq(bb, eb) for eb in excluded_bboxes):
            continue
        sc = float(c_arr[i])
        max_other = max(float(o[i]) for o in others) if others else -1e9
        if sc > coarse_thr and sc >= max_other - mutex_margin:
            out.append(i)
    return out


def predict_role_hierarchical(
    target_role: str,
    cands: list[dict[str, Any]],
    scores_bundle: dict[str, Any],
    policy: dict[str, Any],
    thresholds: dict[str, Any],
    failed_bboxes: list[list[int]] | None = None,
) -> dict[str, Any]:
    """Run bounded 2-pass Coarse -> Fine -> Backtrack prediction for one target role."""
    excluded = list(failed_bboxes or [])
    coarse_classes = policy["coarseClasses"]
    target_coarse = policy["fineToCoarse"][target_role]
    coarse_scores = scores_bundle["coarse"]
    fine_scores = scores_bundle["fine"][target_role]
    bp = policy["backtrackPolicy"]

    c_strict_thr = float(thresholds["coarseStrictThr"][target_coarse])
    c_relax_thr = float(thresholds["coarseRelaxThr"][target_coarse])
    f_strict_thr = float(thresholds["fineStrictThr"][target_role])
    f_bt_thr = float(thresholds["fineBacktrackThr"][target_role])
    mutex_p1 = float(bp["mutualExclusionMargin"])
    mutex_p2 = float(bp["backtrackMutualExclusionMargin"])

    trace: list[dict[str, Any]] = []
    if len(cands) == 0:
        return {
            "role": target_role,
            "coarseFamily": target_coarse,
            "accepted": False,
            "status": "REJECTED_ABSENT",
            "passUsed": 0,
            "predIdx": None,
            "predBox": None,
            "predSrc": None,
            "coarseScore": None,
            "fineScore": None,
            "trace": [{"step": "NO_CANDIDATES"}],
        }

    # --- Pass 1: Strict Coarse Gate -> Fine ---
    pool_p1 = _gate_indices(cands, coarse_scores, target_coarse, coarse_classes, c_strict_thr, mutex_p1, excluded)
    trigger: str | None = None
    if pool_p1:
        best_i1 = max(pool_p1, key=lambda i: float(fine_scores[i]))
        best_f1 = float(fine_scores[best_i1])
        best_c1 = float(coarse_scores[target_coarse][best_i1])
        trace.append(
            {
                "step": "PASS1",
                "poolSize": len(pool_p1),
                "topIdx": best_i1,
                "topBox": cands[best_i1]["bbox"],
                "topSrc": cands[best_i1]["src"],
                "coarseScore": round(best_c1, 4),
                "fineScore": round(best_f1, 4),
                "coarseThr": c_strict_thr,
                "fineThr": f_strict_thr,
                "accepted": best_f1 > f_strict_thr,
            }
        )
        if best_f1 > f_strict_thr:
            return {
                "role": target_role,
                "coarseFamily": target_coarse,
                "accepted": True,
                "status": "PASS1_HIT",
                "passUsed": 1,
                "predIdx": best_i1,
                "predBox": cands[best_i1]["bbox"],
                "predSrc": cands[best_i1]["src"],
                "coarseScore": round(best_c1, 4),
                "fineScore": round(best_f1, 4),
                "trace": trace,
            }
        trigger = "CALLER_ERROR_FEEDBACK" if excluded else "PASS1_FINE_REJECTED"
    else:
        trace.append(
            {
                "step": "PASS1",
                "poolSize": 0,
                "coarseThr": c_strict_thr,
                "accepted": False,
            }
        )
        trigger = "CALLER_ERROR_FEEDBACK" if excluded else "PASS1_COARSE_EMPTY"

    # --- Pass 2: Bounded Backtrack (max 1 pass) ---
    if int(bp.get("maxBacktrackPasses", 1)) >= 1:
        pool_p2 = _gate_indices(cands, coarse_scores, target_coarse, coarse_classes, c_relax_thr, mutex_p2, excluded)
        # Optional horizontal button-partner recovery when Pass 1 rejected a button (e.g. 启用通知 rejected for btn_cancel)
        if bp.get("buttonPartnerBacktrack") and target_coarse == "button" and trigger == "PASS1_FINE_REJECTED" and pool_p1:
            rejected_set = set(pool_p1)
            extra_partners: list[int] = []
            for b0 in pool_p1:
                bb0 = cands[b0]["bbox"]
                cy0 = bb0[1] + bb0[3] / 2.0
                for ci, c in enumerate(cands):
                    if ci in rejected_set or ci in pool_p2 or ci in extra_partners:
                        continue
                    bc = c["bbox"]
                    if any(_bbox_eq(bc, eb) for eb in excluded):
                        continue
                    if (bc[2] <= 24 and bc[3] <= 24) or not (36 <= bc[2] <= 480 and 18 <= bc[3] <= 58):
                        continue
                    cy1 = bc[1] + bc[3] / 2.0
                    hgap = max(0.0, max(bb0[0], bc[0]) - min(bb0[0] + bb0[2], bc[0] + bc[2]))
                    hr = bc[3] / max(1.0, bb0[3])
                    if abs(cy0 - cy1) <= 16.0 and hgap <= 80.0 and 0.6 <= hr <= 1.6:
                        if float(coarse_scores["button"][ci]) > -2.5:
                            extra_partners.append(ci)
            pool_p2.extend(extra_partners)
        if pool_p2:
            best_i2 = max(pool_p2, key=lambda i: float(fine_scores[i]))
            best_f2 = float(fine_scores[best_i2])
            best_c2 = float(coarse_scores[target_coarse][best_i2])
            if bp.get("requirePositiveBacktrack"):
                joint_min = float(bp.get("jointBacktrackMinSum", 0.5))
                ok2 = (best_f2 > f_bt_thr) and ((best_c2 + best_f2) >= joint_min)
            else:
                ok2 = best_f2 > f_bt_thr
            trace.append(
                {
                    "step": "PASS2_BACKTRACK",
                    "trigger": trigger,
                    "poolSize": len(pool_p2),
                    "topIdx": best_i2,
                    "topBox": cands[best_i2]["bbox"],
                    "topSrc": cands[best_i2]["src"],
                    "coarseScore": round(best_c2, 4),
                    "fineScore": round(best_f2, 4),
                    "coarseThr": c_relax_thr,
                    "fineThr": f_bt_thr,
                    "accepted": ok2,
                }
            )
            if ok2:
                return {
                    "role": target_role,
                    "coarseFamily": target_coarse,
                    "accepted": True,
                    "status": "PASS2_BACKTRACK_RECOVERED",
                    "passUsed": 2,
                    "trigger": trigger,
                    "predIdx": best_i2,
                    "predBox": cands[best_i2]["bbox"],
                    "predSrc": cands[best_i2]["src"],
                    "coarseScore": round(best_c2, 4),
                    "fineScore": round(best_f2, 4),
                    "trace": trace,
                }
            return {
                "role": target_role,
                "coarseFamily": target_coarse,
                "accepted": False,
                "status": "REJECTED_ABSENT",
                "passUsed": 2,
                "trigger": trigger,
                "predIdx": best_i2,
                "predBox": cands[best_i2]["bbox"],
                "predSrc": cands[best_i2]["src"],
                "coarseScore": round(best_c2, 4),
                "fineScore": round(best_f2, 4),
                "trace": trace,
            }
        trace.append(
            {
                "step": "PASS2_BACKTRACK",
                "trigger": trigger,
                "poolSize": 0,
                "coarseThr": c_relax_thr,
                "accepted": False,
            }
        )

    # Best unconstrained candidate strictly for diagnostic reporting (not accepted)
    avail = [i for i in range(len(cands)) if not any(_bbox_eq(cands[i]["bbox"], eb) for eb in excluded)]
    raw_i = max(avail, key=lambda i: float(fine_scores[i])) if avail else 0
    return {
        "role": target_role,
        "coarseFamily": target_coarse,
        "accepted": False,
        "status": "REJECTED_ABSENT",
        "passUsed": 2,
        "trigger": trigger,
        "predIdx": raw_i,
        "predBox": cands[raw_i]["bbox"],
        "predSrc": cands[raw_i]["src"],
        "coarseScore": round(float(coarse_scores[target_coarse][raw_i]), 4),
        "fineScore": round(float(fine_scores[raw_i]), 4),
        "trace": trace,
    }
