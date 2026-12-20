#!/usr/bin/env python3
"""Zero-leakage cross-App generalization benchmark on 7 unseen macOS Tahoe apps.

Evaluates BOTH mac-base-stage1.nnbin and mac-base-stage2-wechat.nnbin via Rust
`dist/bin/nn-infer` on:
  - Present roles: proposer recall, raw top-1 hit, thresholded (score>0) top-1 hit
  - Absent roles: false-positive hallucination rate (max_score > 0 when absent)
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path
from typing import Any

import cv2
import numpy as np

_CU_LIB = str(Path(__file__).resolve().parents[1] / "common")
if _CU_LIB not in sys.path:
    sys.path.insert(0, _CU_LIB)
import paths
paths.ensure_sys_path()


from gui_pipeline import CLASSES, PCA_PATH, encode_64d, project_pca, propose_candidates
from nn_gui_service import batch_get_vit_embeddings
from train_and_eval import STAGE1_BIN, STAGE2_BIN, rust_score_batch

UNSEEN_DIR = paths.TRACK1_UNSEEN_DIR
OUT_JSON = paths.resolve_result("track1_flat/cross-app-eval-report.json")
OUT_VIZ = paths.resolve_result("track1_flat/cross-app-eval-viz.png")

# Pixel-verified ground truth across 7 strictly unseen macOS Tahoe 26 apps.
# Every role NOT listed in `present` is explicitly absent (used to measure FP rate).
UNSEEN_SPECS: list[dict[str, Any]] = [
    {
        "id": "dictionary",
        "label": "词典 (Dictionary)",
        "path": str(UNSEEN_DIR / "dictionary.png"),
        "winFrame": [298, 49, 684, 622],
        "present": {
            "btn_close": [[314, 69, 14, 14]],
            "search_box": [[730, 56, 244, 38]],
        },
    },
    {
        "id": "contacts",
        "label": "通讯录 (Contacts)",
        "path": str(UNSEEN_DIR / "contacts.png"),
        "winFrame": [146, 297, 932, 439],
        "present": {
            "btn_close": [[163, 318, 14, 14]],
            "search_box": [[888, 307, 174, 34]],
            "list_item": [[154, 362, 440, 52]],
        },
    },
    {
        "id": "fontbook",
        "label": "字体册 (Font Book)",
        "path": str(UNSEEN_DIR / "fontbook.png"),
        "winFrame": [140, 56, 1000, 660],
        "present": {
            "btn_close": [[159, 78, 14, 14]],
            "search_box": [[884, 67, 242, 36]],
            "list_item": [
                [158, 130, 130, 32],
                [158, 163, 130, 32],
                [158, 226, 130, 32],
                [158, 258, 130, 32],
            ],
        },
    },
    {
        "id": "activity_monitor",
        "label": "活动监视器 (Activity Monitor)",
        "path": str(UNSEEN_DIR / "activity_monitor.png"),
        "winFrame": [160, 94, 960, 641],
        "present": {
            "btn_close": [[179, 114, 14, 14]],
            "search_box": [[832, 101, 270, 36]],
        },
    },
    {
        "id": "maps_modal",
        "label": "地图通知弹窗 (Maps Sheet)",
        "path": str(UNSEEN_DIR / "maps.png"),
        "winFrame": [401, 86, 478, 597],
        "present": {
            "btn_cancel": [[720, 636, 48, 29]],
            "btn_confirm_agree": [[781, 636, 80, 29]],
        },
    },
    {
        "id": "calculator",
        "label": "计算器 (Calculator, Hard Neg)",
        "path": str(UNSEEN_DIR / "calculator.png"),
        "winFrame": [191, 367, 229, 370],
        "present": {
            "btn_close": [[209, 387, 14, 14]],
        },
    },
    {
        "id": "shortcuts",
        "label": "快捷指令 (Shortcuts)",
        "path": str(UNSEEN_DIR / "shortcuts.png"),
        "winFrame": [140, 49, 1000, 628],
        "present": {
            "btn_close": [[159, 69, 14, 14]],
            "search_box": [[930, 56, 196, 36]],
            "list_item": [
                [158, 104, 196, 30],
                [158, 134, 196, 30],
                [158, 198, 196, 32],
                [158, 232, 196, 30],
                [158, 264, 196, 30],
            ],
        },
    },
]


def iou(a: list[int], b: list[int]) -> float:
    ax1, ay1, aw, ah = a
    bx1, by1, bw, bh = b
    ix1, iy1 = max(ax1, bx1), max(ay1, by1)
    ix2, iy2 = min(ax1 + aw, bx1 + bw), min(ay1 + ah, by1 + bh)
    inter = max(0, ix2 - ix1) * max(0, iy2 - iy1)
    union = aw * ah + bw * bh - inter
    return inter / max(union, 1)


def match_gt(cand_box: list[int], gt_boxes: list[list[int]]) -> bool:
    cx, cy = cand_box[0] + cand_box[2] / 2.0, cand_box[1] + cand_box[3] / 2.0
    for gt in gt_boxes:
        if iou(cand_box, gt) >= 0.30:
            return True
        # Also allow center-inside match when GT area is reasonable (same rule as train_and_eval.py)
        if gt[0] <= cx <= gt[0] + gt[2] and gt[1] <= cy <= gt[1] + gt[3]:
            if cand_box[2] <= gt[2] * 1.45 and cand_box[3] <= gt[3] * 1.45:
                return True
    return False


def eval_model_on_unseen(model_path: Path, pca_model: dict[str, Any], cached_frames: list[dict[str, Any]]) -> dict[str, Any]:
    per_role: dict[str, dict[str, int]] = {
        c: {
            "presentFrames": 0,
            "recalled": 0,
            "rawTop1Hit": 0,
            "thrTop1Hit": 0,
            "absentFrames": 0,
            "absentFP": 0,
        }
        for c in CLASSES
    }
    frame_details: list[dict[str, Any]] = []
    misses: list[dict[str, Any]] = []
    false_positives: list[dict[str, Any]] = []

    for cf in cached_frames:
        spec = cf["spec"]
        cands = cf["cands"]
        img_rgb = cf["img_rgb"]
        projs = cf["projs"]
        wf = spec["winFrame"]
        present_map = spec["present"]

        f_roles: dict[str, Any] = {}
        for r_idx, cls in enumerate(CLASSES):
            X = np.stack(
                [encode_64d(c, cands, img_rgb, wf, r_idx, projs[i]) for i, c in enumerate(cands)],
                axis=0,
            )
            scores = rust_score_batch(model_path, X)
            best_i = int(np.argmax(scores))
            best_s = float(scores[best_i])
            best_c = cands[best_i]

            if cls in present_map:
                gt_boxes = present_map[cls]
                recalled = any(match_gt(c["bbox"], gt_boxes) for c in cands)
                top1_hit = match_gt(best_c["bbox"], gt_boxes)
                thr_hit = top1_hit and (best_s > 0.0)
                per_role[cls]["presentFrames"] += 1
                if recalled:
                    per_role[cls]["recalled"] += 1
                if top1_hit:
                    per_role[cls]["rawTop1Hit"] += 1
                if thr_hit:
                    per_role[cls]["thrTop1Hit"] += 1
                f_roles[cls] = {
                    "status": "present",
                    "recalled": recalled,
                    "rawTop1Hit": top1_hit,
                    "thrTop1Hit": thr_hit,
                    "predBox": best_c["bbox"],
                    "predSrc": best_c["src"],
                    "predScore": round(best_s, 4),
                    "gtBoxes": gt_boxes,
                }
                if not thr_hit:
                    misses.append({
                        "app": spec["id"],
                        "role": cls,
                        "recalled": recalled,
                        "rawTop1Hit": top1_hit,
                        "predScore": round(best_s, 4),
                        "predSrc": best_c["src"],
                        "predBox": best_c["bbox"],
                        "gtBoxes": gt_boxes,
                    })
            else:
                fp = best_s > 0.0
                per_role[cls]["absentFrames"] += 1
                if fp:
                    per_role[cls]["absentFP"] += 1
                    false_positives.append({
                        "app": spec["id"],
                        "role": cls,
                        "predScore": round(best_s, 4),
                        "predSrc": best_c["src"],
                        "predBox": best_c["bbox"],
                    })
                f_roles[cls] = {
                    "status": "absent",
                    "falsePositive": fp,
                    "predBox": best_c["bbox"] if fp else None,
                    "predSrc": best_c["src"] if fp else None,
                    "predScore": round(best_s, 4),
                }

        frame_details.append({"id": spec["id"], "label": spec["label"], "candidateCount": len(cands), "roles": f_roles})

    tot_pres = sum(v["presentFrames"] for v in per_role.values())
    tot_rec = sum(v["recalled"] for v in per_role.values())
    tot_raw = sum(v["rawTop1Hit"] for v in per_role.values())
    tot_thr = sum(v["thrTop1Hit"] for v in per_role.values())
    tot_abs = sum(v["absentFrames"] for v in per_role.values())
    tot_fp = sum(v["absentFP"] for v in per_role.values())

    return {
        "model": model_path.name,
        "summary": {
            "frames": len(cached_frames),
            "presentTotal": tot_pres,
            "proposerRecall": f"{tot_rec}/{tot_pres}",
            "proposerRecallRate": round(tot_rec / max(1, tot_pres), 4),
            "rawTop1Hit": f"{tot_raw}/{tot_pres}",
            "rawTop1HitRate": round(tot_raw / max(1, tot_pres), 4),
            "thrTop1Hit": f"{tot_thr}/{tot_pres}",
            "thrTop1HitRate": round(tot_thr / max(1, tot_pres), 4),
            "absentTotal": tot_abs,
            "absentFalsePositives": f"{tot_fp}/{tot_abs}",
            "absentFalsePositiveRate": round(tot_fp / max(1, tot_abs), 4),
        },
        "perRole": per_role,
        "misses": misses,
        "falsePositives": false_positives,
        "frames": frame_details,
    }


def render_grid_viz(s2_eval: dict[str, Any], specs: list[dict[str, Any]], out_path: Path) -> None:
    tiles = []
    tile_w, tile_h = 460, 340
    for spec, fd in zip(specs, s2_eval["frames"]):
        img = cv2.imread(spec["path"])
        H, W = img.shape[:2]
        wx, wy, ww, wh = spec["winFrame"]
        # Draw GT boxes (dashed-ish thin cyan) + Stage2 predictions (green=hit, red=miss/FP)
        for role, info in fd["roles"].items():
            if info["status"] == "present":
                for gt in info["gtBoxes"]:
                    cv2.rectangle(img, (gt[0], gt[1]), (gt[0] + gt[2], gt[1] + gt[3]), (220, 180, 0), 2)
                pb = info["predBox"]
                col = (0, 180, 0) if info["thrTop1Hit"] else (0, 0, 230)
                cv2.rectangle(img, (pb[0], pb[1]), (pb[0] + pb[2], pb[1] + pb[3]), col, 3)
                lbl = f"{role} ({info['predScore']:.1f})"
                ty = max(wy + 16, pb[1] - 4)
                cv2.putText(img, lbl, (pb[0], ty), cv2.FONT_HERSHEY_SIMPLEX, 0.45, col, 2, cv2.LINE_AA)
            elif info["falsePositive"]:
                pb = info["predBox"]
                cv2.rectangle(img, (pb[0], pb[1]), (pb[0] + pb[2], pb[1] + pb[3]), (0, 0, 230), 2)
                lbl = f"FP:{role} ({info['predScore']:.1f})"
                ty = max(wy + 18, pb[1] + pb[3] + 14)
                cv2.putText(img, lbl, (max(wx + 2, pb[0]), min(wy + wh - 6, ty)), cv2.FONT_HERSHEY_SIMPLEX, 0.42, (0, 0, 230), 2, cv2.LINE_AA)

        x1, y1 = max(0, wx - 10), max(0, wy - 10)
        x2, y2 = min(W, wx + ww + 10), min(H, wy + wh + 10)
        crop = img[y1:y2, x1:x2]
        ch, cw = crop.shape[:2]
        scale = min((tile_w - 16) / max(1, cw), (tile_h - 36) / max(1, ch))
        nw, nh = max(1, int(cw * scale)), max(1, int(ch * scale))
        resized = cv2.resize(crop, (nw, nh), interpolation=cv2.INTER_AREA)

        tile = np.full((tile_h, tile_w, 3), 245, dtype=np.uint8)
        ox = (tile_w - nw) // 2
        oy = 28 + (tile_h - 34 - nh) // 2
        tile[oy : oy + nh, ox : ox + nw] = resized
        n_hit = sum(1 for r in fd["roles"].values() if r["status"] == "present" and r["thrTop1Hit"])
        n_pres = sum(1 for r in fd["roles"].values() if r["status"] == "present")
        n_fp = sum(1 for r in fd["roles"].values() if r["status"] == "absent" and r["falsePositive"])
        header = f"{spec['id']} | hit={n_hit}/{n_pres} | absentFP={n_fp} | cands={fd['candidateCount']}"
        cv2.putText(tile, header, (10, 20), cv2.FONT_HERSHEY_SIMPLEX, 0.50, (30, 30, 30), 1, cv2.LINE_AA)
        cv2.rectangle(tile, (0, 0), (tile_w - 1, tile_h - 1), (190, 190, 190), 1)
        tiles.append(tile)

    # Pad to 4x2 grid
    while len(tiles) < 8:
        blank = np.full((tile_h, tile_w, 3), 245, dtype=np.uint8)
        cv2.putText(blank, "Stage 2 (WeChat-specialized)", (18, 120), cv2.FONT_HERSHEY_SIMPLEX, 0.65, (60, 60, 60), 2, cv2.LINE_AA)
        cv2.putText(blank, "Cyan = GT | Green = Hit (score>0)", (18, 165), cv2.FONT_HERSHEY_SIMPLEX, 0.52, (0, 150, 0), 1, cv2.LINE_AA)
        cv2.putText(blank, "Red = Miss or Absent-Role FP", (18, 198), cv2.FONT_HERSHEY_SIMPLEX, 0.52, (0, 0, 220), 1, cv2.LINE_AA)
        cv2.putText(blank, f"Present Top-1: {s2_eval['summary']['thrTop1Hit']}", (18, 248), cv2.FONT_HERSHEY_SIMPLEX, 0.58, (20, 20, 20), 2, cv2.LINE_AA)
        cv2.putText(blank, f"Absent FP: {s2_eval['summary']['absentFalsePositives']}", (18, 282), cv2.FONT_HERSHEY_SIMPLEX, 0.58, (0, 0, 200), 2, cv2.LINE_AA)
        tiles.append(blank)

    row1 = np.hstack(tiles[:4])
    row2 = np.hstack(tiles[4:8])
    grid = np.vstack([row1, row2])
    cv2.imwrite(str(out_path), grid)


def main() -> int:
    pca_model = json.loads(PCA_PATH.read_text(encoding="utf-8"))
    cached_frames = []
    for spec in UNSEEN_SPECS:
        cands, img_rgb = propose_candidates(spec["path"], spec["winFrame"])
        embs, hits, calls = batch_get_vit_embeddings(img_rgb, [c["bbox"] for c in cands], max_workers=1)
        projs = [project_pca(e, pca_model) for e in embs]
        print(f"prepared {spec['id']}: cands={len(cands)} vit_hits={hits} vit_calls={calls}")
        cached_frames.append({"spec": spec, "cands": cands, "img_rgb": img_rgb, "projs": projs})

    s1 = eval_model_on_unseen(STAGE1_BIN, pca_model, cached_frames)
    s2 = eval_model_on_unseen(STAGE2_BIN, pca_model, cached_frames)
    render_grid_viz(s2, UNSEEN_SPECS, OUT_VIZ)

    report = {
        "benchmark": "7_unseen_macos_tahoe_apps",
        "apps": [s["id"] for s in UNSEEN_SPECS],
        "stage1Native": s1,
        "stage2Wechat": s2,
        "vizPath": str(OUT_VIZ),
    }
    OUT_JSON.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    print("\n=== STAGE 1 ===")
    print(json.dumps(s1["summary"], ensure_ascii=False, indent=2))
    print("=== STAGE 2 ===")
    print(json.dumps(s2["summary"], ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
