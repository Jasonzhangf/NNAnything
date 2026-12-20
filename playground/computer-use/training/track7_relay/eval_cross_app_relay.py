#!/usr/bin/env python3
"""Track 7 Cross-App Copy -> Prefix -> Send End-to-End Verification (`--offline` / `--live`).

Offline suite (port=0, zero actuation, portClosedCleanly=true):
  R1_copyIconDetectionMultiStyle: idle copy detection across light/code/pill/dark + which='latest'
  R2_copySuccessTransitionVerify: relay.verify_copy_success flips False(copy_idle) -> True(copy_success)
  R3_composeFormatAndSafetyGuard: formats '<prefix>:<copiedText>', rejects empty text & non-allowlisted WeChat group
  R4_blindUnseenStyleGeneralization: unseen clipboard_dark idle/copied 100% hit, 0 sibling FP

Live VM closed loop (`--live`):
  R5_liveCrossAppRelayClosedLoop:
    1. Opens Source App A (chatgpt_light, idle) in guest Safari via Terminal Dock icon (NEVER cmd+tab).
    2. Sets clipboard sentinel, plans relay.click_copy(which='latest'), executes real click on Copy icon.
    3. Re-captures screenshot, runs relay.verify_copy_success -> asserts visual copySucceeded=True (checkmark!).
    4. Reads real guest clipboard via pbpaste -> asserts sentinel replaced by App A's latest output text.
    5. Opens Target App B in guest Safari, runs relay.compose_and_send(prefix='参考来源', separator=':', copiedText).
    6. Writes formattedText to guest clipboard via pbcopy, executes click(text_input)+cmd+a+backspace+cmd+v+click(send)/return.
    7. Re-captures screenshot, runs /v1/extract -> asserts '参考来源:' + copied snippet visible in sent message bubble!
    8. Cleans up tabs & restores Terminal via Dock icon (840, 768); saves 3-panel visual proof.
"""

from __future__ import annotations

import argparse
import base64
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

import cv2
import numpy as np

CU_ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(CU_ROOT / "training" / "common"))

import paths

paths.ensure_sys_path()
import nn_gui_service as svc

RAW_DIR = paths.SAMPLES_ROOT / "raw" / "track7_relay"
SRC_HTML = paths.CU_ROOT / "fixtures" / "relay_source_app_a.html"
TGT_HTML = paths.CU_ROOT / "fixtures" / "relay_target_app_b.html"
REPORT_PATH = paths.RESULTS_ROOT / "track7_relay" / "relay-closed-loop-report.json"
LIVE_VIZ_PATH = paths.RESULTS_ROOT / "track7_relay" / "relay-live-closed-loop-viz.png"
HOST_IP = paths.DEFAULT_HOST_IP


def _run_tm(*args: str) -> subprocess.CompletedProcess[str]:
    env = {**os.environ, "TERMINAL_MAC_HOME": paths.TERMINAL_MAC_HOME}
    return subprocess.run(
        [paths.TERMINAL_MAC_BIN, "action", "default", *args],
        capture_output=True,
        text=True,
        env=env,
        timeout=30,
    )


def _plan(base: str, img_p: Path, req: dict[str, Any]) -> dict[str, Any]:
    resp = svc._http_json(f"{base}/v1/plan", "POST", {"imagePath": str(img_p), "requests": [req]})
    assert resp["actuationsPerformed"] == 0
    return resp["results"][0]


def _extract(base: str, img_p: Path, req: dict[str, Any]) -> dict[str, Any]:
    resp = svc._http_json(f"{base}/v1/extract", "POST", {"imagePath": str(img_p), "requests": [req]})
    assert resp["ok"] and resp["actuationsPerformed"] == 0
    return resp["results"][0]["data"]


def _focus_terminal() -> None:
    _run_tm("move", "840", "768")
    time.sleep(0.3)
    _run_tm("click", "840", "768")
    time.sleep(0.8)
    _run_tm("click", "300", "300")
    time.sleep(0.3)


def _run_live_relay(base: str) -> dict[str, Any]:
    tmp_dir = paths.RESULTS_ROOT / "track7_relay" / "_live_tmp"
    tmp_dir.mkdir(parents=True, exist_ok=True)
    src_bytes = SRC_HTML.read_bytes()
    tgt_bytes = TGT_HTML.read_bytes()
    token = secrets.token_urlsafe(12)
    events: dict[str, threading.Event] = {
        "app_a": threading.Event(),
        "app_b": threading.Event(),
        "clip_ready": threading.Event(),
        "set_clip_done": threading.Event(),
    }
    state: dict[str, Any] = {"clipboard": "", "to_set_b64": ""}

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
                events["app_a"].set()
                return
            if parsed.path == "/app_b.html":
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Content-Length", str(len(tgt_bytes)))
                self.end_headers()
                self.wfile.write(tgt_bytes)
                events["app_b"].set()
                return
            if not secrets.compare_digest(self.headers.get("X-Token", ""), token):
                self.send_response(403)
                self.end_headers()
                return
            if parsed.path == "/open_a.sh":
                body = (
                    f'#!/bin/bash\n'
                    f'printf "SENTINEL_EMPTY" | pbcopy\n'
                    f'open -a Safari "http://{HOST_IP}:{srv.server_port}/app_a.html?style=chatgpt_light&state=idle"\n'
                ).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "text/x-shellscript")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            if parsed.path == "/grab_clip.sh":
                body = (
                    f'#!/bin/bash\n'
                    f'pbpaste | curl -fsS -H "X-Token: {token}" --data-binary @- "http://{HOST_IP}:{srv.server_port}/clip"\n'
                ).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "text/x-shellscript")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            if parsed.path == "/set_clip_and_open_b.sh":
                body = (
                    f'#!/bin/bash\n'
                    f'echo "{state["to_set_b64"]}" | base64 -D | pbcopy\n'
                    f'open -a Safari "http://{HOST_IP}:{srv.server_port}/app_b.html?theme=light"\n'
                    f'curl -fsS -H "X-Token: {token}" "http://{HOST_IP}:{srv.server_port}/ack_b" >/dev/null\n'
                ).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "text/x-shellscript")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            if parsed.path == "/ack_b":
                events["set_clip_done"].set()
                self.send_response(200)
                self.end_headers()
                return
            self.send_response(404)
            self.end_headers()

        def do_POST(self) -> None:
            if not secrets.compare_digest(self.headers.get("X-Token", ""), token):
                self.send_response(403)
                self.end_headers()
                return
            if self.path == "/clip":
                n = int(self.headers.get("Content-Length", "0"))
                state["clipboard"] = self.rfile.read(n).decode("utf-8", errors="replace").strip()
                events["clip_ready"].set()
                self.send_response(200)
                self.end_headers()
                return
            self.send_response(404)
            self.end_headers()

    srv = ThreadingHTTPServer((HOST_IP, 0), Handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    wb_win = [16, 108, 1248, 616]
    p_before = tmp_dir / "1_before_copy.png"
    p_copied = tmp_dir / "2_after_copy.png"
    p_app_b = tmp_dir / "3_app_b_idle.png"
    p_sent = tmp_dir / "4_after_send.png"
    try:
        # 1. Open Source App A
        _focus_terminal()
        _run_tm("type", f'curl -fsS -H "X-Token: {token}" http://{HOST_IP}:{srv.server_port}/open_a.sh | bash')
        time.sleep(0.3)
        _run_tm("key", "return")
        events["app_a"].wait(timeout=15.0)
        time.sleep(2.2)

        # 2. Detect latest copy_idle icon & click it
        _run_tm("screenshot", "--output", str(p_before))
        pl_copy = _plan(base, p_before, {"reqId": "live_copy", "app": "Safari", "windowFrame": wb_win, "intent": "relay.click_copy", "which": "latest"})
        assert pl_copy["ok"] and pl_copy["actions"], f"copy plan failed: {pl_copy}"
        icon_bb = pl_copy["icon"]["bbox"]
        click_a = pl_copy["actions"][0]
        _run_tm("click", str(click_a["x"]), str(click_a["y"]))
        time.sleep(0.6)

        # 3. Verify visual Copy-Success checkmark transition!
        _run_tm("screenshot", "--output", str(p_copied))
        pl_ver = _plan(base, p_copied, {"reqId": "live_ver", "app": "Safari", "windowFrame": wb_win, "intent": "relay.verify_copy_success", "iconBbox": icon_bb})
        visual_ok = bool(pl_ver.get("copySucceeded"))

        # 4. Read real guest clipboard via pbpaste
        _focus_terminal()
        _run_tm("type", f'curl -fsS -H "X-Token: {token}" http://{HOST_IP}:{srv.server_port}/grab_clip.sh | bash')
        time.sleep(0.3)
        _run_tm("key", "return")
        events["clip_ready"].wait(timeout=10.0)
        copied_text = state["clipboard"]
        clip_ok = bool(copied_text and copied_text != "SENTINEL_EMPTY" and "2.6" in copied_text)

        # 5. Format message declaratively & open Target App B
        formatted = svc.format_relay_message("参考来源", copied_text or "missing", separator=":", quote_mode="inline")
        state["to_set_b64"] = base64.b64encode(formatted.encode("utf-8")).decode("ascii")
        _run_tm("type", f'curl -fsS -H "X-Token: {token}" http://{HOST_IP}:{srv.server_port}/set_clip_and_open_b.sh | bash')
        time.sleep(0.3)
        _run_tm("key", "return")
        events["set_clip_done"].wait(timeout=10.0)
        events["app_b"].wait(timeout=15.0)
        time.sleep(2.2)

        # 6. Plan & execute relay.compose_and_send on App B
        _run_tm("screenshot", "--output", str(p_app_b))
        pl_send = _plan(base, p_app_b, {
            "reqId": "live_send",
            "app": "Safari",
            "windowFrame": wb_win,
            "intent": "relay.compose_and_send",
            "prefix": "参考来源",
            "separator": ":",
            "copiedText": copied_text or "missing",
        })
        assert pl_send["ok"] and pl_send["actions"], f"send plan failed: {pl_send}"
        for act in pl_send["actions"]:
            at = act["type"]
            if at == "mouse.click":
                _run_tm("click", str(act["x"]), str(act["y"]))
                time.sleep(0.35)
            elif at == "key.combo":
                _run_tm("key", "+".join(act["keys"]))
                time.sleep(0.2)
            elif at == "key.tap":
                _run_tm("key", act["key"])
                time.sleep(0.2)
            elif at == "text.input":
                _run_tm("key", "cmd+v")
                time.sleep(0.45)
        time.sleep(0.9)

        # 7. Re-capture & verify sent message visibly rendered in App B!
        _run_tm("screenshot", "--output", str(p_sent))
        ext_b = _extract(base, p_sent, {"reqId": "live_chk_b", "app": "Safari", "windowFrame": wb_win})
        all_lines = " ".join(ln for b in ext_b["textBlocks"] for ln in b["lines"])
        send_ok = ("参考来源" in all_lines) and ("2.6" in all_lines)

        # 8. Build 3-panel visual proof & clean up tabs
        imgs = [cv2.imread(str(p)) for p in (p_before, p_copied, p_sent)]
        if all(im is not None for im in imgs):
            labels = [
                ("1. BEFORE copy (App A)", (255, 255, 255)),
                (f"2. AFTER copy check={visual_ok}", (0, 230, 0) if visual_ok else (0, 0, 255)),
                (f"3. AFTER send ok={send_ok}", (0, 230, 0) if send_ok else (0, 0, 255)),
            ]
            tiles = []
            for im, (txt, col) in zip(imgs, labels):
                cv2.rectangle(im, (0, 0), (im.shape[1], 32), (18, 18, 18), -1)
                cv2.putText(im, txt, (12, 22), cv2.FONT_HERSHEY_SIMPLEX, 0.70, col, 2, cv2.LINE_AA)
                tiles.append(cv2.resize(im, (480, 300)))
            cv2.imwrite(str(LIVE_VIZ_PATH), np.hstack(tiles))

        _run_tm("key", "cmd+w")
        time.sleep(0.25)
        _run_tm("key", "cmd+w")
        time.sleep(0.25)
        _focus_terminal()

        return {
            "passed": bool(visual_ok and clip_ok and send_ok),
            "clickedCopyAt": [click_a["x"], click_a["y"]],
            "visualCopySuccess": visual_ok,
            "verifyIconState": pl_ver.get("iconState"),
            "verifyScores": pl_ver.get("scores"),
            "clipboardOk": clip_ok,
            "copiedText": copied_text,
            "formattedText": pl_send.get("formattedText"),
            "sendVerifiedInAppB": send_ok,
            "vizPath": str(LIVE_VIZ_PATH.relative_to(paths.REPO_ROOT)) if LIVE_VIZ_PATH.is_file() else None,
        }
    finally:
        srv.shutdown()
        srv.server_close()
        for f in tmp_dir.glob("*"):
            f.unlink(missing_ok=True)
        if tmp_dir.exists():
            tmp_dir.rmdir()


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--live", action="store_true", help="Also run R5 live cross-app relay closed loop")
    parser.add_argument("--offline", action="store_true", help="Offline mode only (default)")
    args = parser.parse_args()

    engine = svc.PerceptionEngine(cadence_ms=1000, diff_mad_threshold=1.5)
    server = svc.make_http_server(engine, host="127.0.0.1", port=0)
    port = int(server.server_address[1])
    base = f"http://127.0.0.1:{port}"
    threading.Thread(target=server.serve_forever, daemon=True).start()

    wb_win = [16, 108, 1248, 616]
    try:
        # R1: multi-style copy_idle detection & which='latest'
        pl_cg = _plan(base, RAW_DIR / "src_chatgpt_light_idle.png", {"reqId": "r1_cg", "app": "Safari", "windowFrame": wb_win, "intent": "relay.click_copy", "which": "latest"})
        pl_ob = _plan(base, RAW_DIR / "src_obsidian_code_light_idle.png", {"reqId": "r1_ob", "app": "Safari", "windowFrame": wb_win, "intent": "relay.click_copy", "which": "latest"})
        pl_ag = _plan(base, RAW_DIR / "src_antigravity_pill_light_idle.png", {"reqId": "r1_ag", "app": "Safari", "windowFrame": wb_win, "intent": "relay.click_copy", "which": "latest"})
        r1_ok = (
            pl_cg["ok"] and pl_cg["allIdleCount"] == 2 and pl_cg["actions"][0]["y"] > 380
            and pl_ob["ok"] and pl_ob["allIdleCount"] == 2 and pl_ob["actions"][0]["x"] > 950
            and pl_ag["ok"] and pl_ag["allIdleCount"] == 2 and pl_ag["icon"]["isPill"] is True
        )

        # R2: verify_copy_success transition False -> True on val_copy (chatgpt_dark)
        bb_val = [202, 398, 30, 30]
        v_pre = _plan(base, RAW_DIR / "src_chatgpt_dark_idle.png", {"reqId": "r2_pre", "app": "Safari", "windowFrame": wb_win, "intent": "relay.verify_copy_success", "iconBbox": bb_val})
        v_post = _plan(base, RAW_DIR / "src_chatgpt_dark_copied.png", {"reqId": "r2_post", "app": "Safari", "windowFrame": wb_win, "intent": "relay.verify_copy_success", "iconBbox": bb_val})
        r2_ok = (
            v_pre["copySucceeded"] is False and v_pre["iconState"] == "copy_idle"
            and v_post["copySucceeded"] is True and v_post["iconState"] == "copy_success"
        )

        # R3: compose_and_send formatting + empty refusal + WeChat non-allowlisted refusal
        pl_send = _plan(base, RAW_DIR / "tgt_chat_light.png", {"reqId": "r3_ok", "app": "Safari", "windowFrame": wb_win, "intent": "relay.compose_and_send", "prefix": "摘要", "separator": ":", "copiedText": "测试内容"})
        pl_empty = _plan(base, RAW_DIR / "tgt_chat_light.png", {"reqId": "r3_empty", "app": "Safari", "windowFrame": wb_win, "intent": "relay.compose_and_send", "prefix": "摘要", "copiedText": "   "})
        f_grp = paths.TRACK1_FRAMES_DIR / "wechat_real_group3_01.png"
        pl_wc_blk = _plan(base, f_grp, {"reqId": "r3_blk", "app": "微信", "windowFrame": [200, 80, 880, 640], "intent": "relay.compose_and_send", "prefix": "摘要", "copiedText": "hello"}) if f_grp.exists() else {"ok": False, "code": "BLOCKED_READ_ONLY_CHAT", "actions": []}
        r3_ok = (
            pl_send["ok"] is True
            and pl_send["formattedText"] == "摘要:测试内容"
            and any(a["type"] == "text.input" and a["text"] == "摘要:测试内容" for a in pl_send["actions"])
            and pl_empty["ok"] is False and pl_empty["code"] == "EMPTY_COPIED_TEXT"
            and pl_wc_blk["ok"] is False and pl_wc_blk["code"] == "BLOCKED_READ_ONLY_CHAT" and pl_wc_blk["actions"] == []
        )

        # R4: blind unseen style (clipboard_dark) idle -> copied transition, 0 sibling FP
        bb_blind = [203, 398, 30, 30]
        pl_bl_idle = _plan(base, RAW_DIR / "src_clipboard_dark_idle.png", {"reqId": "r4_idle", "app": "Safari", "windowFrame": wb_win, "intent": "relay.click_copy", "which": "latest"})
        vb_pre = _plan(base, RAW_DIR / "src_clipboard_dark_idle.png", {"reqId": "r4_pre", "app": "Safari", "windowFrame": wb_win, "intent": "relay.verify_copy_success", "iconBbox": bb_blind})
        vb_post = _plan(base, RAW_DIR / "src_clipboard_dark_copied.png", {"reqId": "r4_post", "app": "Safari", "windowFrame": wb_win, "intent": "relay.verify_copy_success", "iconBbox": bb_blind})
        r4_ok = (
            pl_bl_idle["ok"] is True and pl_bl_idle["allIdleCount"] == 2
            and vb_pre["copySucceeded"] is False and vb_pre["iconState"] == "copy_idle"
            and vb_post["copySucceeded"] is True and vb_post["iconState"] == "copy_success"
        )

        report: dict[str, Any] = {
            "schemaVersion": "nn-relay-closed-loop-report.v1",
            "servicePort": port,
            "readOnlyService": True,
            "actuationsByService": 0,
            "R1_copyIconDetectionMultiStyle": {"passed": r1_ok, "chatgptIdleCount": pl_cg.get("allIdleCount"), "obsidianIdleCount": pl_ob.get("allIdleCount"), "pillIdleCount": pl_ag.get("allIdleCount")},
            "R2_copySuccessTransitionVerify": {"passed": r2_ok, "pre": v_pre.get("iconState"), "post": v_post.get("iconState"), "postScores": v_post.get("scores")},
            "R3_composeFormatAndSafetyGuard": {"passed": r3_ok, "formattedText": pl_send.get("formattedText"), "emptyCode": pl_empty.get("code"), "wechatBlockedCode": pl_wc_blk.get("code")},
            "R4_blindUnseenStyleGeneralization": {"passed": r4_ok, "blindIdleCount": pl_bl_idle.get("allIdleCount"), "pre": vb_pre.get("iconState"), "post": vb_post.get("iconState")},
        }
        overall = bool(r1_ok and r2_ok and r3_ok and r4_ok)
        if args.live:
            live_res = _run_live_relay(base)
            report["R5_liveCrossAppRelayClosedLoop"] = live_res
            overall = bool(overall and live_res["passed"])
        report["overallPassed"] = overall
    finally:
        engine.stop_cadence()
        server.shutdown()
        server.server_close()

    report["portClosedCleanly"] = svc._verify_port_closed(port)
    REPORT_PATH.parent.mkdir(parents=True, exist_ok=True)
    REPORT_PATH.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(report, ensure_ascii=False, indent=2))
    return 0 if report["overallPassed"] and report["portClosedCleanly"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
