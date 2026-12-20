#!/usr/bin/env python3
"""Build pixel-exact Track 7 Copy-Icon GT manifest, crops & sanity grid.

Splits (STRICT zero overlap):
  - train_copy (6): src_chatgpt_light_{idle,copied}, src_obsidian_code_light_{idle,copied}, src_antigravity_pill_light_{idle,copied}
  - val_copy   (2): src_chatgpt_dark_{idle,copied}
  - blind_copy (2): src_clipboard_dark_{idle,copied} (unseen clipboard glyph + dark theme!)
"""

from __future__ import annotations

import json
import sys
from pathlib import Path
from typing import Any

import cv2
import numpy as np

LIB_DIR = Path(__file__).resolve().parents[1] / "common"
sys.path.insert(0, str(LIB_DIR))

import paths

CROPS_DIR = paths.SAMPLES_ROOT / "crops" / "track7_relay"
MANIFEST_OUT = paths.MANIFESTS_DIR / "copy_icon_gt_manifest.json"
VIZ_OUT = paths.RESULTS_ROOT / "track7_relay" / "copy-gt-check.png"


def _sq(cx: int, cy: int, sz: int = 30) -> list[int]:
    return [cx - sz // 2, cy - sz // 2, sz, sz]


def _make_bar_targets(
    copy_box: list[int],
    copy_cls: str,
    sib_centers: list[tuple[str, int, int]],
    turn: str,
    is_pill: bool = False,
) -> list[dict[str, Any]]:
    out = [{"cls": copy_cls, "bbox": copy_box, "turn": turn, "isPill": is_pill}]
    for lbl, sx, sy in sib_centers:
        out.append({"cls": "sibling_hard_neg", "label": lbl, "bbox": _sq(sx, sy, 30), "turn": turn, "isPill": False})
    return out


def build_frames() -> list[dict[str, Any]]:
    win = [16, 108, 1248, 616]
    frames: list[dict[str, Any]] = []

    def add_pair(prefix: str, split: str, theme: str, style: str, make_fn) -> None:
        for st in ("idle", "copied"):
            fid = f"{prefix}_{st}"
            frames.append({
                "id": fid,
                "split": split,
                "path": f"training/samples/computer-use/raw/track7_relay/{fid}.png",
                "winFrame": win,
                "theme": theme,
                "style": style,
                "state": st,
                "targets": make_fn(st == "copied"),
            })

    # train_copy (6)
    add_pair("src_chatgpt_light", "train_copy", "light", "chatgpt_light", lambda cp: (
        _make_bar_targets(_sq(217, 278), "copy_idle", [("up", 257, 278), ("down", 298, 278), ("refresh", 338, 278), ("share", 378, 278)], "output_1")
        + _make_bar_targets(_sq(217, 413), "copy_success" if cp else "copy_idle", [("up", 257, 413), ("down", 298, 413), ("refresh", 338, 413), ("share", 378, 413)], "latest")
    ))
    add_pair("src_obsidian_code_light", "train_copy", "light", "obsidian_code_light", lambda cp: (
        _make_bar_targets(_sq(1009, 284), "copy_idle", [("edit", 1049, 284)], "output_1")
        + _make_bar_targets(_sq(1009, 490), "copy_success" if cp else "copy_idle", [("edit", 1049, 490)], "latest")
    ))
    add_pair("src_antigravity_pill_light", "train_copy", "light", "antigravity_pill_light", lambda cp: (
        _make_bar_targets([202, 264, 76, 28], "copy_idle", [("up", 299, 278), ("down", 339, 278), ("refresh", 379, 278), ("share", 419, 278)], "output_1", is_pill=True)
        + _make_bar_targets([200, 398, 86, 30] if cp else [202, 399, 76, 28], "copy_success" if cp else "copy_idle", [("up", 311 if cp else 299, 413), ("down", 351 if cp else 339, 413), ("refresh", 391 if cp else 379, 413), ("share", 431 if cp else 419, 413)], "latest", is_pill=True)
    ))

    # val_copy (2)
    add_pair("src_chatgpt_dark", "val_copy", "dark", "chatgpt_dark", lambda cp: (
        _make_bar_targets(_sq(217, 278), "copy_idle", [("up", 257, 278), ("down", 298, 278), ("refresh", 338, 278), ("share", 378, 278)], "output_1")
        + _make_bar_targets(_sq(217, 413), "copy_success" if cp else "copy_idle", [("up", 257, 413), ("down", 298, 413), ("refresh", 338, 413), ("share", 378, 413)], "latest")
    ))

    # blind_copy (2, strictly unseen clipboard icon glyph + dark theme!)
    add_pair("src_clipboard_dark", "blind_copy", "dark", "clipboard_dark", lambda cp: (
        _make_bar_targets(_sq(218, 278), "copy_idle", [("up", 257, 278), ("down", 298, 278), ("refresh", 338, 278), ("share", 378, 278), ("edit", 418, 278)], "output_1")
        + _make_bar_targets(_sq(218, 413), "copy_success" if cp else "copy_idle", [("up", 257, 413), ("down", 298, 413), ("refresh", 338, 413), ("share", 378, 413), ("edit", 418, 413)], "latest")
    ))
    return frames


def main() -> int:
    frames = build_frames()
    by_split: dict[str, set[str]] = {}
    for fr in frames:
        by_split.setdefault(fr["split"], set()).add(fr["id"])
    keys = sorted(by_split.keys())
    for i in range(len(keys)):
        for j in range(i + 1, len(keys)):
            assert not (by_split[keys[i]] & by_split[keys[j]]), "split overlap!"

    for sub in ("copy_idle", "copy_success", "sibling_hard_neg"):
        (CROPS_DIR / sub).mkdir(parents=True, exist_ok=True)
    counts = {"copy_idle": 0, "copy_success": 0, "sibling_hard_neg": 0}
    tiles = []
    for fr in frames:
        p = paths.resolve_repo_path(fr["path"])
        im = cv2.imread(str(p))
        assert im is not None, f"missing {p}"
        vis = im.copy()
        H, W = im.shape[:2]
        for idx, t in enumerate(fr["targets"]):
            x, y, w, h = t["bbox"]
            crop = im[max(0, y) : min(H, y + h), max(0, x) : min(W, x + w)]
            cv2.imwrite(str(CROPS_DIR / t["cls"] / f"{fr['split']}__{fr['id']}__{idx:02d}.png"), crop)
            counts[t["cls"]] += 1
            col = (0, 220, 0) if t["cls"] == "copy_idle" else ((255, 220, 0) if t["cls"] == "copy_success" else (0, 0, 255))
            cv2.rectangle(vis, (x, y), (x + w, y + h), col, 2)
        tag = f"{fr['id']} ({fr['split']})"
        cv2.rectangle(vis, (0, 0), (W, 28), (18, 18, 18), -1)
        cv2.putText(vis, tag, (10, 20), cv2.FONT_HERSHEY_SIMPLEX, 0.60, (255, 255, 255), 1, cv2.LINE_AA)
        tiles.append(cv2.resize(vis, (420, 260), interpolation=cv2.INTER_AREA))

    # 2 rows x 5 cols contact sheet (showing all 10 frames!)
    grid = np.vstack([np.hstack(tiles[0:5]), np.hstack(tiles[5:10])])
    VIZ_OUT.parent.mkdir(parents=True, exist_ok=True)
    cv2.imwrite(str(VIZ_OUT), grid)

    manifest = {
        "schemaVersion": "nn-copy-icon-gt-manifest.v1",
        "zeroSplitOverlap": True,
        "targetAppRef": "training/samples/computer-use/raw/track7_relay/tgt_chat_light.png",
        "counts": {"frames": len(frames), "bySplit": {k: len(v) for k, v in sorted(by_split.items())}, **counts},
        "frames": frames,
    }
    MANIFEST_OUT.write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(manifest["counts"], indent=2))
    print(f"wrote {MANIFEST_OUT} and {VIZ_OUT}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
