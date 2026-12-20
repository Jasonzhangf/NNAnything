#!/usr/bin/env python3
"""Capture 8 targeted gap-closure macOS Tahoe frames for item2-v2.

Targets the 3 remaining Stage-1 Item-2 gaps WITHOUT touching blind_item2:
  1. Square checkboxes (checked & unchecked): TextEdit Settings (新建文稿 / 打开和存储)
  2. Multi-width native menus (NEVER finder_menu's 显示!): Safari 文件/历史记录, iTerm 会话/编辑, Finder 前往/文件
  3. Gray-background selected sidebar rows: System Settings 桌面与程序坞 / 显示器 / 墙纸

ZERO cross-app AppleScript / System Events (no Automation TCC prompts!).
"""

from __future__ import annotations

import json
import os
import secrets
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

LIB_DIR = Path(__file__).resolve().parents[1] / "common"
sys.path.insert(0, str(LIB_DIR))

import paths

OUT_DIR = paths.SAMPLES_ROOT / "raw" / "track4_item2_v2_extra"
MANIFEST_PATH = OUT_DIR / "capture_item2_v2_manifest.json"
HOST_IP = paths.DEFAULT_HOST_IP


def run_tm(*args: str) -> subprocess.CompletedProcess[str]:
    env = {**os.environ, "TERMINAL_MAC_HOME": paths.TERMINAL_MAC_HOME}
    return subprocess.run(
        [paths.TERMINAL_MAC_BIN, "action", "default", *args],
        capture_output=True,
        text=True,
        env=env,
        timeout=30,
    )


def ocr_items(img_path: str) -> list[dict[str, Any]]:
    out = subprocess.check_output([str(paths.OCR_BIN), img_path], text=True)
    return json.loads(out).get("items", [])


def find_ocr_item(
    img_path: str,
    labels: tuple[str, ...],
    max_y: int = 800,
    min_y: int = 0,
    min_x: int = 0,
    max_x: int = 1280,
) -> tuple[int, int] | None:
    items = ocr_items(img_path)
    for lbl in labels:
        for it in items:
            cy = float(it.get("cy", 999))
            cx = float(it.get("cx", 999))
            if min_y <= cy <= max_y and min_x <= cx <= max_x and lbl in str(it.get("text", "")):
                return int(round(cx)), int(round(cy))
    return None


def shot(sid: str) -> tuple[str, bool, int]:
    p = OUT_DIR / f"{sid}.png"
    r = run_tm("screenshot", "--output", str(p))
    ok = r.returncode == 0 and p.is_file() and p.stat().st_size > 1000
    sz = p.stat().st_size if p.is_file() else 0
    print(f"[shot] {sid:28s}: ok={ok} bytes={sz}", flush=True)
    return str(p), ok, sz


def main() -> int:
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    token = secrets.token_urlsafe(18)
    done_event = threading.Event()
    records: list[dict[str, Any]] = []

    def rec_shot(sid: str) -> str:
        p, ok, sz = shot(sid)
        records.append({"id": sid, "path": p, "ok": ok, "bytes": sz})
        return p

    def do_step(step: str) -> None:
        if step == "textedit_settings":
            time.sleep(2.2)
            # Open TextEdit Preferences/Settings via its top menu bar (文本编辑 -> 设置...)
            p_base = str(OUT_DIR / "_tmp_te_base.png")
            run_tm("screenshot", "--output", p_base)
            pos_app = find_ocr_item(p_base, ("文本编辑",), max_y=26)
            if pos_app:
                run_tm("click", str(pos_app[0]), str(pos_app[1]))
                time.sleep(0.6)
                p_menu = str(OUT_DIR / "_tmp_te_menu.png")
                run_tm("screenshot", "--output", p_menu)
                pos_set = find_ocr_item(p_menu, ("设置", "偏好"), min_y=28, max_y=240, max_x=320)
                if pos_set:
                    run_tm("click", str(pos_set[0]), str(pos_set[1]))
                    time.sleep(1.5)
                    p_new = rec_shot("textedit_settings_newdoc")
                    # Switch to 打开和存储 tab (second tab inside Settings window)
                    pos_tab = find_ocr_item(p_new, ("打开和存储", "打开"), min_y=60, max_y=240, max_x=900)
                    if pos_tab:
                        run_tm("click", str(pos_tab[0]), str(pos_tab[1]))
                        time.sleep(1.0)
                        rec_shot("textedit_settings_opensave")
                    # Close settings window cleanly
                    run_tm("key", "cmd+w")
                    time.sleep(0.3)
                else:
                    run_tm("key", "escape")
            Path(p_base).unlink(missing_ok=True)
            (OUT_DIR / "_tmp_te_menu.png").unlink(missing_ok=True)

        elif step == "ss_desktop_dock":
            time.sleep(2.6)
            rec_shot("ss_desktop_dock")

        elif step == "ss_displays":
            time.sleep(2.6)
            rec_shot("ss_displays")

        elif step == "ss_wallpaper":
            time.sleep(2.6)
            rec_shot("ss_wallpaper")

        elif step == "safari_file_menu":
            time.sleep(2.0)
            p_base = str(OUT_DIR / "_tmp_saf.png")
            run_tm("screenshot", "--output", p_base)
            pos = find_ocr_item(p_base, ("历史记录", "文件", "书签"), max_y=26)
            if pos:
                run_tm("click", str(pos[0]), str(pos[1]))
                time.sleep(0.7)
                rec_shot("safari_file_menu")
                run_tm("key", "escape")
                time.sleep(0.3)
            Path(p_base).unlink(missing_ok=True)

        elif step == "iterm_session_menu":
            time.sleep(2.0)
            p_base = str(OUT_DIR / "_tmp_iterm.png")
            run_tm("screenshot", "--output", p_base)
            pos = find_ocr_item(p_base, ("会话", "编辑", "Shell"), max_y=26)
            if pos:
                run_tm("click", str(pos[0]), str(pos[1]))
                time.sleep(0.7)
                rec_shot("iterm_session_menu")
                run_tm("key", "escape")
                time.sleep(0.3)
            Path(p_base).unlink(missing_ok=True)

        elif step == "finder_go_menu":
            time.sleep(1.8)
            p_base = str(OUT_DIR / "_tmp_finder.png")
            run_tm("screenshot", "--output", p_base)
            # Explicitly NEVER click 显示 (held out in blind_item2 finder_menu!)
            pos = find_ocr_item(p_base, ("前往", "文件"), max_y=26)
            if pos:
                run_tm("click", str(pos[0]), str(pos[1]))
                time.sleep(0.7)
                rec_shot("finder_go_menu")
                run_tm("key", "escape")
                time.sleep(0.3)
            Path(p_base).unlink(missing_ok=True)

        elif step == "done":
            done_event.set()

    guest_script = f"""#!/bin/bash
set -u
BASE="http://{HOST_IP}:__PORT__"
TOK="{token}"
step() {{ curl -fsS -H "X-Token: $TOK" "$BASE/step/$1" >/dev/null || echo "step fail $1"; }}

open -a TextEdit; step textedit_settings
open "x-apple.systempreferences:com.apple.Desktop-Settings.extension"; step ss_desktop_dock
open "x-apple.systempreferences:com.apple.Displays-Settings.extension"; step ss_displays
open "x-apple.systempreferences:com.apple.Wallpaper-Settings.extension"; step ss_wallpaper
open -a Safari; step safari_file_menu
open -a iTerm; step iterm_session_menu
open -a Finder; step finder_go_menu

open -a Terminal >/dev/null 2>&1 || true
step done
echo "[item2-v2-capture] ALL DONE"
"""

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:
            return

        def _auth(self) -> bool:
            if not secrets.compare_digest(self.headers.get("X-Token", ""), token):
                self.send_response(403)
                self.end_headers()
                return False
            return True

        def do_GET(self) -> None:
            if not self._auth():
                return
            if self.path == "/cap.sh":
                body = guest_script.replace("__PORT__", str(server.server_port)).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "text/x-shellscript; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            if self.path.startswith("/step/"):
                do_step(self.path[len("/step/") :])
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b"ok")
                return
            self.send_response(404)
            self.end_headers()

    server = ThreadingHTTPServer((HOST_IP, 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    port = server.server_port
    try:
        print(f"[host] item2-v2 gap capture server on http://{HOST_IP}:{port}", flush=True)
        run_tm("click", "300", "300")
        time.sleep(0.8)
        cmd_line = f'curl -fsS -H "X-Token: {token}" http://{HOST_IP}:{port}/cap.sh | bash'
        run_tm("type", cmd_line)
        time.sleep(0.5)
        run_tm("key", "return")

        finished = done_event.wait(timeout=180.0)
        ok_all = finished and len(records) >= 6 and all(r["ok"] for r in records)
        MANIFEST_PATH.write_text(
            json.dumps({"finished": finished, "count": len(records), "shots": records, "ok": ok_all}, ensure_ascii=False, indent=2) + "\n",
            encoding="utf-8",
        )
        print(f"[host] item2-v2 gap capture done: ok={ok_all} count={len(records)}", flush=True)
        return 0 if ok_all else 2
    finally:
        server.shutdown()
        server.server_close()


if __name__ == "__main__":
    raise SystemExit(main())
