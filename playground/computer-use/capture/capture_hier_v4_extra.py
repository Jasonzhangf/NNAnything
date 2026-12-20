#!/usr/bin/env python3
"""Capture 8 targeted compact-card / multi-button / rich-splash HTML UIs in guest Safari for hier-v4.

Zero leakage: NEVER touches Contacts, WeChat, or either blind holdout app state.
Pure-bash guest script via ephemeral 192.168.64.1:0 HTTP server with random X-Token.
Cleans up /tmp/nn_train_v4_ui and quits Safari cleanly.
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

OUT_DIR = paths.TRACK2_HIER_EXTRA_ROOT / "v4_extra"
MANIFEST_PATH = OUT_DIR / "capture_hier_v4_manifest.json"
HOST_IP = paths.DEFAULT_HOST_IP
TM_HOME = paths.TERMINAL_MAC_HOME

HTML_PAGES: dict[str, str] = {
    "compact_login_blue.html": """<!doctype html><html><head><meta charset="utf-8"><style>
body{margin:0;height:100vh;display:flex;align-items:center;justify-content:center;background:#dce4ee;font-family:-apple-system,sans-serif}
.card{width:320px;height:450px;border-radius:16px;background:linear-gradient(180deg,#dff0ff 0%,#ecf3fb 55%,#f6f8fc 100%);box-shadow:0 16px 40px rgba(0,0,0,.15);display:flex;flex-direction:column;align-items:center;padding:40px 30px 22px;box-sizing:border-box}
.logo{width:58px;height:58px;border-radius:14px;background:#1e88e5;color:#fff;font-size:26px;font-weight:700;display:flex;align-items:center;justify-content:center;margin-bottom:28px}
.inp{width:100%;height:40px;border-radius:10px;border:none;background:#fff;padding:0 14px;font-size:14px;color:#333;box-sizing:border-box;margin-bottom:12px;text-align:center}
.btn{width:100%;height:40px;border-radius:10px;border:none;background:#8ecbfc;color:#fff;font-size:15px;font-weight:500;margin-top:20px}
.links{margin-top:auto;font-size:13px;color:#2b85f6;display:flex;gap:14px}
.sep{color:#cfd6df}
</style></head><body><div class="card"><div class="logo">S</div>
<input class="inp" placeholder="输入手机号或账号" /><input class="inp" type="password" placeholder="输入登录密码" />
<button class="btn">登录</button>
<div class="links"><span>找回密码</span><span class="sep">|</span><span>注册</span></div>
</div></body></html>""",
    "compact_login_mint.html": """<!doctype html><html><head><meta charset="utf-8"><style>
body{margin:0;height:100vh;display:flex;align-items:center;justify-content:center;background:#dde5e3;font-family:-apple-system,sans-serif}
.card{width:350px;height:440px;border-radius:16px;background:linear-gradient(180deg,#e1f3ec 0%,#eff5f3 60%,#f7f9f8 100%);box-shadow:0 16px 40px rgba(0,0,0,.14);display:flex;flex-direction:column;align-items:center;padding:38px 34px 22px;box-sizing:border-box}
.logo{width:56px;height:56px;border-radius:50%;background:#18a058;color:#fff;font-size:24px;display:flex;align-items:center;justify-content:center;margin-bottom:26px}
.inp{width:100%;height:40px;border-radius:10px;border:none;background:#fff;padding:0 14px;font-size:14px;color:#333;box-sizing:border-box;margin-bottom:12px;text-align:center}
.btn{width:100%;height:40px;border-radius:10px;border:none;background:#44c77f;color:#fff;font-size:15px;font-weight:500;margin-top:20px}
.links{margin-top:auto;font-size:13px;color:#1b8a52;display:flex;gap:14px}
.sep{color:#cfd9d4}
</style></head><body><div class="card"><div class="logo">M</div>
<input class="inp" placeholder="输入邮箱地址" /><input class="inp" type="password" placeholder="输入密码" />
<button class="btn">登录</button>
<div class="links"><span>短信登录</span><span class="sep">|</span><span>新用户注册</span></div>
</div></body></html>""",
    "compact_login_dark.html": """<!doctype html><html><head><meta charset="utf-8"><style>
body{margin:0;height:100vh;display:flex;align-items:center;justify-content:center;background:#101216;font-family:-apple-system,sans-serif;color:#eef0f4}
.card{width:380px;height:440px;border-radius:16px;background:#1c1f26;border:1px solid #2e3340;box-shadow:0 20px 50px rgba(0,0,0,.5);display:flex;flex-direction:column;align-items:center;padding:38px 34px 26px;box-sizing:border-box}
h2{margin:0 0 22px;font-size:20px;font-weight:600}
.inp{width:100%;height:38px;border-radius:9px;border:1px solid #3a4152;background:#14171d;color:#eef0f4;padding:0 12px;font-size:13px;box-sizing:border-box;margin-bottom:12px}
.btn{width:100%;height:38px;border-radius:19px;border:none;background:#2f7bf6;color:#fff;font-size:14px;font-weight:500;margin-top:16px}
.sso{margin-top:20px;font-size:13px;color:#7f8899}
.foot{margin-top:auto;font-size:12px;color:#5c6475}
</style></head><body><div class="card">
<h2>Sign in to Workspace</h2>
<input class="inp" placeholder="Work email" /><input class="inp" type="password" placeholder="Password" />
<button class="btn">Continue</button>
<div class="sso">Use enterprise SSO</div>
<div class="foot">Having trouble? Contact admin</div>
</div></body></html>""",
    "compact_login_val.html": """<!doctype html><html><head><meta charset="utf-8"><style>
body{margin:0;height:100vh;display:flex;align-items:center;justify-content:center;background:#e4e2ee;font-family:-apple-system,sans-serif}
.card{width:340px;height:450px;border-radius:16px;background:linear-gradient(180deg,#ece8ff 0%,#f2f0fa 58%,#f8f7fc 100%);box-shadow:0 16px 40px rgba(0,0,0,.14);display:flex;flex-direction:column;align-items:center;padding:40px 32px 24px;box-sizing:border-box}
.logo{width:56px;height:56px;border-radius:14px;background:#7c5cff;color:#fff;font-size:24px;display:flex;align-items:center;justify-content:center;margin-bottom:26px}
.inp{width:100%;height:40px;border-radius:10px;border:none;background:#fff;padding:0 14px;font-size:14px;color:#333;box-sizing:border-box;margin-bottom:12px;text-align:center}
.btn{width:100%;height:40px;border-radius:10px;border:none;background:#7c5cff;color:#fff;font-size:15px;font-weight:500;margin-top:20px}
.links{margin-top:auto;font-size:13px;color:#6c4fe8;display:flex;gap:14px}
.sep{color:#d5d0e6}
</style></head><body><div class="card"><div class="logo">V</div>
<input class="inp" placeholder="输入用户名" /><input class="inp" type="password" placeholder="输入密码" />
<button class="btn">继续登录</button>
<div class="links"><span>忘记密码</span><span class="sep">|</span><span>创建账号</span></div>
</div></body></html>""",
    "compact_modal_later_enable.html": """<!doctype html><html><head><meta charset="utf-8"><style>
body{margin:0;height:100vh;display:flex;align-items:center;justify-content:center;background:#cdd3dc;font-family:-apple-system,sans-serif}
.dlg{width:360px;height:380px;border-radius:18px;background:#fff;box-shadow:0 18px 46px rgba(0,0,0,.18);padding:34px 28px 24px;box-sizing:border-box;display:flex;flex-direction:column;align-items:center;text-align:center}
.hero{width:180px;height:110px;border-radius:14px;background:linear-gradient(135deg,#eef3fa,#dde6f4);margin-bottom:24px;border:1px solid #e2e8f0}
h3{margin:0 0 10px;font-size:18px;color:#1b1f24}
p{margin:0;font-size:13px;color:#636b78;line-height:1.5}
.btns{margin-top:auto;width:100%;display:flex;justify-content:flex-end;gap:10px}
.b{height:30px;border-radius:8px;border:none;font-size:13px;padding:0 14px}
.gray{background:#e9ecf1;color:#2c323b}
.blue{background:#0a7aff;color:#fff;font-weight:500}
</style></head><body><div class="dlg"><div class="hero"></div>
<h3>开启实时同步提醒</h3><p>任务状态完成或出现变化时，将自动在桌面右下角推送提示。</p>
<div class="btns"><button class="b gray">以后</button><button class="b blue">启用通知</button></div>
</div></body></html>""",
    "compact_modal_triple_save.html": """<!doctype html><html><head><meta charset="utf-8"><style>
body{margin:0;height:100vh;display:flex;align-items:center;justify-content:center;background:#d1d6de;font-family:-apple-system,sans-serif}
.dlg{width:380px;height:240px;border-radius:16px;background:#fff;box-shadow:0 18px 44px rgba(0,0,0,.18);padding:28px 26px 22px;box-sizing:border-box;display:flex;flex-direction:column;text-align:center}
h3{margin:0 0 10px;font-size:17px;color:#1b1f24}
p{margin:0;font-size:13px;color:#636b78;line-height:1.5}
.btns{margin-top:auto;width:100%;display:flex;justify-content:flex-end;gap:10px}
.b{height:30px;border-radius:8px;border:none;font-size:13px;padding:0 14px}
.gray{background:#e9ecf1;color:#2c323b}
.blue{background:#0a7aff;color:#fff;font-weight:500}
</style></head><body><div class="dlg">
<h3>是否保存当前修改？</h3><p>关闭前如不保存，未写入磁盘的编辑内容将会丢失。</p>
<div class="btns"><button class="b gray">不保存</button><button class="b gray">取消</button><button class="b blue">存储</button></div>
</div></body></html>""",
    "splash_dark_photo_blue.html": """<!doctype html><html><head><meta charset="utf-8"><style>
body{margin:0;height:100vh;display:flex;align-items:center;justify-content:center;background:#0e1014;font-family:-apple-system,sans-serif}
.card{width:640px;height:520px;border-radius:18px;background:radial-gradient(circle at 25% 28%,#5e636e 0%,#262930 42%,#0b0c0f 85%);box-shadow:0 24px 60px rgba(0,0,0,.55);display:flex;flex-direction:column;align-items:center;justify-content:flex-end;padding:34px 40px;box-sizing:border-box;position:relative;overflow:hidden}
.tile1{position:absolute;top:40px;left:70px;width:240px;height:160px;border-radius:12px;background:linear-gradient(135deg,#d6d9df,#9ea4b0);transform:rotate(-4deg);opacity:.85}
.tile2{position:absolute;top:70px;right:68px;width:220px;height:190px;border-radius:12px;background:linear-gradient(135deg,#f3e6b8,#c4b07d);transform:rotate(3deg);opacity:.82}
h1{position:relative;color:#fff;font-size:26px;margin:0 0 8px}
p{position:relative;color:#b8bec9;font-size:13px;margin:0 0 24px;text-align:center}
.cta{position:relative;width:312px;height:38px;border-radius:19px;border:none;background:#0a84ff;color:#fff;font-size:14px;font-weight:500}
</style></head><body><div class="card"><div class="tile1"></div><div class="tile2"></div>
<h1>欢迎使用创意画布</h1><p>自由排列卡片、草图与素材，随时开启团队头脑风暴。</p>
<button class="cta">继续</button></div></body></html>""",
    "splash_light_black_cta.html": """<!doctype html><html><head><meta charset="utf-8"><style>
body{margin:0;height:100vh;display:flex;align-items:center;justify-content:center;background:#dde2ea;font-family:-apple-system,sans-serif}
.card{width:440px;height:520px;border-radius:18px;background:#fff;box-shadow:0 20px 50px rgba(0,0,0,.16);display:flex;flex-direction:column;align-items:center;padding:48px 36px 36px;box-sizing:border-box;text-align:center}
.icon{width:70px;height:70px;border-radius:16px;background:linear-gradient(180deg,#ff9f2e,#ff6a00);margin-bottom:26px}
h1{margin:0 0 12px;font-size:23px;color:#111}
p{margin:0 0 18px;font-size:13px;color:#666;line-height:1.55}
.cta{margin-top:auto;width:96px;height:34px;border-radius:8px;border:none;background:#111;color:#fff;font-size:13px;font-weight:500}
</style></head><body><div class="card"><div class="icon"></div>
<h1>欢迎使用阅读空间</h1><p>随时浏览本地电子书、笔记摘录与个人书单，跨设备同步进度。</p>
<button class="cta">开始使用</button></div></body></html>""",
}

SHOT_IDS = [fn.replace(".html", "") for fn in HTML_PAGES.keys()]


def run_tm(*args: str) -> subprocess.CompletedProcess[str]:
    env = os.environ.copy()
    env["TERMINAL_MAC_HOME"] = TM_HOME
    return subprocess.run(["terminal-mac", "action", "default", *args], env=env, capture_output=True, text=True, check=False)


def build_guest_script(port: int, token: str) -> str:
    hide_except = (
        'osascript -e \'tell application "System Events" to set visible of '
        '(every process whose visible is true and name is not "Safari" and name is not "Finder") '
        "to false' >/dev/null 2>&1 || true"
    )
    lines = [
        "#!/usr/bin/env bash",
        "set -u",
        f'BASE="http://{HOST_IP}:{port}"',
        f'TOK="{token}"',
        "rm -rf /tmp/nn_train_v4_ui && mkdir -p /tmp/nn_train_v4_ui",
        "for f in " + " ".join(HTML_PAGES.keys()) + "; do",
        '  curl -fsS -H "X-Token: $TOK" "$BASE/html/$f" -o "/tmp/nn_train_v4_ui/$f"',
        "done",
        hide_except,
        "open -a /Applications/Safari.app >/dev/null 2>&1 || true",
        "sleep 2.0",
    ]
    for fn in HTML_PAGES.keys():
        sid = fn.replace(".html", "")
        lines.extend([
            f'open -a /Applications/Safari.app "file:///tmp/nn_train_v4_ui/{fn}" >/dev/null 2>&1 || true',
            "sleep 1.6",
            hide_except,
            'osascript -e \'tell application "Safari" to activate\' >/dev/null 2>&1 || true',
            "sleep 0.4",
            f'curl -fsS --max-time 30 -H "X-Token: $TOK" "$BASE/shot/{sid}" >/dev/null || true',
        ])
    lines.extend([
        'osascript -e \'with timeout of 4 seconds\' -e \'tell application "Safari" to quit\' -e \'end timeout\' >/dev/null 2>&1 || true',
        "rm -rf /tmp/nn_train_v4_ui",
        'osascript -e \'tell application "System Events" to set visible of process "Terminal" to true\' >/dev/null 2>&1 || true',
        "open -a Terminal >/dev/null 2>&1 || true",
        'curl -fsS -X POST -H "X-Token: $TOK" -d "done" "$BASE/done" >/dev/null || true',
        'echo "[hier-v4-extra] ALL DONE"',
    ])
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
            if self.path == "/hierv4.sh":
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
        print(f"[host] hier-v4 capture server on http://{HOST_IP}:{port}", flush=True)
        run_tm("click", "300", "300")
        time.sleep(0.8)
        cmd_line = f'curl -fsS -H "X-Token: {token}" http://{HOST_IP}:{port}/hierv4.sh | bash'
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
