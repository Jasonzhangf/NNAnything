#!/usr/bin/env python3
"""Capture 16 new real-world + local-Safari training/val frames for hierarchical-v3.

Zero leakage: NEVER touches Contacts, WeChat, or either blind holdout app state.
Pure-bash guest script via ephemeral 192.168.64.1:0 HTTP server with random X-Token.
Cleans up /tmp/nn_train_ui and quits every launched test app cleanly.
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

OUT_DIR = paths.TRACK2_HIER_EXTRA_ROOT / "v3_extra"
MANIFEST_PATH = OUT_DIR / "capture_hier_v3_manifest.json"
HOST_IP = paths.DEFAULT_HOST_IP
TM_HOME = paths.TERMINAL_MAC_HOME

HTML_PAGES: dict[str, str] = {
    "form_light.html": """<!doctype html><html><head><meta charset="utf-8"><style>
body{margin:0;height:100vh;display:flex;align-items:center;justify-content:center;background:#e9eef4;font-family:-apple-system,sans-serif}
.card{width:320px;height:440px;border-radius:16px;background:linear-gradient(180deg,#e4f1ff 0%,#eef3fa 60%,#f4f6fa 100%);box-shadow:0 16px 40px rgba(0,0,0,.12);display:flex;flex-direction:column;align-items:center;padding:38px 32px 24px;box-sizing:border-box}
.avatar{width:64px;height:64px;border-radius:50%;background:#fff;box-shadow:0 4px 12px rgba(0,0,0,.08);margin-bottom:26px;display:flex;align-items:center;justify-content:center;font-size:28px}
.inp{width:100%;height:40px;border-radius:10px;border:none;background:#fff;padding:0 14px;font-size:14px;color:#333;box-sizing:border-box;margin-bottom:12px;text-align:center}
.btn{width:100%;height:41px;border-radius:10px;border:none;background:#9ed3fc;color:#fff;font-size:15px;font-weight:500;margin-top:16px}
.check{width:100%;display:flex;justify-content:space-between;font-size:12px;color:#8a94a0;margin-top:8px}
.agree{font-size:11px;color:#6c7580;margin-top:14px}
.links{margin-top:auto;font-size:13px;color:#2b85f6;display:flex;gap:14px}
.sep{color:#d0d7e0}
</style></head><body><div class="card"><div class="avatar">☁️</div>
<input class="inp" placeholder="输入账号" /><input class="inp" type="password" placeholder="输入密码" />
<div class="check"><span>○ 自动记住</span><span>○ 保存配置</span></div>
<button class="btn">登录</button>
<div class="agree">○ 已阅读并同意 服务协议 和 隐私政策</div>
<div class="links"><span>忘记密码</span><span class="sep">|</span><span>注册账号</span></div>
</div></body></html>""",
    "form_dark.html": """<!doctype html><html><head><meta charset="utf-8"><style>
body{margin:0;height:100vh;display:flex;align-items:center;justify-content:center;background:#13151a;font-family:-apple-system,sans-serif;color:#e6e8ec}
.card{width:520px;border-radius:14px;background:#1e2028;border:1px solid #303440;padding:28px 34px;box-sizing:border-box;box-shadow:0 20px 50px rgba(0,0,0,.45)}
h2{margin:0 0 6px;font-size:20px;font-weight:600}
p{margin:0 0 22px;font-size:13px;color:#8f96a3}
label{display:block;font-size:12px;color:#b3bac7;margin:12px 0 6px}
.inp{width:100%;height:36px;border-radius:8px;border:1px solid #3c4252;background:#14161c;color:#e6e8ec;padding:0 12px;font-size:13px;box-sizing:border-box}
.row{display:flex;justify-content:flex-end;gap:12px;margin-top:26px}
.sec{height:34px;padding:0 18px;border-radius:8px;border:1px solid #3c4252;background:#2a2e39;color:#e0e3ea;font-size:13px}
.pri{height:34px;padding:0 22px;border-radius:8px;border:none;background:#7c5cff;color:#fff;font-size:13px;font-weight:500}
</style></head><body><div class="card">
<h2>新建工作区</h2><p>请填写本地目录与名称以创建项目空间</p>
<label>工作区名称</label><input class="inp" placeholder="例如：my-project" />
<label>备注说明</label><input class="inp" placeholder="可选描述信息" />
<div class="row"><button class="sec">取消</button><button class="pri">创建</button></div>
</div></body></html>""",
    "modal_multi.html": """<!doctype html><html><head><meta charset="utf-8"><style>
body{margin:0;height:100vh;display:flex;align-items:center;justify-content:center;gap:48px;background:#dfe4ec;font-family:-apple-system,sans-serif}
.dlg{width:340px;border-radius:16px;background:#fff;box-shadow:0 14px 36px rgba(0,0,0,.14);padding:26px 24px 20px;box-sizing:border-box;text-align:center}
h3{margin:0 0 8px;font-size:16px;color:#1b1f24}
p{margin:0 0 22px;font-size:13px;color:#606875;line-height:1.45}
.btns{display:flex;justify-content:flex-end;gap:10px}
.b{height:30px;padding:0 16px;border-radius:8px;font-size:13px;border:none}
.gray{background:#e7eaef;color:#2c323b}
.blue{background:#0a7aff;color:#fff;font-weight:500}
.green{background:#18a058;color:#fff;font-weight:500}
</style></head><body>
<div class="dlg"><h3>启用桌面提醒？</h3><p>开启后可在后台状态变化时接收即时通知。</p>
<div class="btns"><button class="b gray">以后</button><button class="b blue">启用</button></div></div>
<div class="dlg"><h3>应用权限确认</h3><p>是否允许当前组件访问本地只读工作目录？</p>
<div class="btns"><button class="b gray">拒绝</button><button class="b gray">取消</button><button class="b green">同意</button></div></div>
</body></html>""",
    "splash_cta.html": """<!doctype html><html><head><meta charset="utf-8"><style>
body{margin:0;height:100vh;display:flex;align-items:center;justify-content:center;background:#111318;font-family:-apple-system,sans-serif}
.hero{width:640px;height:440px;border-radius:20px;background:linear-gradient(135deg,#252b3b 0%,#161a24 55%,#1f2636 100%);position:relative;overflow:hidden;box-shadow:0 24px 60px rgba(0,0,0,.5);display:flex;flex-direction:column;align-items:center;justify-content:flex-end;padding:42px;box-sizing:border-box}
.art{position:absolute;top:34px;width:440px;height:210px;border-radius:16px;background:radial-gradient(circle at 30% 40%,#4c8dff55,transparent 60%),radial-gradient(circle at 75% 60%,#9d5cff55,transparent 55%),#232938;border:1px solid #353e54}
h1{position:relative;color:#fff;font-size:28px;margin:0 0 8px}
p{position:relative;color:#a0a9ba;font-size:14px;margin:0 0 26px}
.cta{position:relative;width:320px;height:40px;border-radius:20px;border:none;background:#0a7aff;color:#fff;font-size:15px;font-weight:500}
</style></head><body><div class="hero"><div class="art"></div>
<h1>欢迎使用新版空间</h1><p>快速创建卡片、整理文档与协同视图。</p>
<button class="cta">继续</button></div></body></html>""",
}

SHOTS: list[dict[str, Any]] = [
    {"id": "sys_settings_sound", "app": "System Settings", "hostAction": None},
    {"id": "sys_settings_notifications", "app": "System Settings", "hostAction": None},
    {"id": "sys_settings_wallpaper", "app": "System Settings", "hostAction": None},
    {"id": "sys_settings_focus", "app": "System Settings", "hostAction": None},
    {"id": "finder_goto_sheet", "app": "Finder", "hostAction": [("key", "cmd+shift+g"), ("sleep", "1.0")]},
    {"id": "finder_goto_dismiss", "app": "Finder", "hostAction": [("key", "escape"), ("sleep", "0.4")], "skipSave": True},
    {"id": "finder_search", "app": "Finder", "hostAction": [("key", "cmd+f"), ("sleep", "1.0")]},
    {"id": "reminders_main", "app": "Reminders", "hostAction": None},
    {"id": "reminders_new_list", "app": "Reminders", "hostAction": [("key", "cmd+l"), ("sleep", "1.0")]},
    {"id": "reminders_dismiss", "app": "Reminders", "hostAction": [("key", "escape"), ("sleep", "0.4")], "skipSave": True},
    {"id": "tv_welcome", "app": "TV", "hostAction": None},
    {"id": "podcasts_welcome", "app": "Podcasts", "hostAction": None},
    {"id": "weather_main", "app": "Weather", "hostAction": None},
    {"id": "textedit_close_alert", "app": "TextEdit", "hostAction": [("key", "cmd+n"), ("sleep", "0.6"), ("type", "x"), ("sleep", "0.4"), ("key", "cmd+w"), ("sleep", "1.0")]},
    {"id": "textedit_dismiss", "app": "TextEdit", "hostAction": [("key", "escape"), ("sleep", "0.3")], "skipSave": True},
    {"id": "safari_form_light_card", "app": "Safari", "hostAction": None},
    {"id": "safari_form_dark_card", "app": "Safari", "hostAction": None},
    {"id": "safari_modal_multi_btns", "app": "Safari", "hostAction": None},
    {"id": "safari_splash_ctas", "app": "Safari", "hostAction": None},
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
        # 1. System Settings 4 extra panes
        hide_except.format(keep="System Settings"),
        'for pair in "sound:com.apple.Sound-Settings.extension" "notifications:com.apple.Notifications-Settings.extension" "wallpaper:com.apple.Wallpaper-Settings.extension" "focus:com.apple.Focus-Settings.extension"; do',
        '  nm="${pair%%:*}"; ext="${pair#*:}"',
        '  open "x-apple.systempreferences:$ext" >/dev/null 2>&1 || true',
        "  sleep 3.0",
        hide_except.format(keep="System Settings"),
        '  osascript -e \'tell application "System Settings" to activate\' >/dev/null 2>&1 || true',
        "  sleep 0.6",
        '  curl -fsS --max-time 30 -H "X-Token: $TOK" "$BASE/shot/sys_settings_$nm" >/dev/null || true',
        "done",
        'osascript -e \'tell application "System Settings" to quit\' >/dev/null 2>&1 || true',
        "sleep 0.6",
        # 2. Finder Go To Folder + Search
        'osascript -e \'tell application "Finder" to activate\' >/dev/null 2>&1 || true',
        "sleep 0.6",
        'curl -fsS --max-time 30 -H "X-Token: $TOK" "$BASE/shot/finder_goto_sheet" >/dev/null || true',
        'curl -fsS --max-time 30 -H "X-Token: $TOK" "$BASE/shot/finder_goto_dismiss" >/dev/null || true',
        'curl -fsS --max-time 30 -H "X-Token: $TOK" "$BASE/shot/finder_search" >/dev/null || true',
        'osascript -e \'tell application "Finder" to close every window\' >/dev/null 2>&1 || true',
        "sleep 0.4",
        # 3. Reminders main + New List
        hide_except.format(keep="Reminders"),
        "open -a /System/Applications/Reminders.app >/dev/null 2>&1 || true",
        "sleep 3.5",
        hide_except.format(keep="Reminders"),
        'osascript -e \'tell application "Reminders" to activate\' >/dev/null 2>&1 || true',
        "sleep 0.6",
        'curl -fsS --max-time 30 -H "X-Token: $TOK" "$BASE/shot/reminders_main" >/dev/null || true',
        'curl -fsS --max-time 30 -H "X-Token: $TOK" "$BASE/shot/reminders_new_list" >/dev/null || true',
        'curl -fsS --max-time 30 -H "X-Token: $TOK" "$BASE/shot/reminders_dismiss" >/dev/null || true',
        'osascript -e \'with timeout of 4 seconds\' -e \'tell application "Reminders" to quit\' -e \'end timeout\' >/dev/null 2>&1 || true',
        "sleep 0.6",
        # 4. TV, Podcasts, Weather
        'for pair in "tv_welcome:/System/Applications/TV.app:TV" "podcasts_welcome:/System/Applications/Podcasts.app:Podcasts" "weather_main:/System/Applications/Weather.app:Weather"; do',
        '  sid="${pair%%:*}"; rest="${pair#*:}"; app_p="${rest%%:*}"; app_n="${rest#*:}"',
        '  osascript -e "tell application \\"System Events\\" to set visible of (every process whose visible is true and name is not \\"$app_n\\" and name is not \\"Finder\\") to false" >/dev/null 2>&1 || true',
        '  open -a "$app_p" >/dev/null 2>&1 || true',
        "  sleep 4.0",
        '  osascript -e "tell application \\"$app_n\\" to activate" >/dev/null 2>&1 || true',
        "  sleep 0.7",
        '  curl -fsS --max-time 30 -H "X-Token: $TOK" "$BASE/shot/$sid" >/dev/null || true',
        '  osascript -e "with timeout of 4 seconds" -e "tell application \\"$app_n\\" to quit" -e "end timeout" >/dev/null 2>&1 || true',
        "  sleep 0.6",
        "done",
        # 5. TextEdit unsaved close 3-button alert
        hide_except.format(keep="TextEdit"),
        "open -a /System/Applications/TextEdit.app >/dev/null 2>&1 || true",
        "sleep 2.2",
        hide_except.format(keep="TextEdit"),
        'osascript -e \'tell application "TextEdit" to activate\' >/dev/null 2>&1 || true',
        "sleep 0.6",
        'curl -fsS --max-time 30 -H "X-Token: $TOK" "$BASE/shot/textedit_close_alert" >/dev/null || true',
        'curl -fsS --max-time 30 -H "X-Token: $TOK" "$BASE/shot/textedit_dismiss" >/dev/null || true',
        'osascript -e \'with timeout of 4 seconds\' -e \'tell application "TextEdit" to quit saving no\' -e \'end timeout\' >/dev/null 2>&1 || true',
        "sleep 0.6",
        # 6. 4 realistic local HTML/CSS UI screens in Safari (strictly train-only!)
        "rm -rf /tmp/nn_train_ui && mkdir -p /tmp/nn_train_ui",
        'for f in form_light.html form_dark.html modal_multi.html splash_cta.html; do',
        '  curl -fsS -H "X-Token: $TOK" "$BASE/html/$f" -o "/tmp/nn_train_ui/$f"',
        "done",
        hide_except.format(keep="Safari"),
        "open -a /Applications/Safari.app >/dev/null 2>&1 || true",
        "sleep 2.0",
        'for pair in "safari_form_light_card:form_light.html" "safari_form_dark_card:form_dark.html" "safari_modal_multi_btns:modal_multi.html" "safari_splash_ctas:splash_cta.html"; do',
        '  sid="${pair%%:*}"; fn="${pair#*:}"',
        '  open -a /Applications/Safari.app "file:///tmp/nn_train_ui/$fn" >/dev/null 2>&1 || true',
        "  sleep 2.0",
        hide_except.format(keep="Safari"),
        '  osascript -e \'tell application "Safari" to activate\' >/dev/null 2>&1 || true',
        "  sleep 0.5",
        '  curl -fsS --max-time 30 -H "X-Token: $TOK" "$BASE/shot/$sid" >/dev/null || true',
        "done",
        'osascript -e \'with timeout of 4 seconds\' -e \'tell application "Safari" to quit\' -e \'end timeout\' >/dev/null 2>&1 || true',
        "rm -rf /tmp/nn_train_ui",
        # Restore Terminal
        'osascript -e \'tell application "System Events" to set visible of process "Terminal" to true\' >/dev/null 2>&1 || true',
        "open -a Terminal >/dev/null 2>&1 || true",
        'curl -fsS -X POST -H "X-Token: $TOK" -d "done" "$BASE/done" >/dev/null || true',
        'echo "[hier-v3-extra] ALL DONE"',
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
                self.send_response(403); self.end_headers(); return False
            return True

        def do_GET(self) -> None:
            if not self._check_auth():
                return
            if self.path == "/hierv3.sh":
                body = build_guest_script(server.server_port, token).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "text/x-shellscript; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers(); self.wfile.write(body); return
            if self.path.startswith("/html/"):
                fn = self.path[len("/html/") :]
                html = HTML_PAGES.get(fn)
                if not html:
                    self.send_response(404); self.end_headers(); return
                body = html.encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers(); self.wfile.write(body); return
            if self.path.startswith("/shot/"):
                sid = self.path[len("/shot/") :]
                spec = shot_map.get(sid)
                if not spec:
                    self.send_response(404); self.end_headers(); return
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
                    rec = {"id": sid, "app": spec["app"], "path": str(out_path), "ok": ok, "bytes": out_path.stat().st_size if out_path.is_file() else 0, "screenshotMs": dt_ms}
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
        print(f"[host] hier-v3 capture server on http://{HOST_IP}:{port}", flush=True)
        run_tm("click", "300", "300")
        time.sleep(0.8)
        cmd_line = f'curl -fsS -H "X-Token: {token}" http://{HOST_IP}:{port}/hierv3.sh | bash'
        rt = run_tm("type", cmd_line)
        print(f"[host] type rc={rt.returncode}", flush=True)
        time.sleep(0.5)
        run_tm("key", "return")

        finished = done_event.wait(timeout=240.0)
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
