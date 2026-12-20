#!/usr/bin/env python3
"""Build pixel-exact Track 6 Standard UI Slider GT manifest, crops & visual sanity grid.

Splits strictly follow `playground/computer-use/manifests/slider_tasks_catalog.json`
(ZERO overlap between train_slider, val_slider, and blind_slider).
"""

from __future__ import annotations

import json
import sys
from pathlib import Path
from typing import Any

import cv2

LIB_DIR = Path(__file__).resolve().parents[1] / "common"
sys.path.insert(0, str(LIB_DIR))

import paths

RAW_DIR = paths.SAMPLES_ROOT / "raw" / "track6_sliders"
CROPS_DIR = paths.SAMPLES_ROOT / "crops" / "track6_sliders"
MANIFEST_OUT = paths.MANIFESTS_DIR / "slider_gt_manifest.json"
VIZ_OUT = paths.RESULTS_ROOT / "track6_sliders" / "slider-gt-check.png"


def _slider_h(
    label: str,
    x1: int,
    x2: int,
    cy: int,
    thumb_x: int,
    has_ticks: bool = False,
    disabled: bool = False,
    ratio: float | None = None,
    pad_y: int = 11,
) -> dict[str, Any]:
    r = float(ratio) if ratio is not None else round(max(0.0, min(1.0, (thumb_x - x1) / max(1, x2 - x1))), 3)
    return {
        "label": label,
        "orientation": "horizontal",
        "bbox": [x1, cy - pad_y, x2 - x1, pad_y * 2],
        "trackRange": [x1, x2],
        "thumbs": [{"x": int(thumb_x), "y": int(cy), "ratio": r}],
        "ratio": r,
        "isDualThumb": False,
        "hasTicks": has_ticks,
        "disabled": disabled,
    }


def _slider_dual_h(
    label: str,
    x1: int,
    x2: int,
    cy: int,
    lo_x: int,
    hi_x: int,
    lo_r: float = 0.30,
    hi_r: float = 0.65,
    pad_y: int = 12,
) -> dict[str, Any]:
    return {
        "label": label,
        "orientation": "horizontal",
        "bbox": [x1, cy - pad_y, x2 - x1, pad_y * 2],
        "trackRange": [x1, x2],
        "thumbs": [
            {"x": int(lo_x), "y": int(cy), "ratio": lo_r},
            {"x": int(hi_x), "y": int(cy), "ratio": hi_r},
        ],
        "ratio": [lo_r, hi_r],
        "isDualThumb": True,
        "hasTicks": False,
        "disabled": False,
    }


def _slider_v(
    label: str,
    cx: int,
    y_top: int,
    y_bot: int,
    thumb_y: int,
    ratio: float | None = None,
    pad_x: int = 12,
) -> dict[str, Any]:
    r = float(ratio) if ratio is not None else round(max(0.0, min(1.0, (y_bot - thumb_y) / max(1, y_bot - y_top))), 3)
    return {
        "label": label,
        "orientation": "vertical",
        "bbox": [cx - pad_x, y_top, pad_x * 2, y_bot - y_top],
        "trackRange": [y_top, y_bot],
        "thumbs": [{"x": int(cx), "y": int(thumb_y), "ratio": r}],
        "ratio": r,
        "isDualThumb": False,
        "hasTicks": False,
        "disabled": False,
    }


def build_frames() -> list[dict[str, Any]]:
    ss_win = [284, 65, 717, 626]
    wb_win = [16, 108, 1248, 616]
    return [
        # --- TRAIN (4 frames) ---
        {
            "id": "ss_keyboard_sliders",
            "split": "train_slider",
            "path": "training/samples/computer-use/raw/track6_sliders/ss_keyboard_sliders.png",
            "winFrame": ss_win,
            "theme": "light",
            "sliders": [
                _slider_h("键重复速率", 530, 739, 158, 703, has_ticks=True),
                _slider_h("重复前延迟", 760, 970, 159, 884, has_ticks=True),
            ],
            "hardNegatives": [],
        },
        {
            "id": "ss_mouse_sliders",
            "split": "train_slider",
            "path": "training/samples/computer-use/raw/track6_sliders/ss_mouse_sliders.png",
            "winFrame": ss_win,
            "theme": "light",
            "sliders": [
                _slider_h("跟踪速度", 728, 971, 135, 811, has_ticks=True),
                _slider_h("连按速度", 728, 970, 276, 916, has_ticks=True),
                _slider_h("滚动速度", 728, 970, 327, 833, has_ticks=True),
            ],
            "hardNegatives": [],
        },
        {
            "id": "ss_dock_sliders",
            "split": "train_slider",
            "path": "training/samples/computer-use/raw/track6_sliders/ss_dock_sliders.png",
            "winFrame": ss_win,
            "theme": "light",
            "sliders": [
                _slider_h("大小", 530, 726, 182, 597, has_ticks=False),
                _slider_h("放大", 753, 970, 182, 766, has_ticks=False, ratio=0.0),
            ],
            "hardNegatives": [],
        },
        {
            "id": "wb_main_light",
            "split": "train_slider",
            "path": "training/samples/computer-use/raw/track6_sliders/wb_main_light.png",
            "winFrame": wb_win,
            "theme": "light",
            "sliders": [
                _slider_h("系统音量", 158, 560, 305, 293, ratio=0.32),
                _slider_h("指针速度", 658, 1148, 305, 786, has_ticks=True, ratio=0.25),
                _slider_h("显示缩放", 658, 1148, 389, 903, has_ticks=True, ratio=0.50),
                _slider_h("Gain", 114, 603, 562, 359, ratio=0.50),
                _slider_h("Balance", 114, 603, 622, 312, ratio=0.40),
                _slider_h("Cutoff", 114, 603, 682, 218, ratio=0.20),
                _slider_h("输出音量（已禁用）", 658, 1148, 562, 856, disabled=True, ratio=0.40),
            ],
            "hardNegatives": [
                {"label": "progress_bar", "bbox": [658, 616, 490, 24]},
                {"label": "separator_top", "bbox": [658, 586, 490, 14]},
                {"label": "separator_bot", "bbox": [658, 676, 490, 14]},
            ],
        },
        # --- VAL (3 frames) ---
        {
            "id": "ss_sound_sliders",
            "split": "val_slider",
            "path": "training/samples/computer-use/raw/track6_sliders/ss_sound_sliders.png",
            "winFrame": ss_win,
            "theme": "light",
            "sliders": [
                _slider_h("提醒音量", 746, 959, 245, 936, has_ticks=True),
                _slider_h("输出音量", 746, 959, 545, 936, has_ticks=False, disabled=True),
            ],
            "hardNegatives": [],
        },
        {
            "id": "ss_accessibility_display",
            "split": "val_slider",
            "path": "training/samples/computer-use/raw/track6_sliders/ss_accessibility_display.png",
            "winFrame": ss_win,
            "theme": "light",
            "sliders": [
                _slider_h("显示对比度", 729, 970, 450, 738, has_ticks=False, ratio=0.0),
            ],
            "hardNegatives": [],
        },
        {
            "id": "wb_extra_light",
            "split": "val_slider",
            "path": "training/samples/computer-use/raw/track6_sliders/wb_extra_light.png",
            "winFrame": wb_win,
            "theme": "light",
            "sliders": [
                _slider_v("Ch 1", 200, 334, 463, 414, ratio=0.35),
                _slider_v("Ch 2", 358, 334, 463, 431, ratio=0.20),
                _slider_v("Master", 516, 334, 463, 377, ratio=0.70),
                _slider_dual_h("筛选区间", 658, 1148, 322, 809, 974, lo_r=0.30, hi_r=0.65),
                _slider_h("当前播放位置", 130, 1135, 676, 494, ratio=0.36),
            ],
            "hardNegatives": [],
        },
        # --- BLIND (2 frames, strictly held out dark theme) ---
        {
            "id": "wb_main_dark",
            "split": "blind_slider",
            "path": "training/samples/computer-use/raw/track6_sliders/wb_main_dark.png",
            "winFrame": wb_win,
            "theme": "dark",
            "sliders": [
                _slider_h("系统音量", 158, 560, 305, 293, ratio=0.32),
                _slider_h("指针速度", 658, 1148, 305, 786, has_ticks=True, ratio=0.25),
                _slider_h("显示缩放", 658, 1148, 389, 903, has_ticks=True, ratio=0.50),
                _slider_h("Gain", 114, 603, 562, 359, ratio=0.50),
                _slider_h("Balance", 114, 603, 622, 312, ratio=0.40),
                _slider_h("Cutoff", 114, 603, 682, 218, ratio=0.20),
                _slider_h("输出音量（已禁用）", 658, 1148, 562, 856, disabled=True, ratio=0.40),
            ],
            "hardNegatives": [
                {"label": "progress_bar", "bbox": [658, 616, 490, 24]},
                {"label": "separator_top", "bbox": [658, 586, 490, 14]},
                {"label": "separator_bot", "bbox": [658, 676, 490, 14]},
            ],
        },
        {
            "id": "wb_extra_dark",
            "split": "blind_slider",
            "path": "training/samples/computer-use/raw/track6_sliders/wb_extra_dark.png",
            "winFrame": wb_win,
            "theme": "dark",
            "sliders": [
                _slider_v("Ch 1", 200, 334, 463, 414, ratio=0.35),
                _slider_v("Ch 2", 358, 334, 463, 431, ratio=0.20),
                _slider_v("Master", 516, 334, 463, 377, ratio=0.70),
                _slider_dual_h("筛选区间", 658, 1148, 322, 809, 974, lo_r=0.30, hi_r=0.65),
                _slider_h("当前播放位置", 130, 1135, 676, 494, ratio=0.36),
            ],
            "hardNegatives": [],
        },
    ]


def main() -> int:
    frames = build_frames()
    # Assert zero split overlap
    by_split: dict[str, set[str]] = {}
    for fr in frames:
        by_split.setdefault(fr["split"], set()).add(fr["id"])
    keys = sorted(by_split.keys())
    for i in range(len(keys)):
        for j in range(i + 1, len(keys)):
            ov = by_split[keys[i]] & by_split[keys[j]]
            assert not ov, f"split overlap {keys[i]} x {keys[j]}: {ov}"

    # Export crops & build 3x3 visual sanity grid
    for sub in ("horizontal", "vertical", "dual_thumb", "disabled", "hard_negatives"):
        (CROPS_DIR / sub).mkdir(parents=True, exist_ok=True)
    tiles = []
    counts = {"pos": 0, "hardNeg": 0}
    for fr in frames:
        p = paths.resolve_repo_path(fr["path"])
        im = cv2.imread(str(p))
        assert im is not None, f"missing {p}"
        vis = im.copy()
        H, W = im.shape[:2]
        for idx, sl in enumerate(fr["sliders"]):
            x, y, w, h = sl["bbox"]
            crop = im[max(0, y) : min(H, y + h), max(0, x) : min(W, x + w)]
            if sl["disabled"]:
                sub = "disabled"
            elif sl["isDualThumb"]:
                sub = "dual_thumb"
            elif sl["orientation"] == "vertical":
                sub = "vertical"
            else:
                sub = "horizontal"
            cv2.imwrite(str(CROPS_DIR / sub / f"{fr['split']}__{fr['id']}__{idx:02d}.png"), crop)
            counts["pos"] += 1
            col = (0, 180, 255) if sl["disabled"] else (0, 220, 0)
            cv2.rectangle(vis, (x, y), (x + w, y + h), col, 2)
            for th in sl["thumbs"]:
                cv2.circle(vis, (int(th["x"]), int(th["y"])), 10, (255, 220, 0), 2)
                cv2.circle(vis, (int(th["x"]), int(th["y"])), 2, (0, 0, 255), -1)
        for idx, hn in enumerate(fr["hardNegatives"]):
            x, y, w, h = hn["bbox"]
            crop = im[max(0, y) : min(H, y + h), max(0, x) : min(W, x + w)]
            cv2.imwrite(str(CROPS_DIR / "hard_negatives" / f"{fr['split']}__{fr['id']}__{idx:02d}_{hn['label']}.png"), crop)
            counts["hardNeg"] += 1
            cv2.rectangle(vis, (x, y), (x + w, y + h), (0, 0, 255), 2)
        tag = f"{fr['id']} ({fr['split']}) | S={len(fr['sliders'])} HN={len(fr['hardNegatives'])}"
        cv2.rectangle(vis, (0, 0), (W, 28), (18, 18, 18), -1)
        cv2.putText(vis, tag, (10, 20), cv2.FONT_HERSHEY_SIMPLEX, 0.62, (255, 255, 255), 1, cv2.LINE_AA)
        tiles.append(cv2.resize(vis, (480, 300), interpolation=cv2.INTER_AREA))

    import numpy as np

    grid = np.vstack([np.hstack(tiles[0:3]), np.hstack(tiles[3:6]), np.hstack(tiles[6:9])])
    VIZ_OUT.parent.mkdir(parents=True, exist_ok=True)
    cv2.imwrite(str(VIZ_OUT), grid)

    manifest = {
        "schemaVersion": "nn-slider-gt-manifest.v1",
        "scope": "standard_os_and_form_ui_sliders_only",
        "zeroSplitOverlap": True,
        "counts": {
            "frames": len(frames),
            "sliders": counts["pos"],
            "hardNegatives": counts["hardNeg"],
            "bySplit": {sp: len(ids) for sp, ids in sorted(by_split.items())},
        },
        "frames": frames,
    }
    MANIFEST_OUT.write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(manifest["counts"], indent=2))
    print(f"wrote {MANIFEST_OUT} and {VIZ_OUT}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
