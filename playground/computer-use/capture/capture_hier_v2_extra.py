#!/usr/bin/env python3
"""Capture 6 real-world training-only form / multi-button / splash frames for hierarchical-v2.

Targets (strictly tagged universal_train_v4 — NEVER touch blind holdouts or Contacts!):
  1. textedit_save_sheet.png     (Save sheet: text_input + 取消 + 存储)
  2. sys_settings_signin.png     (Apple Account sign-in form — zero credentials entered!)
  3. obsidian_create_vault.png   (Electron dark Create Vault form: text_input + Back/Browse/Create)
  4. appstore_welcome.png        (Native splash/CTA)
  5. mail_welcome.png            (Mail provider chooser: list_item + 取消/继续)
  6. music_welcome.png           (Native splash/CTA)

Pure-bash guest script via ephemeral 192.168.64.1:0 HTTP server with random X-Token.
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
_CU_LIB = str(Path(__file__).resolve().parents[1] / "training" / "common")
if _CU_LIB not in sys.path:
    sys.path.insert(0, _CU_LIB)
import paths
paths.ensure_sys_path()

OUT_DIR = paths.TRACK2_HIER_EXTRA_ROOT / "v2_extra"
MANIFEST_PATH = OUT_DIR / "capture_hier_v2_manifest.json"
HOST_IP = paths.DEFAULT_HOST_IP
TM_HOME = paths.TERMINAL_MAC_HOME

SHOTS: list[dict[str, Any]] = [
    {"id": "textedit_save_sheet", "app": "TextEdit", "hostAction": [("key", "cmd+n"), ("sleep", "0.8"), ("type", "a"), ("sleep", "0.4"), ("key", "cmd+s"), ("sleep", "1.2")]},
    {"id": "textedit_cleanup", "app": "TextEdit", "hostAction": [("key", "escape"), ("sleep", "0.4"), ("key", "cmd+q"), ("sleep", "0.6")], "skipSave": True},
    {"id": "sys_settings_signin", "app": "System Settings", "hostAction": [("click", "345", "190"), ("sleep", "2.8")]},
    {"id": "sys_settings_dismiss", "app": "System Settings", "hostAction": [("key", "escape"), ("sleep", "0.4")], "skipSave": True},
    {"id": "obsidian_create_vault", "app": "Obsidian", "hostAction": [("click", "954", "397"), ("sleep", "1.5")]},
    {"id": "appstore_welcome", "app": "App Store", "hostAction": None},
    {"id": "mail_welcome", "app": "Mail", "hostAction": None},
    {"id": "music_welcome", "app": "Music", "hostAction": None},
]


def run_tm(*args: str) -> subprocess.CompletedProcess[str]:
    env = os.environ.copy()
    env["TERMINAL_MAC_HOME"] = TM_HOME
    return subprocess.run(
        ["terminal-mac", "action", "default", *args],
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )


def build_guest_script(port: int, token: str) -> str:
    hide_except = (
        'osascript -e \'tell application "System Events" to set visible of '
        '(every process whose visible is true and name is not "{keep}" and name is not "Finder") '
        "to false' >/dev/null 2>&1 || true"
    )
    lines = [
        "#!/usr/bin/env bash",
        "set -u",
        f'BASE="http://{HOST_IP}:{port}"',
        f'TOK="{token}"',
        # 1. TextEdit Save sheet
        hide_except.format(keep="TextEdit"),
        "open -a /System/Applications/TextEdit.app >/dev/null 2>&1 || true",
        "sleep 2.5",
        hide_except.format(keep="TextEdit"),
        'osascript -e \'tell application "TextEdit" to activate\' >/dev/null 2>&1 || true',
        "sleep 0.6",
        'curl -fsS --max-time 30 -H "X-Token: $TOK" "$BASE/shot/textedit_save_sheet" >/dev/null || true',
        'curl -fsS --max-time 30 -H "X-Token: $TOK" "$BASE/shot/textedit_cleanup" >/dev/null || true',
        'osascript -e \'with timeout of 4 seconds\' -e \'tell application "TextEdit" to quit saving no\' -e \'end timeout\' >/dev/null 2>&1 || true',
        "sleep 0.8",
        # 2. System Settings Apple Account Sign-In form (ZERO credentials entered)
        hide_except.format(keep="System Settings"),
        'open "x-apple.systempreferences:com.apple.systempreferences.AppleIDSettings" >/dev/null 2>&1 || true',
        "sleep 3.5",
        hide_except.format(keep="System Settings"),
        'osascript -e \'tell application "System Settings" to activate\' >/dev/null 2>&1 || true',
        "sleep 0.6",
        'curl -fsS --max-time 30 -H "X-Token: $TOK" "$BASE/shot/sys_settings_signin" >/dev/null || true',
        'curl -fsS --max-time 30 -H "X-Token: $TOK" "$BASE/shot/sys_settings_dismiss" >/dev/null || true',
        'osascript -e \'tell application "System Settings" to quit\' >/dev/null 2>&1 || true',
        "sleep 0.8",
        # 3. Obsidian Create Vault form (ensure launcher opens with no obsidian.json)
        'rm -f "$HOME/Library/Application Support/obsidian/obsidian.json" >/dev/null 2>&1 || true',
        hide_except.format(keep="Obsidian"),
        "open -a /Applications/Obsidian.app >/dev/null 2>&1 || true",
        "sleep 6.5",
        hide_except.format(keep="Obsidian"),
        'osascript -e \'tell application "Obsidian" to activate\' >/dev/null 2>&1 || true',
        "sleep 0.8",
        'curl -fsS --max-time 30 -H "X-Token: $TOK" "$BASE/shot/obsidian_create_vault" >/dev/null || true',
        'osascript -e \'with timeout of 5 seconds\' -e \'tell application "Obsidian" to quit\' -e \'end timeout\' >/dev/null 2>&1 || true',
        "sleep 1.0",
        # 4. App Store welcome
        hide_except.format(keep="App Store"),
        'open -a "/System/Applications/App Store.app" >/dev/null 2>&1 || true',
        "sleep 4.5",
        hide_except.format(keep="App Store"),
        'osascript -e \'tell application "App Store" to activate\' >/dev/null 2>&1 || true',
        "sleep 0.8",
        'curl -fsS --max-time 30 -H "X-Token: $TOK" "$BASE/shot/appstore_welcome" >/dev/null || true',
        'osascript -e \'with timeout of 5 seconds\' -e \'tell application "App Store" to quit\' -e \'end timeout\' >/dev/null 2>&1 || true',
        "sleep 0.8",
        # 5. Mail welcome / provider chooser
        hide_except.format(keep="Mail"),
        "open -a /System/Applications/Mail.app >/dev/null 2>&1 || true",
        "sleep 4.5",
        hide_except.format(keep="Mail"),
        'osascript -e \'tell application "Mail" to activate\' >/dev/null 2>&1 || true',
        "sleep 0.8",
        'curl -fsS --max-time 30 -H "X-Token: $TOK" "$BASE/shot/mail_welcome" >/dev/null || true',
        'osascript -e \'with timeout of 5 seconds\' -e \'tell application "Mail" to quit\' -e \'end timeout\' >/dev/null 2>&1 || true',
        "sleep 0.8",
        # 6. Music welcome
        hide_except.format(keep="Music"),
        "open -a /System/Applications/Music.app >/dev/null 2>&1 || true",
        "sleep 4.5",
        hide_except.format(keep="Music"),
        'osascript -e \'tell application "Music" to activate\' >/dev/null 2>&1 || true',
        "sleep 0.8",
        'curl -fsS --max-time 30 -H "X-Token: $TOK" "$BASE/shot/music_welcome" >/dev/null || true',
        'osascript -e \'with timeout of 5 seconds\' -e \'tell application "Music" to quit\' -e \'end timeout\' >/dev/null 2>&1 || true',
        "sleep 0.8",
        # Restore Terminal
        'osascript -e \'tell application "System Events" to set visible of process "Terminal" to true\' >/dev/null 2>&1 || true',
        "open -a Terminal >/dev/null 2>&1 || true",
        'curl -fsS -X POST -H "X-Token: $TOK" -d "done" "$BASE/done" >/dev/null || true',
        'echo "[hier-v2-extra] ALL DONE"',
    ]
    return "\n".join(lines) + "\n"


def main() -> int:
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    token = secrets.token_urlsafe(18)
    done_event = threading.Event()
    shot_map = {s["id"]: s for s in SHOTS}
    results: list[dict[str, Any]] = []

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:
            return

        def _check_auth(self) -> bool:
            got = self.headers.get("X-Token", "")
            if not secrets.compare_digest(got, token):
                self.send_response(403)
                self.end_headers()
                return False
            return True

        def do_GET(self) -> None:
            if not self._check_auth():
                return
            if self.path == "/hierv2.sh":
                body = build_guest_script(server.server_port, token).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "text/x-shellscript; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            if self.path.startswith("/shot/"):
                sid = self.path[len("/shot/") :]
                spec = shot_map.get(sid)
                if not spec:
                    self.send_response(404)
                    self.end_headers()
                    return
                if spec.get("hostAction"):
                    for step in spec["hostAction"]:
                        if step[0] == "sleep":
                            time.sleep(float(step[1]))
                        else:
                            run_tm(*step)
                if not spec.get("skipSave"):
                    out_path = OUT_DIR / f"{sid}.png"
                    t0 = time.monotonic()
                    r = run_tm("screenshot", "--output", str(out_path))
                    dt_ms = round((time.monotonic() - t0) * 1000, 1)
                    ok = r.returncode == 0 and out_path.is_file() and out_path.stat().st_size > 1000
                    rec = {
                        "id": sid,
                        "app": spec["app"],
                        "path": str(out_path),
                        "ok": ok,
                        "bytes": out_path.stat().st_size if out_path.is_file() else 0,
                        "screenshotMs": dt_ms,
                    }
                    results.append(rec)
                    print(f"[shot] {sid}: ok={ok} bytes={rec['bytes']} ({dt_ms} ms)", flush=True)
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
        print(f"[host] hier-v2 capture server on http://{HOST_IP}:{port}", flush=True)
        run_tm("click", "300", "300")
        time.sleep(0.8)
        cmd_line = f'curl -fsS -H "X-Token: {token}" http://{HOST_IP}:{port}/hierv2.sh | bash'
        rt = run_tm("type", cmd_line)
        print(f"[host] type rc={rt.returncode} err={rt.stderr.strip()[:120]}", flush=True)
        time.sleep(0.5)
        rr = run_tm("key", "return")
        print(f"[host] return rc={rr.returncode} err={rr.stderr.strip()[:120]}", flush=True)

        finished = done_event.wait(timeout=180.0)
        expected = [s for s in SHOTS if not s.get("skipSave")]
        manifest = {
            "timestamp": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
            "finished": finished,
            "shots": results,
            "ok": finished and len(results) == len(expected) and all(s["ok"] for s in results),
        }
        MANIFEST_PATH.write_text(json.dumps(manifest, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        print(f"[host] Complete ok={manifest['ok']} ({len(results)}/{len(expected)})", flush=True)
        return 0 if manifest["ok"] else 2
    finally:
        server.shutdown()
        server.server_close()


if __name__ == "__main__":
    raise SystemExit(main())
