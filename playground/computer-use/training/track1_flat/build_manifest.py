#!/usr/bin/env python3
"""Build pixel-verified Teacher ground-truth manifest for Stage 1 & Stage 2 pure-GUI training."""

from __future__ import annotations

import json
from pathlib import Path
import cv2
import numpy as np

import sys
_CU_LIB = str(Path(__file__).resolve().parents[1] / "common")
if _CU_LIB not in sys.path:
    sys.path.insert(0, _CU_LIB)
import paths
paths.ensure_sys_path()

FDIR = paths.TRACK1_FRAMES_DIR
OUT_MANIFEST = paths.TRACK1_DATASET_DIR / "manifest.json"

CLASSES = [
    "search_box",
    "text_input",
    "btn_confirm_agree",
    "btn_cancel",
    "btn_deny_reject",
    "btn_send",
    "btn_close",
    "list_item",
]


def detect_nsalert_card(img_bgr: np.ndarray, approx_center=(640, 290)) -> list[int]:
    """Detect centered white rounded NSAlert dialog card over dark Terminal window."""
    h, w = img_bgr.shape[:2]
    gray = cv2.cvtColor(img_bgr, cv2.COLOR_BGR2GRAY)
    mask = (gray > 248).astype(np.uint8) * 255
    # Restrict search to center band where NSAlert appears
    roi_mask = np.zeros_like(mask)
    roi_mask[130:540, 380:900] = mask[130:540, 380:900]
    cnts, _ = cv2.findContours(roi_mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    best = None
    best_score = -1.0
    for c in cnts:
        x, y, cw, ch = cv2.boundingRect(c)
        if 240 <= cw <= 460 and 100 <= ch <= 250:
            area = cv2.contourArea(c)
            if area > best_score:
                best_score = area
                best = [int(x), int(y), int(cw), int(ch)]
    if best is None:
        return [430, 160, 420, 180]
    return best


def detect_nsalert_buttons_and_input(img_bgr: np.ndarray, card: list[int]) -> tuple[list[list[int]], list[int] | None]:
    """Inside a white NSAlert card, find button pills (left->right) and optional blue-ring input box."""
    cx, cy, cw, ch = card
    crop = img_bgr[cy : cy + ch, cx : cx + cw]
    hsv = cv2.cvtColor(crop, cv2.COLOR_BGR2HSV)
    gray = cv2.cvtColor(crop, cv2.COLOR_BGR2GRAY)

    # Blue default button (solid blue fill)
    blue = cv2.inRange(hsv, (95, 130, 140), (125, 255, 255))
    cnts_b, _ = cv2.findContours(blue, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    blue_btn = None
    input_box = None
    for c in cnts_b:
        x, y, bw, bh = cv2.boundingRect(c)
        if 45 <= bw <= 120 and 18 <= bh <= 38 and y > ch * 0.55:
            # Solid fill check
            fill = float(np.mean(blue[y : y + bh, x : x + bw] > 0))
            if fill > 0.65:
                blue_btn = [cx + x, cy + y, bw, bh]
    # Focused input ring (lighter blue outline spanning most of card width)
    blue_ring = cv2.inRange(hsv, (95, 40, 150), (130, 255, 255))
    cnts_r, _ = cv2.findContours(blue_ring, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    for c in cnts_r:
        x, y, bw, bh = cv2.boundingRect(c)
        if bw >= cw * 0.65 and 16 <= bh <= 48 and y < ch * 0.72:
            input_box = [cx + x, cy + y, bw, bh]
            break

    # Secondary light-gray buttons in same y-band as blue_btn
    buttons = []
    if blue_btn is not None:
        by = blue_btn[1] - cy
        bh = blue_btn[3]
        band_y1 = max(0, by - 4)
        band_y2 = min(ch, by + bh + 4)
        band_gray = gray[band_y1:band_y2, :]
        # Gray pills sit between 215 and 245 inside pure white (>250) card
        gmask = ((band_gray >= 210) & (band_gray <= 246)).astype(np.uint8) * 255
        cnts_g, _ = cv2.findContours(gmask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
        for c in cnts_g:
            x, y, bw, bh_c = cv2.boundingRect(c)
            if 42 <= bw <= 130 and 16 <= bh_c <= 36:
                box = [cx + x, cy + band_y1 + y, bw, bh_c]
                if abs(box[0] - blue_btn[0]) > 25:
                    buttons.append(box)
        buttons.append(blue_btn)
        buttons.sort(key=lambda b: b[0])
    return buttons, input_box


def detect_red_close_dot(img_bgr: np.ndarray, region=(0, 30, 600, 320)) -> list[int] | None:
    x1, y1, x2, y2 = region
    crop = img_bgr[y1:y2, x1:x2]
    hsv = cv2.cvtColor(crop, cv2.COLOR_BGR2HSV)
    m1 = cv2.inRange(hsv, (0, 140, 160), (10, 255, 255))
    m2 = cv2.inRange(hsv, (170, 140, 160), (180, 255, 255))
    mask = cv2.bitwise_or(m1, m2)
    cnts, _ = cv2.findContours(mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    best = None
    for c in cnts:
        x, y, w, h = cv2.boundingRect(c)
        if 9 <= w <= 18 and 9 <= h <= 18 and 0.75 <= w / max(h, 1) <= 1.35:
            area = cv2.contourArea(c)
            if area >= 60:
                if best is None or y < best[1] or (abs(y - best[1]) < 8 and x < best[0]):
                    best = [x1 + x, y1 + y, w, h]
    return best


def add_nsalert(frames: list[dict], fname: str, split: str, btn_roles: list[str], has_input: bool) -> None:
    path = FDIR / fname
    img = cv2.imread(str(path))
    card = detect_nsalert_card(img)
    btns, inp = detect_nsalert_buttons_and_input(img, card)
    targets = []
    assert len(btns) == len(btn_roles), f"{fname}: expected {len(btn_roles)} buttons, got {len(btns)} in card {card}: {btns}"
    for box, role in zip(btns, btn_roles):
        targets.append({"cls": role, "bbox": box})
    if has_input:
        assert inp is not None, f"{fname}: expected input box in card {card}"
        targets.append({"cls": "text_input", "bbox": inp})
    frames.append({
        "id": fname.replace(".png", ""),
        "path": str(path),
        "split": split,
        "appFamily": "nsalert_" + fname.replace(".png", ""),
        "isDialog": True,
        "winFrame": card,
        "targets": targets,
    })


def main() -> int:
    frames: list[dict] = []

    # 1. Fresh native NSAlert dialogs (pixel-exact card + button + input detection)
    add_nsalert(frames, "dlg_agree_zh.png", "stage1_train", ["btn_deny_reject", "btn_cancel", "btn_confirm_agree"], True)
    add_nsalert(frames, "dlg_allow_zh.png", "stage1_train", ["btn_deny_reject", "btn_confirm_agree"], False)
    add_nsalert(frames, "dlg_send_zh.png", "stage1_train", ["btn_cancel", "btn_send"], True)
    add_nsalert(frames, "dlg_en.png", "stage1_train", ["btn_cancel", "btn_deny_reject", "btn_confirm_agree"], True)
    add_nsalert(frames, "dlg_close_send.png", "stage1_train", ["btn_close", "btn_send"], True)

    add_nsalert(frames, "dlg_holdout_1.png", "stage1_holdout", ["btn_deny_reject", "btn_cancel", "btn_confirm_agree"], True)
    add_nsalert(frames, "dlg_holdout_2.png", "stage1_holdout", ["btn_close", "btn_send"], True)
    add_nsalert(frames, "dlg_holdout_3.png", "stage1_holdout", ["btn_cancel", "btn_send"], True)

    # 2. Captured real macOS system permission/download/unlock dialogs
    frames.append({
        "id": "sys_dlg_perm_01",
        "path": str(FDIR / "sys_dlg_perm_01.png"),
        "split": "stage1_train",
        "appFamily": "macos_tcc_dialog",
        "isDialog": True,
        "winFrame": [508, 134, 264, 212],
        "targets": [
            {"cls": "btn_deny_reject", "bbox": [526, 304, 108, 32]},
            {"cls": "btn_confirm_agree", "bbox": [644, 304, 108, 32]},
        ],
    })
    frames.append({
        "id": "sys_dlg_perm_02",
        "path": str(FDIR / "sys_dlg_perm_02.png"),
        "split": "stage1_train",
        "appFamily": "macos_tcc_dialog",
        "isDialog": True,
        "winFrame": [430, 160, 444, 184],
        "targets": [
            {"cls": "btn_confirm_agree", "bbox": [682, 298, 104, 28]},
            {"cls": "btn_deny_reject", "bbox": [796, 298, 56, 28]},
        ],
    })
    frames.append({
        "id": "sys_dlg_unlock",
        "path": str(FDIR / "sys_dlg_unlock.png"),
        "split": "stage1_train",
        "appFamily": "macos_auth_dialog",
        "isDialog": True,
        "winFrame": [508, 250, 264, 298],
        "targets": [
            {"cls": "text_input", "bbox": [572, 459, 176, 26]},
            {"cls": "btn_cancel", "bbox": [526, 504, 110, 32]},
            {"cls": "btn_confirm_agree", "bbox": [644, 504, 110, 32]},
        ],
    })
    frames.append({
        "id": "sys_dlg_safari_dl",
        "path": str(FDIR / "sys_dlg_safari_dl.png"),
        "split": "stage1_train",
        "appFamily": "safari_dialog",
        "isDialog": True,
        "winFrame": [420, 350, 440, 160],
        "targets": [
            {"cls": "btn_cancel", "bbox": [736, 466, 46, 28]},
            {"cls": "btn_confirm_agree", "bbox": [792, 466, 50, 28]},
        ],
    })

    # 3. Native macOS app windows (AX-verified coordinates + red close dot pixel detection)
    # System Settings General (captured in app_reminders_holdout.png)
    im_sg = cv2.imread(str(FDIR / "app_reminders_holdout.png"))
    sg_close = detect_red_close_dot(im_sg, (260, 50, 360, 120)) or [297, 85, 13, 13]
    frames.append({
        "id": "app_settings_general",
        "path": str(FDIR / "app_reminders_holdout.png"),
        "split": "stage1_train",
        "appFamily": "system_settings",
        "isDialog": False,
        "winFrame": [278, 66, 723, 625],
        "targets": [
            {"cls": "btn_close", "bbox": sg_close},
            {"cls": "search_box", "bbox": [296, 127, 195, 28]},
            {"cls": "list_item", "bbox": [296, 224, 180, 28]},
            {"cls": "list_item", "bbox": [296, 256, 180, 28]},
            {"cls": "list_item", "bbox": [296, 360, 180, 28]},
            {"cls": "list_item", "bbox": [520, 276, 456, 40]},
            {"cls": "list_item", "bbox": [520, 318, 456, 40]},
        ],
    })

    # System Settings Accessibility (ax-perm-settings.png)
    im_sa = cv2.imread(str(FDIR / "app_settings_ax.png"))
    sa_close = detect_red_close_dot(im_sa, (260, 50, 360, 120)) or [297, 85, 13, 13]
    frames.append({
        "id": "app_settings_ax",
        "path": str(FDIR / "app_settings_ax.png"),
        "split": "stage1_train",
        "appFamily": "system_settings",
        "isDialog": False,
        "winFrame": [278, 66, 723, 625],
        "targets": [
            {"cls": "btn_close", "bbox": sa_close},
            {"cls": "search_box", "bbox": [296, 127, 195, 28]},
            {"cls": "list_item", "bbox": [522, 160, 456, 36]},
            {"cls": "list_item", "bbox": [522, 198, 456, 36]},
        ],
    })

    # Notes (ax-apps-ready-02.png)
    im_nt = cv2.imread(str(FDIR / "app_notes.png"))
    nt_close = detect_red_close_dot(im_nt, (120, 40, 220, 120)) or [155, 76, 13, 13]
    frames.append({
        "id": "app_notes",
        "path": str(FDIR / "app_notes.png"),
        "split": "stage1_train",
        "appFamily": "notes",
        "isDialog": False,
        "winFrame": [140, 55, 1000, 660],
        "targets": [
            {"cls": "btn_close", "bbox": nt_close},
            {"cls": "search_box", "bbox": [892, 63, 240, 36]},
            {"cls": "text_input", "bbox": [649, 107, 474, 592]},
            {"cls": "list_item", "bbox": [380, 148, 250, 74]},
            {"cls": "list_item", "bbox": [160, 128, 195, 32]},
        ],
    })

    # Finder (rpa-finder-002.png)
    im_fd = cv2.imread(str(FDIR / "app_finder.png"))
    fd_close = detect_red_close_dot(im_fd, (170, 90, 260, 150)) or [197, 114, 13, 13]
    frames.append({
        "id": "app_finder",
        "path": str(FDIR / "app_finder.png"),
        "split": "stage1_train",
        "appFamily": "finder",
        "isDialog": False,
        "winFrame": [180, 94, 920, 436],
        "targets": [
            {"cls": "btn_close", "bbox": fd_close},
            {"cls": "search_box", "bbox": [851, 101, 242, 38]},
            {"cls": "list_item", "bbox": [196, 154, 150, 26]},
            {"cls": "list_item", "bbox": [196, 252, 150, 26]},
            {"cls": "list_item", "bbox": [196, 314, 150, 26]},
        ],
    })

    # TextEdit find bar (te_find.png)
    im_te = cv2.imread(str(FDIR / "te_find.png"))
    te_close = detect_red_close_dot(im_te, (130, 70, 210, 140)) or [155, 96, 13, 13]
    frames.append({
        "id": "app_textedit_find",
        "path": str(FDIR / "te_find.png"),
        "split": "stage1_train",
        "appFamily": "textedit",
        "isDialog": False,
        "winFrame": [146, 82, 602, 506],
        "targets": [
            {"cls": "btn_close", "bbox": te_close},
            {"cls": "search_box", "bbox": [155, 190, 444, 28]},
            {"cls": "text_input", "bbox": [148, 224, 586, 344]},
        ],
    })

    # TextEdit blank editor (te_editor.png)
    im_tee = cv2.imread(str(FDIR / "te_editor.png"))
    tee_close = detect_red_close_dot(im_tee, (130, 70, 210, 140)) or [155, 96, 13, 13]
    frames.append({
        "id": "app_textedit_editor",
        "path": str(FDIR / "te_editor.png"),
        "split": "stage1_train",
        "appFamily": "textedit",
        "isDialog": False,
        "winFrame": [146, 82, 602, 506],
        "targets": [
            {"cls": "btn_close", "bbox": tee_close},
            {"cls": "text_input", "bbox": [148, 190, 586, 378]},
        ],
    })

    # Terminal find bar (app_textedit_find.png actually captured Terminal Cmd+F)
    im_tm = cv2.imread(str(FDIR / "app_textedit_find.png"))
    tm_close = detect_red_close_dot(im_tm, (60, 60, 150, 130)) or [84, 88, 13, 13]
    frames.append({
        "id": "app_terminal_find",
        "path": str(FDIR / "app_textedit_find.png"),
        "split": "stage1_train",
        "appFamily": "terminal",
        "isDialog": False,
        "winFrame": [70, 74, 872, 536],
        "targets": [
            {"cls": "btn_close", "bbox": tm_close},
            {"cls": "search_box", "bbox": [75, 117, 773, 24]},
        ],
    })

    # 4. Stage 1 Native UNSEEN Holdout apps (Safari, Reminders splash, Calendar)
    im_sf = cv2.imread(str(FDIR / "app_safari_holdout.png"))
    sf_close = detect_red_close_dot(im_sf, (20, 35, 100, 90)) or [41, 50, 13, 13]
    frames.append({
        "id": "app_safari_holdout",
        "path": str(FDIR / "app_safari_holdout.png"),
        "split": "stage1_holdout",
        "appFamily": "safari",
        "isDialog": False,
        "winFrame": [16, 30, 1248, 696],
        "targets": [
            {"cls": "btn_close", "bbox": sf_close},
            {"cls": "search_box", "bbox": [388, 36, 504, 38]},
        ],
    })

    im_rm = cv2.imread(str(FDIR / "rem_holdout.png"))
    rm_close = detect_red_close_dot(im_rm, (100, 110, 200, 180)) or [131, 132, 13, 13]
    frames.append({
        "id": "app_reminders_splash_holdout",
        "path": str(FDIR / "rem_holdout.png"),
        "split": "stage1_holdout",
        "appFamily": "reminders",
        "isDialog": False,
        "winFrame": [122, 122, 766, 610],
        "targets": [
            {"cls": "btn_close", "bbox": rm_close},
            {"cls": "btn_confirm_agree", "bbox": [478, 718, 54, 24]},
        ],
    })

    im_cl = cv2.imread(str(FDIR / "cal_holdout.png"))
    cl_close = detect_red_close_dot(im_cl, (190, 30, 290, 100)) or [221, 50, 13, 13]
    frames.append({
        "id": "app_calendar_holdout",
        "path": str(FDIR / "cal_holdout.png"),
        "split": "stage1_holdout",
        "appFamily": "calendar",
        "isDialog": False,
        "winFrame": [200, 30, 938, 598],
        "targets": [
            {"cls": "btn_close", "bbox": cl_close},
        ],
    })

    im_as = cv2.imread(str(FDIR / "app_appstore_holdout.png"))
    as_close = detect_red_close_dot(im_as, (60, 30, 160, 100)) or [95, 55, 13, 13]
    frames.append({
        "id": "app_appstore_holdout",
        "path": str(FDIR / "app_appstore_holdout.png"),
        "split": "stage1_holdout",
        "appFamily": "appstore",
        "isDialog": False,
        "winFrame": [70, 34, 1140, 704],
        "targets": [
            {"cls": "btn_close", "bbox": as_close},
            {"cls": "search_box", "bbox": [88, 92, 200, 28]},
            {"cls": "list_item", "bbox": [90, 140, 180, 32]},
            {"cls": "list_item", "bbox": [90, 178, 180, 32]},
            {"cls": "list_item", "bbox": [90, 218, 180, 32]},
            {"cls": "list_item", "bbox": [90, 254, 180, 32]},
            {"cls": "list_item", "bbox": [90, 292, 180, 32]},
            {"cls": "list_item", "bbox": [90, 330, 180, 32]},
            {"cls": "list_item", "bbox": [90, 368, 180, 32]},
        ],
    })

    # 5. WeChat 4.2.1 Split (ZERO frames in Stage 1 train!)
    # Stage 2 train (4 frames: list, blank, few-chars, multi-line filled)
    im_wl = cv2.imread(str(FDIR / "wechat_list.png"))
    wl_close = detect_red_close_dot(im_wl, (190, 70, 280, 130)) or [215, 92, 12, 12]
    frames.append({
        "id": "wechat_list",
        "path": str(FDIR / "wechat_list.png"),
        "split": "stage2_wechat_train",
        "appFamily": "wechat",
        "isDialog": False,
        "winFrame": [200, 80, 880, 640],
        "targets": [
            {"cls": "btn_close", "bbox": wl_close},
            {"cls": "search_box", "bbox": [272, 96, 180, 26]},
            {"cls": "list_item", "bbox": [264, 136, 226, 62]},
            {"cls": "list_item", "bbox": [264, 200, 226, 62]},
            {"cls": "list_item", "bbox": [264, 460, 226, 62]},
        ],
    })
    for fid_tr in ("wechat_chat_blank", "wechat_in_03_few_chars", "wechat_in_04_filled_multiline"):
        frames.append({
            "id": fid_tr,
            "path": str(FDIR / f"{fid_tr}.png"),
            "split": "stage2_wechat_train",
            "appFamily": "wechat",
            "isDialog": False,
            "winFrame": [200, 80, 880, 640],
            "targets": [
                {"cls": "btn_close", "bbox": wl_close},
                {"cls": "search_box", "bbox": [272, 96, 180, 26]},
                {"cls": "text_input", "bbox": [520, 585, 540, 79]},
                {"cls": "btn_send", "bbox": [1002, 672, 62, 28]},
                {"cls": "list_item", "bbox": [264, 136, 226, 62]},
            ],
        })

    # Stage 2 held-out eval (6 UNSEEN frames: filled, placeholder, focused-caret, overflow-scroll, Gatekeeper, 2-speaker read-only chat)
    for fid_ho in (
        "wechat_chat_filled",
        "wechat_chat_placeholder",
        "wechat_in_02_focused_caret",
        "wechat_in_05_overflow_scroll",
        "wechat_group_ro_01",
    ):
        frames.append({
            "id": fid_ho,
            "path": str(FDIR / f"{fid_ho}.png"),
            "split": "stage2_wechat_holdout",
            "appFamily": "wechat",
            "isDialog": False,
            "winFrame": [200, 80, 880, 640],
            "targets": [
                {"cls": "btn_close", "bbox": wl_close},
                {"cls": "search_box", "bbox": [272, 96, 180, 26]},
                {"cls": "text_input", "bbox": [520, 585, 540, 79]},
                {"cls": "btn_send", "bbox": [1002, 672, 62, 28]},
                {"cls": "list_item", "bbox": [264, 136, 226, 62]},
            ],
        })
    frames.append({
        "id": "wechat_gatekeeper",
        "path": str(FDIR / "wechat_gatekeeper.png"),
        "split": "stage2_wechat_holdout",
        "appFamily": "macos_gatekeeper_wechat",
        "isDialog": True,
        "winFrame": [512, 162, 256, 224],
        "targets": [
            {"cls": "btn_cancel", "bbox": [530, 344, 102, 28]},
            {"cls": "btn_confirm_agree", "bbox": [648, 344, 102, 28]},
        ],
    })

    manifest = {"classes": CLASSES, "frames": frames}
    OUT_MANIFEST.write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")

    # Summary stats
    by_split: dict[str, dict[str, int]] = {}
    for fr in frames:
        sp = fr["split"]
        by_split.setdefault(sp, {"_frames": 0})
        by_split[sp]["_frames"] += 1
        for t in fr["targets"]:
            by_split[sp][t["cls"]] = by_split[sp].get(t["cls"], 0) + 1
    print(json.dumps(by_split, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
