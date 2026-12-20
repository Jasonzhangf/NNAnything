#!/usr/bin/env python3
"""Verify installed apps and capture unobstructed live screenshots of all 6 target apps.

Uses an ephemeral HTTP server on 192.168.64.1:0 with random X-Token and pure-bash guest
script (zero python3 calls in guest). Quits each launched app cleanly before the next.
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

import sys
_CU_LIB = str(Path(__file__).resolve().parents[1] / "training" / "common")
if _CU_LIB not in sys.path:
    sys.path.insert(0, _CU_LIB)
import paths
paths.ensure_sys_path()

OUT_DIR = paths.TRACK1_HOST_EVAL_DIR
INSTALL_RECEIPT = paths.resolve_result("track1_flat/host-apps-install-receipt.json")
CAPTURE_MANIFEST = OUT_DIR / "capture_manifest.json"
HOST_IP = paths.DEFAULT_HOST_IP
TM_HOME = paths.TERMINAL_MAC_HOME

SHOT_PLAN: list[dict[str, Any]] = [
    {
        "id": "iterm2_main",
        "app": "iTerm2",
        "group": "third_party",
        "cmd": 'open -a "$DEST/iTerm.app"',
        "waitSec": 6,
        "hostKey": None,
        "quitAfter": False,
        "quitName": "iTerm2",
    },
    {
        "id": "iterm2_find",
        "app": "iTerm2",
        "group": "third_party",
        "cmd": 'osascript -e \'tell application "iTerm2" to activate\' 2>/dev/null || open -a "$DEST/iTerm.app"',
        "waitSec": 2,
        "hostKey": "cmd+f",
        "quitAfter": True,
        "quitName": "iTerm2",
    },
    {
        "id": "obsidian_launcher",
        "app": "Obsidian",
        "group": "third_party",
        "cmd": 'open -a "$DEST/Obsidian.app"',
        "waitSec": 9,
        "hostKey": None,
        "quitAfter": True,
        "quitName": "Obsidian",
    },
    {
        "id": "chatgpt_main",
        "app": "ChatGPT",
        "group": "third_party",
        "cmd": 'open -a "$DEST/ChatGPT.app"',
        "waitSec": 9,
        "hostKey": None,
        "quitAfter": True,
        "quitName": "ChatGPT",
    },
    {
        "id": "antigravity_main",
        "app": "Antigravity",
        "group": "third_party",
        "cmd": 'open -a "$DEST/Antigravity.app"',
        "waitSec": 11,
        "hostKey": None,
        "quitAfter": True,
        "quitName": "Antigravity",
    },
    {
        "id": "qq_login",
        "app": "QQ",
        "group": "third_party",
        "cmd": 'open -a "$DEST/QQ.app"',
        "waitSec": 9,
        "hostKey": None,
        "quitAfter": True,
        "quitName": "QQ",
    },
    {
        "id": "sys_settings_appearance",
        "app": "System Settings",
        "group": "system_settings",
        "cmd": 'open "x-apple.systempreferences:com.apple.Appearance-Settings.extension"',
        "waitSec": 5,
        "hostKey": None,
        "quitAfter": False,
        "quitName": "System Settings",
    },
    {
        "id": "sys_settings_network",
        "app": "System Settings",
        "group": "system_settings",
        "cmd": 'open "x-apple.systempreferences:com.apple.Network-Settings.extension"',
        "waitSec": 4,
        "hostKey": None,
        "quitAfter": False,
        "quitName": "System Settings",
    },
    {
        "id": "sys_settings_keyboard",
        "app": "System Settings",
        "group": "system_settings",
        "cmd": 'open "x-apple.systempreferences:com.apple.Keyboard-Settings.extension"',
        "waitSec": 4,
        "hostKey": None,
        "quitAfter": True,
        "quitName": "System Settings",
    },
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
    lines = [
        "#!/usr/bin/env bash",
        "set -u",
        f'BASE="http://{HOST_IP}:{port}"',
        f'TOK="{token}"',
        'if [ -d "/Applications/iTerm.app/Contents" ]; then DEST="/Applications"; else DEST="$HOME/Applications"; fi',
        "{",
        '  echo "DEST=$DEST"',
        '  echo "DF=$(df -h "$DEST" | tail -n 1)"',
        '  for b in iTerm.app Obsidian.app ChatGPT.app Antigravity.app QQ.app; do',
        '    if [ -d "$DEST/$b/Contents" ]; then',
        '      sz=$(du -sh "$DEST/$b" 2>/dev/null | awk \'{print $1}\')',
        '      ver=$(defaults read "$DEST/$b/Contents/Info" CFBundleShortVersionString 2>/dev/null || echo "unknown")',
        '      echo "APP=$b|EXISTS=1|SIZE=$sz|VER=$ver|PATH=$DEST/$b"',
        '    else',
        '      echo "APP=$b|EXISTS=0|SIZE=0|VER=missing|PATH=$DEST/$b"',
        '    fi',
        '  done',
        '} | curl -fsS -X POST -H "X-Token: $TOK" --data-binary @- "$BASE/verify" >/dev/null',
        "# Close leftover Books splash & hide Terminal during captures",
        'osascript -e \'tell application "Books" to quit\' >/dev/null 2>&1 || true',
        'sleep 0.5',
    ]
    for shot in SHOT_PLAN:
        sid = shot["id"]
        cmd = shot["cmd"]
        wait_sec = shot["waitSec"]
        qname = shot["quitName"]
        lines.extend(
            [
                f'echo "[capture] Starting {sid}..."',
                # Hide Terminal so unobstructed app renders cleanly (except keep running)
                cmd + " >/dev/null 2>&1 || true",
                f"sleep {wait_sec}",
                f'osascript -e \'tell application "System Events" to set visible of process "Terminal" to false\' >/dev/null 2>&1 || true',
                f'sleep 0.8',
                # Block on host HTTP /shot/<id> which takes screenshot and returns "ok"
                f'curl -fsS --max-time 60 -H "X-Token: $TOK" "$BASE/shot/{sid}" >/dev/null || true',
            ]
        )
        if shot["quitAfter"]:
            lines.extend(
                [
                    f'osascript -e \'tell application "{qname}" to quit\' >/dev/null 2>&1 || true',
                    "sleep 1.2",
                    # Also ensure process terminates if it shows a save/confirm hang (only exact app name via osascript force quit? No pkill/killall!)
                ]
            )
    lines.extend(
        [
            'osascript -e \'tell application "System Events" to set visible of process "Terminal" to true\' >/dev/null 2>&1 || true',
            'open -a Terminal >/dev/null 2>&1 || true',
            'curl -fsS -X POST -H "X-Token: $TOK" -d "done" "$BASE/done" >/dev/null || true',
            'echo "[capture] ALL DONE"',
        ]
    )
    return "\n".join(lines) + "\n"


def main() -> int:
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    token = secrets.token_urlsafe(18)
    done_event = threading.Event()
    shot_map = {s["id"]: s for s in SHOT_PLAN}
    results: list[dict[str, Any]] = []
    verify_text: list[str] = []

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
            if self.path == "/capture.sh":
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
                if spec.get("hostKey"):
                    run_tm("key", spec["hostKey"])
                    time.sleep(1.0)
                out_path = OUT_DIR / f"{sid}.png"
                t0 = time.monotonic()
                r = run_tm("screenshot", "--output", str(out_path))
                dt_ms = round((time.monotonic() - t0) * 1000, 1)
                ok = r.returncode == 0 and out_path.is_file() and out_path.stat().st_size > 1000
                rec = {
                    "id": sid,
                    "app": spec["app"],
                    "group": spec["group"],
                    "path": str(out_path),
                    "ok": ok,
                    "bytes": out_path.stat().st_size if out_path.is_file() else 0,
                    "screenshotMs": dt_ms,
                    "stderr": r.stderr.strip()[:200] if not ok else "",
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
            length = int(self.headers.get("Content-Length", "0"))
            raw = self.rfile.read(length).decode("utf-8", "replace") if length > 0 else ""
            if self.path == "/verify":
                verify_text.append(raw)
                print(f"[guest-verify]\n{raw.strip()}", flush=True)
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b"ok")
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
        print(f"[host] Capture server on http://{HOST_IP}:{port}", flush=True)
        run_tm("click", "300", "300")
        time.sleep(0.3)
        cmd_line = f'curl -fsS -H "X-Token: {token}" http://{HOST_IP}:{port}/capture.sh | bash'
        r = run_tm("type", cmd_line)
        if r.returncode != 0:
            print(f"ERROR typing command: {r.stderr}", file=sys.stderr)
            return 1
        time.sleep(0.2)
        run_tm("key", "return")

        finished = done_event.wait(timeout=300.0)
        # Update install receipt cleanly if verify succeeded
        if verify_text:
            parsed_apps = []
            dest = ""
            df_line = ""
            for line in verify_text[0].splitlines():
                if line.startswith("DEST="):
                    dest = line[5:].strip()
                elif line.startswith("DF="):
                    df_line = line[3:].strip()
                elif line.startswith("APP="):
                    kv = dict(part.split("=", 1) for part in line.split("|") if "=" in part)
                    parsed_apps.append(
                        {
                            "bundle": kv.get("APP", ""),
                            "exists": kv.get("EXISTS") == "1",
                            "size": kv.get("SIZE", ""),
                            "version": kv.get("VER", ""),
                            "path": kv.get("PATH", ""),
                        }
                    )
            all_exist = len(parsed_apps) == 5 and all(a["exists"] for a in parsed_apps)
            prev = json.loads(INSTALL_RECEIPT.read_text(encoding="utf-8")) if INSTALL_RECEIPT.is_file() else {}
            prev["verifiedViaPureBash"] = True
            prev["dest"] = dest
            prev["dfAfter"] = df_line
            prev["apps"] = parsed_apps
            prev["ok"] = all_exist
            INSTALL_RECEIPT.write_text(json.dumps(prev, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")

        manifest = {
            "timestamp": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
            "finished": finished,
            "shots": results,
            "ok": finished and len(results) == len(SHOT_PLAN) and all(s["ok"] for s in results),
        }
        CAPTURE_MANIFEST.write_text(json.dumps(manifest, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        print(f"[host] Capture complete ok={manifest['ok']} ({len(results)}/{len(SHOT_PLAN)})", flush=True)
        return 0 if manifest["ok"] else 2
    finally:
        server.shutdown()
        server.server_close()


if __name__ == "__main__":
    raise SystemExit(main())
