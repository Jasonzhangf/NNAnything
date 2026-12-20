#!/usr/bin/env python3
"""Independent, table-driven Pure-GUI foundational capabilities for macOS WeChat.

All prototype artifacts stay strictly under scratch/.
Supports:
  - stdin JSON single-op CLI: echo '{"op":"app.state","app":"微信"}' | python3 nn_gui_ops.py
  - flag CLI: python3 nn_gui_ops.py --op input.inspect --args '{}'
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import subprocess
import sys
import tempfile
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import cv2
import numpy as np

_CU_LIB = str(Path(__file__).resolve().parent)
if _CU_LIB not in sys.path:
    sys.path.insert(0, _CU_LIB)
import paths
paths.ensure_sys_path()


from gui_pipeline import flush_caches, run_ocr
from rpa_hand import RpaError, app_open, run_tm
from wechat_bot_loop import (
    GuestClipboardBridge,
    exact_copy_bubble,
    redact_session_rows,
    scan_session_list,
)
from wechat_chat_reader import (
    group_lines_text,
    localize_controls_via_rust,
    ocr_in_box,
    parse_single_frame,
)

TABLE_PATH = paths.resolve_table("nn_gui_ops_table.json")
RUNTIME_TMP_DIR = paths.RESULTS_ROOT / "_runtime_tmp"

TABLE: dict[str, Any] = json.loads(TABLE_PATH.read_text(encoding="utf-8"))
WIN_FRAME: list[int] = list(TABLE["targetAppDefaults"]["wechat"]["winFrame"])
WRITABLE_ALLOWLIST: tuple[str, ...] = tuple(TABLE["safetyPolicy"]["writableAllowlist"])
BLOCKED_CODE: str = TABLE["safetyPolicy"]["blockedCode"]
ALLOWED_CODE: str = TABLE["safetyPolicy"]["allowedCode"]


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _receipt(ok: bool, op: str, code: str, data: dict[str, Any]) -> dict[str, Any]:
    return {"ok": ok, "op": op, "code": code, "ts": _now_iso(), "data": data}


def _capture_temp(tag: str = "nnops") -> tuple[str, bool]:
    RUNTIME_TMP_DIR.mkdir(parents=True, exist_ok=True)
    fd, path = tempfile.mkstemp(prefix=f"{tag}-", suffix=".png", dir=str(RUNTIME_TMP_DIR))
    os.close(fd)
    run_tm("screenshot", "--output", path)
    return path, True


def _resolve_frame(image_path: str | None, tag: str = "nnops") -> tuple[str, bool]:
    if image_path:
        return str(image_path), False
    return _capture_temp(tag)


def _cleanup(path: str, owned: bool) -> None:
    if owned and path:
        Path(path).unlink(missing_ok=True)


def _is_allowlisted_title(title: str) -> bool:
    return any(k in (title or "") for k in WRITABLE_ALLOWLIST)


def _check_writable(parsed_frame: dict[str, Any]) -> dict[str, Any]:
    title = str(parsed_frame.get("chatTitle", ""))
    if parsed_frame.get("writable") is True and _is_allowlisted_title(title):
        return {"allowed": True, "code": ALLOWED_CODE}
    return {"allowed": False, "code": BLOCKED_CODE}


def _parse_front_app(ocr_items: list[dict[str, Any]]) -> tuple[str, list[str]]:
    menu_box = TABLE["targetAppDefaults"]["wechat"]["menuBarRegion"]
    items = ocr_in_box(ocr_items, menu_box, pad=2)
    items.sort(key=lambda it: float(it["cx"]))
    texts = [str(it.get("text", "")).strip() for it in items if str(it.get("text", "")).strip()]
    if not texts:
        return "", []
    # Left-most menu bar word right after Apple icon is the frontmost app name
    front = texts[0].lstrip(" ").strip()
    return front, texts


def _lookup_login_transition(state: str, click_login: bool) -> dict[str, Any]:
    for row in TABLE["loginTransitions"]:
        if row["state"] == state and bool(row["clickLogin"]) == bool(click_login):
            return dict(row)
    return {"state": state, "clickLogin": click_login, "action": "stop", "terminal": True, "ok": False, "code": "UNKNOWN_UI_STATE"}


def _detect_chat_mode(parsed_frame: dict[str, Any]) -> str:
    if parsed_frame.get("writable") is True and _is_allowlisted_title(str(parsed_frame.get("chatTitle", ""))):
        return "file_helper"
    title = str(parsed_frame.get("chatTitle", ""))
    if re.search(TABLE["chatModeRules"]["groupTitleCountRegex"], title):
        return "group"
    entries = parsed_frame.get("entries", [])
    if any(e.get("kind") == "message" and e.get("hasSpeakerName") for e in entries):
        return "group"
    other_speakers = {
        e.get("speakerId")
        for e in entries
        if e.get("kind") == "message" and e.get("sender") == "other" and e.get("speakerId")
    }
    if len(other_speakers) >= 2:
        return "group"
    return "dm"


def _classify_wechat_login_or_dialog(
    ocr_items: list[dict[str, Any]],
) -> tuple[str | None, dict[str, Any] | None]:
    login_box = TABLE["targetAppDefaults"]["wechat"]["loginCardRegion"]
    card_items = ocr_in_box(ocr_items, login_box, pad=6)
    card_texts = [str(it.get("text", "")).strip() for it in card_items if str(it.get("text", "")).strip()]
    joined = " ".join(card_texts)

    # 1. Waiting for phone confirmation
    w_rule = TABLE["wechatUiStates"]["WAITING_PHONE_CONFIRM"]
    if any(k in joined for k in w_rule["anyText"]):
        return "WAITING_PHONE_CONFIRM", None

    # 2. One-click login card (requires an explicit login button text!)
    c_rule = TABLE["wechatUiStates"]["CLICK_LOGIN_REQUIRED"]
    btn_item = None
    for it in card_items:
        txt = str(it.get("text", "")).strip()
        if txt in c_rule["buttonTexts"]:
            btn_item = {
                "text": txt,
                "bbox": [int(it["x"]), int(it["y"]), int(it["width"]), int(it["height"])],
                "clickTarget": [int(round(float(it["cx"]))), int(round(float(it["cy"])))],
            }
            break
    if btn_item is not None and (
        btn_item["text"] == "进入微信"
        or any(cue in joined for cue in c_rule["anyCue"])
    ):
        return "CLICK_LOGIN_REQUIRED", btn_item

    # 3. QR code login required
    q_rule = TABLE["wechatUiStates"]["QR_LOGIN_REQUIRED"]
    if any(k in joined for k in q_rule["anyText"]):
        return "QR_LOGIN_REQUIRED", None

    return None, None


def _detect_search_focus_and_dropdown(
    img_rgb: np.ndarray,
    ocr_items: list[dict[str, Any]],
    controls: dict[str, Any],
) -> dict[str, Any]:
    H, W = img_rgb.shape[:2]
    sb = controls["search_box"]["bbox"]
    sx, sy, sw, sh = sb
    # Focus ring check: expanded 4px ring around search_box for WeChat green border
    rx1, ry1 = max(0, sx - 4), max(0, sy - 4)
    rx2, ry2 = min(W, sx + sw + 4), min(H, sy + sh + 4)
    ring_crop = img_rgb[ry1:ry2, rx1:rx2]
    ring_hsv = cv2.cvtColor(ring_crop, cv2.COLOR_RGB2HSV)
    gmin = tuple(TABLE["focusCueRules"]["searchGreenHsvMin"])
    gmax = tuple(TABLE["focusCueRules"]["searchGreenHsvMax"])
    gmask = cv2.inRange(ring_hsv, gmin, gmax)
    # Exclude interior (leave only 5px perimeter band)
    inner_y1, inner_y2 = min(gmask.shape[0], 5), max(0, gmask.shape[0] - 5)
    inner_x1, inner_x2 = min(gmask.shape[1], 5), max(0, gmask.shape[1] - 5)
    if inner_y2 > inner_y1 and inner_x2 > inner_x1:
        gmask[inner_y1:inner_y2, inner_x1:inner_x2] = 0
    perimeter_px = max(1, ring_crop.shape[0] * ring_crop.shape[1] - max(0, inner_y2 - inner_y1) * max(0, inner_x2 - inner_x1))
    green_border_ratio = float(np.count_nonzero(gmask)) / perimeter_px
    search_focused = green_border_ratio >= float(TABLE["focusCueRules"]["searchBorderGreenRatioMin"])

    # Search box text (excluding magnifying glass on left ~22px and clear × on right ~20px)
    sb_items = ocr_in_box(ocr_items, [sx + 16, sy - 2, max(20, sw - 28), sh + 4], pad=2)
    sb_text = " ".join(group_lines_text(sb_items)).strip()
    if sb_text in ("搜索", "Q 搜索"):
        sb_text = ""

    # Dropdown floating card lies immediately below search_box
    dx1 = max(0, sx - 6)
    dy1 = min(H - 10, sy + sh + 4)
    dw = min(334, W - dx1 - 4)
    dh = min(460, H - dy1 - 44)
    dd_box = [dx1, dy1, dw, dh]
    dd_crop = img_rgb[dy1 : dy1 + dh, dx1 : dx1 + dw]
    white_ratio = float(np.mean(np.min(dd_crop, axis=2) >= 248)) if dd_crop.size else 0.0

    # Check if any declared search section header or "无结果" appears inside dropdown
    dd_ocr = ocr_in_box(ocr_items, dd_box, pad=2)
    section_names = set(TABLE["searchSections"].keys()) | set(TABLE["searchHeaderAliases"].keys())
    has_section_header = any(
        str(it.get("text", "")).strip() in section_names
        or any(str(it.get("text", "")).strip().startswith(h) for h in ("搜索网络结果",))
        for it in dd_ocr
    )
    has_empty_cue = any(
        k in str(it.get("text", ""))
        for it in dd_ocr
        for k in ("无结果", "未找到", "没有找到")
    )
    # Also detect active query dropdown even for negative results (bright white card below green focused box)
    dropdown_open = bool(has_section_header or has_empty_cue or (search_focused and white_ratio >= 0.72 and bool(sb_text)))

    return {
        "searchBox": sb,
        "searchText": sb_text,
        "searchFocused": search_focused,
        "greenBorderRatio": round(green_border_ratio, 4),
        "dropdownBox": dd_box,
        "dropdownWhiteRatio": round(white_ratio, 4),
        "dropdownOpen": dropdown_open,
        "hasSectionHeader": has_section_header,
        "hasEmptyCue": has_empty_cue,
        "clearButtonTarget": [sx + sw - 12, sy + sh // 2],
    }


def _find_dropdown_vertical_end(img_rgb: np.ndarray, dd_box: list[int]) -> int:
    """Refine floating dropdown bottom edge by looking for white or hovered light-gray card rows."""
    dx1, dy1, dw, dh = dd_box
    crop = img_rgb[dy1 : dy1 + dh, dx1 + 12 : dx1 + max(40, dw - 12)]
    if crop.size == 0:
        return dy1 + dh
    # Include both pure white (255) and WeChat hovered/selected row light gray (~236..244)
    row_panel = np.mean(np.min(crop, axis=2) >= 230, axis=1)
    # Require >= 8 consecutive non-panel rows to stop (avoids cutting at thin dividers or green icons)
    low_run = 0
    end_rel = len(row_panel)
    for y_rel in range(28, len(row_panel)):
        if row_panel[y_rel] < 0.45:
            low_run += 1
            if low_run >= 8:
                end_rel = max(40, y_rel - 7)
                break
        else:
            low_run = 0
    return dy1 + end_rel


def _parse_search_candidates_from_frame(
    image_path: str,
    win_frame: list[int],
    redact_private: bool = True,
) -> dict[str, Any]:
    controls, img_rgb = localize_controls_via_rust(image_path, win_frame)
    ocr_items = run_ocr(image_path)
    flush_caches()

    dd_info = _detect_search_focus_and_dropdown(img_rgb, ocr_items, controls)
    if not dd_info["dropdownOpen"]:
        return {
            **dd_info,
            "candidateCount": 0,
            "localCandidateCount": 0,
            "webCandidateCount": 0,
            "candidates": [],
            "localCandidates": [],
            "webCandidates": [],
        }

    dx1, dy1, dw, _ = dd_info["dropdownBox"]
    dy2 = _find_dropdown_vertical_end(img_rgb, dd_info["dropdownBox"])
    refined_box = [dx1, dy1, dw, max(40, dy2 - dy1)]
    dd_info["dropdownBoxRefined"] = refined_box

    raw_items = ocr_in_box(ocr_items, refined_box, pad=2)
    # Group OCR fragments into visual rows (y tolerance 10px)
    rows_grouped: list[list[dict[str, Any]]] = []
    for it in sorted(raw_items, key=lambda x: (float(x["cy"]), float(x["cx"]))):
        if not rows_grouped or abs(float(it["cy"]) - float(rows_grouped[-1][0]["cy"])) > 10.0:
            rows_grouped.append([it])
        else:
            rows_grouped[-1].append(it)

    sections_table = TABLE["searchSections"]
    header_aliases = TABLE["searchHeaderAliases"]
    subtitle_prefixes = tuple(TABLE["subtitlePrefixes"])
    action_res = [re.compile(p) for p in TABLE["actionLinkPatterns"]]

    current_section = "未分组"
    sb_compact = re.sub(r"\s+", "", str(dd_info.get("searchText", "")))
    for sec_name in sections_table:
        if sec_name in sb_compact and len(sb_compact) <= len(sec_name) + 3:
            current_section = sec_name
            break
    candidates: list[dict[str, Any]] = []

    for r_items in rows_grouped:
        r_items.sort(key=lambda x: float(x["cx"]))
        text = " ".join(str(x["text"]).strip() for x in r_items if str(x["text"]).strip()).strip()
        if not text:
            continue
        # Strip leading OCR noise icons like "Q ", "火 ", "水 " only when matching section or suggestion
        clean = re.sub(r"^[QqQ]\s+", "", text).strip()
        clean_compact = clean.replace(" ", "")

        x1 = min(int(x["x"]) for x in r_items)
        y1 = min(int(x["y"]) for x in r_items)
        x2 = max(int(x["x"]) + int(x["width"]) for x in r_items)
        y2 = max(int(x["y"]) + int(x["height"]) for x in r_items)
        bbox = [x1, y1, x2 - x1, y2 - y1]

        # Section header detection
        matched_sec = None
        if clean_compact in sections_table:
            matched_sec = clean_compact
        elif clean_compact in header_aliases:
            matched_sec = header_aliases[clean_compact]
        else:
            # Handle OCR icon prefix stuck before "搜索网络结果"
            for sec_name in sections_table:
                if sec_name in clean_compact and len(clean_compact) <= len(sec_name) + 2:
                    matched_sec = sec_name
                    break
        if matched_sec is not None:
            current_section = matched_sec
            continue

        # Action links ("查看全部(3)", "更多联系人")
        if any(rx.match(clean_compact) for rx in action_res):
            candidates.append({
                "index": len(candidates),
                "section": current_section,
                "isWebSearch": False,
                "isLocalChat": False,
                "isGroupSection": False,
                "isActionLink": True,
                "isFileHelper": False,
                "title": clean,
                "subtitle": "",
                "bbox": bbox,
                "clickTarget": [int((x1 + x2) / 2), int((y1 + y2) / 2)],
            })
            continue

        # Subtitle line ("来自: 文件助手", "包含: ...") attaches to previous non-action candidate
        if clean.startswith(subtitle_prefixes) or clean_compact.startswith(subtitle_prefixes):
            if candidates and not candidates[-1]["isActionLink"]:
                prev = candidates[-1]
                prev["subtitle"] = (prev["subtitle"] + " " + clean).strip() if prev["subtitle"] else clean
                continue

        # Strip single stray leading OCR glyph for magnifying glass (e.g. "a 文件助手") when in web/local search
        display_title = clean
        sec_meta = sections_table.get(
            current_section,
            {"isWebSearch": False, "isLocalChat": False, "defaultSelectable": True, "isGroupSection": False},
        )
        # Skip empty-state notice
        if any(k in clean_compact for k in ("无结果", "未找到", "没有找到")):
            continue

        # Clean stray icon token before Chinese query result (e.g. "Q 文件助手" / "口 文件传输助手")
        display_title = re.sub(r"^(?:[Qq口□○●•，,]\s+|[，,])", "", clean).strip()
        is_fh = display_title in WRITABLE_ALLOWLIST

        candidates.append({
            "index": len(candidates),
            "section": current_section,
            "isWebSearch": bool(sec_meta["isWebSearch"]),
            "isLocalChat": bool(sec_meta["isLocalChat"]),
            "isGroupSection": bool(sec_meta["isGroupSection"]),
            "isActionLink": False,
            "isFileHelper": is_fh,
            "title": display_title,
            "subtitle": "",
            "bbox": bbox,
            "clickTarget": [int(min(dx1 + dw - 24, max(x1 + 20, (x1 + x2) / 2))), int((y1 + y2) / 2)],
        })

    if redact_private:
        out_cands = []
        for c in candidates:
            cc = dict(c)
            if not cc["isFileHelper"] and not cc["isWebSearch"] and not cc["isActionLink"]:
                cc["titleLen"] = len(cc["title"])
                cc["title"] = "[redacted]"
                if cc["subtitle"]:
                    cc["subtitleLen"] = len(cc["subtitle"])
                    cc["subtitle"] = "[redacted]"
            out_cands.append(cc)
    else:
        out_cands = candidates

    local_cands = [c for c in out_cands if not c["isWebSearch"] and not c["isActionLink"]]
    web_cands = [c for c in out_cands if c["isWebSearch"] and not c["isActionLink"]]
    return {
        **dd_info,
        "candidateCount": len(out_cands),
        "localCandidateCount": len(local_cands),
        "webCandidateCount": len(web_cands),
        "candidates": out_cands,
        "localCandidates": local_cands,
        "webCandidates": web_cands,
    }


def _type_via_guest_clipboard(text: str, click_xy: list[int], app_name: str = "微信") -> None:
    """Lossless fallback for Chinese or IME-sensitive input using guest pbcopy + cmd+v."""
    app_open("终端", verify_title="终端", timeout=10.0)
    time.sleep(0.25)
    run_tm("click", "200", "200")
    time.sleep(0.2)
    safe_text = text.replace("'", "'\"'\"'")
    run_tm("type", f"printf '%s' '{safe_text}' | pbcopy")
    run_tm("key", "return")
    time.sleep(0.45)
    app_open(app_name, verify_title=app_name, timeout=10.0)
    time.sleep(0.35)
    run_tm("click", str(int(click_xy[0])), str(int(click_xy[1])))
    time.sleep(0.2)
    run_tm("key", "cmd+a")
    run_tm("key", "backspace")
    time.sleep(0.15)
    run_tm("key", "cmd+v")
    time.sleep(0.45)


def _message_fingerprint(entry: dict[str, Any]) -> str:
    content = str(entry.get("filename") or entry.get("text") or "")
    norm = re.sub(r"\s+", "", content)[:48]
    bh_bucket = int(entry.get("bbox", [0, 0, 0, 0])[3]) // 20
    raw = f"{entry.get('sender','')}|{entry.get('speakerId','')}|{entry.get('msgType','')}|{norm}|{bh_bucket}"
    return hashlib.sha1(raw.encode("utf-8")).hexdigest()[:16]


def _format_message_item(entry: dict[str, Any], redact_private: bool, is_group: bool) -> dict[str, Any]:
    fp = _message_fingerprint(entry)
    out: dict[str, Any] = {
        "fingerprint": fp,
        "sender": entry.get("sender"),
        "speakerId": entry.get("speakerId"),
        "speakerMatchCosine": entry.get("speakerMatchCosine"),
        "msgType": entry.get("msgType"),
        "bbox": entry.get("bbox"),
        "avatarBbox": entry.get("avatarBbox"),
        "paired": bool(entry.get("avatarBbox")),
        "hasAtMention": bool(entry.get("hasAtMention", False)),
        "isMentionToMe": bool(entry.get("isMentionToMe", False)),
        "detectSource": entry.get("detectSource"),
    }
    if is_group:
        sn = str(entry.get("speakerName", ""))
        out["hasSpeakerName"] = bool(entry.get("hasSpeakerName", False))
        if redact_private:
            out["speakerNameHash"] = hashlib.sha1(sn.encode("utf-8")).hexdigest()[:8] if sn else ""
        else:
            out["speakerName"] = sn
    txt = str(entry.get("text") or entry.get("filename") or "")
    if redact_private:
        out["textLen"] = len(txt)
        out["text"] = "[redacted]" if txt else ""
    else:
        out["text"] = txt
    return out


def _slice_since_cursor(
    items: list[dict[str, Any]], cursor: str | None, limit: int
) -> dict[str, Any]:
    if not items:
        return {"hasNew": False, "cursorFound": cursor is None, "newMessages": [], "latestMessage": None, "nextCursor": cursor}
    next_cursor = items[-1]["fingerprint"]
    if not cursor:
        sliced = items[-limit:]
        return {"hasNew": True, "cursorFound": True, "newMessages": sliced, "latestMessage": items[-1], "nextCursor": next_cursor}
    hit_idx = None
    for i, it in enumerate(items):
        if it["fingerprint"] == cursor:
            hit_idx = i
    if hit_idx is None:
        sliced = items[-limit:]
        return {"hasNew": True, "cursorFound": False, "newMessages": sliced, "latestMessage": items[-1], "nextCursor": next_cursor}
    new_slice = items[hit_idx + 1 :]
    return {
        "hasNew": len(new_slice) > 0,
        "cursorFound": True,
        "newMessages": new_slice[-limit:],
        "latestMessage": items[-1],
        "nextCursor": next_cursor,
    }


def _detect_input_focused(img_rgb: np.ndarray, ti_bbox: list[int], draft: str) -> bool:
    if draft:
        return True
    H, W = img_rgb.shape[:2]
    tx, ty, tw, th = ti_bbox
    # Check left strip inside text_input for vertical caret bar (green or dark)
    strip = img_rgb[max(0, ty + 4) : min(H, ty + min(th, 36)), max(0, tx + 2) : min(W, tx + 42)]
    if strip.size == 0:
        return False
    hsv = cv2.cvtColor(strip, cv2.COLOR_RGB2HSV)
    cmin = tuple(TABLE["focusCueRules"]["inputCaretGreenHsvMin"])
    cmax = tuple(TABLE["focusCueRules"]["inputCaretGreenHsvMax"])
    gmask = cv2.inRange(hsv, cmin, cmax)
    col_hits = np.sum(gmask > 0, axis=0)
    return bool(np.max(col_hits) >= 12) if len(col_hits) > 0 else False


# =====================================================================
# Public Atomic Ops
# =====================================================================

def op_app_state(
    app: str = "微信",
    verifyTitle: str | None = None,
    imagePath: str | None = None,
    redactPrivate: bool = True,
) -> dict[str, Any]:
    target = (verifyTitle or app).strip()
    path, owned = _resolve_frame(imagePath, "app-state")
    try:
        ocr_items = run_ocr(path)
        front_app, menu_items = _parse_front_app(ocr_items)
        is_target_front = target.lower() in front_app.lower() or any(target.lower() in m.lower() for m in menu_items[:2])

        data: dict[str, Any] = {
            "targetApp": target,
            "frontApp": front_app,
            "menuBarItems": menu_items[:6],
            "isTargetFront": is_target_front,
            "uiState": "NOT_FRONT" if not is_target_front else "MAIN_READY_UNKNOWN",
            "isMainReady": False,
            "loginButton": None,
            "chatTitle": "",
            "writable": False,
            "controlsSummary": None,
        }
        if not is_target_front:
            return _receipt(True, "app.state", "NOT_FRONT", data)

        if target in ("微信", "WeChat"):
            login_state, login_btn = _classify_wechat_login_or_dialog(ocr_items)
            if login_state is not None:
                data["uiState"] = login_state
                data["loginButton"] = login_btn
                data["isMainReady"] = False
                return _receipt(True, "app.state", login_state, data)

            controls, img_rgb = localize_controls_via_rust(path, WIN_FRAME)
            flush_caches()
            sb_ok = bool(controls["search_box"]["aboveThreshold"])
            data["controlsSummary"] = {
                k: {"bbox": v["bbox"], "score": v["score"], "aboveThreshold": v["aboveThreshold"]}
                for k, v in controls.items()
            }
            if not sb_ok:
                data["uiState"] = "UNKNOWN"
                data["isMainReady"] = False
                return _receipt(True, "app.state", "UNKNOWN", data)

            # Check whether right-hand chat pane has a chat header title open
            parsed = parse_single_frame(path, WIN_FRAME, "app_state_frame")
            raw_title = str(parsed.get("chatTitle", "")).strip()
            writable = bool(parsed.get("writable", False))
            has_chat = bool(raw_title) and bool(controls["btn_send"]["aboveThreshold"])
            data["uiState"] = "MAIN_READY_CHAT_OPEN" if has_chat else "MAIN_READY_NO_CHAT"
            data["isMainReady"] = True
            data["writable"] = writable
            data["chatMode"] = _detect_chat_mode(parsed) if has_chat else "none"
            data["chatTitle"] = raw_title if (writable or not redactPrivate or not raw_title) else "[redacted]"
            return _receipt(True, "app.state", data["uiState"], data)

        data["uiState"] = "FRONT_NON_WECHAT"
        data["isMainReady"] = True
        return _receipt(True, "app.state", "FRONT_NON_WECHAT", data)
    finally:
        _cleanup(path, owned)


def op_app_bring_to_front(
    app: str = "微信",
    verifyTitle: str | None = None,
    timeoutSec: float = 10.0,
) -> dict[str, Any]:
    pre = op_app_state(app=app, verifyTitle=verifyTitle)
    if pre["ok"] and pre["data"]["isTargetFront"]:
        return _receipt(True, "app.bring_to_front", "ALREADY_FRONT", {"alreadyFront": True, "state": pre["data"]})
    try:
        open_res = app_open(app, verify_title=verifyTitle or app, timeout=timeoutSec)
    except RpaError as exc:
        return _receipt(False, "app.bring_to_front", "OPEN_FAILED", {"error": str(exc)})
    time.sleep(0.35)
    post = op_app_state(app=app, verifyTitle=verifyTitle)
    ok = bool(post["data"]["isTargetFront"])
    return _receipt(
        ok,
        "app.bring_to_front",
        "BROUGHT_TO_FRONT" if ok else "VERIFY_FRONT_FAILED",
        {"alreadyFront": False, "openReceipt": open_res, "state": post["data"]},
    )


def op_wechat_ensure_ready(
    clickLogin: bool = True,
    timeoutSec: float = 12.0,
    imagePath: str | None = None,
) -> dict[str, Any]:
    # Replay mode (zero clicks) for deterministic FSM testing
    if imagePath:
        st = op_app_state(app="微信", imagePath=imagePath)
        ui_state = st["data"]["uiState"]
        tr = _lookup_login_transition(ui_state, clickLogin)
        if tr.get("terminal"):
            return _receipt(
                bool(tr.get("ok", False)),
                "wechat.ensure_ready",
                str(tr.get("code", ui_state)),
                {
                    "replay": True,
                    "actionTaken": "none",
                    "plannedAction": tr["action"],
                    "uiState": ui_state,
                    "loginButton": st["data"]["loginButton"],
                    "state": st["data"],
                },
            )
        return _receipt(
            True,
            "wechat.ensure_ready",
            f"PLANNED_{tr['action'].upper()}",
            {
                "replay": True,
                "actionTaken": "none",
                "plannedAction": tr["action"],
                "uiState": ui_state,
                "loginButton": st["data"]["loginButton"],
                "state": st["data"],
            },
        )

    deadline = time.monotonic() + timeoutSec
    actions_taken: list[str] = []
    while time.monotonic() < deadline:
        st = op_app_state(app="微信")
        ui_state = st["data"]["uiState"]
        tr = _lookup_login_transition(ui_state, clickLogin)
        act = tr["action"]
        if tr.get("terminal"):
            return _receipt(
                bool(tr.get("ok", False)),
                "wechat.ensure_ready",
                str(tr.get("code", ui_state)),
                {
                    "actionTaken": actions_taken[-1] if actions_taken else "none",
                    "actionsTaken": actions_taken,
                    "requiresHumanAction": not bool(tr.get("ok", False)),
                    "state": st["data"],
                },
            )
        if act == "bring_to_front":
            bf = op_app_bring_to_front(app="微信", timeoutSec=min(10.0, max(2.0, deadline - time.monotonic())))
            actions_taken.append("bring_to_front")
            if not bf["ok"]:
                return _receipt(False, "wechat.ensure_ready", "BRING_TO_FRONT_FAILED", {"actionsTaken": actions_taken, "detail": bf})
            time.sleep(0.35)
        elif act == "click_login":
            btn = st["data"].get("loginButton")
            if not btn:
                return _receipt(False, "wechat.ensure_ready", "LOGIN_BUTTON_NOT_FOUND", {"state": st["data"]})
            run_tm("click", str(btn["clickTarget"][0]), str(btn["clickTarget"][1]))
            actions_taken.append("click_login")
            time.sleep(1.2)
        else:
            return _receipt(False, "wechat.ensure_ready", "UNHANDLED_TRANSITION", {"transition": tr})

    last = op_app_state(app="微信")
    return _receipt(False, "wechat.ensure_ready", "TIMEOUT_WAITING_MAIN_READY", {"actionsTaken": actions_taken, "state": last["data"]})


def op_search_open() -> dict[str, Any]:
    st = op_app_state(app="微信")
    if not st["data"]["isMainReady"]:
        return _receipt(False, "search.open", "WECHAT_NOT_READY", {"state": st["data"]})
    sb = st["data"]["controlsSummary"]["search_box"]["bbox"]
    run_tm("click", str(sb[0] + sb[2] // 2), str(sb[1] + sb[3] // 2))
    time.sleep(0.35)
    path, owned = _capture_temp("search-open")
    try:
        controls, img_rgb = localize_controls_via_rust(path, WIN_FRAME)
        ocr_items = run_ocr(path)
        flush_caches()
        info = _detect_search_focus_and_dropdown(img_rgb, ocr_items, controls)
        return _receipt(True, "search.open", "SEARCH_OPENED" if info["searchFocused"] else "SEARCH_CLICKED", info)
    finally:
        _cleanup(path, owned)


def op_search_list_candidates(
    imagePath: str | None = None,
    redactPrivate: bool = True,
) -> dict[str, Any]:
    path, owned = _resolve_frame(imagePath, "search-list")
    try:
        parsed = _parse_search_candidates_from_frame(path, WIN_FRAME, redact_private=redactPrivate)
        code = "CANDIDATES_LISTED" if parsed["dropdownOpen"] else "DROPDOWN_CLOSED"
        return _receipt(True, "search.list_candidates", code, parsed)
    finally:
        _cleanup(path, owned)


def op_search_query(
    query: str,
    redactPrivate: bool = True,
    saveScreenshot: str | None = None,
) -> dict[str, Any]:
    if not query or not str(query).strip():
        return _receipt(False, "search.query", "EMPTY_QUERY", {})
    q = str(query).strip()
    opened = op_search_open()
    if not opened["ok"]:
        return _receipt(False, "search.query", opened["code"], {"openResult": opened})
    sb = opened["data"]["searchBox"]
    sb_xy = [sb[0] + sb[2] // 2, sb[1] + sb[3] // 2]

    run_tm("key", "cmd+a")
    run_tm("key", "backspace")
    time.sleep(0.15)

    used_paste_fallback = False
    if q.isascii():
        run_tm("type", q)
        time.sleep(0.65)
    else:
        used_paste_fallback = True
        _type_via_guest_clipboard(q, sb_xy, app_name="微信")
        time.sleep(0.65)

    out_path = saveScreenshot or None
    path, owned = _capture_temp("search-query") if not out_path else (out_path, False)
    if out_path:
        run_tm("screenshot", "--output", path)
    try:
        res_raw = _parse_search_candidates_from_frame(path, WIN_FRAME, redact_private=False)
        # If typed ASCII got mangled by IME, retry once via pbcopy+cmd+v
        if (not used_paste_fallback) and q.lower() not in res_raw.get("searchText", "").lower():
            if not res_raw["hasSectionHeader"]:
                used_paste_fallback = True
                _type_via_guest_clipboard(q, sb_xy, app_name="微信")
                time.sleep(0.65)
                run_tm("screenshot", "--output", path)
        parsed = _parse_search_candidates_from_frame(path, WIN_FRAME, redact_private=redactPrivate)
        return _receipt(
            True,
            "search.query",
            "QUERY_EXECUTED" if parsed["dropdownOpen"] else "QUERY_NO_DROPDOWN",
            {"query": q, "usedPasteFallback": used_paste_fallback, "imagePath": path if not owned else None, **parsed},
        )
    finally:
        _cleanup(path, owned)


def _choose_candidate_from_list(
    candidates: list[dict[str, Any]],
    matchTitle: str | None = None,
    index: int | None = None,
    section: str | None = None,
    excludeWebSearch: bool = True,
) -> tuple[bool, str, dict[str, Any] | None, list[dict[str, Any]]]:
    if index is not None:
        if 0 <= int(index) < len(candidates):
            chosen = candidates[int(index)]
            if excludeWebSearch and chosen.get("isWebSearch"):
                return False, "WEB_CANDIDATE_EXCLUDED", None, [chosen]
            return True, "SELECTED_BY_INDEX", chosen, [chosen]
        return False, "CANDIDATE_INDEX_OUT_OF_RANGE", None, []

    pool = [c for c in candidates if not c.get("isActionLink")]
    if excludeWebSearch:
        pool = [c for c in pool if not c.get("isWebSearch")]
    if section:
        pool = [c for c in pool if c.get("section") == section]

    if not matchTitle:
        return False, "MISSING_SELECTOR", None, pool

    needle = str(matchTitle).strip()
    exact = [c for c in pool if c.get("title", "").strip() == needle]
    if len(exact) == 1:
        return True, "SELECTED_EXACT", exact[0], exact
    if len(exact) > 1:
        return False, "AMBIGUOUS_CANDIDATE", None, exact

    sub = [c for c in pool if needle.lower() in c.get("title", "").lower()]
    if len(sub) == 1:
        return True, "SELECTED_UNIQUE_SUBSTRING", sub[0], sub
    if len(sub) > 1:
        return False, "AMBIGUOUS_CANDIDATE", None, sub
    return False, "NO_MATCHING_CANDIDATE", None, []


def op_search_select_candidate(
    matchTitle: str | None = None,
    index: int | None = None,
    section: str | None = None,
    excludeWebSearch: bool = True,
    redactPrivate: bool = True,
    imagePath: str | None = None,
) -> dict[str, Any]:
    path, owned = _resolve_frame(imagePath, "search-sel")
    try:
        parsed_raw = _parse_search_candidates_from_frame(path, WIN_FRAME, redact_private=False)
        if not parsed_raw["dropdownOpen"]:
            return _receipt(False, "search.select_candidate", "DROPDOWN_CLOSED", {"candidateCount": 0})
        ok, code, chosen, matches = _choose_candidate_from_list(
            parsed_raw["candidates"],
            matchTitle=matchTitle,
            index=index,
            section=section,
            excludeWebSearch=excludeWebSearch,
        )
        if not ok or chosen is None:
            return _receipt(
                False,
                "search.select_candidate",
                code,
                {"matchCount": len(matches), "excludeWebSearch": excludeWebSearch, "section": section},
            )
        if imagePath:
            # Replay mode: do not click live UI
            safe_sel = dict(chosen)
            if redactPrivate and not safe_sel["isFileHelper"] and not safe_sel["isWebSearch"]:
                safe_sel["title"] = "[redacted]"
            return _receipt(True, "search.select_candidate", f"PLANNED_{code}", {"replay": True, "selectedCandidate": safe_sel})

        cx, cy = chosen["clickTarget"]
        run_tm("click", str(int(cx)), str(int(cy)))
        time.sleep(0.65)
    finally:
        _cleanup(path, owned)

    post_path, post_owned = _capture_temp("search-sel-post")
    try:
        controls, img_rgb = localize_controls_via_rust(post_path, WIN_FRAME)
        ocr_items = run_ocr(post_path)
        flush_caches()
        dd_post = _detect_search_focus_and_dropdown(img_rgb, ocr_items, controls)
        pf = parse_single_frame(post_path, WIN_FRAME, "search_selected_post")
        writable = bool(pf["writable"])
        chat_title = str(pf["chatTitle"])
        safe_sel = dict(chosen)
        if redactPrivate and not safe_sel["isFileHelper"] and not safe_sel["isWebSearch"]:
            safe_sel["title"] = "[redacted]"
        return _receipt(
            not dd_post["dropdownOpen"],
            "search.select_candidate",
            "CANDIDATE_SELECTED" if not dd_post["dropdownOpen"] else "DROPDOWN_STILL_OPEN",
            {
                "selectedCandidate": safe_sel,
                "dropdownClosed": not dd_post["dropdownOpen"],
                "chatTitle": chat_title if (writable or not redactPrivate) else "[redacted]",
                "chatMode": _detect_chat_mode(pf),
                "writable": writable,
            },
        )
    finally:
        _cleanup(post_path, post_owned)


def op_search_close() -> dict[str, Any]:
    for attempt in range(2):
        run_tm("key", "escape")
        time.sleep(0.3)
        path, owned = _capture_temp("search-close")
        try:
            controls, img_rgb = localize_controls_via_rust(path, WIN_FRAME)
            ocr_items = run_ocr(path)
            flush_caches()
            info = _detect_search_focus_and_dropdown(img_rgb, ocr_items, controls)
            if not info["dropdownOpen"] and not info["searchFocused"]:
                return _receipt(True, "search.close", "SEARCH_CLOSED", {"attempts": attempt + 1, "dropdownOpen": False, "searchFocused": False})
        finally:
            _cleanup(path, owned)
    return _receipt(True, "search.close", "SEARCH_CLOSE_PARTIAL", {"attempts": 2, "dropdownOpen": info["dropdownOpen"], "searchFocused": info["searchFocused"]})


def op_input_inspect(
    imagePath: str | None = None,
    redactPrivate: bool = True,
) -> dict[str, Any]:
    path, owned = _resolve_frame(imagePath, "input-inspect")
    try:
        pf = parse_single_frame(path, WIN_FRAME, "input_inspect")
        img_rgb = cv2.cvtColor(cv2.imread(path), cv2.COLOR_BGR2RGB)
        ti = pf["controls"]["text_input"]
        bs = pf["controls"]["btn_send"]
        focused = _detect_input_focused(img_rgb, ti["bbox"], ti.get("draft", ""))
        writable = bool(pf["writable"])
        chat_title = str(pf["chatTitle"])
        return _receipt(
            True,
            "input.inspect",
            "INPUT_INSPECTED",
            {
                "chatTitle": chat_title if (writable or not redactPrivate) else "[redacted]",
                "chatMode": _detect_chat_mode(pf),
                "writable": writable,
                "guard": _check_writable(pf),
                "textInput": {**ti, "focused": focused},
                "btnSend": bs,
            },
        )
    finally:
        _cleanup(path, owned)


def op_input_type(
    text: str,
    clearFirst: bool = True,
    imagePath: str | None = None,
) -> dict[str, Any]:
    # Hard safety guard check BEFORE any click or keystroke
    pre = op_input_inspect(imagePath=imagePath, redactPrivate=False)
    guard = pre["data"]["guard"]
    if not guard["allowed"]:
        return _receipt(False, "input.type", BLOCKED_CODE, {"guard": guard, "chatMode": pre["data"]["chatMode"]})
    if imagePath:
        return _receipt(True, "input.type", "PLANNED_ALLOW", {"replay": True, "guard": guard})

    ti_box = pre["data"]["textInput"]["bbox"]
    before_send_state = pre["data"]["btnSend"]["state"]
    cx, cy = ti_box[0] + ti_box[2] // 2, ti_box[1] + ti_box[3] // 2
    run_tm("click", str(cx), str(cy))
    time.sleep(0.2)
    if clearFirst:
        run_tm("key", "cmd+a")
        run_tm("key", "backspace")
        time.sleep(0.15)

    used_paste_fallback = False
    if text.isascii():
        run_tm("type", text)
        time.sleep(0.45)
    else:
        used_paste_fallback = True
        _type_via_guest_clipboard(text, [cx, cy], app_name="微信")

    post = op_input_inspect(redactPrivate=False)
    draft = post["data"]["textInput"]["draft"]
    needle = re.sub(r"\s+", "", text)[:6]
    verified = needle.lower() in re.sub(r"\s+", "", draft).lower() if needle else True
    if not verified and not used_paste_fallback:
        used_paste_fallback = True
        _type_via_guest_clipboard(text, [cx, cy], app_name="微信")
        post = op_input_inspect(redactPrivate=False)
        draft = post["data"]["textInput"]["draft"]
        verified = needle.lower() in re.sub(r"\s+", "", draft).lower() if needle else True

    return _receipt(
        verified,
        "input.type",
        "INPUT_TYPED" if verified else "INPUT_ECHO_MISMATCH",
        {
            "verifiedEcho": verified,
            "usedPasteFallback": used_paste_fallback,
            "beforeSendState": before_send_state,
            "afterSendState": post["data"]["btnSend"]["state"],
            "draft": draft,
            "textInput": post["data"]["textInput"],
            "btnSend": post["data"]["btnSend"],
        },
    )


def op_input_send(
    expectSubstring: str | None = None,
    imagePath: str | None = None,
) -> dict[str, Any]:
    pre = op_input_inspect(imagePath=imagePath, redactPrivate=False)
    guard = pre["data"]["guard"]
    if not guard["allowed"]:
        return _receipt(False, "input.send", BLOCKED_CODE, {"guard": guard, "chatMode": pre["data"]["chatMode"]})
    if imagePath:
        return _receipt(True, "input.send", "PLANNED_ALLOW", {"replay": True, "guard": guard})

    if pre["data"]["btnSend"]["state"] != "enabled" and not pre["data"]["textInput"]["draft"]:
        return _receipt(False, "input.send", "NOTHING_TO_SEND", {"btnSend": pre["data"]["btnSend"]})

    pre_msgs = op_chat_read_dm_latest(limit=5, redactPrivate=False)["data"]
    pre_cursor = pre_msgs["nextCursor"]
    bs_box = pre["data"]["btnSend"]["bbox"]
    run_tm("click", str(bs_box[0] + bs_box[2] // 2), str(bs_box[1] + bs_box[3] // 2))
    time.sleep(0.85)

    post_in = op_input_inspect(redactPrivate=False)["data"]
    post_msgs = op_chat_read_dm_latest(limit=5, cursor=pre_cursor, redactPrivate=False)["data"]
    latest = post_msgs.get("latestMessage")
    send_reset = post_in["btnSend"]["state"] == "disabled" and post_in["textInput"]["state"] in ("empty", "placeholder")
    text_ok = True
    if expectSubstring:
        text_ok = bool(latest and expectSubstring in str(latest.get("text", "")))
    ok = bool(send_reset and post_msgs["hasNew"] and text_ok)
    return _receipt(
        ok,
        "input.send",
        "MESSAGE_SENT" if ok else "SEND_POSTCHECK_FAILED",
        {
            "sendReset": send_reset,
            "hasNewMessage": post_msgs["hasNew"],
            "expectSubstring": expectSubstring,
            "expectMatched": text_ok,
            "latestMessage": latest,
            "btnSendAfter": post_in["btnSend"],
            "inputStateAfter": post_in["textInput"]["state"],
            "nextCursor": post_msgs["nextCursor"],
        },
    )


def op_chat_read_dm_latest(
    limit: int = 5,
    cursor: str | None = None,
    imagePath: str | None = None,
    redactPrivate: bool = True,
    exactCopyLatest: bool = False,
) -> dict[str, Any]:
    path, owned = _resolve_frame(imagePath, "dm-latest")
    try:
        pf = parse_single_frame(path, WIN_FRAME, "dm_latest")
        writable = bool(pf["writable"])
        eff_redact = redactPrivate and (not writable)
        chat_mode = _detect_chat_mode(pf)
        raw_msgs = [e for e in pf["entries"] if e.get("kind") == "message"]
        items = [_format_message_item(e, redact_private=eff_redact, is_group=False) for e in raw_msgs]
        sliced = _slice_since_cursor(items, cursor, max(1, int(limit)))

        exact_copied = None
        if exactCopyLatest and (not imagePath) and raw_msgs and writable:
            bridge = GuestClipboardBridge()
            bridge.start_server()
            try:
                if bridge.start_guest_watcher(ttl_sec=45):
                    app_open("微信", verify_title="微信", timeout=10.0)
                    time.sleep(0.35)
                    exact_copied = exact_copy_bubble(raw_msgs[-1]["bbox"], bridge, timeout=4.5)
            finally:
                bridge.stop()

        return _receipt(
            True,
            "chat.read_dm_latest",
            "DM_READ",
            {
                "chatTitle": pf["chatTitle"] if (writable or not redactPrivate) else "[redacted]",
                "chatMode": chat_mode,
                "writable": writable,
                "messageCount": len(items),
                "reidStats": pf["reidStats"],
                "jumpBanner": {"found": bool(pf["jumpBanner"]["found"])},
                "mentionSummary": pf["mentionSummary"],
                "exactCopyLatest": exact_copied,
                **sliced,
            },
        )
    finally:
        _cleanup(path, owned)


def op_chat_read_group_latest(
    limit: int = 5,
    cursor: str | None = None,
    imagePath: str | None = None,
    redactPrivate: bool = True,
) -> dict[str, Any]:
    path, owned = _resolve_frame(imagePath, "group-latest")
    try:
        pf = parse_single_frame(path, WIN_FRAME, "group_latest")
        raw_msgs = [e for e in pf["entries"] if e.get("kind") == "message"]
        items = [_format_message_item(e, redact_private=redactPrivate, is_group=True) for e in raw_msgs]
        sliced = _slice_since_cursor(items, cursor, max(1, int(limit)))
        return _receipt(
            True,
            "chat.read_group_latest",
            "GROUP_READ_ONLY",
            {
                "chatTitle": "[redacted]" if redactPrivate else pf["chatTitle"],
                "chatMode": _detect_chat_mode(pf),
                "writable": False,
                "readOnlyEnforced": True,
                "messageCount": len(items),
                "pairedMessageCount": pf["pairedMessageCount"],
                "speakerNameCount": sum(1 for e in raw_msgs if e.get("hasSpeakerName")),
                "reidStats": pf["reidStats"],
                "jumpBanner": {"found": bool(pf["jumpBanner"]["found"])},
                "mentionSummary": pf["mentionSummary"],
                **sliced,
            },
        )
    finally:
        _cleanup(path, owned)


def op_mention_scan_sessions(
    imagePath: str | None = None,
    redactPrivate: bool = True,
) -> dict[str, Any]:
    path, owned = _resolve_frame(imagePath, "mention-scan")
    try:
        scan = scan_session_list(path, WIN_FRAME)
        rows = redact_session_rows(scan["rows"]) if redactPrivate else scan["rows"]
        mentioned_rows = [r for r in rows if r["isMentioned"]]
        unread_rows = [r for r in rows if r["hasUnreadBadge"]]
        fh_row = next((r for r in rows if r["isFileHelper"]), None)
        return _receipt(
            True,
            "mention.scan_sessions",
            "MENTIONS_FOUND" if mentioned_rows else "NO_MENTIONS",
            {
                "rowCount": scan["rowCount"],
                "mentionedRowCount": len(mentioned_rows),
                "unreadRowCount": len(unread_rows),
                "mentionedRows": mentioned_rows,
                "unreadRows": unread_rows,
                "fileHelperRow": fh_row,
                "rows": rows,
            },
        )
    finally:
        _cleanup(path, owned)


def op_mention_detect_in_chat(
    botAliases: list[str] | tuple[str, ...] = ("Jason", "所有人"),
    imagePath: str | None = None,
    redactPrivate: bool = True,
) -> dict[str, Any]:
    path, owned = _resolve_frame(imagePath, "mention-chat")
    try:
        pf = parse_single_frame(path, WIN_FRAME, "mention_chat", bot_aliases=tuple(botAliases))
        writable = bool(pf["writable"])
        eff_redact = redactPrivate and (not writable)
        mentioned = [
            _format_message_item(e, redact_private=eff_redact, is_group=(_detect_chat_mode(pf) == "group"))
            for e in pf["entries"]
            if e.get("kind") == "message" and e.get("isMentionToMe")
        ]
        jb = pf["jumpBanner"]
        jb_out = {"found": bool(jb["found"]), "bbox": jb["bbox"], "text": jb["text"] if not eff_redact else ("[redacted]" if jb["found"] else "")}
        return _receipt(
            True,
            "mention.detect_in_chat",
            "MENTION_DETECTED" if (mentioned or jb["found"]) else "NO_MENTION_IN_CHAT",
            {
                "chatTitle": pf["chatTitle"] if (writable or not redactPrivate) else "[redacted]",
                "chatMode": _detect_chat_mode(pf),
                "writable": writable,
                "botAliases": list(botAliases),
                "jumpBanner": jb_out,
                "mentionSummary": pf["mentionSummary"],
                "mentionedMessages": mentioned,
            },
        )
    finally:
        _cleanup(path, owned)


DISPATCH: dict[str, Any] = {
    "app.state": op_app_state,
    "app.bring_to_front": op_app_bring_to_front,
    "wechat.ensure_ready": op_wechat_ensure_ready,
    "search.open": op_search_open,
    "search.query": op_search_query,
    "search.list_candidates": op_search_list_candidates,
    "search.select_candidate": op_search_select_candidate,
    "search.close": op_search_close,
    "input.inspect": op_input_inspect,
    "input.type": op_input_type,
    "input.send": op_input_send,
    "chat.read_dm_latest": op_chat_read_dm_latest,
    "chat.read_group_latest": op_chat_read_group_latest,
    "mention.scan_sessions": op_mention_scan_sessions,
    "mention.detect_in_chat": op_mention_detect_in_chat,
}


def dispatch_op(payload: dict[str, Any]) -> dict[str, Any]:
    op_name = str(payload.get("op", "")).strip()
    if op_name not in DISPATCH:
        return _receipt(False, op_name or "unknown", "UNKNOWN_OP", {"availableOps": sorted(DISPATCH.keys())})
    kwargs = {k: v for k, v in payload.items() if k != "op"}
    return DISPATCH[op_name](**kwargs)


def main() -> int:
    parser = argparse.ArgumentParser(description="Independent Pure-GUI foundational ops CLI")
    parser.add_argument("--op", default=None, help="Single op name")
    parser.add_argument("--args", default="{}", help="JSON object of op arguments")
    args = parser.parse_args()

    if args.op:
        payload = {"op": args.op, **json.loads(args.args)}
    else:
        raw = sys.stdin.read().strip()
        if not raw:
            print(json.dumps(_receipt(False, "cli", "EMPTY_STDIN", {"availableOps": sorted(DISPATCH.keys())}), ensure_ascii=False))
            return 2
        payload = json.loads(raw)

    res = dispatch_op(payload)
    print(json.dumps(res, ensure_ascii=False, indent=2))
    return 0 if res["ok"] else 2


if __name__ == "__main__":
    raise SystemExit(main())
