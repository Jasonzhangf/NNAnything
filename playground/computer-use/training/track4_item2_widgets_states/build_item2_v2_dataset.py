#!/usr/bin/env python3
"""Build item2_v2_manifest.json (original 13 + 9 new gap-closure frames, blind_item2 100% UNCHANGED).

Outputs:
  - playground/computer-use/manifests/item2_v2_manifest.json (repo-relative, sanitized)
  - training/samples/computer-use/crops/item2_widgets_states_v2/ (isolated local crops)
  - training/results/computer-use/track4_item2/item2-v2-gt-check.png (visual sanity grid)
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

ORIG_MANIFEST = paths.MANIFESTS_DIR / "item2_manifest.json"
EXTRA_DIR_REL = "training/samples/computer-use/raw/track4_item2_v2_extra"
EXTRA_DIR = paths.REPO_ROOT / EXTRA_DIR_REL
OUT_MANIFEST = paths.MANIFESTS_DIR / "item2_v2_manifest.json"
OUT_CROPS = paths.SAMPLES_ROOT / "crops" / "item2_widgets_states_v2"
GT_VIZ = paths.RESULTS_ROOT / "track4_item2" / "item2-v2-gt-check.png"


def _menu_rows(popover_box: list[int], specs: list[tuple[int, int, str, dict[str, bool]]]) -> list[dict[str, Any]]:
    px, _py, pw, _ph = popover_box
    return [
        {
            "cls": "menu_item",
            "bbox": [px + 6, y1, pw - 12, y2 - y1],
            "label": label,
            "states": st,
        }
        for y1, y2, label, st in specs
    ]


def build_v2_manifest() -> dict[str, Any]:
    orig = json.loads(ORIG_MANIFEST.read_text(encoding="utf-8"))
    frames: list[dict[str, Any]] = []

    # Preserve original 13 frames verbatim, renaming split tag only for train/val (keeping blind_item2 IDENTICAL!)
    for fr in orig["frames"]:
        nf = json.loads(json.dumps(fr))
        if nf["split"] == "train_item2":
            nf["split"] = "train_item2_v2"
        elif nf["split"] == "val_item2":
            nf["split"] = "val_item2_v2"
        frames.append(nf)

    # --- 6 NEW TRAIN FRAMES (train_item2_v2) ---
    frames.extend([
        {
            "id": "textedit_settings_newdoc",
            "path": f"{EXTRA_DIR_REL}/textedit_settings_newdoc.png",
            "split": "train_item2_v2",
            "winFrame": [146, 66, 444, 672],
            "targets": [
                # Segmented top tabs
                {"cls": "tab_item", "bbox": [286, 124, 80, 26], "label": "新建文稿", "states": {"selected": True, "disabled": False}},
                {"cls": "tab_item", "bbox": [366, 124, 88, 26], "label": "打开和保存", "states": {"selected": False, "disabled": False}},
                # 12 square checkboxes (8 checked blue + 4 unchecked gray!)
                {"cls": "toggle_checkbox", "bbox": [193, 536, 16, 16], "label": "键入时检查拼写_checked", "states": {"checked": True, "disabled": False}},
                {"cls": "toggle_checkbox", "bbox": [193, 556, 16, 16], "label": "检查拼写和语法_unchecked", "states": {"checked": False, "disabled": False}},
                {"cls": "toggle_checkbox", "bbox": [193, 576, 16, 16], "label": "自动纠正拼写_checked", "states": {"checked": True, "disabled": False}},
                {"cls": "toggle_checkbox", "bbox": [193, 596, 16, 16], "label": "显示标尺_checked", "states": {"checked": True, "disabled": False}},
                {"cls": "toggle_checkbox", "bbox": [193, 616, 16, 16], "label": "数据检测器_unchecked", "states": {"checked": False, "disabled": False}},
                {"cls": "toggle_checkbox", "bbox": [193, 636, 16, 16], "label": "仅在多信息文稿智能引号_checked", "states": {"checked": True, "disabled": False}},
                {"cls": "toggle_checkbox", "bbox": [193, 656, 16, 16], "label": "仅在多信息文稿检查拼写_unchecked", "states": {"checked": False, "disabled": False}},
                {"cls": "toggle_checkbox", "bbox": [456, 536, 16, 16], "label": "智能拷贝粘贴_checked", "states": {"checked": True, "disabled": False}},
                {"cls": "toggle_checkbox", "bbox": [456, 556, 16, 16], "label": "智能引号_checked", "states": {"checked": True, "disabled": False}},
                {"cls": "toggle_checkbox", "bbox": [456, 576, 16, 16], "label": "智能破折号_checked", "states": {"checked": True, "disabled": False}},
                {"cls": "toggle_checkbox", "bbox": [456, 596, 16, 16], "label": "智能链接_unchecked", "states": {"checked": False, "disabled": False}},
                {"cls": "toggle_checkbox", "bbox": [456, 616, 16, 16], "label": "文本替换_checked", "states": {"checked": True, "disabled": False}},
            ],
            "stateOnly": [
                {"bbox": [226, 256, 44, 26], "label": "textedit_width_focused", "states": {"focused": True, "disabled": False}},
                {"bbox": [226, 286, 44, 26], "label": "textedit_height_unfocused", "states": {"focused": False, "disabled": False}},
            ],
        },
        {
            "id": "finder_settings_general",
            "path": f"{EXTRA_DIR_REL}/finder_settings_general.png",
            "split": "train_item2_v2",
            "winFrame": [10, 392, 378, 352],
            "targets": [
                {"cls": "toggle_checkbox", "bbox": [57, 519, 18, 18], "label": "硬盘_unchecked", "states": {"checked": False, "disabled": False}},
                {"cls": "toggle_checkbox", "bbox": [57, 542, 18, 18], "label": "外置磁盘_checked", "states": {"checked": True, "disabled": False}},
                {"cls": "toggle_checkbox", "bbox": [57, 564, 18, 18], "label": "CD_DVD_checked", "states": {"checked": True, "disabled": False}},
                {"cls": "toggle_checkbox", "bbox": [57, 587, 18, 18], "label": "已连接的服务器_unchecked", "states": {"checked": False, "disabled": False}},
                {"cls": "toggle_checkbox", "bbox": [39, 703, 18, 18], "label": "在标签页中打开文件夹_checked", "states": {"checked": True, "disabled": False}},
                {"cls": "dropdown_select", "bbox": [56, 650, 284, 26], "label": "最近使用", "states": {"disabled": False}},
            ],
            "stateOnly": [],
        },
        {
            "id": "ss_desktop_dock",
            "path": f"{EXTRA_DIR_REL}/ss_desktop_dock.png",
            "split": "train_item2_v2",
            "winFrame": [284, 65, 717, 626],
            "targets": [
                {"cls": "dropdown_select", "bbox": [908, 233, 66, 24], "label": "底部", "states": {"disabled": False}},
                {"cls": "dropdown_select", "bbox": [886, 272, 88, 24], "label": "神奇效果", "states": {"disabled": False}},
                {"cls": "dropdown_select", "bbox": [908, 310, 66, 24], "label": "缩放", "states": {"disabled": False}},
                {"cls": "toggle_checkbox", "bbox": [934, 351, 38, 19], "label": "将窗口最小化至图标_OFF", "states": {"checked": False, "disabled": False}},
                {"cls": "toggle_checkbox", "bbox": [934, 397, 38, 19], "label": "自动隐藏程序坞_OFF", "states": {"checked": False, "disabled": False}},
                {"cls": "toggle_checkbox", "bbox": [934, 435, 38, 19], "label": "弹跳打开应用程序_ON", "states": {"checked": True, "disabled": False}},
                {"cls": "toggle_checkbox", "bbox": [934, 472, 38, 19], "label": "显示指示灯_ON", "states": {"checked": True, "disabled": False}},
                {"cls": "toggle_checkbox", "bbox": [934, 510, 38, 19], "label": "显示建议和最近App_ON", "states": {"checked": True, "disabled": False}},
                {"cls": "toggle_checkbox", "bbox": [795, 603, 18, 18], "label": "桌面上_checked", "states": {"checked": True, "disabled": False}},
                {"cls": "toggle_checkbox", "bbox": [871, 602, 18, 18], "label": "在台前调度中_unchecked", "states": {"checked": False, "disabled": False}},
                {"cls": "dropdown_select", "bbox": [908, 637, 66, 24], "label": "始终", "states": {"disabled": False}},
            ],
            "stateOnly": [
                {"bbox": [298, 544, 178, 30], "label": "sidebar_桌面与程序坞_selected", "states": {"selected": True, "disabled": False}},
                {"bbox": [298, 512, 178, 30], "label": "sidebar_显示器_unselected", "states": {"selected": False, "disabled": False}},
                {"bbox": [298, 480, 178, 30], "label": "sidebar_外观_unselected", "states": {"selected": False, "disabled": False}},
            ],
        },
        {
            "id": "ss_wallpaper",
            "path": f"{EXTRA_DIR_REL}/ss_wallpaper.png",
            "split": "train_item2_v2",
            "winFrame": [284, 65, 717, 626],
            "targets": [
                {"cls": "toggle_checkbox", "bbox": [938, 180, 38, 19], "label": "在所有空间中显示_ON", "states": {"checked": True, "disabled": False}},
            ],
            "stateOnly": [
                {"bbox": [298, 448, 178, 30], "label": "sidebar_墙纸_selected", "states": {"selected": True, "disabled": False}},
                {"bbox": [298, 416, 178, 30], "label": "sidebar_聚焦_unselected", "states": {"selected": False, "disabled": False}},
                {"bbox": [298, 480, 178, 30], "label": "sidebar_外观_unselected", "states": {"selected": False, "disabled": False}},
            ],
        },
        {
            "id": "ss_spotlight",
            "path": f"{EXTRA_DIR_REL}/ss_spotlight.png",
            "split": "train_item2_v2",
            "winFrame": [284, 65, 717, 626],
            "targets": [
                {"cls": "toggle_checkbox", "bbox": [934, 203, 38, 19], "label": "显示相关内容_ON", "states": {"checked": True, "disabled": False}},
                {"cls": "toggle_checkbox", "bbox": [934, 376, 38, 19], "label": "帮助Apple改进搜索_ON", "states": {"checked": True, "disabled": False}},
                {"cls": "toggle_checkbox", "bbox": [934, 532, 38, 19], "label": "备忘录_ON", "states": {"checked": True, "disabled": False}},
                {"cls": "toggle_checkbox", "bbox": [934, 574, 38, 19], "label": "播客_ON", "states": {"checked": True, "disabled": False}},
                {"cls": "toggle_checkbox", "bbox": [934, 616, 38, 19], "label": "词典_ON", "states": {"checked": True, "disabled": False}},
                {"cls": "toggle_checkbox", "bbox": [934, 658, 38, 19], "label": "计算器_ON", "states": {"checked": True, "disabled": False}},
            ],
            "stateOnly": [
                {"bbox": [298, 416, 178, 30], "label": "sidebar_聚焦_selected", "states": {"selected": True, "disabled": False}},
                {"bbox": [298, 384, 178, 30], "label": "sidebar_辅助功能_unselected", "states": {"selected": False, "disabled": False}},
                {"bbox": [298, 480, 178, 30], "label": "sidebar_外观_unselected", "states": {"selected": False, "disabled": False}},
            ],
        },
        {
            "id": "iterm_session_menu",
            "path": f"{EXTRA_DIR_REL}/iterm_session_menu.png",
            "split": "train_item2_v2",
            "winFrame": [348, 174, 586, 464],
            "popoverBox": [156, 29, 274, 690],
            "targets": _menu_rows([156, 29, 274, 690], [
                (38, 60, "撤销", {"checked": False, "disabled": True}),
                (62, 84, "重做", {"checked": False, "disabled": True}),
                (94, 116, "剪切", {"checked": False, "disabled": True}),
                (118, 140, "拷贝", {"checked": False, "disabled": True}),
                (142, 164, "带控制序列拷贝", {"checked": False, "disabled": True}),
                (166, 188, "拷贝模式", {"checked": False, "disabled": False}),
                (190, 212, "粘贴", {"checked": False, "disabled": True}),
                (214, 236, "特殊粘贴", {"checked": False, "disabled": False}),
                (250, 272, "替换所选内容", {"checked": False, "disabled": False}),
                (284, 306, "启用人工智能", {"checked": False, "disabled": False}),
                (308, 330, "使用AI解释输出", {"checked": False, "disabled": True}),
                (344, 366, "代码片段", {"checked": False, "disabled": False}),
                (368, 390, "操作", {"checked": False, "disabled": False}),
                (402, 424, "打开所选内容", {"checked": False, "disabled": True}),
                (426, 448, "跳到所选内容", {"checked": False, "disabled": True}),
                (460, 482, "全选", {"checked": False, "disabled": False}),
                (556, 578, "查找", {"checked": False, "disabled": False}),
                (590, 612, "标记与注释", {"checked": False, "disabled": False}),
                (614, 636, "设置命名标记", {"checked": False, "disabled": False}),
                (638, 660, "命名标记", {"checked": False, "disabled": False}),
                (674, 696, "折叠展开", {"checked": False, "disabled": True}),
            ]),
            "stateOnly": [],
        },
        # --- 3 NEW VAL FRAMES (val_item2_v2) ---
        {
            "id": "textedit_settings_opensave",
            "path": f"{EXTRA_DIR_REL}/textedit_settings_opensave.png",
            "split": "val_item2_v2",
            "winFrame": [146, 66, 444, 672],
            "targets": [
                {"cls": "tab_item", "bbox": [286, 124, 80, 26], "label": "新建文稿", "states": {"selected": False, "disabled": False}},
                {"cls": "tab_item", "bbox": [366, 124, 88, 26], "label": "打开和保存", "states": {"selected": True, "disabled": False}},
                {"cls": "toggle_checkbox", "bbox": [193, 177, 16, 16], "label": "将HTML显示为代码_unchecked", "states": {"checked": False, "disabled": False}},
                {"cls": "toggle_checkbox", "bbox": [193, 198, 16, 16], "label": "将RTF显示为代码_unchecked", "states": {"checked": False, "disabled": False}},
                {"cls": "toggle_checkbox", "bbox": [193, 253, 16, 16], "label": "添加txt扩展名_checked", "states": {"checked": True, "disabled": False}},
                {"cls": "toggle_checkbox", "bbox": [193, 476, 16, 16], "label": "保留空白区域_checked", "states": {"checked": True, "disabled": False}},
                {"cls": "dropdown_select", "bbox": [254, 308, 300, 22], "label": "打开文件_自动", "states": {"disabled": False}},
                {"cls": "dropdown_select", "bbox": [254, 338, 300, 22], "label": "保存文件_自动", "states": {"disabled": False}},
                {"cls": "dropdown_select", "bbox": [254, 392, 300, 22], "label": "HTML_401", "states": {"disabled": False}},
                {"cls": "dropdown_select", "bbox": [254, 420, 300, 22], "label": "嵌入式CSS", "states": {"disabled": False}},
                {"cls": "dropdown_select", "bbox": [254, 448, 300, 22], "label": "UTF-8", "states": {"disabled": False}},
            ],
            "stateOnly": [],
        },
        {
            "id": "ss_displays",
            "path": f"{EXTRA_DIR_REL}/ss_displays.png",
            "split": "val_item2_v2",
            "winFrame": [284, 65, 717, 626],
            "targets": [],
            "stateOnly": [
                {"bbox": [298, 512, 178, 30], "label": "sidebar_显示器_selected", "states": {"selected": True, "disabled": False}},
                {"bbox": [298, 480, 178, 30], "label": "sidebar_外观_unselected", "states": {"selected": False, "disabled": False}},
                {"bbox": [298, 544, 178, 30], "label": "sidebar_桌面与程序坞_unselected", "states": {"selected": False, "disabled": False}},
            ],
        },
        {
            "id": "finder_go_menu",
            "path": f"{EXTRA_DIR_REL}/finder_go_menu.png",
            "split": "val_item2_v2",
            "winFrame": [179, 95, 918, 435],
            "popoverBox": [228, 29, 214, 476],
            "targets": _menu_rows([228, 29, 214, 476], [
                (38, 60, "返回", {"checked": False, "disabled": True}),
                (62, 84, "前进", {"checked": False, "disabled": True}),
                (86, 108, "上层文件夹", {"checked": False, "disabled": False}),
                (120, 142, "最近使用", {"checked": False, "disabled": False}),
                (144, 166, "文稿", {"checked": False, "disabled": False}),
                (168, 190, "桌面", {"checked": False, "disabled": False}),
                (192, 214, "下载", {"checked": False, "disabled": False}),
                (216, 238, "个人", {"checked": False, "disabled": False}),
                (240, 262, "电脑", {"checked": False, "disabled": False}),
                (264, 286, "隔空投送", {"checked": False, "disabled": False}),
                (288, 310, "网络", {"checked": False, "disabled": False}),
                (312, 334, "iCloud云盘", {"checked": False, "disabled": False}),
                (336, 358, "共享", {"checked": False, "disabled": False}),
                (360, 382, "应用程序", {"checked": False, "disabled": False}),
                (384, 406, "实用工具", {"checked": False, "disabled": False}),
                (420, 442, "最近使用的文件夹", {"checked": False, "disabled": False}),
                (454, 476, "前往文件夹...", {"checked": False, "disabled": False}),
                (478, 500, "连接服务器...", {"checked": False, "disabled": False}),
            ]),
            "stateOnly": [],
        },
    ])

    splits: dict[str, list[str]] = {"train_item2_v2": [], "val_item2_v2": [], "blind_item2": []}
    for fr in frames:
        splits[fr["split"]].append(fr["id"])

    # Assert zero split overlap
    assert not (set(splits["train_item2_v2"]) & set(splits["val_item2_v2"]))
    assert not (set(splits["train_item2_v2"]) & set(splits["blind_item2"]))
    assert not (set(splits["val_item2_v2"]) & set(splits["blind_item2"]))

    # Export isolated crops
    counts: dict[str, int] = {}
    for fr in frames:
        p = paths.resolve_repo_path(fr["path"])
        img = cv2.imread(str(p))
        H, W = img.shape[:2]
        sp, fid = fr["split"], fr["id"]

        def save_crop(rel_dir: str, tag: str, bb: list[int]) -> None:
            x, y, w, h = bb
            x1, y1 = max(0, x - 3), max(0, y - 3)
            x2, y2 = min(W, x + w + 3), min(H, y + h + 3)
            od = OUT_CROPS / rel_dir
            od.mkdir(parents=True, exist_ok=True)
            cv2.imwrite(str(od / f"{sp}__{fid}__{tag}.png"), img[y1:y2, x1:x2])
            counts[rel_dir] = counts.get(rel_dir, 0) + 1

        for idx, t in enumerate(fr["targets"]):
            cls, bb, st = t["cls"], t["bbox"], t.get("states", {})
            if cls == "toggle_checkbox":
                save_crop("toggle_checkbox/_coarse", f"{idx:02d}", bb)
                save_crop(f"toggle_checkbox/{'on' if st.get('checked') else 'off'}", f"{idx:02d}", bb)
            elif cls == "dropdown_select":
                save_crop("dropdown_select/_coarse", f"{idx:02d}", bb)
            elif cls == "tab_item":
                save_crop("tab_item/_coarse", f"{idx:02d}", bb)
                save_crop(f"tab_item/{'selected' if st.get('selected') else 'unselected'}", f"{idx:02d}", bb)
            elif cls == "menu_item":
                save_crop("menu_popover/menu_item", f"{idx:02d}", bb)
            for sname, sval in st.items():
                pos_nm = {"focused": "focused", "disabled": "disabled", "selected": "selected", "checked": "checked"}[sname]
                neg_nm = {"focused": "unfocused", "disabled": "enabled", "selected": "unselected", "checked": "unchecked"}[sname]
                save_crop(f"widget_state/{pos_nm if sval else neg_nm}", f"t{idx:02d}", bb)

        for idx, so in enumerate(fr.get("stateOnly", [])):
            for sname, sval in so["states"].items():
                pos_nm = {"focused": "focused", "disabled": "disabled", "selected": "selected", "checked": "checked"}[sname]
                neg_nm = {"focused": "unfocused", "disabled": "enabled", "selected": "unselected", "checked": "unchecked"}[sname]
                save_crop(f"widget_state/{pos_nm if sval else neg_nm}", f"s{idx:02d}", so["bbox"])

    manifest = {
        "schemaVersion": "nn-item2-v2-manifest.v1",
        "splits": splits,
        "frameCount": len(frames),
        "cropCounts": counts,
        "frames": frames,
    }
    OUT_MANIFEST.write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    # Render 2x2 GT sanity check grid for 4 key new frames
    cols = {"dropdown_select": (0, 170, 255), "toggle_checkbox": (0, 190, 0), "tab_item": (220, 0, 200), "menu_item": (255, 130, 0)}
    tiles = []
    for pid in ("textedit_settings_newdoc", "textedit_settings_opensave", "ss_desktop_dock", "finder_go_menu"):
        fr = next(f for f in frames if f["id"] == pid)
        vis = cv2.imread(str(paths.resolve_repo_path(fr["path"])))
        for t in fr["targets"]:
            x, y, w, h = t["bbox"]
            cv2.rectangle(vis, (x, y), (x + w, y + h), cols[t["cls"]], 2)
        for so in fr.get("stateOnly", []):
            x, y, w, h = so["bbox"]
            cv2.rectangle(vis, (x, y), (x + w, y + h), (0, 255, 255), 2)
        cv2.putText(vis, f"{pid} [{fr['split']}]", (12, 24), cv2.FONT_HERSHEY_SIMPLEX, 0.62, (0, 0, 0), 4, cv2.LINE_AA)
        cv2.putText(vis, f"{pid} [{fr['split']}]", (12, 24), cv2.FONT_HERSHEY_SIMPLEX, 0.62, (255, 255, 255), 2, cv2.LINE_AA)
        tiles.append(cv2.resize(vis, (640, 400)))
    GT_VIZ.parent.mkdir(parents=True, exist_ok=True)
    cv2.imwrite(str(GT_VIZ), np.vstack([np.hstack(tiles[0:2]), np.hstack(tiles[2:4])]))
    return manifest


if __name__ == "__main__":
    m = build_v2_manifest()
    print(f"item2_v2_manifest built: {m['frameCount']} frames, splits={{k: len(v) for k, v in m['splits'].items()}}")
    print("splits:", {k: len(v) for k, v in m["splits"].items()})
    print("cropCounts:", json.dumps(m["cropCounts"], ensure_ascii=False, indent=2))
