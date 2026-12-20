#!/usr/bin/env python3
"""Capture 10 genuine native macOS Tahoe NSAlerts & native app screens strictly for train_v7.

Zero leakage: NEVER touches Contacts, WeChat, or either blind holdout app state.
Pure-bash guest script via ephemeral 192.168.64.1:0 HTTP server with random X-Token.
Cleanly dismisses every alert and quits every launched app afterward.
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

OUT_DIR = paths.TRACK2_HIER_EXTRA_ROOT / "v5_native"
MANIFEST_PATH = OUT_DIR / "capture_hier_v5_manifest.json"
HOST_IP = paths.DEFAULT_HOST_IP
TM_HOME = paths.TERMINAL_MAC_HOME

SHOT_IDS = [
    "native_alert_later_enable",
    "native_alert_triple_save",
    "native_alert_deny_allow",
    "native_dialog_input",
    "native_finder_list_selected",
    "native_notes_main",
    "native_photos_welcome",
    "native_calendar_main",
    "native_passwords_welcome",
    "native_voicememos_welcome",
]


def run_tm(*args: str) -> subprocess.CompletedProcess[str]:
    env = os.environ.copy()
    env["TERMINAL_MAC_HOME"] = TM_HOME
    return subprocess.run(["terminal-mac", "action", "default", *args], env=env, capture_output=True, text=True, check=False)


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
        # Hide background apps so NSAlerts sit cleanly on Tahoe wallpaper
        'osascript -e \'tell application "System Events" to set visible of (every process whose visible is true and name is not "Finder") to false\' >/dev/null 2>&1 || true',
        "sleep 0.5",
        # 1. Native NSAlert: 以后 + 启用通知
        'osascript -e \'display alert "开启实时通知提醒" message "当状态发生变化时自动在桌面通知。" buttons {"以后", "启用通知"} default button "启用通知"\' >/dev/null 2>&1 &',
        "PID=$!; sleep 1.4",
        f'curl -fsS --max-time 30 -H "X-Token: $TOK" "$BASE/shot/native_alert_later_enable" >/dev/null || true',
        'kill "$PID" 2>/dev/null || true; wait "$PID" 2>/dev/null || true; sleep 0.5',
        # 2. Native 3-button NSAlert: 不保存 + 取消 + 存储
        'osascript -e \'display alert "是否存储文稿修改？" message "如果不存储，最近更改将会丢失。" buttons {"不保存", "取消", "存储"} default button "存储"\' >/dev/null 2>&1 &',
        "PID=$!; sleep 1.4",
        f'curl -fsS --max-time 30 -H "X-Token: $TOK" "$BASE/shot/native_alert_triple_save" >/dev/null || true',
        'kill "$PID" 2>/dev/null || true; wait "$PID" 2>/dev/null || true; sleep 0.5',
        # 3. Native 3-button permission NSAlert: 拒绝 + 取消 + 允许
        'osascript -e \'display alert "允许访问本地文件夹？" message "此应用请求只读访问指定工作目录。" buttons {"拒绝", "取消", "允许"} default button "允许"\' >/dev/null 2>&1 &',
        "PID=$!; sleep 1.4",
        f'curl -fsS --max-time 30 -H "X-Token: $TOK" "$BASE/shot/native_alert_deny_allow" >/dev/null || true',
        'kill "$PID" 2>/dev/null || true; wait "$PID" 2>/dev/null || true; sleep 0.5',
        # 4. Native NSTextField dialog: input + 取消 + 好
        'osascript -e \'display dialog "请输入新建项目名称：" default answer "" buttons {"取消", "好"} default button "好"\' >/dev/null 2>&1 &',
        "PID=$!; sleep 1.4",
        f'curl -fsS --max-time 30 -H "X-Token: $TOK" "$BASE/shot/native_dialog_input" >/dev/null || true',
        'kill "$PID" 2>/dev/null || true; wait "$PID" 2>/dev/null || true; sleep 0.5',
        # 5. Finder List View with blue-selected list_item row
        'osascript -e \'tell application "Finder" to activate\' -e \'tell application "Finder" to open POSIX file "/Applications"\' >/dev/null 2>&1 || true',
        "sleep 1.5",
        f'curl -fsS --max-time 30 -H "X-Token: $TOK" "$BASE/finder_list_prep" >/dev/null || true',
        f'curl -fsS --max-time 30 -H "X-Token: $TOK" "$BASE/shot/native_finder_list_selected" >/dev/null || true',
        'osascript -e \'tell application "Finder" to close every window\' >/dev/null 2>&1 || true',
        "sleep 0.4",
        # 6-10. Real native macOS Tahoe apps
        'for pair in "native_notes_main:/System/Applications/Notes.app:Notes" "native_photos_welcome:/System/Applications/Photos.app:Photos" "native_calendar_main:/System/Applications/Calendar.app:Calendar" "native_passwords_welcome:/System/Applications/Passwords.app:Passwords" "native_voicememos_welcome:/System/Applications/VoiceMemos.app:VoiceMemos"; do',
        '  sid="${pair%%:*}"; rest="${pair#*:}"; app_p="${rest%%:*}"; app_n="${rest#*:}"',
        '  osascript -e "tell application \\"System Events\\" to set visible of (every process whose visible is true and name is not \\"$app_n\\" and name is not \\"Finder\\") to false" >/dev/null 2>&1 || true',
        '  open -a "$app_p" >/dev/null 2>&1 || true',
        "  sleep 4.0",
        '  osascript -e "tell application \\"$app_n\\" to activate" >/dev/null 2>&1 || true',
        "  sleep 0.8",
        '  curl -fsS --max-time 30 -H "X-Token: $TOK" "$BASE/shot/$sid" >/dev/null || true',
        '  osascript -e "with timeout of 4 seconds" -e "tell application \\"$app_n\\" to quit" -e "end timeout" >/dev/null 2>&1 || true',
        "  sleep 0.6",
        "done",
        # Restore Terminal
        'osascript -e \'tell application "System Events" to set visible of process "Terminal" to true\' >/dev/null 2>&1 || true',
        "open -a Terminal >/dev/null 2>&1 || true",
        'curl -fsS -X POST -H "X-Token: $TOK" -d "done" "$BASE/done" >/dev/null || true',
        'echo "[hier-v5-native] ALL DONE"',
    ]
    return "\n".join(lines) + "\n"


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
                self.send_response(403); self.end_headers(); return False
            return True

        def do_GET(self) -> None:
            if not self._check_auth():
                return
            if self.path == "/hierv5.sh":
                body = build_guest_script(server.server_port, token).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "text/x-shellscript; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers(); self.wfile.write(body); return
            if self.path == "/finder_list_prep":
                run_tm("key", "cmd+2")
                time.sleep(0.8)
                run_tm("key", "down")
                time.sleep(0.5)
                self.send_response(200); self.end_headers(); self.wfile.write(b"ok"); return
            if self.path.startswith("/shot/"):
                sid = self.path[len("/shot/") :]
                if sid not in SHOT_IDS:
                    self.send_response(404); self.end_headers(); return
                out_path = OUT_DIR / f"{sid}.png"
                t0 = time.monotonic()
                r = run_tm("screenshot", "--output", str(out_path))
                dt_ms = round((time.monotonic() - t0) * 1000, 1)
                ok = r.returncode == 0 and out_path.is_file() and out_path.stat().st_size > 1000
                rec = {"id": sid, "path": str(out_path), "ok": ok, "bytes": out_path.stat().st_size if out_path.is_file() else 0, "screenshotMs": dt_ms}
                results.append(rec)
                print(f"[shot] {sid:28s}: ok={ok} bytes={rec['bytes']} ({dt_ms} ms)", flush=True)
                self.send_response(200); self.end_headers(); self.wfile.write(b"ok"); return
            self.send_response(404); self.end_headers()

        def do_POST(self) -> None:
            if not self._check_auth():
                return
            if self.path == "/done":
                done_event.set(); self.send_response(200); self.end_headers(); self.wfile.write(b"ok"); return
            self.send_response(404); self.end_headers()

    server = ThreadingHTTPServer((HOST_IP, 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    port = server.server_port
    try:
        print(f"[host] hier-v5 native capture server on http://{HOST_IP}:{port}", flush=True)
        run_tm("click", "300", "300")
        time.sleep(0.8)
        cmd_line = f'curl -fsS -H "X-Token: {token}" http://{HOST_IP}:{port}/hierv5.sh | bash'
        rt = run_tm("type", cmd_line)
        print(f"[host] type rc={rt.returncode}", flush=True)
        time.sleep(0.5)
        run_tm("key", "return")

        finished = done_event.wait(timeout=180.0)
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
