#!/usr/bin/env python3
"""Zero-shot cross-app evaluation on 6 real macOS apps via Rust dist/bin/nn-infer.

Targets:
- Third-party 5 apps (6 frames): iTerm2 (quit dialog + Find bar), Obsidian, ChatGPT,
  Antigravity, QQ (QR login — pure absent-role stress test).
- Native System Settings unseen panes (3 frames): Appearance, Network, Keyboard.

Compares:
- mac-base-universal-v2.nnbin (vit-pca-20d-v2.json + calibrated mac-base-v2-thresholds.json)
- mac-base-stage1.nnbin (vit-pca-20d.json + threshold 0.0)
- mac-base-wechat-v2.nnbin (diagnostic on qq_login + chatgpt_main)

All artifacts remain strictly under scratch/. Zero repo edits.
All candidate models remain calibrated: false, candidateAdoption: not_applied.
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
from train_and_eval import STAGE1_BIN, rust_info, rust_score_batch
from train_universal_v2 import (
    PCA_V1_PATH,
    PCA_V2_PATH,
    THR_PATH,
    UNIV_V2_BIN,
    WECHAT_V2_BIN,
    evaluate_via_rust,
)

EVAL_DIR = paths.TRACK1_HOST_EVAL_DIR
REPORT_PATH = paths.resolve_result("track1_flat/host-apps-eval-report.json")
VIZ_PATH = paths.resolve_result("track1_flat/host-apps-eval-viz.png")

# Exact measured ground-truth specs (1280x800 guest coordinates)
FRAME_SPECS: list[dict[str, Any]] = [
    {
        "id": "iterm2_quit_dialog",
        "app": "iTerm2",
        "group": "third_party",
        "path": str(EVAL_DIR / "iterm2_quit_dialog.png"),
        "winFrame": [349, 177, 588, 461],
        "note": "Quit confirmation modal (dark/light native)",
        "targets": [
            {"cls": "btn_close", "bbox": [359, 185, 14, 14]},
            {"cls": "btn_cancel", "bbox": [526, 339, 110, 28]},
            {"cls": "btn_confirm_agree", "bbox": [644, 339, 110, 28]},
        ],
    },
    {
        "id": "iterm2_find",
        "app": "iTerm2",
        "group": "third_party",
        "path": str(EVAL_DIR / "iterm2_find.png"),
        "winFrame": [349, 177, 588, 461],
        "note": "Cmd+F floating Find bar (light theme)",
        "targets": [
            {"cls": "btn_close", "bbox": [359, 185, 14, 14]},
            {"cls": "search_box", "bbox": [633, 224, 187, 25]},
        ],
    },
    {
        "id": "obsidian_launcher",
        "app": "Obsidian",
        "group": "third_party",
        "path": str(EVAL_DIR / "obsidian_launcher.png"),
        "winFrame": [240, 76, 800, 649],
        "note": "Electron dark launcher (purple CTAs)",
        "targets": [
            {"cls": "btn_close", "bbox": [255, 89, 12, 12]},
            {"cls": "btn_confirm_agree", "bbox": [542, 326, 196, 31]},
            {"cls": "btn_confirm_agree", "bbox": [904, 382, 100, 30]},
        ],
    },
    {
        "id": "chatgpt_main",
        "app": "ChatGPT",
        "group": "third_party",
        "path": str(EVAL_DIR / "chatgpt_main.png"),
        "winFrame": [0, 31, 1280, 726],
        "note": "Minimalist light login (black pill CTA)",
        "targets": [
            {"cls": "btn_close", "bbox": [16, 45, 14, 14]},
            {"cls": "btn_confirm_agree", "bbox": [471, 357, 338, 46]},
        ],
    },
    {
        "id": "antigravity_main",
        "app": "Antigravity",
        "group": "third_party",
        "path": str(EVAL_DIR / "antigravity_main.png"),
        "winFrame": [0, 30, 1280, 726],
        "note": "Electron dark welcome (blue pill CTA)",
        "targets": [
            {"cls": "btn_close", "bbox": [12, 42, 14, 14]},
            {"cls": "btn_confirm_agree", "bbox": [425, 278, 430, 36]},
        ],
    },
    {
        "id": "qq_login",
        "app": "QQ",
        "group": "third_party",
        "path": str(EVAL_DIR / "qq_login.png"),
        "winFrame": [480, 107, 320, 458],
        "note": "QR login card (6-role absent stress test)",
        "targets": [
            {"cls": "btn_close", "bbox": [492, 117, 14, 14]},
        ],
    },
    {
        "id": "sys_settings_appearance",
        "app": "System Settings",
        "group": "system_settings",
        "path": str(EVAL_DIR / "sys_settings_appearance.png"),
        "winFrame": [278, 66, 723, 625],
        "note": "Unseen pane: Appearance",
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
    {
        "id": "sys_settings_network",
        "app": "System Settings",
        "group": "system_settings",
        "path": str(EVAL_DIR / "sys_settings_network.png"),
        "winFrame": [278, 66, 723, 625],
        "note": "Unseen pane: Network",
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
        "group": "system_settings",
        "path": str(EVAL_DIR / "sys_settings_keyboard.png"),
        "winFrame": [278, 66, 723, 625],
        "note": "Unseen pane: Keyboard",
        "targets": [
            {"cls": "btn_close", "bbox": [297, 85, 14, 14]},
            {"cls": "search_box", "bbox": [296, 127, 195, 28]},
            {"cls": "list_item", "bbox": [296, 200, 180, 28]},
            {"cls": "list_item", "bbox": [296, 232, 180, 28]},
            {"cls": "list_item", "bbox": [296, 312, 180, 28]},
            {"cls": "list_item", "bbox": [296, 344, 180, 28]},
            {"cls": "list_item", "bbox": [296, 594, 180, 30]},
        ],
    },
]


def load_frames() -> list[dict[str, Any]]:
    frames: list[dict[str, Any]] = []
    for sp in FRAME_SPECS:
        p = Path(sp["path"])
        if not p.is_file():
            raise FileNotFoundError(f"Missing screenshot: {p}")
        t0 = time.monotonic()
        cands, rgb = propose_candidates(str(p), sp["winFrame"])
        prop_ms = round((time.monotonic() - t0) * 1000, 1)

        # Build ViT crops strictly with max_workers=1 (video/serving single-worker limit)
        t1 = time.monotonic()
        embs, cache_hits, fetched = batch_get_vit_embeddings(
            rgb, [c["bbox"] for c in cands], max_workers=1
        )
        vit_ms = round((time.monotonic() - t1) * 1000, 1)

        frames.append(
            {
                **sp,
                "img_rgb": rgb,
                "cands": cands,
                "embs": embs,
                "proposeMs": prop_ms,
                "vitMs": vit_ms,
                "vitCacheHits": cache_hits,
                "vitFetched": fetched,
            }
        )
        print(f"[prep] {sp['id']:25s} cands={len(cands):3d} prop={prop_ms:6.1f}ms vit={vit_ms:6.1f}ms (hit={cache_hits}, new={fetched})", flush=True)
    return frames


def encode_frames(frames: list[dict[str, Any]], pca: dict[str, Any]) -> dict[str, dict[int, np.ndarray]]:
    out: dict[str, dict[int, np.ndarray]] = {}
    for fr in frames:
        projs = [project_pca(e, pca) for e in fr["embs"]]
        by_role: dict[int, np.ndarray] = {}
        for r_idx in range(len(CLASSES)):
            rows = [
                encode_64d(c, fr["cands"], fr["img_rgb"], fr["winFrame"], r_idx, projs[i])
                for i, c in enumerate(fr["cands"])
            ]
            by_role[r_idx] = np.stack(rows, axis=0) if rows else np.zeros((0, 64), dtype=np.float64)
        out[fr["id"]] = by_role
    return out


def summarize_subset(eval_res: dict[str, Any], frame_ids: set[str]) -> dict[str, Any]:
    tp = tr = traw = tthr = ta = tfp = 0
    per_role = {
        c: {"present": 0, "recalled": 0, "rawTop1": 0, "thrTop1": 0, "absent": 0, "absentFP": 0}
        for c in CLASSES
    }
    misses = []
    fps = []
    for fr in eval_res["frames"]:
        if fr["id"] not in frame_ids:
            continue
        for cls, info in fr["roles"].items():
            if info["status"] == "present":
                tp += 1
                per_role[cls]["present"] += 1
                if info["recalled"]:
                    tr += 1
                    per_role[cls]["recalled"] += 1
                if info["rawTop1Hit"]:
                    traw += 1
                    per_role[cls]["rawTop1"] += 1
                if info["thrTop1Hit"]:
                    tthr += 1
                    per_role[cls]["thrTop1"] += 1
                else:
                    if not info["recalled"]:
                        cause = "proposer_miss"
                    elif not info["rawTop1Hit"]:
                        cause = "ranker_miss"
                    else:
                        cause = "threshold_miss"
                    misses.append(
                        {
                            "id": fr["id"],
                            "role": cls,
                            "cause": cause,
                            "score": info["predScore"],
                            "thr": info["threshold"],
                            "src": info["predSrc"],
                            "predBox": info["predBox"],
                            "gtBoxes": info["gtBoxes"],
                        }
                    )
            else:
                ta += 1
                per_role[cls]["absent"] += 1
                if info["falsePositive"]:
                    tfp += 1
                    per_role[cls]["absentFP"] += 1
                    fps.append(
                        {
                            "id": fr["id"],
                            "role": cls,
                            "score": info["predScore"],
                            "thr": info["threshold"],
                            "src": info["predSrc"],
                            "predBox": info["predBox"],
                        }
                    )
    return {
        "frames": len(frame_ids),
        "presentTotal": tp,
        "proposerRecall": f"{tr}/{tp}",
        "proposerRecallRate": round(tr / max(1, tp), 4),
        "rawTop1Hit": f"{traw}/{tp}",
        "rawTop1Rate": round(traw / max(1, tp), 4),
        "thrTop1Hit": f"{tthr}/{tp}",
        "thrTop1Rate": round(tthr / max(1, tp), 4),
        "absentTotal": ta,
        "absentFP": f"{tfp}/{ta}",
        "absentFPRate": round(tfp / max(1, ta), 4),
        "perRole": per_role,
        "misses": misses,
        "falsePositives": fps,
    }


def load_font(size: int) -> ImageFont.ImageFont:
    candidates = [
        "/System/Library/Fonts/PingFang.ttc",
        "/System/Library/Fonts/STHeiti Medium.ttc",
        "/System/Library/Fonts/Helvetica.ttc",
    ]
    for path in candidates:
        if Path(path).is_file():
            try:
                return ImageFont.truetype(path, size)
            except Exception:
                continue
    return ImageFont.load_default()


def render_grid(frames: list[dict[str, Any]], univ_res: dict[str, Any]) -> None:
    tw, th = 640, 400
    cols, rows = 3, 3
    header_h = 54
    canvas = Image.new("RGB", (cols * tw, header_h + rows * th), (24, 26, 30))
    draw_all = ImageDraw.Draw(canvas)
    f_hdr = load_font(20)
    f_title = load_font(15)
    f_lbl = load_font(12)

    s = univ_res["summary"]
    draw_all.text(
        (16, 15),
        f"Host Apps Zero-Shot Eval (mac-base-universal-v2.nnbin, Rust nn-infer)  |  "
        f"Recall {s['proposerRecall']}  RawTop1 {s['rawTop1Hit']} ({s['rawTop1Rate']*100:.1f}%)  "
        f"ThrTop1 {s['thrTop1Hit']} ({s['thrTop1Rate']*100:.1f}%)  AbsentFP {s['absentFP']} ({s['absentFPRate']*100:.1f}%)",
        fill=(240, 244, 248),
        font=f_hdr,
    )

    res_by_id = {f["id"]: f for f in univ_res["frames"]}
    sx, sy = tw / 1280.0, th / 800.0

    for idx, fr in enumerate(frames):
        r, c = divmod(idx, cols)
        ox, oy = c * tw, header_h + r * th
        tile = Image.fromarray(fr["img_rgb"]).resize((tw, th), Image.Resampling.LANCZOS)
        d = ImageDraw.Draw(tile)

        # Draw winFrame lightly in yellow
        wx, wy, ww, wh = fr["winFrame"]
        d.rectangle([wx * sx, wy * sy, (wx + ww) * sx, (wy + wh) * sy], outline=(255, 215, 0), width=1)

        info = res_by_id[fr["id"]]
        hits = 0
        pres = 0
        fps = 0
        # Draw GT boxes first (green)
        for cls, ri in info["roles"].items():
            if ri["status"] == "present":
                pres += 1
                if ri["thrTop1Hit"]:
                    hits += 1
                for gb in ri["gtBoxes"]:
                    x, y, bw, bh = gb
                    d.rectangle([x * sx, y * sy, (x + bw) * sx, (y + bh) * sy], outline=(0, 230, 120), width=2)
                # Draw predicted box
                pb = ri["predBox"]
                if pb:
                    x, y, bw, bh = pb
                    color = (0, 220, 255) if ri["thrTop1Hit"] else (255, 165, 0)
                    d.rectangle([x * sx, y * sy, (x + bw) * sx, (y + bh) * sy], outline=color, width=2)
                    tag = f"{cls}:{ri['predScore']:.1f}" + ("" if ri["thrTop1Hit"] else "!")
                    tx, ty = max(2, int(x * sx)), max(28, int(y * sy) - 14)
                    d.rectangle([tx, ty, tx + len(tag) * 7 + 4, ty + 13], fill=(20, 20, 24))
                    d.text((tx + 2, ty), tag, fill=color, font=f_lbl)
            else:
                if ri["falsePositive"]:
                    fps += 1
                    pb = ri["predBox"]
                    if pb:
                        x, y, bw, bh = pb
                        d.rectangle([x * sx, y * sy, (x + bw) * sx, (y + bh) * sy], outline=(255, 65, 65), width=2)
                        tag = f"FP:{cls}:{ri['predScore']:.1f}"
                        tx, ty = max(2, int(x * sx)), min(th - 16, int((y + bh) * sy) + 2)
                        d.rectangle([tx, ty, tx + len(tag) * 7 + 4, ty + 13], fill=(80, 10, 10))
                        d.text((tx + 2, ty), tag, fill=(255, 220, 220), font=f_lbl)

        # Header strip on tile
        d.rectangle([0, 0, tw, 24], fill=(15, 18, 22))
        d.text(
            (8, 3),
            f"{fr['app']} | {fr['id']}  Hit:{hits}/{pres}  FP:{fps}",
            fill=(245, 245, 245) if (hits == pres and fps == 0) else (255, 220, 130),
            font=f_title,
        )
        canvas.paste(tile, (ox, oy))

    canvas.save(VIZ_PATH)
    print(f"[viz] Saved {VIZ_PATH} ({canvas.size[0]}x{canvas.size[1]})", flush=True)


def main() -> int:
    print(f"[info] Rust nn-infer: {rust_info(UNIV_V2_BIN)}", flush=True)
    pca_v2 = json.loads(PCA_V2_PATH.read_text(encoding="utf-8"))
    pca_v1 = json.loads(PCA_V1_PATH.read_text(encoding="utf-8"))
    thr_doc = json.loads(THR_PATH.read_text(encoding="utf-8"))
    thr_v2 = {k: float(v) for k, v in thr_doc["thresholds"].items()}
    thr_zero = {c: 0.0 for c in CLASSES}

    frames = load_frames()
    feats_v2 = encode_frames(frames, pca_v2)
    feats_v1 = encode_frames(frames, pca_v1)

    print("[eval] Running mac-base-universal-v2.nnbin via Rust nn-infer...", flush=True)
    univ_v2 = evaluate_via_rust(UNIV_V2_BIN, None, frames, feats_v2, thr_v2)
    print("[eval] Running mac-base-stage1.nnbin via Rust nn-infer...", flush=True)
    stage1 = evaluate_via_rust(STAGE1_BIN, None, frames, feats_v1, thr_zero)

    # Diagnostic WeChat branch on chat-related apps (qq_login, chatgpt_main)
    chat_frames = [f for f in frames if f["id"] in ("qq_login", "chatgpt_main")]
    print("[eval] Running mac-base-wechat-v2.nnbin (diagnostic) on qq_login + chatgpt_main...", flush=True)
    wechat_diag = evaluate_via_rust(WECHAT_V2_BIN, None, chat_frames, feats_v2, thr_v2)

    all_ids = {f["id"] for f in frames}
    tp_ids = {f["id"] for f in frames if f["group"] == "third_party"}
    ss_ids = {f["id"] for f in frames if f["group"] == "system_settings"}

    # Per-app breakdown for universal-v2
    per_app_v2 = {}
    for app_name in ["iTerm2", "Obsidian", "ChatGPT", "Antigravity", "QQ", "System Settings"]:
        aids = {f["id"] for f in frames if f["app"] == app_name}
        per_app_v2[app_name] = summarize_subset(univ_v2, aids)

    # Per-frame timing & proposer recall summary
    frame_meta = []
    for fr in frames:
        res_f = next(x for x in univ_v2["frames"] if x["id"] == fr["id"])
        pres = sum(1 for r in res_f["roles"].values() if r["status"] == "present")
        rec = sum(1 for r in res_f["roles"].values() if r["status"] == "present" and r["recalled"])
        raw_h = sum(1 for r in res_f["roles"].values() if r["status"] == "present" and r["rawTop1Hit"])
        thr_h = sum(1 for r in res_f["roles"].values() if r["status"] == "present" and r["thrTop1Hit"])
        abs_t = sum(1 for r in res_f["roles"].values() if r["status"] == "absent")
        abs_fp = sum(1 for r in res_f["roles"].values() if r["status"] == "absent" and r["falsePositive"])
        frame_meta.append(
            {
                "id": fr["id"],
                "app": fr["app"],
                "group": fr["group"],
                "note": fr["note"],
                "candidates": len(fr["cands"]),
                "proposeMs": fr["proposeMs"],
                "vitMs": fr["vitMs"],
                "proposerRecall": f"{rec}/{pres}",
                "rawTop1Hit": f"{raw_h}/{pres}",
                "thrTop1Hit": f"{thr_h}/{pres}",
                "absentFP": f"{abs_fp}/{abs_t}",
            }
        )

    report = {
        "timestamp": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "calibrated": False,
        "candidateAdoption": "not_applied",
        "engine": rust_info(UNIV_V2_BIN),
        "models": {
            "universalV2": UNIV_V2_BIN.name,
            "stage1Baseline": STAGE1_BIN.name,
            "wechatV2Diagnostic": WECHAT_V2_BIN.name,
            "thresholdsV2": thr_v2,
        },
        "frameSummary": frame_meta,
        "universalV2": {
            "all": summarize_subset(univ_v2, all_ids),
            "thirdParty5Apps": summarize_subset(univ_v2, tp_ids),
            "systemSettingsUnseen": summarize_subset(univ_v2, ss_ids),
            "perApp": per_app_v2,
            "raw": univ_v2,
        },
        "stage1Baseline": {
            "all": summarize_subset(stage1, all_ids),
            "thirdParty5Apps": summarize_subset(stage1, tp_ids),
            "systemSettingsUnseen": summarize_subset(stage1, ss_ids),
        },
        "wechatV2ChatDiag": wechat_diag,
    }
    REPORT_PATH.write_text(json.dumps(report, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    render_grid(frames, univ_v2)

    u_all = report["universalV2"]["all"]
    s_all = report["stage1Baseline"]["all"]
    u_tp = report["universalV2"]["thirdParty5Apps"]
    u_ss = report["universalV2"]["systemSettingsUnseen"]
    print("\n=== SUMMARY (Rust nn-infer) ===")
    print(f"Stage 1 (all 9 frames)       : Recall {s_all['proposerRecall']} | RawTop1 {s_all['rawTop1Hit']} ({s_all['rawTop1Rate']*100:.1f}%) | AbsentFP {s_all['absentFP']} ({s_all['absentFPRate']*100:.1f}%)")
    print(f"Universal v2 (all 9 frames)  : Recall {u_all['proposerRecall']} | RawTop1 {u_all['rawTop1Hit']} ({u_all['rawTop1Rate']*100:.1f}%) | ThrTop1 {u_all['thrTop1Hit']} ({u_all['thrTop1Rate']*100:.1f}%) | AbsentFP {u_all['absentFP']} ({u_all['absentFPRate']*100:.1f}%)")
    print(f"Universal v2 (5 3rd-party)   : Recall {u_tp['proposerRecall']} | RawTop1 {u_tp['rawTop1Hit']} ({u_tp['rawTop1Rate']*100:.1f}%) | ThrTop1 {u_tp['thrTop1Hit']} ({u_tp['thrTop1Rate']*100:.1f}%) | AbsentFP {u_tp['absentFP']} ({u_tp['absentFPRate']*100:.1f}%)")
    print(f"Universal v2 (SysSettings 3) : Recall {u_ss['proposerRecall']} | RawTop1 {u_ss['rawTop1Hit']} ({u_ss['rawTop1Rate']*100:.1f}%) | ThrTop1 {u_ss['thrTop1Hit']} ({u_ss['thrTop1Rate']*100:.1f}%) | AbsentFP {u_ss['absentFP']} ({u_ss['absentFPRate']*100:.1f}%)")
    print(f"WeChat v2 (QQ+ChatGPT diag)  : Recall {wechat_diag['summary']['proposerRecall']} | RawTop1 {wechat_diag['summary']['rawTop1Hit']} | ThrTop1 {wechat_diag['summary']['thrTop1Hit']} | AbsentFP {wechat_diag['summary']['absentFP']}")
    print(f"Report: {REPORT_PATH}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
