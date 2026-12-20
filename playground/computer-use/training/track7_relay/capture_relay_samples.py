#!/usr/bin/env python3
"""Capture Track 7 Cross-App Copy -> Prefix -> Send samples in guest Safari.

Captures:
  - 5 style pairs (idle + copied):
      train_copy (6): chatgpt_light, obsidian_code_light, antigravity_pill_light
      val_copy (2):   chatgpt_dark
      blind_copy (2): clipboard_dark (unseen style + dark theme!)
  - 1 Target App B reference frame: tgt_chat_light.png

Uses proven zero-TCC host HTTP server + Terminal Dock icon (840, 768) + `open -a Safari`.
NEVER uses `cmd+tab` or cross-app AppleScript.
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

OUT_DIR = paths.SAMPLES_ROOT / "raw" / "track7_relay"
MANIFEST_PATH = OUT_DIR / "capture_track7_relay_manifest.json"
SRC_HTML = paths.CU_ROOT / "fixtures" / "relay_source_app_a.html"
TGT_HTML = paths.CU_ROOT / "fixtures" / "relay_target_app_b.html"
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
    print(f"[shot] {sid:32s}: ok={ok} bytes={sz}", flush=True)
    return str(p), ok, sz


def main() -> int:
    assert SRC_HTML.is_file() and TGT_HTML.is_file()
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    src_bytes = SRC_HTML.read_bytes()
    tgt_bytes = TGT_HTML.read_bytes()
    token = secrets.token_urlsafe(16)
    done_event = threading.Event()
    records: list[dict[str, Any]] = []

    def rec_shot(sid: str) -> None:
        p, ok, sz = shot(sid)
        records.append({"id": sid, "path": p, "ok": ok, "bytes": sz})

    def do_step(step: str) -> None:
        if step == "close_tabs":
            for _ in range(11):
                run_tm("key", "cmd+w")
                time.sleep(0.18)
        elif step == "done":
            done_event.set()
        else:
            time.sleep(2.0)
            rec_shot(step)

    pairs = [
        ("chatgpt_light", "src_chatgpt_light"),
        ("obsidian_code_light", "src_obsidian_code_light"),
        ("antigravity_pill_light", "src_antigravity_pill_light"),
        ("chatgpt_dark", "src_chatgpt_dark"),
        ("clipboard_dark", "src_clipboard_dark"),
    ]
    lines = [
        "#!/bin/bash",
        "set -u",
        f'BASE="http://{HOST_IP}:__PORT__"',
        f'TOK="{token}"',
        'step() { curl -fsS -H "X-Token: $TOK" "$BASE/step/$1" >/dev/null || echo "step fail $1"; }',
    ]
    for st, prefix in pairs:
        lines.append(f'open -a Safari "$BASE/app_a.html?style={st}&state=idle"; step {prefix}_idle')
        lines.append(f'open -a Safari "$BASE/app_a.html?style={st}&state=copied"; step {prefix}_copied')
    lines.append('open -a Safari "$BASE/app_b.html?theme=light"; step tgt_chat_light')
    lines.append("step close_tabs")
    lines.append("open -a Terminal >/dev/null 2>&1 || true")
    lines.append("step done")
    lines.append('echo "[track7-relay-capture] ALL DONE"')
    guest_script = "\n".join(lines) + "\n"

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:
            return

        def do_GET(self) -> None:
            parsed = urlparse(self.path)
            if parsed.path == "/app_a.html":
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Content-Length", str(len(src_bytes)))
                self.end_headers()
                self.wfile.write(src_bytes)
                return
            if parsed.path == "/app_b.html":
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Content-Length", str(len(tgt_bytes)))
                self.end_headers()
                self.wfile.write(tgt_bytes)
                return
            if not secrets.compare_digest(self.headers.get("X-Token", ""), token):
                self.send_response(403)
                self.end_headers()
                return
            if parsed.path == "/cap.sh":
                body = guest_script.replace("__PORT__", str(srv.server_port)).encode("utf-8")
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

    srv = ThreadingHTTPServer((HOST_IP, 0), Handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    try:
        print(f"[host] track7 relay capture server on http://{HOST_IP}:{srv.server_port}", flush=True)
        # Focus Terminal via Dock icon (move first so macOS Dock registers click cleanly; NEVER cmd+tab!)
        run_tm("move", "840", "768")
        time.sleep(0.3)
        run_tm("click", "840", "768")
        time.sleep(0.9)
        run_tm("click", "300", "300")
        time.sleep(0.4)
        run_tm("type", f'curl -fsS -H "X-Token: {token}" http://{HOST_IP}:{srv.server_port}/cap.sh | bash')
        time.sleep(0.4)
        run_tm("key", "return")

        finished = done_event.wait(timeout=180.0)
        ok_all = finished and len(records) == 11 and all(r["ok"] for r in records)
        MANIFEST_PATH.write_text(
            json.dumps({"finished": finished, "count": len(records), "shots": records, "ok": ok_all}, ensure_ascii=False, indent=2) + "\n",
            encoding="utf-8",
        )
        print(f"[host] track7 relay capture done: ok={ok_all} count={len(records)}", flush=True)
        return 0 if ok_all else 2
    finally:
        srv.shutdown()
        srv.server_close()


if __name__ == "__main__":
    raise SystemExit(main())
