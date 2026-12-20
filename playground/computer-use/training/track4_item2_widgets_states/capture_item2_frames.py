#!/usr/bin/env python3
"""Capture 15 real macOS Tahoe frames covering 4 missing widget families & explicit widget states.

ZERO cross-app AppleScript / System Events (no Automation TCC prompts!).
Uses pure `open -a`, `open "x-apple.systempreferences:..."`, and host-side OCR + `terminal-mac` clicks/keys.
"""

from __future__ import annotations

import json
import os
import subprocess
import time
from pathlib import Path
from typing import Any

import sys
_CU_LIB = str(Path(__file__).resolve().parents[1] / "common")
if _CU_LIB not in sys.path:
    sys.path.insert(0, _CU_LIB)
import paths
paths.ensure_sys_path()

OUT_DIR = paths.TRACK4_ITEM2_FRAMES_DIR
OCR_BIN = str(paths.OCR_BIN)
MANIFEST_PATH = OUT_DIR / "capture_item2_manifest.json"
TM_HOME = paths.TERMINAL_MAC_HOME

# Note: guest Terminal is brought to front first so we can run pure `open` commands via terminal-mac?
# Actually we can drive EVERY single app directly from host via Spotlight? No, pure bash via HTTP server with X-Token!
# Even simpler: run `open` commands inside guest Terminal OR run a pure-bash guest script served on 192.168.64.1:0
# where the host executes the exact OCR-guided menu clicks & hotkeys right inside the /step/ HTTP callbacks!

import secrets
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HOST_IP = paths.DEFAULT_HOST_IP


def run_tm(*args: str) -> subprocess.CompletedProcess[str]:
    env = {**os.environ, "TERMINAL_MAC_HOME": TM_HOME}
    return subprocess.run(
        ["terminal-mac", "action", "default", *args],
        capture_output=True,
        text=True,
        env=env,
        timeout=30,
    )


def ocr_items(img_path: str) -> list[dict[str, Any]]:
    out = subprocess.check_output([OCR_BIN, img_path], text=True)
    return json.loads(out).get("items", [])


def find_menubar_item(img_path: str, label: str) -> tuple[int, int] | None:
    items = ocr_items(img_path)
    for it in items:
        if float(it.get("cy", 999)) <= 26 and label in str(it.get("text", "")):
            return int(round(float(it["cx"]))), int(round(float(it["cy"])))
    return None


def shot(sid: str) -> tuple[str, bool, int]:
    p = OUT_DIR / f"{sid}.png"
    r = run_tm("screenshot", "--output", str(p))
    ok = r.returncode == 0 and p.is_file() and p.stat().st_size > 1000
    sz = p.stat().st_size if p.is_file() else 0
    print(f"[shot] {sid:22s}: ok={ok} bytes={sz}", flush=True)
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
        if step == "ss_appearance":
            time.sleep(2.4)
            rec_shot("ss_appearance")
        elif step == "ss_sound":
            time.sleep(2.4)
            rec_shot("ss_sound")
        elif step == "ss_controlcenter":
            time.sleep(2.4)
            rec_shot("ss_controlcenter")
        elif step == "ss_accessibility":
            time.sleep(2.4)
            rec_shot("ss_accessibility")
        elif step == "ss_general":
            time.sleep(2.4)
            rec_shot("ss_general")
        elif step == "ss_bluetooth":
            time.sleep(2.4)
            rec_shot("ss_bluetooth")
        elif step == "safari_seq":
            time.sleep(2.2)
            # Open 2 extra tabs so tab bar is unmistakably visible
            run_tm("key", "cmd+t")
            time.sleep(0.7)
            run_tm("key", "cmd+t")
            time.sleep(0.9)
            p_base = rec_shot("safari_multitab")
            # Click menu bar item (显示 or 编辑 or 历史记录) to capture native pull-down menu popover
            pos = find_menubar_item(p_base, "显示") or find_menubar_item(p_base, "历史记录") or find_menubar_item(p_base, "编辑")
            if pos:
                run_tm("click", str(pos[0]), str(pos[1]))
                time.sleep(0.7)
                rec_shot("safari_menu")
                run_tm("key", "escape")
                time.sleep(0.3)
        elif step == "finder_seq":
            time.sleep(1.5)
            p_base = rec_shot("finder_main")
            pos = find_menubar_item(p_base, "编辑") or find_menubar_item(p_base, "显示") or find_menubar_item(p_base, "前往")
            if pos:
                run_tm("click", str(pos[0]), str(pos[1]))
                time.sleep(0.7)
                rec_shot("finder_menu")
                run_tm("key", "escape")
                time.sleep(0.3)
        elif step == "textedit_seq":
            time.sleep(2.2)
            # If Open panel appeared, hit escape or cmd+n to open rich text editor
            run_tm("key", "escape")
            time.sleep(0.4)
            run_tm("key", "cmd+n")
            time.sleep(1.2)
            run_tm("type", "NNAnything State Check")
            time.sleep(0.5)
            p_base = rec_shot("textedit_format")
            pos = find_menubar_item(p_base, "格式") or find_menubar_item(p_base, "编辑")
            if pos:
                run_tm("click", str(pos[0]), str(pos[1]))
                time.sleep(0.7)
                rec_shot("textedit_menu")
                run_tm("key", "escape")
                time.sleep(0.3)
        elif step == "iterm_seq":
            time.sleep(2.2)
            run_tm("key", "cmd+t")
            time.sleep(0.7)
            run_tm("key", "cmd+t")
            time.sleep(0.8)
            rec_shot("iterm_multitab")
            run_tm("key", "cmd+f")
            time.sleep(0.6)
            run_tm("type", "test")
            time.sleep(0.4)
            rec_shot("iterm_find")
            run_tm("key", "escape")
        elif step == "reminders_seq":
            time.sleep(2.4)
            rec_shot("reminders_main")
        elif step == "done":
            done_event.set()

    guest_script = f"""#!/bin/bash
set -u
BASE="http://{HOST_IP}:__PORT__"
TOK="{token}"
step() {{ curl -fsS -H "X-Token: $TOK" "$BASE/step/$1" >/dev/null || echo "step fail $1"; }}

open "x-apple.systempreferences:com.apple.Appearance-Settings.extension"; step ss_appearance
open "x-apple.systempreferences:com.apple.Sound-Settings.extension"; step ss_sound
open "x-apple.systempreferences:com.apple.ControlCenter-Settings.extension"; step ss_controlcenter
open "x-apple.systempreferences:com.apple.Accessibility-Settings.extension"; step ss_accessibility
open "x-apple.systempreferences:com.apple.General-Settings.extension"; step ss_general
open "x-apple.systempreferences:com.apple.BluetoothSettings"; step ss_bluetooth

open -a Safari; step safari_seq
open -a Finder; step finder_seq
open -a TextEdit; step textedit_seq
open -a iTerm; step iterm_seq
open -a Reminders; step reminders_seq

open -a Terminal >/dev/null 2>&1 || true
step done
echo "[item2-capture] ALL DONE"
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
            if self.path == "/item2.sh":
                body = guest_script.replace("__PORT__", str(server.server_port)).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "text/x-shellscript; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            if self.path.startswith("/step/"):
                st = self.path[len("/step/") :]
                do_step(st)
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
        print(f"[host] item2 capture server on http://{HOST_IP}:{port}", flush=True)
        run_tm("click", "300", "300")
        time.sleep(0.8)
        cmd_line = f'curl -fsS -H "X-Token: {token}" http://{HOST_IP}:{port}/item2.sh | bash'
        run_tm("type", cmd_line)
        time.sleep(0.5)
        run_tm("key", "return")

        finished = done_event.wait(timeout=180.0)
        ok_all = finished and len(records) >= 12 and all(r["ok"] for r in records)
        MANIFEST_PATH.write_text(
            json.dumps({"finished": finished, "count": len(records), "shots": records, "ok": ok_all}, ensure_ascii=False, indent=2) + "\n",
            encoding="utf-8",
        )
        print(f"[host] item2 capture done: ok={ok_all} count={len(records)}", flush=True)
        return 0 if ok_all else 2
    finally:
        server.shutdown()
        server.server_close()


if __name__ == "__main__":
    raise SystemExit(main())
