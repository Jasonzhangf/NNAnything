#!/usr/bin/env python3
"""Build hierarchical (coarse -> fine) sample directory tree from existing splits.

Layout under scratch/hierarchical_samples/:
  input_field/
    _coarse/        (all input_field positives across subtypes, hardlinked)
    search_box/
    text_input/
    _negatives/     (hard non-input negatives strictly from universal_train_v3)
  button/
    _coarse/        (all button positives incl. other_button, hardlinked)
    btn_confirm_agree/
    btn_cancel/
    btn_deny_reject/
    btn_send/
    btn_close/
    other_button/   (generic secondary buttons: coarse=pos, fine=neg)
    _negatives/     (hard non-button negatives strictly from universal_train_v3)
  list_item/
    _coarse/        (all list_item positives across subtypes, hardlinked)
    sidebar_item/
    content_row/
    _negatives/     (hard non-list negatives strictly from universal_train_v3)
  manifest.json

Strict zero leakage: EVERY sample carries its exact `split`
(`universal_train_v3`, `universal_val_v3`, `blind_holdout_native_v2`,
`blind_holdout_host_apps_v3`). Generic `other_button` and `_negatives` are added
strictly from `universal_train_v3` frames ONLY.
"""

from __future__ import annotations

import json
import os
import shutil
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


from hier_infer import cluster_button_groups
from gui_pipeline import matches_gt, propose_candidates
from train_and_eval import MANIFEST_PATH
from train_universal_v2 import NEW_APP_SPECS
from train_universal_v3 import HOST_APP_V3_SPECS

D_HIER_V2 = paths.TRACK2_HIER_EXTRA_ROOT / "v2_extra"
D_HIER_V3 = paths.TRACK2_HIER_EXTRA_ROOT / "v3_extra"
D_HIER_V4 = paths.TRACK2_HIER_EXTRA_ROOT / "v4_extra"
D_HIER_V5 = paths.TRACK2_HIER_EXTRA_ROOT / "v5_native"

HIER_V5_NATIVE_SPECS: list[dict[str, Any]] = [
    {
        "id": "native_alert_later_enable",
        "app": "NativeAlert",
        "split": "universal_train_v7",
        "path": str(D_HIER_V5 / "native_alert_later_enable.png"),
        "winFrame": [510, 156, 260, 202],
        "targets": [
            {"cls": "btn_cancel", "bbox": [526, 315, 110, 28]},
            {"cls": "btn_confirm_agree", "bbox": [644, 315, 110, 28]},
        ],
    },
    {
        "id": "native_alert_triple_save",
        "app": "NativeAlert",
        "split": "universal_train_v7",
        "path": str(D_HIER_V5 / "native_alert_triple_save.png"),
        "winFrame": [510, 140, 260, 270],
        "targets": [
            {"cls": "btn_confirm_agree", "bbox": [526, 298, 228, 28]},
            {"cls": "btn_deny_reject", "bbox": [526, 332, 228, 28]},
            {"cls": "btn_cancel", "bbox": [526, 366, 228, 28]},
        ],
    },
    {
        "id": "native_alert_deny_allow",
        "app": "NativeAlert",
        "split": "universal_train_v7",
        "path": str(D_HIER_V5 / "native_alert_deny_allow.png"),
        "winFrame": [510, 140, 260, 270],
        "targets": [
            {"cls": "btn_confirm_agree", "bbox": [526, 298, 228, 28]},
            {"cls": "btn_deny_reject", "bbox": [526, 332, 228, 28]},
            {"cls": "btn_cancel", "bbox": [526, 366, 228, 28]},
        ],
    },
    {
        "id": "native_dialog_input",
        "app": "NativeDialog",
        "split": "universal_train_v7",
        "path": str(D_HIER_V5 / "native_dialog_input.png"),
        "winFrame": [430, 192, 420, 144],
        "targets": [
            {"cls": "text_input", "bbox": [448, 250, 384, 26]},
            {"cls": "btn_cancel", "bbox": [658, 295, 80, 24]},
            {"cls": "btn_confirm_agree", "bbox": [750, 295, 80, 24]},
        ],
    },
    {
        "id": "native_finder_list_selected",
        "app": "Finder",
        "split": "universal_train_v7",
        "path": str(D_HIER_V5 / "native_finder_list_selected.png"),
        "winFrame": [180, 96, 918, 450],
        "targets": [
            {"cls": "btn_close", "bbox": [198, 113, 14, 14]},
            {"cls": "list_item", "bbox": [386, 179, 687, 20]},
            {"cls": "list_item", "bbox": [194, 251, 150, 26]},
        ],
    },
    {
        "id": "native_photos_welcome",
        "app": "Photos",
        "split": "universal_train_v7",
        "path": str(D_HIER_V5 / "native_photos_welcome.png"),
        "winFrame": [41, 30, 1198, 705],
        "targets": [
            {"cls": "btn_close", "bbox": [59, 48, 14, 14]},
            {"cls": "btn_confirm_agree", "bbox": [551, 570, 178, 27]},
        ],
    },
    {
        "id": "native_passwords_welcome",
        "app": "Passwords",
        "split": "universal_train_v7",
        "path": str(D_HIER_V5 / "native_passwords_welcome.png"),
        "winFrame": [191, 121, 898, 528],
        "targets": [
            {"cls": "btn_close", "bbox": [209, 138, 14, 14]},
            {"cls": "text_input", "bbox": [546, 466, 188, 31]},
        ],
    },
    {
        "id": "native_voicememos_welcome",
        "app": "VoiceMemos",
        "split": "universal_train_v7",
        "path": str(D_HIER_V5 / "native_voicememos_welcome.png"),
        "winFrame": [128, 30, 1024, 705],
        "targets": [
            {"cls": "btn_confirm_agree", "bbox": [609, 611, 72, 36]},
        ],
    },
]

HIER_V4_EXTRA_SPECS: list[dict[str, Any]] = [
    # --- universal_train_v6 (6 tight-card / multi-button / rich-splash frames) ---
    {
        "id": "compact_login_blue",
        "app": "CompactLogin",
        "split": "universal_train_v6",
        "path": str(D_HIER_V4 / "compact_login_blue.png"),
        "winFrame": [480, 198, 320, 450],
        "targets": [
            {"cls": "text_input", "bbox": [510, 325, 260, 40]},
            {"cls": "text_input", "bbox": [510, 377, 260, 40]},
            {"cls": "btn_confirm_agree", "bbox": [510, 449, 260, 40]},
        ],
    },
    {
        "id": "compact_login_mint",
        "app": "CompactLogin",
        "split": "universal_train_v6",
        "path": str(D_HIER_V4 / "compact_login_mint.png"),
        "winFrame": [465, 203, 350, 440],
        "targets": [
            {"cls": "text_input", "bbox": [499, 324, 282, 40]},
            {"cls": "text_input", "bbox": [499, 376, 282, 40]},
            {"cls": "btn_confirm_agree", "bbox": [499, 448, 282, 40]},
        ],
    },
    {
        "id": "compact_login_dark",
        "app": "CompactLoginDark",
        "split": "universal_train_v6",
        "path": str(D_HIER_V4 / "compact_login_dark.png"),
        "winFrame": [450, 203, 380, 440],
        "targets": [
            {"cls": "text_input", "bbox": [485, 290, 310, 38]},
            {"cls": "text_input", "bbox": [485, 340, 310, 38]},
            {"cls": "btn_confirm_agree", "bbox": [485, 404, 310, 38]},
        ],
    },
    {
        "id": "compact_modal_later_enable",
        "app": "CompactModal",
        "split": "universal_train_v6",
        "path": str(D_HIER_V4 / "compact_modal_later_enable.png"),
        "winFrame": [460, 233, 360, 380],
        "targets": [
            {"cls": "btn_cancel", "bbox": [649, 560, 53, 30]},
            {"cls": "btn_confirm_agree", "bbox": [713, 560, 79, 30]},
        ],
    },
    {
        "id": "compact_modal_triple_save",
        "app": "CompactModal",
        "split": "universal_train_v6",
        "path": str(D_HIER_V4 / "compact_modal_triple_save.png"),
        "winFrame": [450, 303, 380, 240],
        "targets": [
            {"cls": "btn_deny_reject", "bbox": [610, 492, 66, 30]},
            {"cls": "btn_cancel", "bbox": [687, 492, 53, 30]},
            {"cls": "btn_confirm_agree", "bbox": [750, 492, 54, 30]},
        ],
    },
    {
        "id": "splash_dark_photo_blue",
        "app": "SplashDark",
        "split": "universal_train_v6",
        "path": str(D_HIER_V4 / "splash_dark_photo_blue.png"),
        "winFrame": [320, 163, 640, 520],
        "targets": [
            {"cls": "btn_confirm_agree", "bbox": [484, 611, 313, 40]},
        ],
    },
    # --- universal_val_v5 (2 compact val calibration frames) ---
    {
        "id": "compact_login_val",
        "app": "CompactLoginVal",
        "split": "universal_val_v5",
        "path": str(D_HIER_V4 / "compact_login_val.png"),
        "winFrame": [470, 198, 340, 450],
        "targets": [
            {"cls": "text_input", "bbox": [502, 321, 276, 40]},
            {"cls": "text_input", "bbox": [502, 373, 276, 40]},
            {"cls": "btn_confirm_agree", "bbox": [502, 445, 276, 40]},
        ],
    },
    {
        "id": "splash_light_black_cta",
        "app": "SplashBlack",
        "split": "universal_val_v5",
        "path": str(D_HIER_V4 / "splash_light_black_cta.png"),
        "winFrame": [420, 163, 440, 520],
        "targets": [
            {"cls": "btn_confirm_agree", "bbox": [593, 615, 94, 32]},
        ],
    },
]

HIER_V3_EXTRA_SPECS: list[dict[str, Any]] = [
    # --- universal_train_v5 (11 new diverse frames) ---
    {
        "id": "sys_settings_notifications",
        "app": "System Settings",
        "split": "universal_train_v5",
        "path": str(D_HIER_V3 / "sys_settings_notifications.png"),
        "winFrame": [278, 66, 723, 625],
        "targets": [
            {"cls": "btn_close", "bbox": [297, 85, 14, 14]},
            {"cls": "search_box", "bbox": [296, 127, 195, 28]},
            {"cls": "list_item", "bbox": [296, 268, 180, 28]},
            {"cls": "list_item", "bbox": [520, 504, 456, 42]},
        ],
    },
    {
        "id": "sys_settings_wallpaper",
        "app": "System Settings",
        "split": "universal_train_v5",
        "path": str(D_HIER_V3 / "sys_settings_wallpaper.png"),
        "winFrame": [278, 66, 723, 625],
        "targets": [
            {"cls": "btn_close", "bbox": [297, 85, 14, 14]},
            {"cls": "search_box", "bbox": [296, 127, 195, 28]},
            {"cls": "list_item", "bbox": [296, 268, 180, 28]},
        ],
    },
    {
        "id": "sys_settings_focus",
        "app": "System Settings",
        "split": "universal_train_v5",
        "path": str(D_HIER_V3 / "sys_settings_focus.png"),
        "winFrame": [278, 66, 723, 625],
        "targets": [
            {"cls": "btn_close", "bbox": [297, 85, 14, 14]},
            {"cls": "search_box", "bbox": [296, 127, 195, 28]},
            {"cls": "list_item", "bbox": [520, 128, 456, 40]},
        ],
    },
    {
        "id": "finder_goto_sheet",
        "app": "Finder",
        "split": "universal_train_v5",
        "path": str(D_HIER_V3 / "finder_goto_sheet.png"),
        "winFrame": [212, 96, 920, 466],
        "targets": [
            {"cls": "text_input", "bbox": [444, 232, 420, 28]},
            {"cls": "list_item", "bbox": [448, 296, 440, 24]},
        ],
    },
    {
        "id": "finder_search",
        "app": "Finder",
        "split": "universal_train_v5",
        "path": str(D_HIER_V3 / "finder_search.png"),
        "winFrame": [212, 127, 920, 435],
        "targets": [
            {"cls": "btn_close", "bbox": [229, 145, 14, 14]},
            {"cls": "search_box", "bbox": [878, 133, 246, 38]},
            {"cls": "list_item", "bbox": [226, 280, 150, 26]},
        ],
    },
    {
        "id": "tv_welcome",
        "app": "TV",
        "split": "universal_train_v5",
        "path": str(D_HIER_V3 / "tv_welcome.png"),
        "winFrame": [66, 54, 1148, 636],
        "targets": [
            {"cls": "btn_confirm_agree", "bbox": [540, 532, 200, 28]},
        ],
    },
    {
        "id": "weather_main",
        "app": "Weather",
        "split": "universal_train_v5",
        "path": str(D_HIER_V3 / "weather_main.png"),
        "winFrame": [168, 84, 1048, 636],
        "targets": [
            {"cls": "btn_close", "bbox": [186, 99, 14, 14]},
            {"cls": "search_box", "bbox": [186, 133, 254, 32]},
            {"cls": "btn_confirm_agree", "bbox": [202, 275, 220, 28]},
            {"cls": "list_item", "bbox": [182, 334, 258, 78]},
        ],
    },
    {
        "id": "safari_form_light_card",
        "app": "SafariForm",
        "split": "universal_train_v5",
        "path": str(D_HIER_V3 / "safari_form_light_card.png"),
        "winFrame": [18, 120, 1244, 608],
        "targets": [
            {"cls": "text_input", "bbox": [512, 332, 256, 40]},
            {"cls": "text_input", "bbox": [512, 384, 256, 40]},
            {"cls": "btn_confirm_agree", "bbox": [512, 475, 256, 41]},
        ],
    },
    {
        "id": "safari_form_dark_card",
        "app": "SafariForm",
        "split": "universal_train_v5",
        "path": str(D_HIER_V3 / "safari_form_dark_card.png"),
        "winFrame": [18, 120, 1244, 608],
        "targets": [
            {"cls": "text_input", "bbox": [417, 387, 446, 33]},
            {"cls": "text_input", "bbox": [417, 456, 446, 33]},
            {"cls": "btn_cancel", "bbox": [718, 516, 64, 35]},
            {"cls": "btn_confirm_agree", "bbox": [794, 516, 72, 35]},
        ],
    },
    {
        "id": "safari_modal_multi_btns",
        "app": "SafariModal",
        "split": "universal_train_v5",
        "path": str(D_HIER_V3 / "safari_modal_multi_btns.png"),
        "winFrame": [18, 120, 1244, 608],
        "targets": [
            {"cls": "btn_cancel", "bbox": [467, 445, 57, 30]},
            {"cls": "btn_confirm_agree", "bbox": [534, 445, 58, 30]},
            {"cls": "btn_deny_reject", "bbox": [787, 445, 57, 30]},
            {"cls": "btn_cancel", "bbox": [855, 445, 57, 30]},
            {"cls": "btn_confirm_agree", "bbox": [922, 445, 58, 30]},
        ],
    },
    {
        "id": "safari_splash_ctas",
        "app": "SafariSplash",
        "split": "universal_train_v5",
        "path": str(D_HIER_V3 / "safari_splash_ctas.png"),
        "winFrame": [18, 120, 1244, 608],
        "targets": [
            {"cls": "btn_confirm_agree", "bbox": [479, 561, 322, 42]},
        ],
    },
    # --- universal_val_v4 (2 new validation frames) ---
    {
        "id": "sys_settings_sound",
        "app": "System Settings",
        "split": "universal_val_v4",
        "path": str(D_HIER_V3 / "sys_settings_sound.png"),
        "winFrame": [278, 66, 723, 625],
        "targets": [
            {"cls": "btn_close", "bbox": [297, 85, 14, 14]},
            {"cls": "search_box", "bbox": [296, 127, 195, 28]},
            {"cls": "list_item", "bbox": [296, 268, 180, 28]},
            {"cls": "list_item", "bbox": [520, 154, 456, 36]},
        ],
    },
    {
        "id": "podcasts_welcome",
        "app": "Podcasts",
        "split": "universal_val_v4",
        "path": str(D_HIER_V3 / "podcasts_welcome.png"),
        "winFrame": [128, 30, 1024, 705],
        "targets": [
            {"cls": "btn_confirm_agree", "bbox": [609, 611, 72, 36]},
        ],
    },
]

HIER_V2_TRAIN_ONLY_SPECS: list[dict[str, Any]] = [
    {
        "id": "textedit_save_sheet",
        "app": "TextEdit",
        "split": "universal_train_v4",
        "path": str(D_HIER_V2 / "textedit_save_sheet.png"),
        "winFrame": [147, 86, 603, 505],
        "targets": [
            {"cls": "text_input", "bbox": [364, 246, 236, 30]},
            {"cls": "btn_cancel", "bbox": [464, 403, 72, 24]},
            {"cls": "btn_confirm_agree", "bbox": [545, 403, 71, 24]},
        ],
    },
    {
        "id": "sys_settings_signin",
        "app": "System Settings",
        "split": "universal_train_v4",
        "path": str(D_HIER_V2 / "sys_settings_signin.png"),
        "winFrame": [278, 66, 723, 625],
        "targets": [
            {"cls": "btn_close", "bbox": [297, 85, 14, 14]},
            {"cls": "search_box", "bbox": [296, 127, 195, 28]},
            {"cls": "text_input", "bbox": [520, 412, 460, 40]},
            {"cls": "btn_confirm_agree", "bbox": [895, 461, 86, 23]},
        ],
    },
    {
        "id": "obsidian_create_vault",
        "app": "Obsidian",
        "split": "universal_train_v4",
        "path": str(D_HIER_V2 / "obsidian_create_vault.png"),
        "winFrame": [240, 76, 800, 649],
        "targets": [
            {"cls": "btn_close", "bbox": [255, 89, 12, 12]},
            {"cls": "text_input", "bbox": [853, 408, 152, 31]},
            {"cls": "btn_confirm_agree", "bbox": [608, 529, 64, 30]},
        ],
    },
    {
        "id": "appstore_welcome",
        "app": "App Store",
        "split": "universal_train_v4",
        "path": str(D_HIER_V2 / "appstore_welcome.png"),
        "winFrame": [70, 30, 1140, 698],
        "targets": [
            {"cls": "btn_close", "bbox": [88, 48, 14, 14]},
            {"cls": "search_box", "bbox": [88, 92, 198, 28]},
        ],
    },
    {
        "id": "mail_welcome",
        "app": "Mail",
        "split": "universal_train_v4",
        "path": str(D_HIER_V2 / "mail_welcome.png"),
        "winFrame": [192, 66, 896, 560],
        "targets": [
            {"cls": "text_input", "bbox": [425, 212, 430, 40]},
            {"cls": "btn_confirm_agree", "bbox": [805, 262, 50, 24]},
            {"cls": "btn_cancel", "bbox": [792, 510, 60, 28]},
        ],
    },
    {
        "id": "music_welcome",
        "app": "Music",
        "split": "universal_train_v4",
        "path": str(D_HIER_V2 / "music_welcome.png"),
        "winFrame": [151, 61, 978, 600],
        "targets": [
            {"cls": "btn_confirm_agree", "bbox": [540, 521, 200, 28]},
        ],
    },
]

OUT_ROOT = paths.HIER_CROPS_DIR

FINE_TO_COARSE: dict[str, str] = {
    "search_box": "input_field",
    "text_input": "input_field",
    "btn_confirm_agree": "button",
    "btn_cancel": "button",
    "btn_deny_reject": "button",
    "btn_send": "button",
    "btn_close": "button",
    "other_button": "button",
    "sidebar_item": "list_item",
    "content_row": "list_item",
}

TREE: dict[str, list[str]] = {
    "input_field": ["_coarse", "search_box", "text_input", "_negatives"],
    "button": [
        "_coarse",
        "btn_confirm_agree",
        "btn_cancel",
        "btn_deny_reject",
        "btn_send",
        "btn_close",
        "other_button",
        "_negatives",
    ],
    "list_item": ["_coarse", "sidebar_item", "content_row", "_negatives"],
}

# Verified secondary/generic buttons strictly inside train frames ONLY.
TRAIN_ONLY_OTHER_BUTTONS: dict[str, list[dict[str, Any]]] = {
    "obsidian_launcher": [
        {"bbox": [902, 443, 104, 33], "label": "Open"},
        {"bbox": [902, 506, 104, 33], "label": "Sign in"},
    ],
    "chatgpt_main": [
        {"bbox": [470, 415, 340, 46], "label": "使用其他方式登录"},
    ],
    "sys_settings_signin": [
        {"bbox": [514, 571, 88, 29], "label": "忘记密码"},
        {"bbox": [858, 572, 94, 28], "label": "没有账户？"},
    ],
    "obsidian_create_vault": [
        {"bbox": [902, 470, 104, 33], "label": "Browse"},
        {"bbox": [260, 324, 86, 28], "label": "Back"},
    ],
    "sys_settings_wallpaper": [
        {"bbox": [778, 224, 118, 26], "label": "屏幕保护程序..."},
        {"bbox": [906, 224, 82, 26], "label": "时钟外观..."},
    ],
    "sys_settings_focus": [
        {"bbox": [870, 184, 108, 26], "label": "添加专注模式..."},
    ],
}

# Explicit text-link / terminal-line / icon negatives strictly inside train frames.
TRAIN_ONLY_NEGATIVES: dict[str, list[dict[str, Any]]] = {
    "chatgpt_main": [
        {"coarse": "button", "bbox": [608, 478, 62, 30], "reason": "text_link_register"},
        {"coarse": "button", "bbox": [538, 288, 208, 40], "reason": "page_title_heading"},
    ],
    "safari_form_light_card": [
        {"coarse": "button", "bbox": [556, 602, 72, 24], "reason": "text_link_forgot_pwd"},
        {"coarse": "button", "bbox": [652, 602, 72, 24], "reason": "text_link_register"},
    ],
    "compact_login_blue": [
        {"coarse": "button", "bbox": [572, 594, 68, 22], "reason": "text_link_recover"},
        {"coarse": "button", "bbox": [664, 594, 48, 22], "reason": "text_link_register"},
    ],
    "compact_login_mint": [
        {"coarse": "button", "bbox": [554, 590, 68, 22], "reason": "text_link_sms"},
        {"coarse": "button", "bbox": [644, 590, 76, 22], "reason": "text_link_register"},
    ],
    "compact_login_dark": [
        {"coarse": "input_field", "bbox": [558, 457, 232, 28], "reason": "muted_sso_link_not_input"},
        {"coarse": "button", "bbox": [558, 457, 232, 28], "reason": "muted_sso_link_not_btn"},
    ],
    "iterm2_quit_dialog": [
        {"coarse": "input_field", "bbox": [602, 178, 58, 34], "reason": "app_icon_in_sheet"},
        {"coarse": "list_item", "bbox": [351, 223, 250, 28], "reason": "terminal_last_login_line"},
    ],
    "iterm2_plain": [
        {"coarse": "list_item", "bbox": [351, 223, 250, 28], "reason": "terminal_last_login_line"},
        {"coarse": "list_item", "bbox": [351, 239, 250, 28], "reason": "terminal_shell_prompt"},
    ],
    "obsidian_workspace": [
        {"coarse": "button", "bbox": [562, 376, 156, 26], "reason": "purple_text_link_not_btn"},
    ],
}


def save_crop(img_bgr: np.ndarray, bbox: list[int], out_path: Path) -> None:
    h, w = img_bgr.shape[:2]
    x, y, bw, bh = bbox
    x1, y1 = max(0, x - 2), max(0, y - 2)
    x2, y2 = min(w, x + bw + 2), min(h, y + bh + 2)
    crop = img_bgr[y1:y2, x1:x2]
    if crop.size == 0:
        crop = np.full((24, 24, 3), 240, dtype=np.uint8)
    cv2.imwrite(str(out_path), crop)


def hardlink_or_copy(src: Path, dst: Path) -> None:
    if dst.exists():
        dst.unlink()
    try:
        os.link(src, dst)
    except OSError:
        shutil.copy2(src, dst)


def classify_list_item_subtype(bbox: list[int], win_frame: list[int]) -> str:
    wx, _, ww, _ = win_frame
    rcx = ((bbox[0] - wx) + bbox[2] / 2.0) / max(1, ww)
    return "sidebar_item" if rcx < 0.36 else "content_row"


def main() -> int:
    # Start fresh inside hierarchical_samples/ only
    if OUT_ROOT.exists():
        shutil.rmtree(OUT_ROOT)
    indices: dict[tuple[str, str], list[dict[str, Any]]] = {}
    for coarse, subs in TREE.items():
        for sub in subs:
            (OUT_ROOT / coarse / sub).mkdir(parents=True, exist_ok=True)
            indices[(coarse, sub)] = []

    manifest = json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))
    raw_frames: list[dict[str, Any]] = []
    for fr in manifest["frames"]:
        if fr["split"] not in ("stage1_train", "stage1_holdout"):
            continue
        sp = "universal_train_v3" if fr["split"] == "stage1_train" else "universal_val_v3"
        raw_frames.append({**fr, "split": sp})
    for fr in NEW_APP_SPECS:
        sp_map = {
            "universal_train": "universal_train_v3",
            "universal_val": "universal_val_v3",
            "unseen_blind_v2": "blind_holdout_native_v2",
        }
        raw_frames.append({**fr, "split": sp_map[fr["split"]]})
    raw_frames.extend(HOST_APP_V3_SPECS)
    raw_frames.extend(HIER_V2_TRAIN_ONLY_SPECS)
    raw_frames.extend(HIER_V3_EXTRA_SPECS)
    raw_frames.extend(HIER_V4_EXTRA_SPECS)
    raw_frames.extend(HIER_V5_NATIVE_SPECS)

    # Also prepare button/_groups/ directory for co-occurring multi-button relational cases
    groups_dir = OUT_ROOT / "button" / "_groups"
    groups_dir.mkdir(parents=True, exist_ok=True)
    button_groups_records: list[dict[str, Any]] = []

    frame_entries: list[dict[str, Any]] = []
    counter = 0

    for fr in raw_frames:
        fid = fr["id"]
        split = fr["split"]
        wf = fr["winFrame"]
        img_bgr = cv2.imread(fr["path"])
        if img_bgr is None:
            raise FileNotFoundError(fr["path"])
        is_train = split in ("universal_train_v3", "universal_train_v4", "universal_train_v5", "universal_train_v6", "universal_train_v7")
        other_btns = TRAIN_ONLY_OTHER_BUTTONS.get(fid, []) if is_train else []
        explicit_negs = TRAIN_ONLY_NEGATIVES.get(fid, []) if is_train else []

        # Cluster ground-truth rectangular buttons (>=2) into button/_groups/index.json
        img_rgb = cv2.cvtColor(img_bgr, cv2.COLOR_BGR2RGB)
        pseudo_btns = [
            {"bbox": t["bbox"], "src": "gt", "role": t["cls"]}
            for t in fr["targets"]
            if t["cls"] in ("btn_confirm_agree", "btn_cancel", "btn_deny_reject", "btn_send")
        ] + [
            {"bbox": ob["bbox"], "src": "gt_other", "role": "other_button"}
            for ob in other_btns
        ]
        gt_groups = cluster_button_groups(pseudo_btns, list(range(len(pseudo_btns))), img_rgb)
        for gi, g in enumerate(gt_groups):
            button_groups_records.append(
                {
                    "groupId": f"{fid}__g{gi}",
                    "frameId": fid,
                    "split": split,
                    "orientation": g["orientation"],
                    "size": len(g["memberIndices"]),
                    "members": [
                        {
                            "bbox": pseudo_btns[m]["bbox"],
                            "role": pseudo_btns[m]["role"],
                            "accent": round(float(g["accents"][pos]), 4),
                        }
                        for pos, m in enumerate(g["memberIndices"])
                    ],
                }
            )

        # Save frame metadata (keeping exact original targets untouched for evaluation!)
        frame_entries.append(
            {
                "id": fid,
                "app": fr.get("app", fid),
                "split": split,
                "path": fr["path"],
                "winFrame": wf,
                "targets": fr["targets"],
                "otherButtons": other_btns,
                "explicitNegatives": explicit_negs,
            }
        )

        # Positive GT crops -> <coarse>/<fine>/ + hardlink -> <coarse>/_coarse/
        for t in fr["targets"]:
            raw_cls = t["cls"]
            bb = t["bbox"]
            if raw_cls == "list_item":
                coarse = "list_item"
                fine = classify_list_item_subtype(bb, wf)
            else:
                coarse = FINE_TO_COARSE[raw_cls]
                fine = raw_cls
            counter += 1
            fname = f"{split}__{fid}__{fine}__{counter:04d}.png"
            dst_fine = OUT_ROOT / coarse / fine / fname
            save_crop(img_bgr, bb, dst_fine)
            dst_coarse = OUT_ROOT / coarse / "_coarse" / fname
            hardlink_or_copy(dst_fine, dst_coarse)
            rec = {
                "file": fname,
                "frameId": fid,
                "split": split,
                "coarse": coarse,
                "fine": fine,
                "rawClass": raw_cls,
                "bbox": bb,
                "winFrame": wf,
                "isCoarsePositive": True,
                "isFinePositive": True,
            }
            indices[(coarse, fine)].append(rec)
            indices[(coarse, "_coarse")].append(rec)

        # Train-only generic secondary buttons -> button/other_button/ + button/_coarse/
        for ob in other_btns:
            bb = ob["bbox"]
            counter += 1
            fname = f"{split}__{fid}__other_button__{counter:04d}.png"
            dst_fine = OUT_ROOT / "button" / "other_button" / fname
            save_crop(img_bgr, bb, dst_fine)
            dst_coarse = OUT_ROOT / "button" / "_coarse" / fname
            hardlink_or_copy(dst_fine, dst_coarse)
            rec = {
                "file": fname,
                "frameId": fid,
                "split": split,
                "coarse": "button",
                "fine": "other_button",
                "rawClass": "other_button",
                "label": ob.get("label", ""),
                "bbox": bb,
                "winFrame": wf,
                "isCoarsePositive": True,
                "isFinePositive": False,
            }
            indices[("button", "other_button")].append(rec)
            indices[("button", "_coarse")].append(rec)

        # Train-only explicit hard negatives -> <coarse>/_negatives/
        for ng in explicit_negs:
            coarse = ng["coarse"]
            bb = ng["bbox"]
            counter += 1
            fname = f"{split}__{fid}__neg__{counter:04d}.png"
            dst_neg = OUT_ROOT / coarse / "_negatives" / fname
            save_crop(img_bgr, bb, dst_neg)
            rec = {
                "file": fname,
                "frameId": fid,
                "split": split,
                "coarse": coarse,
                "fine": "_negatives",
                "reason": ng["reason"],
                "bbox": bb,
                "winFrame": wf,
                "isCoarsePositive": False,
                "isFinePositive": False,
            }
            indices[(coarse, "_negatives")].append(rec)

    # Write per-folder index.json and aggregate counts
    counts: dict[str, dict[str, dict[str, int]]] = {}
    for (coarse, sub), recs in indices.items():
        (OUT_ROOT / coarse / sub / "index.json").write_text(
            json.dumps({"coarse": coarse, "sub": sub, "count": len(recs), "items": recs}, ensure_ascii=False, indent=2)
            + "\n",
            encoding="utf-8",
        )
        by_split: dict[str, int] = {}
        for r in recs:
            by_split[r["split"]] = by_split.get(r["split"], 0) + 1
        counts.setdefault(coarse, {})[sub] = {"total": len(recs), "bySplit": by_split}

    (groups_dir / "index.json").write_text(
        json.dumps(
            {
                "coarse": "button",
                "sub": "_groups",
                "count": len(button_groups_records),
                "bySplit": {
                    sp: sum(1 for g in button_groups_records if g["split"] == sp)
                    for sp in sorted({g["split"] for g in button_groups_records})
                },
                "items": button_groups_records,
            },
            ensure_ascii=False,
            indent=2,
        )
        + "\n",
        encoding="utf-8",
    )

    manifest_out = {
        "schemaVersion": "hier-samples-v2",
        "timestamp": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "root": str(OUT_ROOT),
        "coarseClasses": list(TREE.keys()),
        "fineToCoarse": FINE_TO_COARSE,
        "tree": TREE,
        "buttonGroupsCount": len(button_groups_records),
        "totalFrames": len(frame_entries),
        "splitFrameCounts": {
            sp: sum(1 for f in frame_entries if f["split"] == sp)
            for sp in ("universal_train_v3", "universal_train_v4", "universal_train_v5", "universal_train_v6", "universal_train_v7", "universal_val_v3", "universal_val_v4", "universal_val_v5", "blind_holdout_native_v2", "blind_holdout_host_apps_v3")
        },
        "counts": counts,
        "frames": frame_entries,
    }
    (OUT_ROOT / "manifest.json").write_text(
        json.dumps(manifest_out, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    print(f"[hier-samples] Wrote {OUT_ROOT}/manifest.json ({len(frame_entries)} frames, {counter} crops)")
    for coarse, subs in counts.items():
        print(f"  [{coarse}]")
        for sub, info in subs.items():
            print(f"    {sub:20s}: {info['total']:3d}  {info['bySplit']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
