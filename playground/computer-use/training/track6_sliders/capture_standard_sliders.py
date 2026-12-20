#!/usr/bin/env python3
"""Capture standard OS/desktop/form UI slider samples (Track 6).

STRICT SCOPE: Only standard macOS System Settings sliders and the local
`standard_sliders_workbench.html` fixture (Apple HIG, WAI-ARIA APG, MiniWoB++).
ZERO anti-bot / CAPTCHA / risk-control challenge sliders.
ZERO cross-app AppleScript / System Events (no Automation TCC prompts).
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
from urllib.parse import urlparse

LIB_DIR = Path(__file__).resolve().parents[1] / "common"
sys.path.insert(0, str(LIB_DIR))

import paths

OUT_DIR = paths.SAMPLES_ROOT / "raw" / "track6_sliders"
MANIFEST_PATH = OUT_DIR / "capture_track6_sliders_manifest.json"
WORKBENCH_PATH = paths.CU_ROOT / "fixtures" / "standard_sliders_workbench.html"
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


def shot(sid: str) -> tuple[str, bool, int]:
    p = OUT_DIR / f"{sid}.png"
    r = run_tm("screenshot", "--output", str(p))
    ok = r.returncode == 0 and p.is_file() and p.stat().st_size > 1000
    sz = p.stat().st_size if p.is_file() else 0
    print(f"[shot] {sid:28s}: ok={ok} bytes={sz}", flush=True)
    return str(p), ok, sz


def main() -> int:
    if not WORKBENCH_PATH.is_file():
        raise FileNotFoundError(WORKBENCH_PATH)
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    token = secrets.token_urlsafe(18)
    done_event = threading.Event()
    records: list[dict[str, Any]] = []
    workbench_html = WORKBENCH_PATH.read_bytes()

    def rec_shot(sid: str) -> str:
        p, ok, sz = shot(sid)
        records.append({"id": sid, "path": p, "ok": ok, "bytes": sz})
        return p

    def do_step(step: str) -> None:
        if step.startswith("ss_"):
            time.sleep(2.4)
            rec_shot(step)
        elif step.startswith("wb_"):
            time.sleep(2.6)
            rec_shot(step)
        elif step == "safari_close_tabs":
            time.sleep(0.4)
            for _ in range(4):
                run_tm("key", "cmd+w")
                time.sleep(0.25)
        elif step == "done":
            done_event.set()

    # Guest Safari loads the host-served local workbench directly (note: Safari URL requires no auth header)
    guest_script = """#!/bin/bash
set -u
BASE="http://__HOST__:__PORT__"
TOK="__TOK__"
step() { curl -fsS -H "X-Token: $TOK" "$BASE/step/$1" >/dev/null || echo "step fail $1"; }

open "x-apple.systempreferences:com.apple.Keyboard-Settings.extension"; step ss_keyboard_sliders
open "x-apple.systempreferences:com.apple.Mouse-Settings.extension"; step ss_mouse_sliders
open "x-apple.systempreferences:com.apple.Accessibility-Settings.extension?Seeing_Display"; step ss_accessibility_display
open "x-apple.systempreferences:com.apple.Sound-Settings.extension"; step ss_sound_sliders
open "x-apple.systempreferences:com.apple.Desktop-Settings.extension"; step ss_dock_sliders

open -a Safari "$BASE/workbench.html?view=main&theme=light"; step wb_main_light
open -a Safari "$BASE/workbench.html?view=main&theme=dark"; step wb_main_dark
open -a Safari "$BASE/workbench.html?view=extra&theme=light"; step wb_extra_light
open -a Safari "$BASE/workbench.html?view=extra&theme=dark"; step wb_extra_dark
step safari_close_tabs

open -a Terminal >/dev/null 2>&1 || true
step done
echo "[track6-sliders-capture] ALL DONE"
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
            parsed = urlparse(self.path)
            if parsed.path == "/workbench.html":
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Content-Length", str(len(workbench_html)))
                self.end_headers()
                self.wfile.write(workbench_html)
                return
            if not self._auth():
                return
            if parsed.path == "/cap.sh":
                body = (
                    guest_script
                    .replace("__HOST__", HOST_IP)
                    .replace("__PORT__", str(server.server_port))
                    .replace("__TOK__", token)
                    .encode("utf-8")
                )
                self.send_response(200)
                self.send_header("Content-Type", "text/x-shellscript; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            if parsed.path.startswith("/step/"):
                do_step(parsed.path[len("/step/") :])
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
        print(f"[host] track6 slider capture server on http://{HOST_IP}:{port}", flush=True)
        r1 = run_tm("click", "300", "300")
        print(f"[host] click rc={r1.returncode} err={r1.stderr.strip()!r}", flush=True)
        time.sleep(0.8)
        cmd_line = f'curl -fsS -H "X-Token: {token}" http://{HOST_IP}:{port}/cap.sh | bash'
        r2 = run_tm("type", cmd_line)
        print(f"[host] type rc={r2.returncode} err={r2.stderr.strip()!r}", flush=True)
        time.sleep(0.5)
        r3 = run_tm("key", "return")
        print(f"[host] key rc={r3.returncode} err={r3.stderr.strip()!r}", flush=True)

        finished = done_event.wait(timeout=180.0)
        ok_all = finished and len(records) >= 9 and all(r["ok"] for r in records)
        MANIFEST_PATH.write_text(
            json.dumps({"finished": finished, "count": len(records), "shots": records, "ok": ok_all}, ensure_ascii=False, indent=2) + "\n",
            encoding="utf-8",
        )
        print(f"[host] track6 slider capture done: ok={ok_all} count={len(records)}", flush=True)
        return 0 if ok_all else 2
    finally:
        server.shutdown()
        server.server_close()


if __name__ == "__main__":
    raise SystemExit(main())
