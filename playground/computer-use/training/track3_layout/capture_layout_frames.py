#!/usr/bin/env python3
"""Capture 3 live multi-window and modal macOS Tahoe frames for pure-GUI layout evaluation.

Zero Automation-TCC calls (no cross-app `tell application ... set bounds` or System Events).
Pure `open -a` + local `osascript -e 'display alert ...'` served over 192.168.64.1:0 with X-Token.
"""

from __future__ import annotations

import json
import os
import secrets
import subprocess
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import sys
_CU_LIB = str(Path(__file__).resolve().parents[1] / "common")
if _CU_LIB not in sys.path:
    sys.path.insert(0, _CU_LIB)
import paths
paths.ensure_sys_path()

OUT_DIR = paths.TRACK3_LAYOUT_FRAMES_DIR
MANIFEST_PATH = OUT_DIR / "capture_layout_manifest.json"
HOST_IP = paths.DEFAULT_HOST_IP
TM_HOME = paths.TERMINAL_MAC_HOME
SHOT_IDS = [
    "multi_finder_syssettings",
    "multi_safari_iterm",
    "modal_alert_over_finder",
]


def run_tm(*args: str) -> subprocess.CompletedProcess[str]:
    env = {**os.environ, "TERMINAL_MAC_HOME": TM_HOME}
    return subprocess.run(
        ["terminal-mac", "action", "default", *args],
        capture_output=True,
        text=True,
        env=env,
        timeout=30,
    )


def build_guest_script(port: int, token: str) -> str:
    return f"""#!/bin/bash
set -u
BASE="http://{HOST_IP}:{port}"
TOK="{token}"

shot() {{
  local sid="$1"
  curl -fsS -H "X-Token: $TOK" "$BASE/shot/$sid" >/dev/null || echo "shot fail $sid"
}}

# 1. Multi-window: Finder (background) + System Settings (foreground)
open -a Finder
sleep 0.8
open "x-apple.systempreferences:com.apple.Network-Settings.extension"
sleep 2.8
shot "multi_finder_syssettings"

# 2. Multi-window: Safari (background) + iTerm (foreground)
open -a Safari
sleep 2.2
open -a iTerm
sleep 2.6
shot "multi_safari_iterm"

# 3. Modal NSAlert over Finder (foreground alert on top of open Finder window)
open -a Finder
sleep 1.2
osascript -e 'display alert "确认导出当前目录配置？" message "此操作将写入本地配置快照。" buttons {{"取消", "拒绝", "确认"}} default button "确认"' >/dev/null 2>&1 &
ALERT_PID=$!
sleep 1.5
shot "modal_alert_over_finder"
kill "$ALERT_PID" >/dev/null 2>&1 || true
wait "$ALERT_PID" >/dev/null 2>&1 || true
sleep 0.4

# Bring Terminal back to front cleanly
open -a Terminal >/dev/null 2>&1 || true
curl -fsS -X POST -H "X-Token: $TOK" -d "done" "$BASE/done" >/dev/null || true
echo "[layout-capture] ALL DONE"
"""


def main() -> int:
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    token = secrets.token_urlsafe(18)
    done_event = threading.Event()
    results: list[dict[str, Any]] = []

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:
            return

        def _check_auth(self) -> bool:
            if not secrets.compare_digest(self.headers.get("X-Token", ""), token):
                self.send_response(403)
                self.end_headers()
                return False
            return True

        def do_GET(self) -> None:
            if not self._check_auth():
                return
            if self.path == "/layout.sh":
                body = build_guest_script(server.server_port, token).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "text/x-shellscript; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            if self.path.startswith("/shot/"):
                sid = self.path[len("/shot/") :]
                if sid not in SHOT_IDS:
                    self.send_response(404)
                    self.end_headers()
                    return
                out_path = OUT_DIR / f"{sid}.png"
                t0 = time.monotonic()
                r = run_tm("screenshot", "--output", str(out_path))
                dt_ms = round((time.monotonic() - t0) * 1000, 1)
                ok = r.returncode == 0 and out_path.is_file() and out_path.stat().st_size > 1000
                rec = {
                    "id": sid,
                    "path": str(out_path),
                    "ok": ok,
                    "bytes": out_path.stat().st_size if out_path.is_file() else 0,
                    "screenshotMs": dt_ms,
                }
                results.append(rec)
                print(f"[shot] {sid:28s}: ok={ok} bytes={rec['bytes']} ({dt_ms} ms)", flush=True)
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b"ok")
                return
            self.send_response(404)
            self.end_headers()

        def do_POST(self) -> None:
            if not self._check_auth():
                return
            if self.path == "/done":
                done_event.set()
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
        print(f"[host] layout capture server on http://{HOST_IP}:{port}", flush=True)
        run_tm("click", "300", "300")
        time.sleep(0.8)
        cmd_line = f'curl -fsS -H "X-Token: {token}" http://{HOST_IP}:{port}/layout.sh | bash'
        rt = run_tm("type", cmd_line)
        print(f"[host] type rc={rt.returncode}", flush=True)
        time.sleep(0.5)
        run_tm("key", "return")

        finished = done_event.wait(timeout=60.0)
        manifest = {
            "timestamp": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
            "finished": finished,
            "shots": results,
            "ok": finished and len(results) == len(SHOT_IDS) and all(s["ok"] for s in results),
        }
        MANIFEST_PATH.write_text(json.dumps(manifest, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        print(f"[host] Complete ok={manifest['ok']} ({len(results)}/{len(SHOT_IDS)})", flush=True)
        return 0 if manifest["ok"] else 2
    finally:
        server.shutdown()
        server.server_close()


if __name__ == "__main__":
    raise SystemExit(main())
