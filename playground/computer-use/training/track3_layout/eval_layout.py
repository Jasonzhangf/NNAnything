#!/usr/bin/env python3
"""Evaluate pure-GUI multi-window detection & region segmentation across 7 real Tahoe frames."""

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


import gui_layout
from gui_pipeline import flush_caches, run_ocr

GT_PATH = paths.MANIFESTS_DIR / "layout_gt.json"
REPORT_PATH = paths.resolve_result("track3_layout/layout-eval-report.json")
VIZ_PATH = paths.resolve_result("track3_layout/layout-eval-viz.png")


def iou(a: list[int], b: list[int]) -> float:
    ax1, ay1, aw, ah = a
    bx1, by1, bw, bh = b
    ix1, iy1 = max(ax1, bx1), max(ay1, by1)
    ix2, iy2 = min(ax1 + aw, bx1 + bw), min(ay1 + ah, by1 + bh)
    inter = max(0, ix2 - ix1) * max(0, iy2 - iy1)
    union = aw * ah + bw * bh - inter
    return float(inter / union) if union > 0 else 0.0


def main() -> int:
    gt = json.loads(GT_PATH.read_text(encoding="utf-8"))
    total_exp = 0
    total_hit = 0
    active_ok = 0
    active_n = 0
    occ_ok = 0
    occ_n = 0
    ious: list[float] = []
    reg_hits = 0
    reg_tot = 0
    per_frame: list[dict[str, Any]] = []
    tiles: list[np.ndarray] = []

    reg_colors = {
        "toolbar": (255, 190, 60),
        "sidebar": (60, 210, 120),
        "main_content": (220, 160, 255),
        "modal_sheet": (255, 0, 220),
        "tab_bar": (60, 180, 255),
    }

    for fr in gt["frames"]:
        path = str(paths.resolve_repo_path(fr["path"]))
        bgr = cv2.imread(path)
        rgb = cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB)
        ocr = run_ocr(path)
        t0 = time.perf_counter()
        wins = gui_layout.detect_windows(path, rgb, ocr)
        dt_ms = round((time.perf_counter() - t0) * 1000, 1)

        # Match GT windows to predicted windows greedily by IoU
        used_pred: set[int] = set()
        matches = []
        for ew in fr["expectedWindows"]:
            total_exp += 1
            best_i, best_iou = -1, -1.0
            for pi, pw in enumerate(wins):
                if pi in used_pred:
                    continue
                if bool(pw["isModal"]) != bool(ew["isModal"]):
                    continue
                sc = iou(ew["winFrame"], pw["winFrame"])
                if sc > best_iou:
                    best_iou = sc
                    best_i = pi
            if best_i >= 0 and best_iou >= 0.45:
                used_pred.add(best_i)
                pw = wins[best_i]
                total_hit += 1
                ious.append(best_iou)
                active_n += 1
                if bool(pw["active"]) == bool(ew["active"]):
                    active_ok += 1
                occ_n += 1
                if bool(len(pw["occludedBy"]) > 0) == bool(ew["occluded"]):
                    occ_ok += 1
                matches.append({
                    "label": ew["label"],
                    "matched": True,
                    "iou": round(best_iou, 3),
                    "gtFrame": ew["winFrame"],
                    "predFrame": pw["winFrame"],
                    "gtActive": ew["active"],
                    "predActive": pw["active"],
                    "gtOccluded": ew["occluded"],
                    "predOccludedBy": pw["occludedBy"],
                    "titleHint": pw["titleHint"],
                })
            else:
                matches.append({
                    "label": ew["label"],
                    "matched": False,
                    "iou": round(max(0.0, best_iou), 3),
                    "gtFrame": ew["winFrame"],
                    "predFrame": wins[best_i]["winFrame"] if best_i >= 0 else None,
                })

        # Segment regions for frontmost detected window
        active_regions = []
        if wins:
            active_regions = gui_layout.segment_regions(rgb, wins[0]["winFrame"], ocr_items=ocr, is_modal=wins[0]["isModal"])
        pred_reg_types = {r["type"] for r in active_regions}
        for rt in fr["expectedRegionsForActive"]:
            reg_tot += 1
            if rt in pred_reg_types:
                reg_hits += 1

        per_frame.append({
            "id": fr["id"],
            "ms": dt_ms,
            "detectedCount": len(wins),
            "expectedCount": len(fr["expectedWindows"]),
            "matches": matches,
            "detectedWindows": wins,
            "activeRegions": active_regions,
            "expectedRegionsForActive": fr["expectedRegionsForActive"],
        })

        # Build visual tile (with privacy blur on WeChat non-helper session rows)
        vis = bgr.copy()
        if fr["id"] == "wechat_multi_msg_01":
            vis[205:675, 260:496] = cv2.GaussianBlur(vis[205:675, 260:496], (45, 45), 16)
        overlay = vis.copy()
        for r in active_regions:
            if r["type"] == "scroll_area":
                continue
            rx, ry, rw, rh = r["bbox"]
            col = reg_colors.get(r["type"], (200, 200, 200))
            cv2.rectangle(overlay, (rx, ry), (rx + rw, ry + rh), col, -1)
        vis = cv2.addWeighted(overlay, 0.16, vis, 0.84, 0)
        for r in active_regions:
            if r["type"] == "scroll_area":
                continue
            rx, ry, rw, rh = r["bbox"]
            col = reg_colors.get(r["type"], (200, 200, 200))
            cv2.rectangle(vis, (rx, ry), (rx + rw, ry + rh), col, 2)
            cv2.putText(vis, r["type"], (rx + 6, ry + 18), cv2.FONT_HERSHEY_SIMPLEX, 0.45, (0, 0, 0), 3, cv2.LINE_AA)
            cv2.putText(vis, r["type"], (rx + 6, ry + 18), cv2.FONT_HERSHEY_SIMPLEX, 0.45, col, 1, cv2.LINE_AA)
        for pw in reversed(wins):
            wx, wy, ww, wh = pw["winFrame"]
            if pw["isModal"]:
                col = (220, 0, 220)
                tag = f"MODAL z={pw['zIndex']} {pw['titleHint']}"
            elif pw["active"]:
                col = (0, 190, 0)
                tag = f"ACTIVE z={pw['zIndex']} {pw['titleHint']}"
            else:
                col = (0, 140, 255)
                tag = f"BG z={pw['zIndex']} occ={len(pw['occludedBy'])} vis={pw['visibleAreaRatio']}"
            cv2.rectangle(vis, (wx, wy), (wx + ww, wy + wh), col, 3)
            cv2.rectangle(vis, (wx, max(0, wy - 20)), (min(1279, wx + 250), wy), col, -1)
            cv2.putText(vis, tag[:30], (wx + 4, max(14, wy - 5)), cv2.FONT_HERSHEY_SIMPLEX, 0.44, (255, 255, 255), 1, cv2.LINE_AA)
        cv2.putText(vis, f"{fr['id']} ({dt_ms}ms)", (12, 22), cv2.FONT_HERSHEY_SIMPLEX, 0.60, (0, 0, 0), 4, cv2.LINE_AA)
        cv2.putText(vis, f"{fr['id']} ({dt_ms}ms)", (12, 22), cv2.FONT_HERSHEY_SIMPLEX, 0.60, (255, 255, 255), 2, cv2.LINE_AA)
        tiles.append(cv2.resize(vis, (640, 400)))

    # 4x2 grid
    while len(tiles) < 8:
        tiles.append(np.full((400, 640, 3), 24, dtype=np.uint8))
    grid = np.vstack([
        np.hstack(tiles[0:2]),
        np.hstack(tiles[2:4]),
        np.hstack(tiles[4:6]),
        np.hstack(tiles[6:8]),
    ])
    cv2.imwrite(str(VIZ_PATH), grid)
    flush_caches()

    mean_iou = float(np.mean(ious)) if ious else 0.0
    report = {
        "frameCount": len(gt["frames"]),
        "windowRecall": f"{total_hit}/{total_exp}",
        "windowRecallRate": round(total_hit / max(1, total_exp), 4),
        "meanWinFrameIoU": round(mean_iou, 4),
        "activeAccuracy": f"{active_ok}/{active_n}",
        "occlusionAccuracy": f"{occ_ok}/{occ_n}",
        "regionRecall": f"{reg_hits}/{reg_tot}",
        "regionRecallRate": round(reg_hits / max(1, reg_tot), 4),
        "meanMsPerFrame": round(float(np.mean([f["ms"] for f in per_frame])), 1),
        "vizPath": str(VIZ_PATH),
        "frames": per_frame,
    }
    REPORT_PATH.parent.mkdir(parents=True, exist_ok=True)
    REPORT_PATH.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({k: v for k, v in report.items() if k != "frames"}, ensure_ascii=False, indent=2))
    for f in per_frame:
        print(f"  [{f['id']}] det={f['detectedCount']}/{f['expectedCount']} ms={f['ms']} regs={[r['type'] for r in f['activeRegions'] if r['type']!='scroll_area']}")
        for m in f["matches"]:
            print(f"     - {m['label']:16s} match={m['matched']} iou={m['iou']} pred={m.get('predFrame')} gt={m['gtFrame']} occ={m.get('predOccludedBy')}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
