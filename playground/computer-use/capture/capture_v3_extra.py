#!/usr/bin/env python3
"""Capture 8 extra real-world third-party / Electron / System Settings frames for v3 training & blind eval.

Pure-bash guest script via ephemeral 192.168.64.1:0 HTTP server with random X-Token.
Uses only a harmless dummy Obsidian sandbox vault at /tmp/nn_obs_vault (removed after capture).
Zero host user data, zero credential logins.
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

OUT_DIR = paths.TRACK1_HOST_V3_EXTRA_DIR
MANIFEST_PATH = OUT_DIR / "capture_v3_manifest.json"
HOST_IP = paths.DEFAULT_HOST_IP
TM_HOME = paths.TERMINAL_MAC_HOME

SHOTS: list[dict[str, Any]] = [
    {"id": "sys_settings_privacy", "app": "System Settings", "hostAction": None},
    {"id": "sys_settings_displays", "app": "System Settings", "hostAction": None},
    {"id": "obsidian_workspace", "app": "Obsidian", "hostAction": None},
    {"id": "obsidian_search", "app": "Obsidian", "hostAction": [("key", "cmd+shift+f"), ("sleep", "1.2")]},
    {"id": "obsidian_settings", "app": "Obsidian", "hostAction": [("key", "cmd+comma"), ("sleep", "1.2")]},
    {"id": "qq_pwd_login", "app": "QQ", "hostAction": [("click", "601", "530"), ("sleep", "1.5")]},
    {"id": "iterm2_plain", "app": "iTerm2", "hostAction": None},
    {"id": "iterm2_prefs", "app": "iTerm2", "hostAction": [("key", "cmd+comma"), ("sleep", "1.5")]},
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
        # 1. System Settings: Privacy & Security, Displays
        hide_except.format(keep="System Settings"),
        'open "x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension" >/dev/null 2>&1 || true',
        "sleep 4",
        hide_except.format(keep="System Settings"),
        'osascript -e \'tell application "System Settings" to activate\' >/dev/null 2>&1 || true',
        "sleep 0.8",
        'curl -fsS --max-time 30 -H "X-Token: $TOK" "$BASE/shot/sys_settings_privacy" >/dev/null || true',
        'open "x-apple.systempreferences:com.apple.Displays-Settings.extension" >/dev/null 2>&1 || true',
        "sleep 3.5",
        hide_except.format(keep="System Settings"),
        'osascript -e \'tell application "System Settings" to activate\' >/dev/null 2>&1 || true',
        "sleep 0.8",
        'curl -fsS --max-time 30 -H "X-Token: $TOK" "$BASE/shot/sys_settings_displays" >/dev/null || true',
        'osascript -e \'tell application "System Settings" to quit\' >/dev/null 2>&1 || true',
        "sleep 1.0",
        # 2. Obsidian sandbox workspace + global search + settings
        'rm -rf /tmp/nn_obs_vault && mkdir -p /tmp/nn_obs_vault/.obsidian',
        'printf "# Welcome\\n\\nHarmless sandbox note for GUI evaluation.\\n" > /tmp/nn_obs_vault/Welcome.md',
        'printf "# Roadmap\\n\\n- Phase 1: Base widgets\\n- Phase 2: Third-party apps\\n" > /tmp/nn_obs_vault/Roadmap.md',
        'printf "# Notes\\n\\nSample workspace markdown file.\\n" > /tmp/nn_obs_vault/Notes.md',
        'mkdir -p "$HOME/Library/Application Support/obsidian"',
        'cat > "$HOME/Library/Application Support/obsidian/obsidian.json" <<\'EOF\'\n{"vaults":{"nn01":{"path":"/tmp/nn_obs_vault","ts":1766000000000,"open":true}}}\nEOF',
        'echo \'{"alwaysUpdateLinks":true}\' > /tmp/nn_obs_vault/.obsidian/app.json',
        hide_except.format(keep="Obsidian"),
        "open -a /Applications/Obsidian.app >/dev/null 2>&1 || true",
        "sleep 8",
        hide_except.format(keep="Obsidian"),
        'osascript -e \'tell application "Obsidian" to activate\' >/dev/null 2>&1 || true',
        "sleep 1.0",
        'curl -fsS --max-time 30 -H "X-Token: $TOK" "$BASE/shot/obsidian_workspace" >/dev/null || true',
        'curl -fsS --max-time 30 -H "X-Token: $TOK" "$BASE/shot/obsidian_search" >/dev/null || true',
        'curl -fsS --max-time 30 -H "X-Token: $TOK" "$BASE/shot/obsidian_settings" >/dev/null || true',
        'osascript -e \'with timeout of 6 seconds\' -e \'tell application "Obsidian" to quit\' -e \'end timeout\' >/dev/null 2>&1 || true',
        "sleep 1.2",
        'rm -rf /tmp/nn_obs_vault "$HOME/Library/Application Support/obsidian/obsidian.json"',
        # 3. QQ password login screen (NO credentials entered!)
        hide_except.format(keep="QQ"),
        "open -a /Applications/QQ.app >/dev/null 2>&1 || true",
        "sleep 7",
        hide_except.format(keep="QQ"),
        'osascript -e \'tell application "QQ" to activate\' >/dev/null 2>&1 || true',
        "sleep 0.8",
        'curl -fsS --max-time 30 -H "X-Token: $TOK" "$BASE/shot/qq_pwd_login" >/dev/null || true',
        'osascript -e \'with timeout of 6 seconds\' -e \'tell application "QQ" to quit\' -e \'end timeout\' >/dev/null 2>&1 || true',
        "sleep 1.2",
        # 4. iTerm2 plain window + Preferences
        hide_except.format(keep="iTerm2"),
        "open -a /Applications/iTerm.app >/dev/null 2>&1 || true",
        "sleep 4",
        hide_except.format(keep="iTerm2"),
        'osascript -e \'tell application "iTerm2" to activate\' >/dev/null 2>&1 || true',
        "sleep 0.8",
        'curl -fsS --max-time 30 -H "X-Token: $TOK" "$BASE/shot/iterm2_plain" >/dev/null || true',
        'curl -fsS --max-time 30 -H "X-Token: $TOK" "$BASE/shot/iterm2_prefs" >/dev/null || true',
        'curl -fsS --max-time 30 -H "X-Token: $TOK" "$BASE/quit_iterm" >/dev/null || true',
        "sleep 0.8",
        'osascript -e \'tell application "System Events" to set visible of process "Terminal" to true\' >/dev/null 2>&1 || true',
        "open -a Terminal >/dev/null 2>&1 || true",
        'curl -fsS -X POST -H "X-Token: $TOK" -d "done" "$BASE/done" >/dev/null || true',
        'echo "[v3-extra] ALL DONE"',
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
            if self.path == "/v3extra.sh":
                body = build_guest_script(server.server_port, token).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "text/x-shellscript; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return

            if self.path == "/quit_iterm":
                # Clean quit via Cmd+Q + confirm OK if quit sheet appears
                run_tm("key", "cmd+q")
                time.sleep(0.7)
                run_tm("click", "698", "352")
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b"ok")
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
        print(f"[host] v3-extra capture server on http://{HOST_IP}:{port}", flush=True)
        run_tm("click", "300", "300")
        time.sleep(0.6)
        run_tm("click", "300", "300")
        time.sleep(0.4)
        cmd_line = f'curl -fsS -H "X-Token: {token}" http://{HOST_IP}:{port}/v3extra.sh | bash'
        rt = run_tm("type", cmd_line)
        print(f"[host] type rc={rt.returncode} err={rt.stderr.strip()[:120]}", flush=True)
        time.sleep(0.4)
        rr = run_tm("key", "return")
        print(f"[host] return rc={rr.returncode} err={rr.stderr.strip()[:120]}", flush=True)

        finished = done_event.wait(timeout=240.0)
        manifest = {
            "timestamp": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
            "finished": finished,
            "shots": results,
            "ok": finished and len(results) == len(SHOTS) and all(s["ok"] for s in results),
        }
        MANIFEST_PATH.write_text(json.dumps(manifest, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        print(f"[host] Complete ok={manifest['ok']} ({len(results)}/{len(SHOTS)})", flush=True)
        return 0 if manifest["ok"] else 2
    finally:
        server.shutdown()
        server.server_close()


if __name__ == "__main__":
    raise SystemExit(main())
