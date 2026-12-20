#!/usr/bin/env python3
"""Build verified Item 2 GT manifest (13 frames, strict train/val/blind split) & export crops into hierarchical_samples/.

Does NOT touch or overwrite existing `hierarchical_samples/manifest.json`.
"""

from __future__ import annotations

import json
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


from gui_pipeline import flush_caches, run_ocr

FDIR = paths.TRACK4_ITEM2_FRAMES_DIR
POLICY = json.loads(paths.resolve_manifest("item2_v1_splits.json").read_text(encoding="utf-8"))
MANIFEST_OUT = paths.MANIFESTS_DIR / "item2_manifest.json"
HSAMPLES = paths.ITEM2_CROPS_DIR
HSAMPLES_MANIFEST = HSAMPLES / "item2_manifest.json"
GT_CHECK_VIZ = paths.resolve_result("track4_item2/item2-gt-check.png")


def _menu_rows_from_frame(
    name: str,
    popover_box: list[int],
    row_specs: list[tuple[int, int, str, dict[str, bool]]],
) -> list[dict[str, Any]]:
    px, py, pw, ph = popover_box
    out = []
    for y1, y2, label, st in row_specs:
        out.append({
            "cls": "menu_item",
            "bbox": [px + 6, y1, pw - 12, y2 - y1],
            "label": label,
            "states": st,
        })
    return out


def build_manifest() -> dict[str, Any]:
    split_map: dict[str, str] = {}
    for sp, ids in POLICY["splits"].items():
        for i in ids:
            split_map[i] = sp

    # Verified pixel-accurate GT boxes from visual inspection + OCR/cv2 measurements
    frames: list[dict[str, Any]] = [
        {
            "id": "ss_appearance",
            "path": str(FDIR / "ss_appearance.png"),
            "split": split_map["ss_appearance"],
            "winFrame": [284, 65, 717, 626],
            "targets": [
                # Visual segmented appearance tabs (自动 / 浅色 / 深色)
                {"cls": "tab_item", "bbox": [736, 130, 68, 44], "label": "自动", "states": {"selected": False, "disabled": False}},
                {"cls": "tab_item", "bbox": [815, 128, 74, 51], "label": "浅色", "states": {"selected": True, "disabled": False}},
                {"cls": "tab_item", "bbox": [900, 130, 68, 44], "label": "深色", "states": {"selected": False, "disabled": False}},
                # Liquid Glass tabs (透明 / 色调)
                {"cls": "tab_item", "bbox": [815, 215, 74, 51], "label": "透明", "states": {"selected": True, "disabled": False}},
                {"cls": "tab_item", "bbox": [900, 217, 68, 46], "label": "色调", "states": {"selected": False, "disabled": False}},
                # Dropdown selects
                {"cls": "dropdown_select", "bbox": [892, 412, 82, 24], "label": "文本高亮标记颜色_自动", "states": {"disabled": False}},
                {"cls": "dropdown_select", "bbox": [892, 553, 82, 24], "label": "文件夹颜色_自动", "states": {"disabled": False}},
                {"cls": "dropdown_select", "bbox": [914, 650, 60, 24], "label": "边栏图标大小_中", "states": {"disabled": False}},
            ],
            "stateOnly": [
                {"bbox": [298, 526, 178, 30], "label": "sidebar_外观_selected", "states": {"selected": True, "disabled": False}},
                {"bbox": [298, 494, 178, 30], "label": "sidebar_墙纸_unselected", "states": {"selected": False, "disabled": False}},
                {"bbox": [298, 558, 178, 30], "label": "sidebar_显示器_unselected", "states": {"selected": False, "disabled": False}},
            ],
        },
        {
            "id": "ss_sound",
            "path": str(FDIR / "ss_sound.png"),
            "split": split_map["ss_sound"],
            "winFrame": [284, 65, 717, 626],
            "targets": [
                # Dropdown selects
                {"cls": "dropdown_select", "bbox": [870, 155, 72, 24], "label": "Boop", "states": {"disabled": False}},
                {"cls": "dropdown_select", "bbox": [822, 196, 152, 24], "label": "所选声音输出设备", "states": {"disabled": False}},
                # Toggle switches (ON / ON / OFF)
                {"cls": "toggle_checkbox", "bbox": [934, 276, 38, 19], "label": "启动时播放声音_ON", "states": {"checked": True, "disabled": False}},
                {"cls": "toggle_checkbox", "bbox": [934, 314, 38, 19], "label": "播放用户界面声音效果_ON", "states": {"checked": True, "disabled": False}},
                {"cls": "toggle_checkbox", "bbox": [934, 351, 38, 19], "label": "音量更改时播放反馈_OFF", "states": {"checked": False, "disabled": False}},
                # Segmented tab_item (输出 selected / 输入 unselected)
                {"cls": "tab_item", "bbox": [531, 445, 220, 24], "label": "输出", "states": {"selected": True, "disabled": False}},
                {"cls": "tab_item", "bbox": [751, 445, 220, 24], "label": "输入", "states": {"selected": False, "disabled": False}},
                # Disabled checkbox (静音)
                {"cls": "toggle_checkbox", "bbox": [922, 560, 18, 18], "label": "静音_disabled_unchecked", "states": {"checked": False, "disabled": True}},
            ],
            "stateOnly": [
                {"bbox": [298, 654, 178, 30], "label": "sidebar_声音_selected", "states": {"selected": True, "disabled": False}},
                {"bbox": [298, 386, 178, 30], "label": "sidebar_辅助功能_unselected", "states": {"selected": False, "disabled": False}},
                {"bbox": [940, 560, 34, 18], "label": "label_静音_disabled", "states": {"disabled": True}},
            ],
        },
        {
            "id": "safari_multitab",
            "path": str(FDIR / "safari_multitab.png"),
            "split": split_map["safari_multitab"],
            "winFrame": [19, 29, 1238, 699],
            "targets": [
                {"cls": "tab_item", "bbox": [28, 82, 408, 30], "label": "tab1_unselected", "states": {"selected": False, "disabled": False}},
                {"cls": "tab_item", "bbox": [436, 82, 408, 30], "label": "tab2_unselected", "states": {"selected": False, "disabled": False}},
                {"cls": "tab_item", "bbox": [844, 82, 408, 30], "label": "tab3_selected", "states": {"selected": True, "disabled": False}},
            ],
            "stateOnly": [
                {"bbox": [388, 36, 504, 38], "label": "safari_address_bar_focused", "states": {"focused": True, "disabled": False}},
                {"bbox": [192, 40, 34, 32], "label": "nav_back_disabled", "states": {"disabled": True}},
                {"bbox": [228, 40, 34, 32], "label": "nav_fwd_disabled", "states": {"disabled": True}},
            ],
        },
        {
            "id": "safari_menu",
            "path": str(FDIR / "safari_menu.png"),
            "split": split_map["safari_menu"],
            "winFrame": [19, 29, 1238, 699],
            "popoverBox": [220, 29, 278, 578],
            "targets": _menu_rows_from_frame("safari_menu", [220, 29, 278, 578], [
                (38, 60, "始终在全屏幕中显示工具栏", {"checked": True, "disabled": True}),
                (62, 84, "自定义工具栏...", {"checked": False, "disabled": False}),
                (94, 116, "始终显示标签页栏", {"checked": False, "disabled": True}),
                (120, 142, "显示个人收藏栏", {"checked": False, "disabled": False}),
                (144, 166, "显示状态栏", {"checked": False, "disabled": False}),
                (178, 200, "显示边栏", {"checked": False, "disabled": False}),
                (202, 224, "显示书签边栏", {"checked": False, "disabled": False}),
                (226, 248, "显示阅读列表边栏", {"checked": False, "disabled": False}),
                (284, 306, "显示阅读器", {"checked": False, "disabled": True}),
                (308, 330, "显示标签页概览", {"checked": False, "disabled": False}),
                (332, 354, "显示下载", {"checked": False, "disabled": True}),
                (366, 388, "停止", {"checked": False, "disabled": True}),
                (390, 412, "重新载入页面", {"checked": False, "disabled": True}),
                (426, 448, "翻译", {"checked": False, "disabled": False}),
                (462, 484, "实际大小", {"checked": False, "disabled": True}),
                (486, 508, "放大", {"checked": False, "disabled": True}),
                (510, 532, "缩小", {"checked": False, "disabled": True}),
                (544, 566, "文本编码", {"checked": False, "disabled": False}),
                (578, 600, "进入全屏幕", {"checked": False, "disabled": False}),
            ]),
            "stateOnly": [],
        },
        {
            "id": "textedit_format",
            "path": str(FDIR / "textedit_format.png"),
            "split": split_map["textedit_format"],
            "winFrame": [146, 86, 604, 502],
            "targets": [
                {"cls": "dropdown_select", "bbox": [292, 124, 78, 24], "label": "Helvetica", "states": {"disabled": False}},
                {"cls": "dropdown_select", "bbox": [380, 124, 78, 24], "label": "常规体", "states": {"disabled": False}},
                {"cls": "dropdown_select", "bbox": [464, 124, 46, 24], "label": "12", "states": {"disabled": False}},
                {"cls": "dropdown_select", "bbox": [656, 124, 48, 24], "label": "1.0", "states": {"disabled": False}},
                {"cls": "tab_item", "bbox": [518, 124, 21, 23], "label": "align_left_selected", "states": {"selected": True, "disabled": False}},
                {"cls": "tab_item", "bbox": [539, 124, 21, 23], "label": "align_center_unselected", "states": {"selected": False, "disabled": False}},
                {"cls": "tab_item", "bbox": [560, 124, 21, 23], "label": "align_right_unselected", "states": {"selected": False, "disabled": False}},
                {"cls": "tab_item", "bbox": [581, 124, 21, 23], "label": "align_justify_unselected", "states": {"selected": False, "disabled": False}},
            ],
            "stateOnly": [
                {"bbox": [148, 178, 180, 32], "label": "textedit_caret_focused", "states": {"focused": True, "disabled": False}},
            ],
        },
        {
            "id": "iterm_multitab",
            "path": str(FDIR / "iterm_multitab.png"),
            "split": split_map["iterm_multitab"],
            "winFrame": [348, 174, 586, 464],
            "targets": [
                {"cls": "tab_item", "bbox": [356, 208, 182, 26], "label": "zsh_tab1_unselected", "states": {"selected": False, "disabled": False}},
                {"cls": "tab_item", "bbox": [538, 208, 182, 26], "label": "zsh_tab2_unselected", "states": {"selected": False, "disabled": False}},
                {"cls": "tab_item", "bbox": [720, 208, 180, 26], "label": "zsh_tab3_selected", "states": {"selected": True, "disabled": False}},
            ],
            "stateOnly": [],
        },
        {
            "id": "ss_accessibility",
            "path": str(FDIR / "ss_accessibility.png"),
            "split": split_map["ss_accessibility"],
            "winFrame": [284, 65, 717, 626],
            "targets": [],
            "stateOnly": [
                {"bbox": [298, 386, 178, 30], "label": "sidebar_辅助功能_selected", "states": {"selected": True, "disabled": False}},
                {"bbox": [298, 212, 178, 30], "label": "sidebar_蓝牙_unselected", "states": {"selected": False, "disabled": False}},
                {"bbox": [298, 322, 178, 30], "label": "sidebar_通用_unselected", "states": {"selected": False, "disabled": False}},
            ],
        },
        # --- VAL_ITEM2 (2 frames, threshold calibration ONLY) ---
        {
            "id": "finder_main",
            "path": str(FDIR / "finder_main.png"),
            "split": split_map["finder_main"],
            "winFrame": [179, 95, 918, 435],
            "targets": [
                {"cls": "tab_item", "bbox": [700, 102, 34, 30], "label": "view_icon_unselected", "states": {"selected": False, "disabled": False}},
                {"cls": "tab_item", "bbox": [734, 102, 34, 30], "label": "view_list_selected", "states": {"selected": True, "disabled": False}},
                {"cls": "tab_item", "bbox": [768, 102, 34, 30], "label": "view_column_unselected", "states": {"selected": False, "disabled": False}},
                {"cls": "tab_item", "bbox": [802, 102, 34, 30], "label": "view_gallery_unselected", "states": {"selected": False, "disabled": False}},
                {"cls": "dropdown_select", "bbox": [862, 102, 54, 30], "label": "finder_group_dropdown", "states": {"disabled": False}},
            ],
            "stateOnly": [
                {"bbox": [388, 178, 686, 22], "label": "row_备忘录_selected", "states": {"selected": True, "disabled": False}},
                {"bbox": [388, 200, 686, 22], "label": "row_便笺_unselected", "states": {"selected": False, "disabled": False}},
                {"bbox": [388, 222, 686, 22], "label": "row_播客_unselected", "states": {"selected": False, "disabled": False}},
                {"bbox": [196, 242, 148, 26], "label": "sidebar_应用程序_selected", "states": {"selected": True, "disabled": False}},
                {"bbox": [196, 272, 148, 26], "label": "sidebar_桌面_unselected", "states": {"selected": False, "disabled": False}},
            ],
        },
        {
            "id": "textedit_menu",
            "path": str(FDIR / "textedit_menu.png"),
            "split": split_map["textedit_menu"],
            "winFrame": [146, 86, 604, 502],
            "popoverBox": [156, 29, 224, 536],
            "targets": _menu_rows_from_frame("textedit_menu", [156, 29, 224, 536], [
                (38, 60, "撤销", {"checked": False, "disabled": True}),
                (62, 84, "重做", {"checked": False, "disabled": True}),
                (94, 116, "剪切", {"checked": False, "disabled": True}),
                (118, 140, "拷贝", {"checked": False, "disabled": True}),
                (142, 164, "粘贴", {"checked": False, "disabled": True}),
                (166, 188, "粘贴并匹配样式", {"checked": False, "disabled": True}),
                (190, 212, "删除", {"checked": False, "disabled": True}),
                (214, 236, "联想", {"checked": False, "disabled": False}),
                (238, 260, "全选", {"checked": False, "disabled": False}),
                (274, 296, "插入", {"checked": False, "disabled": False}),
                (298, 320, "附加文件...", {"checked": False, "disabled": False}),
                (322, 344, "添加链接...", {"checked": False, "disabled": False}),
                (356, 378, "查找", {"checked": False, "disabled": False}),
                (380, 402, "拼写和语法", {"checked": False, "disabled": False}),
                (404, 426, "替换", {"checked": False, "disabled": False}),
                (428, 450, "转换", {"checked": False, "disabled": False}),
                (452, 474, "语音", {"checked": False, "disabled": False}),
                (486, 508, "自动填充", {"checked": False, "disabled": False}),
                (510, 532, "开始听写...", {"checked": False, "disabled": False}),
                (534, 556, "表情与符号", {"checked": False, "disabled": False}),
            ]),
            "stateOnly": [],
        },
        # --- BLIND_ITEM2 (4 UNSEEN frames — ZERO LEAKAGE) ---
        {
            "id": "ss_controlcenter",
            "path": str(FDIR / "ss_controlcenter.png"),
            "split": split_map["ss_controlcenter"],
            "winFrame": [284, 65, 717, 626],
            "targets": [
                {"cls": "dropdown_select", "bbox": [822, 126, 152, 24], "label": "仅在全屏幕视图下", "states": {"disabled": False}},
                {"cls": "toggle_checkbox", "bbox": [934, 166, 38, 19], "label": "显示菜单栏背景_OFF", "states": {"checked": False, "disabled": False}},
                {"cls": "dropdown_select", "bbox": [912, 200, 62, 24], "label": "最近文档数_10", "states": {"disabled": False}},
                {"cls": "toggle_checkbox", "bbox": [533, 433, 18, 18], "label": "聚焦_checked", "states": {"checked": True, "disabled": False}},
                {"cls": "toggle_checkbox", "bbox": [533, 476, 18, 18], "label": "Wi-Fi_unchecked", "states": {"checked": False, "disabled": False}},
                {"cls": "toggle_checkbox", "bbox": [533, 519, 18, 18], "label": "蓝牙_unchecked", "states": {"checked": False, "disabled": False}},
                {"cls": "toggle_checkbox", "bbox": [533, 562, 18, 18], "label": "隔空投送_unchecked", "states": {"checked": False, "disabled": False}},
                {"cls": "toggle_checkbox", "bbox": [533, 605, 18, 18], "label": "专注模式_checked", "states": {"checked": True, "disabled": False}},
                {"cls": "toggle_checkbox", "bbox": [533, 648, 18, 18], "label": "屏幕镜像_checked", "states": {"checked": True, "disabled": False}},
                {"cls": "dropdown_select", "bbox": [864, 602, 108, 24], "label": "专注模式_启用时显示", "states": {"disabled": False}},
                {"cls": "dropdown_select", "bbox": [864, 646, 108, 24], "label": "屏幕镜像_启用时显示", "states": {"disabled": False}},
            ],
            "stateOnly": [
                {"bbox": [298, 353, 178, 30], "label": "sidebar_菜单栏_selected", "states": {"selected": True, "disabled": False}},
                {"bbox": [298, 322, 178, 30], "label": "sidebar_通用_unselected", "states": {"selected": False, "disabled": False}},
            ],
        },
        {
            "id": "ss_bluetooth",
            "path": str(FDIR / "ss_bluetooth.png"),
            "split": split_map["ss_bluetooth"],
            "winFrame": [284, 65, 717, 626],
            "targets": [
                {"cls": "toggle_checkbox", "bbox": [926, 126, 46, 22], "label": "蓝牙_OFF", "states": {"checked": False, "disabled": False}},
            ],
            "stateOnly": [
                {"bbox": [298, 212, 178, 30], "label": "sidebar_蓝牙_selected", "states": {"selected": True, "disabled": False}},
                {"bbox": [298, 244, 178, 30], "label": "sidebar_网络_unselected", "states": {"selected": False, "disabled": False}},
            ],
        },
        {
            "id": "finder_menu",
            "path": str(FDIR / "finder_menu.png"),
            "split": split_map["finder_menu"],
            "winFrame": [179, 95, 918, 435],
            "popoverBox": [168, 29, 214, 540],
            "targets": _menu_rows_from_frame("finder_menu", [168, 29, 214, 540], [
                (38, 60, "图标视图", {"checked": False, "disabled": False}),
                (62, 84, "列表视图", {"checked": True, "disabled": False}),
                (86, 108, "分栏视图", {"checked": False, "disabled": False}),
                (110, 132, "画廊视图", {"checked": False, "disabled": False}),
                (144, 166, "使用群组", {"checked": False, "disabled": False}),
                (168, 190, "排序方式", {"checked": False, "disabled": False}),
                (192, 214, "整理", {"checked": False, "disabled": True}),
                (216, 238, "整理方式", {"checked": False, "disabled": True}),
                (252, 274, "显示标签页栏", {"checked": False, "disabled": False}),
                (276, 298, "显示所有标签页", {"checked": False, "disabled": False}),
                (310, 332, "隐藏边栏", {"checked": False, "disabled": False}),
                (334, 356, "显示预览", {"checked": False, "disabled": False}),
                (368, 390, "隐藏工具栏", {"checked": False, "disabled": False}),
                (392, 414, "显示路径栏", {"checked": False, "disabled": False}),
                (416, 438, "显示状态栏", {"checked": False, "disabled": False}),
                (452, 474, "自定义工具栏...", {"checked": False, "disabled": False}),
                (486, 508, "查看显示选项", {"checked": False, "disabled": False}),
                (510, 532, "显示预览选项", {"checked": False, "disabled": True}),
                (542, 564, "进入全屏幕", {"checked": False, "disabled": False}),
            ]),
            "stateOnly": [],
        },
        {
            "id": "iterm_find",
            "path": str(FDIR / "iterm_find.png"),
            "split": split_map["iterm_find"],
            "winFrame": [348, 174, 586, 464],
            "targets": [
                {"cls": "tab_item", "bbox": [356, 208, 182, 26], "label": "zsh_tab1_unselected", "states": {"selected": False, "disabled": False}},
                {"cls": "tab_item", "bbox": [538, 208, 182, 26], "label": "zsh_tab2_unselected", "states": {"selected": False, "disabled": False}},
                {"cls": "tab_item", "bbox": [720, 208, 180, 26], "label": "zsh_tab3_selected", "states": {"selected": True, "disabled": False}},
            ],
            "stateOnly": [
                {"bbox": [632, 262, 186, 24], "label": "iterm_find_search_focused", "states": {"focused": True, "disabled": False}},
            ],
        },
    ]

    # Export crops into ITEM2_CROPS_DIR/{toggle_checkbox,dropdown_select,tab_item,menu_popover,widget_state}/
    exported = []
    counts: dict[str, int] = {}
    for fr in frames:
        img = cv2.imread(fr["path"])
        H, W = img.shape[:2]
        sp = fr["split"]
        fid = fr["id"]

        def save_crop(rel_dir: str, tag: str, bb: list[int]) -> str:
            x, y, w, h = bb
            x1, y1 = max(0, x - 3), max(0, y - 3)
            x2, y2 = min(W, x + w + 3), min(H, y + h + 3)
            out_dir = HSAMPLES / rel_dir
            out_dir.mkdir(parents=True, exist_ok=True)
            out_path = out_dir / f"{sp}__{fid}__{tag}.png"
            cv2.imwrite(str(out_path), img[y1:y2, x1:x2])
            counts[rel_dir] = counts.get(rel_dir, 0) + 1
            return str(out_path)

        if fr.get("popoverBox"):
            save_crop("menu_popover/popover_card", "popover", fr["popoverBox"])

        for idx, t in enumerate(fr["targets"]):
            cls = t["cls"]
            bb = t["bbox"]
            st = t.get("states", {})
            if cls == "toggle_checkbox":
                save_crop("toggle_checkbox/_coarse", f"{idx:02d}", bb)
                sub = "on" if st.get("checked") else "off"
                save_crop(f"toggle_checkbox/{sub}", f"{idx:02d}", bb)
            elif cls == "dropdown_select":
                save_crop("dropdown_select/_coarse", f"{idx:02d}", bb)
            elif cls == "tab_item":
                save_crop("tab_item/_coarse", f"{idx:02d}", bb)
                sub = "selected" if st.get("selected") else "unselected"
                save_crop(f"tab_item/{sub}", f"{idx:02d}", bb)
            elif cls == "menu_item":
                save_crop("menu_popover/menu_item", f"{idx:02d}", bb)

            for sname, sval in st.items():
                if sname == "focused":
                    save_crop(f"widget_state/{'focused' if sval else 'unfocused'}", f"t{idx:02d}", bb)
                elif sname == "disabled":
                    save_crop(f"widget_state/{'disabled' if sval else 'enabled'}", f"t{idx:02d}", bb)
                elif sname == "selected":
                    save_crop(f"widget_state/{'selected' if sval else 'unselected'}", f"t{idx:02d}", bb)
                elif sname == "checked":
                    save_crop(f"widget_state/{'checked' if sval else 'unchecked'}", f"t{idx:02d}", bb)

        for idx, so in enumerate(fr.get("stateOnly", [])):
            bb = so["bbox"]
            for sname, sval in so["states"].items():
                if sname == "focused":
                    save_crop(f"widget_state/{'focused' if sval else 'unfocused'}", f"s{idx:02d}", bb)
                elif sname == "disabled":
                    save_crop(f"widget_state/{'disabled' if sval else 'enabled'}", f"s{idx:02d}", bb)
                elif sname == "selected":
                    save_crop(f"widget_state/{'selected' if sval else 'unselected'}", f"s{idx:02d}", bb)
                elif sname == "checked":
                    save_crop(f"widget_state/{'checked' if sval else 'unchecked'}", f"s{idx:02d}", bb)

        exported.append({"id": fid, "split": sp, "targetCount": len(fr["targets"]), "stateOnlyCount": len(fr.get("stateOnly", []))})

    manifest = {
        "schemaVersion": "nn-item2-manifest.v1",
        "splits": POLICY["splits"],
        "frameCount": len(frames),
        "cropCounts": counts,
        "frames": frames,
    }
    MANIFEST_OUT.write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    HSAMPLES_MANIFEST.write_text(json.dumps({"schemaVersion": "nn-item2-hsamples.v1", "cropCounts": counts, "frames": exported}, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    # Render quick visual GT sanity check grid for 4 key frames (1 per family/split)
    cols = {
        "dropdown_select": (0, 170, 255),
        "toggle_checkbox": (0, 190, 0),
        "tab_item": (255, 0, 200),
        "menu_item": (255, 130, 0),
    }
    pick_ids = ["ss_sound", "ss_controlcenter", "safari_menu", "textedit_format"]
    tiles = []
    for pid in pick_ids:
        fr = next(f for f in frames if f["id"] == pid)
        vis = cv2.imread(fr["path"])
        for t in fr["targets"]:
            x, y, w, h = t["bbox"]
            cv2.rectangle(vis, (x, y), (x + w, y + h), cols[t["cls"]], 2)
        for so in fr.get("stateOnly", []):
            x, y, w, h = so["bbox"]
            cv2.rectangle(vis, (x, y), (x + w, y + h), (0, 255, 255), 2)
        cv2.putText(vis, f"{pid} [{fr['split']}]", (12, 24), cv2.FONT_HERSHEY_SIMPLEX, 0.65, (0, 0, 0), 4, cv2.LINE_AA)
        cv2.putText(vis, f"{pid} [{fr['split']}]", (12, 24), cv2.FONT_HERSHEY_SIMPLEX, 0.65, (255, 255, 255), 2, cv2.LINE_AA)
        tiles.append(cv2.resize(vis, (640, 400)))
    cv2.imwrite(str(GT_CHECK_VIZ), np.vstack([np.hstack(tiles[0:2]), np.hstack(tiles[2:4])]))
    return manifest


if __name__ == "__main__":
    m = build_manifest()
    print("Item 2 manifest built:", m["frameCount"], "frames")
    print("Crop counts:", json.dumps(m["cropCounts"], ensure_ascii=False, indent=2))
