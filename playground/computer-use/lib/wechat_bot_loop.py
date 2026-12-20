#!/usr/bin/env python3
"""Pure-GUI WeChat Bot Loop prototype (strictly inside scratch/).

Capabilities:
1. Declarative write/send safety guard (ONLY 文件传输助手 / 文件助手 writable).
2. Passive zero-click session-list monitor for unread red badges & [有人@我] mentions.
3. Synthetic pixel-accurate [有人@我] vs [草稿] unit test.
4. Ephemeral lossless guest clipboard bridge (host HTTP on 192.168.64.1 + guest pbpaste watcher).
5. Pure-GUI on-demand exact copy (right-click bubble -> 复制 -> pbpaste).
6. Read-only group chat verification & end-to-end Bot loop strictly in 文件助手.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import secrets
import subprocess
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import cv2
import numpy as np
from PIL import Image, ImageDraw, ImageFont

import sys
_CU_LIB = str(Path(__file__).resolve().parent)
if _CU_LIB not in sys.path:
    sys.path.insert(0, _CU_LIB)
import paths
paths.ensure_sys_path()

from gui_pipeline import flush_caches, run_ocr
from wechat_chat_reader import (
    anonymise_batch_result,
    batch_extract_chat_frames,
    group_lines_text,
    localize_controls_via_rust,
    ocr_in_box,
    parse_single_frame,
    render_pairing_viz,
)

TERMINAL_MAC = paths.TERMINAL_MAC_BIN
TERMINAL_MAC_HOME = paths.TERMINAL_MAC_HOME
FDIR = paths.TRACK1_FRAMES_DIR
EXTRA_WECHAT_DIR = paths.TRACK1_DATASET_DIR / "extra_fixtures"
BOT_OUT_DIR = paths.resolve_result("wechat_bot")
RPA_HAND = paths.LIB_DIR / "rpa_hand.py"

WIN_FRAME = [200, 80, 880, 640]
WRITABLE_ALLOWLIST = ("文件传输助手", "文件助手")
MENTION_TAG_RE = re.compile(r"(\[?\s*有人@我\s*\]?|@我)")
GROUP_MSG_COUNT_RE = re.compile(r"\[\s*\d+\s*条\s*\]")

SYNTH_INPUT_PATH = EXTRA_WECHAT_DIR / "wechat-mention-synth-input.png"
SYNTH_VIZ_PATH = BOT_OUT_DIR / "wechat-mention-synth-viz.png"
SYNTH_REPORT_PATH = BOT_OUT_DIR / "wechat-mention-synth-report.json"

LIVE_SESSION_TOP_PATH = BOT_OUT_DIR / "wechat-live-session-top.png"
LIVE_SESSION_REPORT_PATH = BOT_OUT_DIR / "wechat-live-session-report.json"
GROUP3_01_PATH = FDIR / "wechat_real_group3_01.png"
GROUP3_02_PATH = FDIR / "wechat_real_group3_02.png"
PARKED_CHECK_PATH = BOT_OUT_DIR / "wechat-parked-check.png"
GROUP3_JSON_PATH = BOT_OUT_DIR / "wechat-real-group3-parsed.json"
GROUP3_VIZ_PATH = BOT_OUT_DIR / "wechat-real-group3-viz.png"

CTX_MENU_PATH = BOT_OUT_DIR / "wechat-ctx-menu.png"
PROBE_SENT_PATH = BOT_OUT_DIR / "wechat-bot-probe-sent.png"
AFTER_REPLY_PATH = BOT_OUT_DIR / "wechat-bot-after-reply.png"
E2E_VIZ_PATH = BOT_OUT_DIR / "wechat-bot-e2e-viz.png"
E2E_RECEIPT_PATH = BOT_OUT_DIR / "wechat-bot-e2e-receipt.json"

BRIDGE_HOST = paths.DEFAULT_HOST_IP
PROBE_TEXT = "NN_BOT_PROBE @Jason https://example.com/v1?id=O0lI1&k=9"


def run_tm(*args: str, check: bool = True) -> subprocess.CompletedProcess[str]:
    env = {**os.environ, "TERMINAL_MAC_HOME": TERMINAL_MAC_HOME}
    res = subprocess.run(
        [TERMINAL_MAC, "action", "default", *args],
        capture_output=True,
        text=True,
        check=False,
        env=env,
    )
    if check and res.returncode != 0:
        raise RuntimeError(
            f"terminal-mac failed ({res.returncode}): {' '.join(args)} | {res.stderr.strip()}"
        )
    return res


def ensure_app_front(name: str, verify_title: str | None = None) -> None:
    cmd = ["python3", str(RPA_HAND), "app-open", name]
    if verify_title:
        cmd += ["--verify-title", verify_title]
    res = subprocess.run(cmd, capture_output=True, text=True, check=False)
    if res.returncode != 0:
        raise RuntimeError(f"rpa_hand app-open {name} failed: {res.stderr.strip() or res.stdout.strip()}")


def assert_writable_or_block(parsed_frame: dict[str, Any]) -> dict[str, Any]:
    title = str(parsed_frame.get("chatTitle", ""))
    is_allowlisted = any(k in title for k in WRITABLE_ALLOWLIST)
    if parsed_frame.get("writable") is True and is_allowlisted:
        return {"allowed": True, "code": "ALLOW_FILE_HELPER"}
    return {"allowed": False, "code": "BLOCKED_READ_ONLY_CHAT"}


def _detect_pane_x1_and_header(
    img_rgb: np.ndarray,
    controls: dict[str, Any],
    win_frame: list[int],
) -> tuple[int, int]:
    wx, wy, ww, wh = win_frame
    sb = controls["search_box"]["bbox"]
    ti_ctrl = controls["text_input"]
    ti_box = list(ti_ctrl["bbox"])
    gray_full = cv2.cvtColor(img_rgb, cv2.COLOR_RGB2GRAY).astype(np.float32)
    sx1 = max(wx + 20, sb[0] + sb[2] + 8)
    sx2 = min(wx + ww - 200, sb[0] + sb[2] + 140)
    col_diff = np.mean(np.abs(np.diff(gray_full[wy + 20 : wy + wh - 20, sx1:sx2], axis=1)), axis=0)
    pane_x1 = (
        int(sx1 + int(np.argmax(col_diff)) + 2)
        if len(col_diff) > 0 and float(np.max(col_diff)) > 2.0
        else max(wx, ti_box[0] - 14)
    )
    if ti_ctrl["aboveThreshold"] and abs(pane_x1 - ti_box[0]) > 40:
        pane_x1 = max(wx, ti_box[0] - 14)
    header_y2 = sb[1] + sb[3] + 14
    return pane_x1, header_y2


def _segment_session_avatars(img_rgb: np.ndarray, list_box: list[int]) -> list[list[int]]:
    lx, ly, lw, lh = list_box
    # Exclude bottom footer bar ("折叠置顶聊天") around last 42px
    eff_lh = max(44, lh - 40)
    lane_x1 = lx + 6
    lane_x2 = min(lx + lw, lx + 62)
    bg_x1 = min(lx + lw - 12, lx + 64)
    bg_x2 = max(bg_x1 + 1, lx + lw - 8)
    crop_u8 = img_rgb[ly : ly + eff_lh, lane_x1:lane_x2]
    crop = crop_u8.astype(np.float32)
    bg_strip = img_rgb[ly : ly + eff_lh, bg_x1:bg_x2].astype(np.float32)
    if crop.size == 0 or bg_strip.size == 0:
        return []
    # Per-row median background RGB cleanly cancels selected green, hovered gray, and normal rows
    row_bg = np.median(bg_strip, axis=1, keepdims=True)  # (H, 1, 3)
    diff = np.linalg.norm(crop - row_bg, axis=2)
    # Exclude protruding red unread badges so avatar bbox stays locked to the square icon
    hsv = cv2.cvtColor(crop_u8, cv2.COLOR_RGB2HSV)
    is_badge_red = ((hsv[..., 0] <= 12) | (hsv[..., 0] >= 168)) & (hsv[..., 1] >= 140) & (hsv[..., 2] >= 160)
    mask = ((diff > 28.0) & (~is_badge_red)).astype(np.uint8) * 255
    mask = cv2.morphologyEx(mask, cv2.MORPH_OPEN, np.ones((3, 3), np.uint8))
    mask = cv2.morphologyEx(mask, cv2.MORPH_CLOSE, np.ones((3, 3), np.uint8))
    cnts, _ = cv2.findContours(mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)

    raw_boxes: list[list[int]] = []
    for c in cnts:
        x, y, bw, bh = cv2.boundingRect(c)
        if 24 <= bw <= 52 and 24 <= bh <= 52 and 0.68 <= bw / max(bh, 1) <= 1.45:
            if cv2.contourArea(c) >= 450:
                raw_boxes.append([lane_x1 + x, ly + y, bw, bh])
    raw_boxes.sort(key=lambda b: (b[1], b[0]))

    dedup: list[list[int]] = []
    for b in raw_boxes:
        if not dedup or abs((b[1] + b[3] / 2.0) - (dedup[-1][1] + dedup[-1][3] / 2.0)) >= 40:
            dedup.append(b)
    return dedup


def _count_red_pixels(
    img_rgb: np.ndarray, x1: int, y1: int, x2: int, y2: int, s_min: int, v_min: int
) -> int:
    H, W = img_rgb.shape[:2]
    rx1, ry1 = max(0, int(x1)), max(0, int(y1))
    rx2, ry2 = min(W, int(x2)), min(H, int(y2))
    if rx2 <= rx1 or ry2 <= ry1:
        return 0
    hsv = cv2.cvtColor(img_rgb[ry1:ry2, rx1:rx2], cv2.COLOR_RGB2HSV)
    mask = ((hsv[..., 0] <= 12) | (hsv[..., 0] >= 168)) & (hsv[..., 1] >= s_min) & (hsv[..., 2] >= v_min)
    return int(np.sum(mask))


def scan_session_list(image_path: str, win_frame: list[int] | None = None) -> dict[str, Any]:
    wf = win_frame or WIN_FRAME
    controls, img_rgb = localize_controls_via_rust(image_path, wf)
    ocr_items = run_ocr(image_path)
    flush_caches()

    wx, wy, ww, wh = wf
    pane_x1, header_y2 = _detect_pane_x1_and_header(img_rgb, controls, wf)
    list_x1 = wx + 60
    list_w = max(80, pane_x1 - list_x1 - 2)
    list_h = max(60, (wy + wh) - header_y2 - 8)
    session_list_box = [list_x1, header_y2, list_w, list_h]

    avatars = _segment_session_avatars(img_rgb, session_list_box)
    rows: list[dict[str, Any]] = []
    for i, av in enumerate(avatars):
        ax, ay, aw, ah = av
        row_y1 = max(header_y2, ay - 12)
        if i + 1 < len(avatars):
            row_y2 = min(wy + wh - 8, int((ay + ah + avatars[i + 1][1]) / 2))
        else:
            row_y2 = min(wy + wh - 8, row_y1 + 64)
        row_h = max(44, row_y2 - row_y1)
        row_bbox = [list_x1, row_y1, list_w, row_h]

        # Badge zone at top-right corner of session avatar
        badge_px = _count_red_pixels(
            img_rgb, ax + aw - 14, ay - 8, ax + aw + 10, ay + 16, s_min=130, v_min=150
        )
        has_unread_badge = badge_px >= 12

        # Summary prefix zone to right of avatar on lower half of row
        split_y = ay + int(ah * 0.50)
        red_prefix_px = _count_red_pixels(
            img_rgb, ax + aw + 4, split_y, min(pane_x1 - 4, ax + aw + 110), row_y2 - 2, s_min=100, v_min=145
        )

        text_box = [ax + aw + 4, row_y1, max(40, pane_x1 - (ax + aw + 8)), row_h]
        row_ocr = ocr_in_box(ocr_items, text_box, pad=2)
        title_items = [it for it in row_ocr if float(it["cy"]) < split_y and float(it["cx"]) < pane_x1 - 42]
        preview_items = [it for it in row_ocr if float(it["cy"]) >= split_y]
        title_text = " ".join(group_lines_text(title_items)).strip()
        preview_text = " ".join(group_lines_text(preview_items)).strip()

        # Check explicit mention keywords ONLY (never trigger on [草稿] or [有新公告])
        mention_match = MENTION_TAG_RE.search(preview_text)
        mention_tag = mention_match.group(1).replace(" ", "") if mention_match else ""
        is_mentioned = bool(mention_match)

        is_file_helper = any(k in title_text for k in WRITABLE_ALLOWLIST)
        is_group_hint = (not is_file_helper) and bool(
            GROUP_MSG_COUNT_RE.search(preview_text)
            or ": " in preview_text
            or "：" in preview_text
            or "群" in title_text
        )

        rows.append({
            "rowIdx": i,
            "bbox": row_bbox,
            "avatarBbox": av,
            "clickTarget": [int(list_x1 + list_w * 0.48), int(row_y1 + row_h * 0.50)],
            "badgeRedPixels": badge_px,
            "hasUnreadBadge": has_unread_badge,
            "redPrefixPixels": red_prefix_px,
            "isMentioned": is_mentioned,
            "mentionTag": mention_tag,
            "isFileHelper": is_file_helper,
            "isGroupHint": is_group_hint,
            "title": title_text,
            "preview": preview_text,
        })

    # Selected green row fallback (e.g. 文件助手 green icon on green highlight has <24px inner mark)
    if not any(r["isFileHelper"] for r in rows):
        list_ocr = ocr_in_box(ocr_items, session_list_box, pad=2)
        for it in list_ocr:
            txt = str(it.get("text", "")).strip()
            if any(k in txt for k in WRITABLE_ALLOWLIST):
                cy = int(round(float(it["cy"])))
                ry1 = max(header_y2, cy - 22)
                ry2 = min(wy + wh - 8, ry1 + 64)
                rows.insert(0, {
                    "rowIdx": 0,
                    "bbox": [list_x1, ry1, list_w, max(44, ry2 - ry1)],
                    "avatarBbox": None,
                    "clickTarget": [int(list_x1 + list_w * 0.48), int((ry1 + ry2) / 2)],
                    "badgeRedPixels": 0,
                    "hasUnreadBadge": False,
                    "redPrefixPixels": 0,
                    "isMentioned": False,
                    "mentionTag": "",
                    "isFileHelper": True,
                    "isGroupHint": False,
                    "title": txt,
                    "preview": "",
                })
                for idx, rr in enumerate(rows):
                    rr["rowIdx"] = idx
                break

    return {
        "imagePath": image_path,
        "sessionListBox": session_list_box,
        "paneX1": pane_x1,
        "headerY2": header_y2,
        "rowCount": len(rows),
        "mentionedRowCount": sum(1 for r in rows if r["isMentioned"]),
        "unreadRowCount": sum(1 for r in rows if r["hasUnreadBadge"]),
        "rows": rows,
    }


def redact_session_rows(rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    out = []
    for r in rows:
        item = dict(r)
        if not item.get("isFileHelper"):
            item["titleLen"] = len(item.get("title", ""))
            item["previewLen"] = len(item.get("preview", ""))
            item["title"] = "[redacted]"
            item["preview"] = "[redacted]"
        out.append(item)
    return out


def _load_cjk_font(size: int) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
    candidates = [
        "/System/Library/Fonts/PingFang.ttc",
        "/System/Library/Fonts/STHeiti Light.ttc",
        "/System/Library/Fonts/STHeiti Medium.ttc",
        "/System/Library/Fonts/Hiragino Sans GB.ttc",
        "/System/Library/Fonts/Supplemental/Arial Unicode.ttf",
    ]
    for p in candidates:
        if Path(p).exists():
            try:
                return ImageFont.truetype(p, size=size)
            except Exception:
                continue
    return ImageFont.load_default()


def run_synthetic_mention_unit_test(
    base_image_path: str | None = None,
    win_frame: list[int] | None = None,
) -> dict[str, Any]:
    src = base_image_path or str(FDIR / "wechat_multi_msg_01.png")
    wf = win_frame or WIN_FRAME
    bgr = cv2.imread(src)
    # Blur all non-文件助手 session rows first for privacy
    bgr[205:675, 260:496] = cv2.GaussianBlur(bgr[205:675, 260:496], (51, 51), 20)
    # Paint clean synthetic session background below row 0 (文件助手)
    cv2.rectangle(bgr, (261, 206), (498, 410), (242, 242, 242), -1)

    rgb = cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB)
    pil_img = Image.fromarray(rgb)
    draw = ImageDraw.Draw(pil_img)
    font_title = _load_cjk_font(13)
    font_sub = _load_cjk_font(12)

    # Row A: synthetic mentioned group chat with unread red dot + red [有人@我]
    draw.rounded_rectangle([274, 218, 314, 258], radius=5, fill=(72, 130, 196))
    draw.ellipse([306, 211, 320, 225], fill=(250, 81, 81))
    draw.text((324, 219), "合成测试群A", fill=(28, 28, 28), font=font_title)
    draw.text((324, 240), "[有人@我]", fill=(224, 52, 52), font=font_sub)
    draw.text((386, 240), "请确认", fill=(128, 128, 128), font=font_sub)

    # Row B: negative control — red [草稿] prefix, NO mention badge
    draw.rounded_rectangle([274, 282, 314, 322], radius=5, fill=(112, 152, 118))
    draw.text((324, 283), "合成测试群B", fill=(28, 28, 28), font=font_title)
    draw.text((324, 304), "[草稿]", fill=(224, 52, 52), font=font_sub)
    draw.text((366, 304), "未发送", fill=(128, 128, 128), font=font_sub)

    pil_img.save(SYNTH_INPUT_PATH)

    scan = scan_session_list(str(SYNTH_INPUT_PATH), wf)
    row_a = next((r for r in scan["rows"] if "测试群A" in r["title"] or (200 <= r["bbox"][1] <= 235)), None)
    row_b = next((r for r in scan["rows"] if "测试群B" in r["title"] or (265 <= r["bbox"][1] <= 295)), None)

    checks = {
        "rowA_found": row_a is not None,
        "rowA_isMentioned": bool(row_a and row_a["isMentioned"]),
        "rowA_hasUnreadBadge": bool(row_a and row_a["hasUnreadBadge"]),
        "rowA_redPrefixPositive": bool(row_a and row_a["redPrefixPixels"] > 0),
        "rowB_found": row_b is not None,
        "rowB_notMentioned": bool(row_b and not row_b["isMentioned"]),
        "rowB_redPrefixPositive": bool(row_b and row_b["redPrefixPixels"] > 0),
    }
    passed = all(checks.values())

    # Render annotated proof
    viz = cv2.imread(str(SYNTH_INPUT_PATH))
    lx, ly, lw, lh = scan["sessionListBox"]
    cv2.rectangle(viz, (lx, ly), (lx + lw, ly + lh), (200, 110, 20), 2)
    for r in scan["rows"]:
        rx, ry, rw, rh = r["bbox"]
        col = (0, 0, 220) if r["isMentioned"] else ((0, 140, 230) if r["redPrefixPixels"] > 0 else (120, 120, 120))
        cv2.rectangle(viz, (rx, ry), (rx + rw, ry + rh), col, 2)
        tag = f"r{r['rowIdx']} at={int(r['isMentioned'])} badge={int(r['hasUnreadBadge'])} redPx={r['redPrefixPixels']}"
        cv2.rectangle(viz, (rx + 2, ry + 1), (rx + 2 + len(tag) * 7, ry + 15), col, -1)
        cv2.putText(viz, tag, (rx + 4, ry + 12), cv2.FONT_HERSHEY_SIMPLEX, 0.36, (255, 255, 255), 1, cv2.LINE_AA)
    cv2.imwrite(str(SYNTH_VIZ_PATH), viz)

    report = {
        "kind": "synthetic_unit_test",
        "passed": passed,
        "checks": checks,
        "inputPath": str(SYNTH_INPUT_PATH),
        "vizPath": str(SYNTH_VIZ_PATH),
        "rowCount": scan["rowCount"],
        "rows": scan["rows"],
    }
    SYNTH_REPORT_PATH.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    return report


class GuestClipboardBridge:
    """Ephemeral host HTTP listener + self-terminating guest pbpaste watcher."""

    def __init__(self, host: str = BRIDGE_HOST) -> None:
        self.host = host
        self.token = secrets.token_hex(8)
        self.stop_event = threading.Event()
        self.cond = threading.Condition()
        self.seq = 0
        self.latest_text = ""
        self.server: ThreadingHTTPServer | None = None
        self.thread: threading.Thread | None = None
        self.port = 0

    def start_server(self) -> int:
        bridge = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
                return

            def do_GET(self) -> None:  # noqa: N802
                if self.path == "/ping":
                    self.send_response(200)
                    self.end_headers()
                    self.wfile.write(b"OK")
                    return
                self.send_response(404)
                self.end_headers()

            def do_POST(self) -> None:  # noqa: N802
                if self.path != "/clip":
                    self.send_response(404)
                    self.end_headers()
                    return
                if self.headers.get("X-Token") != bridge.token:
                    self.send_response(403)
                    self.end_headers()
                    return
                length = int(self.headers.get("Content-Length", "0"))
                body = self.rfile.read(length).decode("utf-8", errors="replace")
                with bridge.cond:
                    bridge.latest_text = body
                    bridge.seq += 1
                    bridge.cond.notify_all()
                resp = b"STOP" if bridge.stop_event.is_set() else b"OK"
                self.send_response(200)
                self.end_headers()
                self.wfile.write(resp)

        self.server = ThreadingHTTPServer((self.host, 0), Handler)
        self.port = int(self.server.server_address[1])
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        return self.port

    def current_seq(self) -> int:
        with self.cond:
            return self.seq

    def wait_for_new_clip(self, prev_seq: int, timeout: float = 4.0) -> tuple[bool, str, int]:
        deadline = time.monotonic() + timeout
        with self.cond:
            while self.seq <= prev_seq:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    return False, "", self.seq
                self.cond.wait(timeout=remaining)
            return True, self.latest_text, self.seq

    def start_guest_watcher(self, ttl_sec: int = 120) -> bool:
        prev_seq = self.current_seq()
        ensure_app_front("终端", verify_title="终端")
        time.sleep(0.35)
        run_tm("click", "200", "200")
        time.sleep(0.25)

        cmd = (
            f" (END=$((SECONDS+{ttl_sec})); LAST=$(pbpaste|shasum); "
            f"while [ $SECONDS -lt $END ]; do "
            f"CUR=$(pbpaste|shasum); "
            f"if [ \"$CUR\" != \"$LAST\" ]; then LAST=\"$CUR\"; "
            f"R=$(pbpaste|curl -sS -m 2 -X POST -H \"X-Token: {self.token}\" --data-binary @- http://{self.host}:{self.port}/clip || echo ERR); "
            f"[ \"$R\" = \"STOP\" ] && break; fi; "
            f"sleep 0.25; done) >/dev/null 2>&1 & "
            f"sleep 0.4 && printf '__BRIDGE_READY__' | pbcopy"
        )
        run_tm("type", cmd)
        run_tm("key", "return")

        ok, txt, _ = self.wait_for_new_clip(prev_seq, timeout=8.0)
        return ok and txt == "__BRIDGE_READY__"

    def stop(self) -> None:
        self.stop_event.set()
        if self.server is not None:
            time.sleep(0.35)
            self.server.shutdown()
            self.server.server_close()
            self.server = None


def exact_copy_bubble(
    bubble_bbox: list[int],
    bridge: GuestClipboardBridge,
    timeout: float = 4.0,
) -> dict[str, Any]:
    bx, by, bw, bh = bubble_bbox
    attempts = [
        (bx + min(26, max(12, bw // 4)), by + min(16, max(10, bh // 2))),
        (bx + max(8, bw - 14), by + max(8, bh - 10)),
    ]
    last_menu_items: list[str] = []
    for attempt_idx, (cx, cy) in enumerate(attempts):
        prev_seq = bridge.current_seq()
        run_tm("click", str(int(cx)), str(int(cy)), "--button", "right")
        time.sleep(0.45)
        run_tm("screenshot", "--output", str(CTX_MENU_PATH))
        ocr_items = run_ocr(str(CTX_MENU_PATH))
        popup_box = [
            max(490, int(cx) - 120),
            max(80, int(cy) - 240),
            min(340, 1270 - max(490, int(cx) - 120)),
            min(520, 790 - max(80, int(cy) - 240)),
        ]
        items = ocr_in_box(ocr_items, popup_box, pad=2)
        last_menu_items = [str(it.get("text", "")).strip() for it in items if str(it.get("text", "")).strip()]

        copy_item = next((it for it in items if str(it.get("text", "")).strip() == "复制"), None)
        if copy_item is None:
            run_tm("key", "escape")
            time.sleep(0.25)
            continue

        mcx = int(round(float(copy_item["cx"])))
        mcy = int(round(float(copy_item["cy"])))
        run_tm("click", str(mcx), str(mcy))
        ok, exact_text, _ = bridge.wait_for_new_clip(prev_seq, timeout=timeout)
        return {
            "ok": ok,
            "attempt": attempt_idx + 1,
            "rightClicked": [int(cx), int(cy)],
            "clickedCopy": [mcx, mcy],
            "exactText": exact_text,
            "menuItems": last_menu_items,
        }

    return {
        "ok": False,
        "attempt": len(attempts),
        "rightClicked": [int(attempts[-1][0]), int(attempts[-1][1])],
        "clickedCopy": None,
        "exactText": "",
        "menuItems": last_menu_items,
    }


def _save_parked_and_assert_helper(file_helper_target: list[int] | None = None) -> dict[str, Any]:
    if file_helper_target is not None:
        run_tm("click", str(file_helper_target[0]), str(file_helper_target[1]))
        time.sleep(0.55)
    run_tm("screenshot", "--output", str(PARKED_CHECK_PATH))
    parsed = parse_single_frame(str(PARKED_CHECK_PATH), WIN_FRAME, "wechat_parked_check")
    guard = assert_writable_or_block(parsed)
    return {"parsed": parsed, "guard": guard}


def run_group_readonly_verification() -> dict[str, Any]:
    ensure_app_front("微信", verify_title="微信")
    time.sleep(0.35)
    run_tm("scroll", "--dy", "400", "--x", "360", "--y", "300")
    time.sleep(0.45)
    run_tm("screenshot", "--output", str(LIVE_SESSION_TOP_PATH))

    scan = scan_session_list(str(LIVE_SESSION_TOP_PATH), WIN_FRAME)
    safe_scan = {
        "imagePath": scan["imagePath"],
        "sessionListBox": scan["sessionListBox"],
        "rowCount": scan["rowCount"],
        "mentionedRowCount": scan["mentionedRowCount"],
        "unreadRowCount": scan["unreadRowCount"],
        "rows": redact_session_rows(scan["rows"]),
    }
    LIVE_SESSION_REPORT_PATH.write_text(json.dumps(safe_scan, ensure_ascii=False, indent=2), encoding="utf-8")

    file_helper_row = next((r for r in scan["rows"] if r["isFileHelper"]), None)
    group_row = next((r for r in scan["rows"] if r["isGroupHint"]), None)
    if group_row is None:
        return {
            "ok": False,
            "reason": "NO_GROUP_ROW_VISIBLE_AT_TOP",
            "sessionRowCount": scan["rowCount"],
            "fileHelperFound": file_helper_row is not None,
            "liveSessionReport": str(LIVE_SESSION_REPORT_PATH),
        }

    # STRICTLY READ-ONLY: click group row once, capture 2 frames, NEVER click input/type/send!
    gx, gy = group_row["clickTarget"]
    run_tm("click", str(gx), str(gy))
    time.sleep(0.65)
    run_tm("screenshot", "--output", str(GROUP3_01_PATH))

    run_tm("scroll", "--dy", "220", "--x", "780", "--y", "340")
    time.sleep(0.55)
    run_tm("screenshot", "--output", str(GROUP3_02_PATH))

    # IMMEDIATELY park back on 文件助手
    fh_target = file_helper_row["clickTarget"] if file_helper_row else None
    parked = _save_parked_and_assert_helper(fh_target)

    # Parse read-only group frames strictly anonymised & blurred
    batch = batch_extract_chat_frames(
        [
            ("wechat_real_group3_02", str(GROUP3_02_PATH)),
            ("wechat_real_group3_01", str(GROUP3_01_PATH)),
        ],
        WIN_FRAME,
    )
    anon = anonymise_batch_result(batch)
    guard_group = assert_writable_or_block(batch["frames"][1])
    anon["safetyGuardDecision"] = guard_group
    anon["selectedRowIdx"] = group_row["rowIdx"]
    anon["selectedRowIsGroupHint"] = group_row["isGroupHint"]
    anon["parkedBackGuard"] = parked["guard"]
    anon["speakerNameCount"] = sum(
        1 for pf in anon["frames"] for e in pf["entries"] if e.get("hasSpeakerName")
    )
    GROUP3_JSON_PATH.write_text(json.dumps(anon, ensure_ascii=False, indent=2), encoding="utf-8")
    render_pairing_viz(batch["frames"][1], GROUP3_VIZ_PATH, blur_bubble_text=True)

    return {
        "ok": True,
        "groupWritable": anon["writable"],
        "safetyGuardDecision": guard_group,
        "parkedBackGuard": parked["guard"],
        "selectedRowIdx": group_row["rowIdx"],
        "speakerNameCount": anon["speakerNameCount"],
        "frames": [
            {
                "frameId": pf["frameId"],
                "avatars": pf["avatarCount"],
                "msgs": pf["messageCount"],
                "paired": pf["pairedMessageCount"],
                "uniqueSpeakers": pf["reidStats"]["uniqueSpeakers"],
                "reidStats": pf["reidStats"],
                "jumpBannerFound": pf["jumpBannerFound"],
                "mentionSummary": pf["mentionSummary"],
            }
            for pf in anon["frames"]
        ],
        "jsonPath": str(GROUP3_JSON_PATH),
        "vizPath": str(GROUP3_VIZ_PATH),
    }


def _find_latest_probe_bubble(parsed_frame: dict[str, Any]) -> dict[str, Any] | None:
    cands = [
        e
        for e in parsed_frame["entries"]
        if e.get("kind") == "message"
        and e.get("msgType") == "text_bubble"
        and ("NN_BOT_PROBE" in e.get("text", "") or e.get("isMentionToMe"))
    ]
    return cands[-1] if cands else None


def _type_ascii_via_clipboard(text: str, ti_bbox: list[int], bridge: GuestClipboardBridge) -> None:
    """Fallback if macOS Chinese IME mangles raw keystrokes."""
    # Direct terminal pbcopy isn't needed if guest watcher runs; use terminal-mac clipboard only via Terminal.
    ensure_app_front("终端", verify_title="终端")
    time.sleep(0.25)
    run_tm("click", "200", "200")
    time.sleep(0.2)
    run_tm("type", f"printf '%s' '{text}' | pbcopy")
    run_tm("key", "return")
    time.sleep(0.45)
    ensure_app_front("微信", verify_title="微信")
    time.sleep(0.35)
    tx, ty, tw, th = ti_bbox
    run_tm("click", str(tx + tw // 2), str(ty + th // 2))
    time.sleep(0.2)
    run_tm("key", "cmd+a")
    run_tm("key", "backspace")
    run_tm("key", "cmd+v")
    time.sleep(0.4)


def run_e2e_bot_demo() -> dict[str, Any]:
    bridge = GuestClipboardBridge()
    port = bridge.start_server()
    try:
        ready = bridge.start_guest_watcher(ttl_sec=150)
        if not ready:
            return {"ok": False, "stage": "bridge_handshake", "port": port}

        ensure_app_front("微信", verify_title="微信")
        time.sleep(0.4)
        # Fresh frame check + hard writable guard BEFORE any input/send
        pre_path = BOT_OUT_DIR / "wechat-bot-precheck.png"
        run_tm("screenshot", "--output", str(pre_path))
        pre_parsed = parse_single_frame(str(pre_path), WIN_FRAME, "wechat_bot_precheck")
        pre_guard = assert_writable_or_block(pre_parsed)
        if not pre_guard["allowed"]:
            return {"ok": False, "stage": "precheck_guard", "guard": pre_guard}

        # Seed probe message strictly in 文件助手
        ti_box = pre_parsed["controls"]["text_input"]["bbox"]
        bs_box = pre_parsed["controls"]["btn_send"]["bbox"]
        run_tm("click", str(ti_box[0] + ti_box[2] // 2), str(ti_box[1] + ti_box[3] // 2))
        time.sleep(0.2)
        run_tm("key", "cmd+a")
        run_tm("key", "backspace")
        run_tm("type", PROBE_TEXT)
        time.sleep(0.45)

        draft_path = BOT_OUT_DIR / "wechat-bot-probe-draft.png"
        run_tm("screenshot", "--output", str(draft_path))
        draft_parsed = parse_single_frame(str(draft_path), WIN_FRAME, "wechat_bot_probe_draft")
        draft_text = draft_parsed["controls"]["text_input"]["draft"]
        used_paste_fallback = False
        if "NN_BOT_PROBE" not in draft_text:
            used_paste_fallback = True
            _type_ascii_via_clipboard(PROBE_TEXT, draft_parsed["controls"]["text_input"]["bbox"], bridge)
            run_tm("screenshot", "--output", str(draft_path))
            draft_parsed = parse_single_frame(str(draft_path), WIN_FRAME, "wechat_bot_probe_draft_v2")
            draft_text = draft_parsed["controls"]["text_input"]["draft"]

        send_state_before_probe = draft_parsed["controls"]["btn_send"]["state"]
        bs_box = draft_parsed["controls"]["btn_send"]["bbox"]
        if send_state_before_probe == "enabled":
            run_tm("click", str(bs_box[0] + bs_box[2] // 2), str(bs_box[1] + bs_box[3] // 2))
        else:
            run_tm("key", "return")
        time.sleep(0.85)

        run_tm("screenshot", "--output", str(PROBE_SENT_PATH))
        probe_parsed = parse_single_frame(str(PROBE_SENT_PATH), WIN_FRAME, "wechat_bot_probe_sent")
        target = _find_latest_probe_bubble(probe_parsed)
        if target is None:
            return {
                "ok": False,
                "stage": "find_probe_bubble",
                "draftText": draft_text,
                "sendStateBeforeProbe": send_state_before_probe,
                "usedPasteFallback": used_paste_fallback,
            }

        ocr_text = target.get("text", "")
        copy_res = exact_copy_bubble(target["bbox"], bridge, timeout=4.5)
        exact_text = copy_res["exactText"]
        exact_match = exact_text == PROBE_TEXT
        ocr_exact_match = ocr_text.replace(" ", "") == PROBE_TEXT.replace(" ", "")

        # Safety gate unit check against saved group report if present
        group_guard_check = None
        if GROUP3_JSON_PATH.exists():
            grp = json.loads(GROUP3_JSON_PATH.read_text(encoding="utf-8"))
            group_guard_check = assert_writable_or_block(
                {"writable": grp.get("writable", False), "chatTitle": ""}
            )
        helper_guard_check = assert_writable_or_block(probe_parsed)
        if not helper_guard_check["allowed"]:
            return {"ok": False, "stage": "reply_guard_blocked", "guard": helper_guard_check}

        # Extract token from exact text & reply strictly inside 文件助手
        m_id = re.search(r"id=([^&\s]+)", exact_text or ocr_text)
        token_val = m_id.group(1) if m_id else "MISSING"
        reply_text = f"NN_BOT_REPLY_OK exact_len={len(exact_text)} id={token_val}"

        ti_box2 = probe_parsed["controls"]["text_input"]["bbox"]
        send_state_idle = probe_parsed["controls"]["btn_send"]["state"]
        run_tm("click", str(ti_box2[0] + ti_box2[2] // 2), str(ti_box2[1] + ti_box2[3] // 2))
        time.sleep(0.2)
        run_tm("key", "cmd+a")
        run_tm("key", "backspace")
        run_tm("type", reply_text)
        time.sleep(0.45)

        reply_draft_path = BOT_OUT_DIR / "wechat-bot-reply-draft.png"
        run_tm("screenshot", "--output", str(reply_draft_path))
        reply_draft_parsed = parse_single_frame(str(reply_draft_path), WIN_FRAME, "wechat_bot_reply_draft")
        if "NN_BOT_REPLY_OK" not in reply_draft_parsed["controls"]["text_input"]["draft"]:
            _type_ascii_via_clipboard(reply_text, ti_box2, bridge)
            run_tm("screenshot", "--output", str(reply_draft_path))
            reply_draft_parsed = parse_single_frame(str(reply_draft_path), WIN_FRAME, "wechat_bot_reply_draft_v2")

        send_state_armed = reply_draft_parsed["controls"]["btn_send"]["state"]
        bs_box2 = reply_draft_parsed["controls"]["btn_send"]["bbox"]
        if send_state_armed == "enabled":
            run_tm("click", str(bs_box2[0] + bs_box2[2] // 2), str(bs_box2[1] + bs_box2[3] // 2))
        else:
            run_tm("key", "return")
        time.sleep(0.85)

        run_tm("screenshot", "--output", str(AFTER_REPLY_PATH))
        after_parsed = parse_single_frame(str(AFTER_REPLY_PATH), WIN_FRAME, "wechat_bot_after_reply")
        reply_bubble = next(
            (
                e
                for e in reversed(after_parsed["entries"])
                if e.get("kind") == "message" and "NN_BOT_REPLY_OK" in e.get("text", "")
            ),
            None,
        )

        # Render annotated E2E visualization (blur non-文件助手 session rows)
        render_pairing_viz(after_parsed, E2E_VIZ_PATH, blur_bubble_text=False)
        viz = cv2.imread(str(E2E_VIZ_PATH))
        # Highlight exact-copy confirmation on the probe bubble if still visible
        probe_after = _find_latest_probe_bubble(after_parsed)
        if probe_after:
            px, py, pw, ph = probe_after["bbox"]
            cv2.rectangle(viz, (px - 2, py - 2), (px + pw + 2, py + ph + 2), (0, 140, 255), 3)
            cv2.putText(
                viz,
                f"MENTION+@ exact_match={exact_match}",
                (max(502, px - 40), max(145, py - 8)),
                cv2.FONT_HERSHEY_SIMPLEX,
                0.44,
                (0, 100, 220),
                1,
                cv2.LINE_AA,
            )
        if reply_bubble:
            rx, ry, rw, rh = reply_bubble["bbox"]
            cv2.rectangle(viz, (rx - 2, ry - 2), (rx + rw + 2, ry + rh + 2), (0, 180, 0), 3)
        cv2.imwrite(str(E2E_VIZ_PATH), viz)

        receipt = {
            "ok": bool(copy_res["ok"] and exact_match and reply_bubble is not None),
            "bridgePort": port,
            "bridgeHandshakeOk": ready,
            "usedPasteFallbackForProbe": used_paste_fallback,
            "probeTextExpected": PROBE_TEXT,
            "probeOcrText": ocr_text,
            "probeOcrExactMatch": ocr_exact_match,
            "exactCopyResult": copy_res,
            "exactCopyByteMatch": exact_match,
            "safetyGateHelper": helper_guard_check,
            "safetyGateGroupUnitCheck": group_guard_check,
            "sendStateFlip": {"idle": send_state_idle, "armed": send_state_armed, "after": after_parsed["controls"]["btn_send"]["state"]},
            "inputStateAfterReply": after_parsed["controls"]["text_input"]["state"],
            "replyTextSent": reply_text,
            "replyBubbleDetected": reply_bubble is not None,
            "replySpeakerId": reply_bubble.get("speakerId") if reply_bubble else None,
            "replyPairedWithAvatar": bool(reply_bubble and reply_bubble.get("avatarBbox")),
            "parkedChatWritable": after_parsed["writable"],
            "vizPath": str(E2E_VIZ_PATH),
        }
        E2E_RECEIPT_PATH.write_text(json.dumps(receipt, ensure_ascii=False, indent=2), encoding="utf-8")
        return receipt
    finally:
        bridge.stop()


def main() -> int:
    parser = argparse.ArgumentParser(description="WeChat Pure-GUI Bot Loop prototype")
    parser.add_argument("--mode", choices=("synth", "group-ro", "e2e", "all"), required=True)
    args = parser.parse_args()

    out: dict[str, Any] = {}
    if args.mode in ("synth", "all"):
        out["synth"] = run_synthetic_mention_unit_test()
    if args.mode in ("group-ro", "all"):
        out["group_ro"] = run_group_readonly_verification()
    if args.mode in ("e2e", "all"):
        out["e2e"] = run_e2e_bot_demo()

    print(json.dumps(out, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
