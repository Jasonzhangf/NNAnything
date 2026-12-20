#!/usr/bin/env python3
"""Zero-leakage Universal v3 trainer, calibrator & Rust nn-infer benchmark.

Strict zero-leakage splits:
- universal_train_v3 (27): original 22 universal_train + 5 new (obsidian_launcher,
  obsidian_workspace, chatgpt_main, iterm2_quit_dialog, iterm2_plain).
- universal_val_v3 (8): original 7 universal_val + 1 new (sys_settings_appearance).
  Strictly for threshold calibration — zero gradient updates.
- blind_holdout_native_v2 (6): exact original 6-app native blind holdout. Untouched.
- blind_holdout_host_apps_v3 (9): 100% UNSEEN third-party + System Settings holdout
  (antigravity_main, iterm2_find, obsidian_search, qq_login, qq_pwd_login,
  sys_settings_network, sys_settings_keyboard, sys_settings_privacy, sys_settings_displays).

Leaves legacy Stage 1, Universal v2, WeChat v2 weights & PCAs completely untouched.
All artifacts remain strictly under scratch/, calibrated: false, candidateAdoption: not_applied.
"""

from __future__ import annotations

import json
import sys
import time
from pathlib import Path
from typing import Any

import cv2
import numpy as np
from PIL import Image, ImageDraw, ImageFont

_CU_LIB = str(Path(__file__).resolve().parents[1] / "common")
if _CU_LIB not in sys.path:
    sys.path.insert(0, _CU_LIB)
import paths
paths.ensure_sys_path()


from gui_pipeline import CLASSES, encode_64d, matches_gt, project_pca, propose_candidates
from nn_gui_service import batch_get_vit_embeddings
from train_and_eval import MANIFEST_PATH, init_params, rust_info, rust_score_batch, serialize_nnbin
from train_universal_v2 import (
    NEW_APP_SPECS,
    PCA_V2_PATH,
    THR_PATH as THR_V2_PATH,
    UNIV_V2_BIN,
    WECHAT_V2_BIN,
    build_dataset_arrays,
    encode_all_frames,
    evaluate_via_rust,
    fit_pca_to_path,
    mine_hard_absent_negatives,
    train_adam,
)

D_EVAL = paths.TRACK1_HOST_EVAL_DIR
D_EXTRA = paths.TRACK1_HOST_V3_EXTRA_DIR

PCA_V3_PATH = paths.resolve_weight("track1_flat/vit-pca-20d-v3.json")
UNIV_V3_BIN = paths.resolve_weight("track1_flat/mac-base-universal-v3.nnbin")
THR_V3_PATH = paths.resolve_weight("track1_flat/mac-base-v3-thresholds.json")
REPORT_PATH = paths.resolve_result("track1_flat/universal-v3-eval-report.json")
BLIND_VIZ_PATH = paths.resolve_result("track1_flat/universal-v3-blind-viz.png")

HOST_APP_V3_SPECS: list[dict[str, Any]] = [
    # --- Added to universal_train_v3 (5 diverse frames) ---
    {
        "id": "obsidian_launcher",
        "app": "Obsidian",
        "split": "universal_train_v3",
        "path": str(D_EVAL / "obsidian_launcher.png"),
        "winFrame": [240, 76, 800, 649],
        "targets": [
            {"cls": "btn_close", "bbox": [255, 89, 12, 12]},
            {"cls": "btn_confirm_agree", "bbox": [542, 326, 196, 31]},
            {"cls": "btn_confirm_agree", "bbox": [904, 382, 100, 30]},
        ],
    },
    {
        "id": "obsidian_workspace",
        "app": "Obsidian",
        "split": "universal_train_v3",
        "path": str(D_EXTRA / "obsidian_workspace.png"),
        "winFrame": [129, 30, 1022, 706],
        "targets": [
            {"cls": "btn_close", "bbox": [143, 44, 12, 12]},
            {"cls": "list_item", "bbox": [195, 115, 240, 26]},
            {"cls": "list_item", "bbox": [195, 142, 240, 26]},
            {"cls": "list_item", "bbox": [195, 169, 240, 26]},
        ],
    },
    {
        "id": "chatgpt_main",
        "app": "ChatGPT",
        "split": "universal_train_v3",
        "path": str(D_EVAL / "chatgpt_main.png"),
        "winFrame": [0, 31, 1280, 726],
        "targets": [
            {"cls": "btn_close", "bbox": [16, 45, 14, 14]},
            {"cls": "btn_confirm_agree", "bbox": [471, 357, 338, 46]},
        ],
    },
    {
        "id": "iterm2_quit_dialog",
        "app": "iTerm2",
        "split": "universal_train_v3",
        "path": str(D_EVAL / "iterm2_quit_dialog.png"),
        "winFrame": [349, 177, 588, 461],
        "targets": [
            {"cls": "btn_close", "bbox": [359, 185, 14, 14]},
            {"cls": "btn_cancel", "bbox": [526, 339, 110, 28]},
            {"cls": "btn_confirm_agree", "bbox": [644, 339, 110, 28]},
        ],
    },
    {
        "id": "iterm2_plain",
        "app": "iTerm2",
        "split": "universal_train_v3",
        "path": str(D_EXTRA / "iterm2_plain.png"),
        "winFrame": [349, 177, 588, 461],
        "targets": [
            {"cls": "btn_close", "bbox": [359, 185, 14, 14]},
        ],
    },
    # --- Added to universal_val_v3 (1 validation frame — threshold calibration only) ---
    {
        "id": "sys_settings_appearance",
        "app": "System Settings",
        "split": "universal_val_v3",
        "path": str(D_EVAL / "sys_settings_appearance.png"),
        "winFrame": [278, 66, 723, 625],
        "targets": [
            {"cls": "btn_close", "bbox": [297, 85, 14, 14]},
            {"cls": "search_box", "bbox": [296, 127, 195, 28]},
            {"cls": "list_item", "bbox": [296, 224, 180, 28]},
            {"cls": "list_item", "bbox": [296, 256, 180, 28]},
            {"cls": "list_item", "bbox": [296, 288, 180, 28]},
            {"cls": "list_item", "bbox": [296, 360, 180, 28]},
            {"cls": "list_item", "bbox": [296, 524, 180, 32]},
        ],
    },
    # --- blind_holdout_host_apps_v3 (9 frames, 100% UNSEEN in train & val!) ---
    {
        "id": "antigravity_main",
        "app": "Antigravity",
        "split": "blind_holdout_host_apps_v3",
        "path": str(D_EVAL / "antigravity_main.png"),
        "winFrame": [0, 30, 1280, 726],
        "targets": [
            {"cls": "btn_close", "bbox": [12, 42, 14, 14]},
            {"cls": "btn_confirm_agree", "bbox": [425, 278, 430, 36]},
        ],
    },
    {
        "id": "iterm2_find",
        "app": "iTerm2",
        "split": "blind_holdout_host_apps_v3",
        "path": str(D_EVAL / "iterm2_find.png"),
        "winFrame": [349, 177, 588, 461],
        "targets": [
            {"cls": "btn_close", "bbox": [359, 185, 14, 14]},
            {"cls": "search_box", "bbox": [633, 224, 187, 25]},
        ],
    },
    {
        "id": "obsidian_search",
        "app": "Obsidian",
        "split": "blind_holdout_host_apps_v3",
        "path": str(D_EXTRA / "obsidian_search.png"),
        "winFrame": [129, 30, 1022, 706],
        "targets": [
            {"cls": "btn_close", "bbox": [143, 44, 12, 12]},
            {"cls": "search_box", "bbox": [183, 81, 244, 31]},
            {"cls": "list_item", "bbox": [190, 152, 275, 26]},
            {"cls": "list_item", "bbox": [190, 178, 275, 26]},
        ],
    },
    {
        "id": "qq_login",
        "app": "QQ",
        "split": "blind_holdout_host_apps_v3",
        "path": str(D_EVAL / "qq_login.png"),
        "winFrame": [480, 107, 320, 458],
        "targets": [
            {"cls": "btn_close", "bbox": [492, 117, 14, 14]},
        ],
    },
    {
        "id": "qq_pwd_login",
        "app": "QQ",
        "split": "blind_holdout_host_apps_v3",
        "path": str(D_EXTRA / "qq_pwd_login.png"),
        "winFrame": [480, 107, 320, 458],
        "targets": [
            {"cls": "btn_close", "bbox": [492, 117, 14, 14]},
            {"cls": "text_input", "bbox": [512, 257, 256, 40]},
            {"cls": "text_input", "bbox": [512, 309, 256, 40]},
            {"cls": "btn_confirm_agree", "bbox": [512, 408, 256, 41]},
        ],
    },
    {
        "id": "sys_settings_network",
        "app": "System Settings",
        "split": "blind_holdout_host_apps_v3",
        "path": str(D_EVAL / "sys_settings_network.png"),
        "winFrame": [278, 66, 723, 625],
        "targets": [
            {"cls": "btn_close", "bbox": [297, 85, 14, 14]},
            {"cls": "search_box", "bbox": [296, 127, 195, 28]},
            {"cls": "list_item", "bbox": [296, 224, 180, 28]},
            {"cls": "list_item", "bbox": [296, 256, 180, 28]},
            {"cls": "list_item", "bbox": [296, 288, 180, 28]},
            {"cls": "list_item", "bbox": [296, 360, 180, 28]},
            {"cls": "list_item", "bbox": [520, 118, 456, 50]},
            {"cls": "list_item", "bbox": [520, 180, 456, 50]},
        ],
    },
    {
        "id": "sys_settings_keyboard",
        "app": "System Settings",
        "split": "blind_holdout_host_apps_v3",
        "path": str(D_EVAL / "sys_settings_keyboard.png"),
        "winFrame": [278, 66, 723, 625],
        "targets": [
            {"cls": "btn_close", "bbox": [297, 85, 14, 14]},
            {"cls": "search_box", "bbox": [296, 127, 195, 28]},
            {"cls": "list_item", "bbox": [296, 200, 180, 28]},
            {"cls": "list_item", "bbox": [296, 232, 180, 28]},
            {"cls": "list_item", "bbox": [296, 312, 180, 28]},
            {"cls": "list_item", "bbox": [296, 344, 180, 28]},
            {"cls": "list_item", "bbox": [296, 594, 180, 30]},
            {"cls": "list_item", "bbox": [514, 248, 456, 40]},
        ],
    },
    {
        "id": "sys_settings_privacy",
        "app": "System Settings",
        "split": "blind_holdout_host_apps_v3",
        "path": str(D_EXTRA / "sys_settings_privacy.png"),
        "winFrame": [278, 66, 723, 625],
        "targets": [
            {"cls": "btn_close", "bbox": [297, 85, 14, 14]},
            {"cls": "search_box", "bbox": [296, 127, 195, 28]},
            {"cls": "list_item", "bbox": [296, 268, 180, 28]},
            {"cls": "list_item", "bbox": [520, 192, 456, 36]},
        ],
    },
    {
        "id": "sys_settings_displays",
        "app": "System Settings",
        "split": "blind_holdout_host_apps_v3",
        "path": str(D_EXTRA / "sys_settings_displays.png"),
        "winFrame": [278, 66, 723, 625],
        "targets": [
            {"cls": "btn_close", "bbox": [297, 85, 14, 14]},
            {"cls": "search_box", "bbox": [296, 127, 195, 28]},
            {"cls": "list_item", "bbox": [296, 268, 180, 28]},
            {"cls": "list_item", "bbox": [520, 378, 440, 26]},
        ],
    },
]


def calibrate_thresholds_v3(
    model_path: Path,
    val_frames: list[dict[str, Any]],
    feats_map: dict[str, dict[int, np.ndarray]],
) -> dict[str, float]:
    grid = [-1.0, -0.5, 0.0, 0.25, 0.5, 1.0, 1.5, 2.0, 2.5]
    thresholds: dict[str, float] = {}
    for r_idx, cls in enumerate(CLASSES):
        pos_hits: list[float] = []
        abs_scores: list[float] = []
        for fr in val_frames:
            gt_boxes = [t["bbox"] for t in fr["targets"] if t["cls"] == cls]
            scores = rust_score_batch(model_path, feats_map[fr["id"]][r_idx])
            best_i = int(np.argmax(scores))
            best_s = float(scores[best_i])
            if gt_boxes:
                if any(matches_gt(fr["cands"][best_i]["bbox"], g) for g in gt_boxes):
                    pos_hits.append(best_s)
            else:
                abs_scores.append(best_s)
        if not pos_hits and not abs_scores:
            thresholds[cls] = 0.5
            continue
        best_t = 0.5
        best_obj = -1e9
        for t in grid:
            ph = sum(1 for s in pos_hits if s > t)
            fp = sum(1 for s in abs_scores if s > t)
            # Minimize misses + 0.8 * absentFP  <=>  maximize ph - 0.8 * fp
            obj = ph - 0.8 * fp
            if obj > best_obj or (obj == best_obj and abs(t - 0.5) < abs(best_t - 0.5)):
                best_obj = obj
                best_t = t
        thresholds[cls] = float(best_t)
    return thresholds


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


def render_v3_blind_grid(eval_res: dict[str, Any], frames: list[dict[str, Any]], out_path: Path) -> None:
    tw, th = 640, 400
    cols, rows = 3, 3
    header_h = 54
    canvas = Image.new("RGB", (cols * tw, header_h + rows * th), (24, 26, 30))
    d_all = ImageDraw.Draw(canvas)
    f_hdr = load_font(20)
    f_title = load_font(15)
    f_lbl = load_font(12)

    s = eval_res["summary"]
    d_all.text(
        (16, 15),
        f"Universal v3 Blind Holdout (9 Unseen Host/Settings Frames, Rust nn-infer)  |  "
        f"Recall {s['proposerRecall']}  RawTop1 {s['rawTop1Hit']} ({s['rawTop1Rate']*100:.1f}%)  "
        f"ThrTop1 {s['thrTop1Hit']} ({s['thrTop1Rate']*100:.1f}%)  AbsentFP {s['absentFP']} ({s['absentFPRate']*100:.1f}%)",
        fill=(240, 244, 248),
        font=f_hdr,
    )

    res_by_id = {f["id"]: f for f in eval_res["frames"]}
    sx, sy = tw / 1280.0, th / 800.0
    for idx, fr in enumerate(frames[:9]):
        r, c = divmod(idx, cols)
        ox, oy = c * tw, header_h + r * th
        tile = Image.fromarray(fr["img_rgb"]).resize((tw, th), Image.Resampling.LANCZOS)
        d = ImageDraw.Draw(tile)
        wx, wy, ww, wh = fr["winFrame"]
        d.rectangle([wx * sx, wy * sy, (wx + ww) * sx, (wy + wh) * sy], outline=(255, 215, 0), width=1)
        info = res_by_id[fr["id"]]
        hits = pres = fps = 0
        for cls, ri in info["roles"].items():
            if ri["status"] == "present":
                pres += 1
                if ri["thrTop1Hit"]:
                    hits += 1
                for gb in ri["gtBoxes"]:
                    x, y, bw, bh = gb
                    d.rectangle([x * sx, y * sy, (x + bw) * sx, (y + bh) * sy], outline=(0, 230, 120), width=2)
                pb = ri["predBox"]
                if pb:
                    x, y, bw, bh = pb
                    color = (0, 220, 255) if ri["thrTop1Hit"] else (255, 165, 0)
                    d.rectangle([x * sx, y * sy, (x + bw) * sx, (y + bh) * sy], outline=color, width=2)
                    tag = f"{cls}:{ri['predScore']:.1f}" + ("" if ri["thrTop1Hit"] else "!")
                    tx, ty = max(2, int(x * sx)), max(28, int(y * sy) - 14)
                    d.rectangle([tx, ty, tx + len(tag) * 7 + 4, ty + 13], fill=(20, 20, 24))
                    d.text((tx + 2, ty), tag, fill=color, font=f_lbl)
            elif ri["falsePositive"]:
                fps += 1
                pb = ri["predBox"]
                if pb:
                    x, y, bw, bh = pb
                    d.rectangle([x * sx, y * sy, (x + bw) * sx, (y + bh) * sy], outline=(255, 65, 65), width=2)
                    tag = f"FP:{cls}:{ri['predScore']:.1f}"
                    tx, ty = max(2, int(x * sx)), min(th - 16, int((y + bh) * sy) + 2)
                    d.rectangle([tx, ty, tx + len(tag) * 7 + 4, ty + 13], fill=(80, 10, 10))
                    d.text((tx + 2, ty), tag, fill=(255, 220, 220), font=f_lbl)
        d.rectangle([0, 0, tw, 24], fill=(15, 18, 22))
        d.text(
            (8, 3),
            f"{fr.get('app','?')} | {fr['id']}  Hit:{hits}/{pres}  FP:{fps}",
            fill=(140, 255, 180) if (hits == pres and fps == 0) else (255, 220, 130),
            font=f_title,
        )
        canvas.paste(tile, (ox, oy))
    canvas.save(out_path)
    print(f"[viz] Saved {out_path} ({canvas.size[0]}x{canvas.size[1]})", flush=True)


def main() -> int:
    manifest = json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))
    raw_frames: list[dict[str, Any]] = []
    for fr in manifest["frames"]:
        sp_map = {
            "stage1_train": "universal_train_v3",
            "stage1_holdout": "universal_val_v3",
            "stage2_wechat_train": "wechat_train",
            "stage2_wechat_holdout": "wechat_holdout",
        }
        raw_frames.append({**fr, "split": sp_map[fr["split"]]})
    for fr in NEW_APP_SPECS:
        sp_map2 = {
            "universal_train": "universal_train_v3",
            "universal_val": "universal_val_v3",
            "unseen_blind_v2": "blind_holdout_native_v2",
        }
        raw_frames.append({**fr, "split": sp_map2[fr["split"]]})
    raw_frames.extend(HOST_APP_V3_SPECS)

    all_frames: list[dict[str, Any]] = []
    train_embs: list[np.ndarray] = []
    for fr in raw_frames:
        cands, img_rgb = propose_candidates(fr["path"], fr["winFrame"])
        embs, hits, calls = batch_get_vit_embeddings(img_rgb, [c["bbox"] for c in cands], max_workers=1)
        if fr["split"] == "universal_train_v3":
            train_embs.extend(embs)
        cand_roles: list[set[int]] = [set() for _ in cands]
        for t in fr["targets"]:
            r_idx = CLASSES.index(t["cls"])
            for ci, c in enumerate(cands):
                if matches_gt(c["bbox"], t["bbox"]):
                    cand_roles[ci].add(r_idx)
        all_frames.append({**fr, "cands": cands, "img_rgb": img_rgb, "embs": embs, "cand_roles": cand_roles})
        if calls > 0:
            print(f"[prep] {fr['id']:25s} ({fr['split']:26s}) cands={len(cands):3d} hit={hits} new={calls}", flush=True)

    train_v3 = [f for f in all_frames if f["split"] == "universal_train_v3"]
    val_v3 = [f for f in all_frames if f["split"] == "universal_val_v3"]
    blind_native_v2 = [f for f in all_frames if f["split"] == "blind_holdout_native_v2"]
    blind_host_v3 = [f for f in all_frames if f["split"] == "blind_holdout_host_apps_v3"]
    wc_hold = [f for f in all_frames if f["split"] == "wechat_holdout"]

    print(
        f"[splits] train_v3={len(train_v3)}, val_v3={len(val_v3)}, "
        f"blind_native_v2={len(blind_native_v2)}, blind_host_v3={len(blind_host_v3)}, wc_hold={len(wc_hold)}",
        flush=True,
    )

    # Fit PCA v3 strictly on universal_train_v3 embeddings (ZERO leakage!)
    pca_v3 = fit_pca_to_path(np.stack(train_embs, axis=0), PCA_V3_PATH, out_dim=20)
    feats_v3 = encode_all_frames(all_frames, pca_v3)

    # Baseline v2 encoding (strictly using legacy vit-pca-20d-v2.json + mac-base-v2-thresholds.json)
    pca_v2 = json.loads(PCA_V2_PATH.read_text(encoding="utf-8"))
    thr_v2 = {k: float(v) for k, v in json.loads(THR_V2_PATH.read_text(encoding="utf-8"))["thresholds"].items()}
    feats_v2 = encode_all_frames(val_v3 + blind_native_v2 + blind_host_v3 + wc_hold, pca_v2)

    # Train universal-v3 (Round 1 + Round 2 absent-role HNM)
    frame_boost = {
        "obsidian_launcher": 2.0,
        "obsidian_workspace": 1.6,
        "chatgpt_main": 2.2,
        "iterm2_quit_dialog": 2.0,
        "iterm2_plain": 1.8,
    }
    X1, y1, w1 = build_dataset_arrays(train_v3, feats_v3, mirror_search_aug=True, frame_boost=frame_boost)
    p1, losses_r1 = train_adam(X1, y1, w1, init_params(seed=42), epochs=130, lr=0.008, weight_decay=1e-4)

    hnm = mine_hard_absent_negatives(p1, train_v3, feats_v3, score_thr=-1.0, boost_weight=3.5)
    print(f"[hnm] Mined {len(hnm)} hard absent-role negatives (score > -1.0) in universal_train_v3", flush=True)
    X2, y2, w2 = build_dataset_arrays(train_v3, feats_v3, mirror_search_aug=True, hnm_weights=hnm, frame_boost=frame_boost)
    p_v3, losses_r2 = train_adam(X2, y2, w2, p1, epochs=50, lr=0.003, weight_decay=2e-4)

    serialize_nnbin(p_v3, UNIV_V3_BIN, "mac-base-universal-v3", "0.3.0-universal-v3")

    # Calibrate thresholds strictly on universal_val_v3 (NEVER on either blind holdout!)
    thr_v3 = calibrate_thresholds_v3(UNIV_V3_BIN, val_v3, feats_v3)
    THR_V3_PATH.write_text(
        json.dumps(
            {
                "calibratedOn": "universal_val_v3 (8 frames: stage1_holdout 7 + sys_settings_appearance 1)",
                "blindNativeV2Touched": False,
                "blindHostAppsV3Touched": False,
                "thresholds": thr_v3,
            },
            ensure_ascii=False,
            indent=2,
        )
        + "\n",
        encoding="utf-8",
    )

    # Evaluate v2 vs v3 side by side via real Rust dist/bin/nn-infer
    v2_host_blind = evaluate_via_rust(UNIV_V2_BIN, None, blind_host_v3, feats_v2, thresholds=thr_v2)
    v3_host_blind = evaluate_via_rust(UNIV_V3_BIN, p_v3, blind_host_v3, feats_v3, thresholds=thr_v3)

    v2_native_blind = evaluate_via_rust(UNIV_V2_BIN, None, blind_native_v2, feats_v2, thresholds=thr_v2)
    v3_native_blind = evaluate_via_rust(UNIV_V3_BIN, p_v3, blind_native_v2, feats_v3, thresholds=thr_v3)

    v2_val = evaluate_via_rust(UNIV_V2_BIN, None, val_v3, feats_v2, thresholds=thr_v2)
    v3_val = evaluate_via_rust(UNIV_V3_BIN, p_v3, val_v3, feats_v3, thresholds=thr_v3)

    wc_check = evaluate_via_rust(WECHAT_V2_BIN, None, wc_hold, feats_v2, thresholds=thr_v2)

    parity = max(
        float(v3_host_blind["rustParityMaxAbsDiff"] or 0.0),
        float(v3_native_blind["rustParityMaxAbsDiff"] or 0.0),
        float(v3_val["rustParityMaxAbsDiff"] or 0.0),
    )

    render_v3_blind_grid(v3_host_blind, blind_host_v3, BLIND_VIZ_PATH)

    report = {
        "timestamp": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "calibrated": False,
        "candidateAdoption": "not_applied",
        "splits": {
            "universal_train_v3": [f["id"] for f in train_v3],
            "universal_val_v3": [f["id"] for f in val_v3],
            "blind_holdout_native_v2": [f["id"] for f in blind_native_v2],
            "blind_holdout_host_apps_v3": [f["id"] for f in blind_host_v3],
            "wechat_holdout": [f["id"] for f in wc_hold],
        },
        "artifacts": {
            "pcaV3": str(PCA_V3_PATH),
            "universalV3": str(UNIV_V3_BIN),
            "universalV3Info": rust_info(UNIV_V3_BIN),
            "thresholdsV3": thr_v3,
            "thresholdsV2": thr_v2,
            "blindViz": str(BLIND_VIZ_PATH),
        },
        "training": {
            "round1Losses": losses_r1,
            "hnmMinedCount": len(hnm),
            "round2Losses": losses_r2,
            "rustParityMaxAbsDiff": parity,
        },
        "comparison": {
            "blind_host_apps_v3": {
                "v2": v2_host_blind["summary"],
                "v3": v3_host_blind["summary"],
                "v2_misses": v2_host_blind["misses"],
                "v3_misses": v3_host_blind["misses"],
                "v2_fps": v2_host_blind["falsePositives"],
                "v3_fps": v3_host_blind["falsePositives"],
                "v3_perRole": v3_host_blind["perRole"],
            },
            "blind_native_v2": {
                "v2": v2_native_blind["summary"],
                "v3": v3_native_blind["summary"],
                "v2_misses": v2_native_blind["misses"],
                "v3_misses": v3_native_blind["misses"],
                "v2_fps": v2_native_blind["falsePositives"],
                "v3_fps": v3_native_blind["falsePositives"],
            },
            "universal_val_v3": {
                "v2": v2_val["summary"],
                "v3": v3_val["summary"],
            },
            "wechat_v2_untouched_holdout": wc_check["summary"],
        },
    }
    REPORT_PATH.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    print("\n=== SIDE-BY-SIDE RUST BENCHMARK (nn-infer, parity max diff =", f"{parity:.2e}) ===")
    print("blind_host_apps_v3  v2:", v2_host_blind["summary"])
    print("blind_host_apps_v3  v3:", v3_host_blind["summary"])
    print("blind_native_v2     v2:", v2_native_blind["summary"])
    print("blind_native_v2     v3:", v3_native_blind["summary"])
    print("universal_val_v3    v2:", v2_val["summary"])
    print("universal_val_v3    v3:", v3_val["summary"])
    print("wechat_v2 (untouch)   :", wc_check["summary"])
    print("THRESHOLDS v3:", thr_v3)
    print("REPORT:", REPORT_PATH)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
