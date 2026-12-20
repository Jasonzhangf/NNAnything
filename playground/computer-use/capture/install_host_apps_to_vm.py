#!/usr/bin/env python3
"""Stream-install 5 host macOS .app bundles into terminal-mac guest VM.

Transfers ONLY `/Applications/<Bundle>.app` bundles over an ephemeral HTTP server
bound to `192.168.64.1:0` with a random per-run `X-Token` header.
ZERO host user data (`~/Library`, `~/.config`, tokens, vaults) is copied.
ZERO duplicate `.tar` archives are written to host disk.
"""

from __future__ import annotations

import json
import os
import secrets
import shutil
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

RECEIPT_PATH = paths.resolve_result("track1_flat/host-apps-install-receipt.json")
HOST_IP = paths.DEFAULT_HOST_IP
TM_HOME = paths.TERMINAL_MAC_HOME

APPS: list[dict[str, str]] = [
    {"slug": "iterm2", "bundle": "iTerm.app"},
    {"slug": "obsidian", "bundle": "Obsidian.app"},
    {"slug": "chatgpt", "bundle": "ChatGPT.app"},
    {"slug": "antigravity", "bundle": "Antigravity.app"},
    {"slug": "qq", "bundle": "QQ.app"},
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


def build_bootstrap_script(port: int, token: str) -> str:
    lines = [
        "#!/usr/bin/env bash",
        "set -u",
        f'BASE="http://{HOST_IP}:{port}"',
        f'TOK="{token}"',
        'if [ -w /Applications ]; then DEST="/Applications"; else DEST="$HOME/Applications"; mkdir -p "$DEST"; fi',
        'echo "[install] DEST=$DEST"',
        'DF_BEFORE="$(df -h "$DEST" | tail -n 1)"',
        'echo "[install] DF_BEFORE=$DF_BEFORE"',
        "ALL_OK=1",
        'RESULTS="[]"',
    ]
    for app in APPS:
        slug = app["slug"]
        bundle = app["bundle"]
        lines.extend(
            [
                f'echo "[install] Pulling {bundle}..."',
                "T0=$(date +%s)",
                f'TMP_TAR_OK=1',
                f'if [ -e "$DEST/{bundle}" ]; then rm -rf "$DEST/{bundle}"; fi',
                f'curl -fsS -H "X-Token: $TOK" "$BASE/app/{slug}.tar" | tar -xf - -C "$DEST" || TMP_TAR_OK=0',
                "T1=$(date +%s)",
                "ELAPSED=$((T1 - T0))",
                f'EXISTS=0; [ -d "$DEST/{bundle}/Contents" ] && EXISTS=1',
                f'if [ "$TMP_TAR_OK" -eq 1 ] && [ "$EXISTS" -eq 1 ]; then',
                f'  xattr -dr com.apple.quarantine "$DEST/{bundle}" 2>/dev/null || true',
                f'  SIZE="$(du -sh "$DEST/{bundle}" 2>/dev/null | awk \'{{print $1}}\')"',
                f'  OK=true',
                f'else',
                f'  SIZE="0"',
                f'  OK=false',
                f'  ALL_OK=0',
                f'fi',
                f'echo "[install] {bundle}: ok=$OK size=$SIZE elapsed=${{ELAPSED}}s"',
                f'PAYLOAD=$(python3 -c \'import json,sys; print(json.dumps({{"slug":sys.argv[1],"bundle":sys.argv[2],"dest":sys.argv[3],"exists":sys.argv[4]=="1","tarOk":sys.argv[5]=="1","size":sys.argv[6],"elapsedSec":int(sys.argv[7])}}))\' "{slug}" "{bundle}" "$DEST" "$EXISTS" "$TMP_TAR_OK" "$SIZE" "$ELAPSED")',
                'curl -fsS -X POST -H "X-Token: $TOK" -H "Content-Type: application/json" -d "$PAYLOAD" "$BASE/progress" >/dev/null || true',
            ]
        )
    lines.extend(
        [
            'DF_AFTER="$(df -h "$DEST" | tail -n 1)"',
            'DONE_PAYLOAD=$(python3 -c \'import json,os,sys; dest=sys.argv[1]; apps=[{"slug":s,"bundle":b,"path":os.path.join(dest,b),"exists":os.path.isdir(os.path.join(dest,b,"Contents"))} for s,b in zip(sys.argv[2].split(","),sys.argv[3].split(","))]; print(json.dumps({"dest":dest,"dfBefore":sys.argv[4],"dfAfter":sys.argv[5],"ok":sys.argv[6]=="1" and all(a["exists"] for a in apps),"apps":apps}))\' "$DEST" "'
            + ",".join(a["slug"] for a in APPS)
            + '" "'
            + ",".join(a["bundle"] for a in APPS)
            + '" "$DF_BEFORE" "$DF_AFTER" "$ALL_OK")',
            'curl -fsS -X POST -H "X-Token: $TOK" -H "Content-Type: application/json" -d "$DONE_PAYLOAD" "$BASE/done" >/dev/null || true',
            'echo "[install] COMPLETE ok=$ALL_OK"',
        ]
    )
    return "\n".join(lines) + "\n"


def main() -> int:
    # Verify host bundles exist
    for app in APPS:
        src = Path("/Applications") / app["bundle"]
        if not src.is_dir():
            print(f"ERROR: Missing host bundle {src}", file=sys.stderr)
            return 1

    token = secrets.token_urlsafe(18)
    progress_log: list[dict[str, Any]] = []
    done_event = threading.Event()
    done_payload: dict[str, Any] = {}
    lock = threading.Lock()
    slug_to_bundle = {a["slug"]: a["bundle"] for a in APPS}

    # Verify host tar binary path
    tar_bin = shutil.which("tar") or "/usr/bin/tar"
    test_tar = subprocess.run([tar_bin, "--no-mac-metadata", "-cf", "-", "-T", "/dev/null"], capture_output=True)
    use_no_mac_meta = test_tar.returncode == 0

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
            if self.path == "/bootstrap.sh":
                body = build_bootstrap_script(server.server_port, token).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "text/x-shellscript; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return

            if self.path.startswith("/app/") and self.path.endswith(".tar"):
                slug = self.path[len("/app/") : -len(".tar")]
                bundle = slug_to_bundle.get(slug)
                if not bundle:
                    self.send_response(404)
                    self.end_headers()
                    return
                print(f"[host] Streaming /Applications/{bundle} ...", flush=True)
                t0 = time.monotonic()
                cmd = [tar_bin]
                if use_no_mac_meta:
                    cmd.append("--no-mac-metadata")
                cmd.extend(["-cf", "-", "-C", "/Applications", bundle])
                env = os.environ.copy()
                env["COPYFILE_DISABLE"] = "1"
                proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env)
                bytes_sent = 0
                try:
                    self.send_response(200)
                    self.send_header("Content-Type", "application/x-tar")
                    self.end_headers()
                    assert proc.stdout is not None
                    while True:
                        chunk = proc.stdout.read(1024 * 1024)
                        if not chunk:
                            break
                        self.wfile.write(chunk)
                        bytes_sent += len(chunk)
                    rc = proc.wait(timeout=30)
                    err = proc.stderr.read().decode("utf-8", "replace") if proc.stderr else ""
                    dt = time.monotonic() - t0
                    print(
                        f"[host] Streamed {bundle}: {bytes_sent / (1024*1024):.1f} MiB in {dt:.1f}s (rc={rc})"
                        + (f" stderr={err.strip()[:200]}" if err.strip() else ""),
                        flush=True,
                    )
                except Exception as exc:
                    print(f"[host] Stream error for {bundle}: {exc}", flush=True)
                    proc.kill()
                finally:
                    if proc.poll() is None:
                        proc.kill()
                        proc.wait(timeout=5)
                return

            self.send_response(404)
            self.end_headers()

        def do_POST(self) -> None:
            if not self._check_auth():
                return
            length = int(self.headers.get("Content-Length", "0"))
            raw = self.rfile.read(length) if length > 0 else b"{}"
            try:
                data = json.loads(raw.decode("utf-8"))
            except Exception:
                data = {"raw": raw.decode("utf-8", "replace")}
            if self.path == "/progress":
                with lock:
                    progress_log.append(data)
                print(f"[guest-progress] {json.dumps(data, ensure_ascii=False)}", flush=True)
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b"ok")
                return
            if self.path == "/done":
                with lock:
                    done_payload.clear()
                    done_payload.update(data)
                done_event.set()
                print(f"[guest-done] {json.dumps(data, ensure_ascii=False)}", flush=True)
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b"ok")
                return
            self.send_response(404)
            self.end_headers()

    server = ThreadingHTTPServer((HOST_IP, 0), Handler)
    server_thread = threading.Thread(target=server.serve_forever, daemon=True)
    server_thread.start()
    port = server.server_port
    t_start = time.monotonic()

    try:
        print(f"[host] Server listening on http://{HOST_IP}:{port} (use_no_mac_meta={use_no_mac_meta})", flush=True)
        # Click inside guest Terminal window (visible at 300, 300)
        run_tm("click", "300", "300")
        time.sleep(0.3)
        cmd_line = f'curl -fsS -H "X-Token: {token}" http://{HOST_IP}:{port}/bootstrap.sh | bash'
        r_type = run_tm("type", cmd_line)
        if r_type.returncode != 0:
            print(f"ERROR typing command: {r_type.stderr}", file=sys.stderr)
            return 1
        time.sleep(0.2)
        run_tm("key", "return")

        finished = done_event.wait(timeout=600.0)
        total_sec = round(time.monotonic() - t_start, 2)
        receipt = {
            "timestamp": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
            "hostIp": HOST_IP,
            "finished": finished,
            "totalElapsedSec": total_sec,
            "useNoMacMetadata": use_no_mac_meta,
            "progress": progress_log,
            "done": done_payload,
            "ok": bool(finished and done_payload.get("ok")),
        }
        RECEIPT_PATH.write_text(json.dumps(receipt, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        print(f"[host] Wrote receipt to {RECEIPT_PATH} (ok={receipt['ok']}, elapsed={total_sec}s)", flush=True)
        return 0 if receipt["ok"] else 2
    finally:
        server.shutdown()
        server.server_close()


if __name__ == "__main__":
    raise SystemExit(main())
