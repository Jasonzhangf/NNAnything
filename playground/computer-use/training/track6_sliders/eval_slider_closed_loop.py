#!/usr/bin/env python3
"""Track 6 Standard UI Slider End-to-End Verification (`--offline` / `--live`).

Offline suite (port=0, zero actuation, portClosedCleanly=true):
  SL1_nativeExtractAndDisabledRefusal: ss_sound_sliders.png (提醒音量 drag->0.0 + 输出音量 disabled refused)
  SL2_tickAndDockExtractPlan: ss_keyboard_sliders.png (tick 6/8) + ss_dock_sliders.png (大小 -> 0.65)
  SL3_workbenchMultiAndHardNeg: wb_main_light.png (S1/S2/S3 detected, disabled flagged, 0 FP on progress/separator)
  SL4_verticalAndDualThumb: wb_extra_light.png (Ch 2 vertical endY < startY, dual-thumb non-crossing 2 drags)
  SL5_darkThemeBlind: unseen blind wb_main_dark.png + wb_extra_dark.png (12/12, 0 FP)

Live VM closed loop (`--live`):
  SL6_liveVmDragClosedLoop: serves standard_sliders_workbench.html?view=main&theme=light, opens in guest Safari,
  plans mouse.drag for 系统音量 -> 0.73 via POST /v1/plan, executes drag via terminal-mac, re-perceives actualRatio,
  performs up to 2 bounded residual correction drags, asserts |actualRatio - 0.73| <= 0.05, closes Safari tab cleanly,
  restores Terminal, and writes before/after proof image.
"""

from __future__ import annotations

import argparse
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
from gui_pipeline import box_iou, run_ocr

RAW_DIR = paths.SAMPLES_ROOT / "raw" / "track6_sliders"
WORKBENCH_PATH = paths.CU_ROOT / "fixtures" / "standard_sliders_workbench.html"
REPORT_PATH = paths.RESULTS_ROOT / "track6_sliders" / "slider-closed-loop-report.json"
LIVE_VIZ_PATH = paths.RESULTS_ROOT / "track6_sliders" / "slider-live-closed-loop-viz.png"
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


def _extract(base: str, img_p: Path, req: dict[str, Any]) -> dict[str, Any]:
    resp = svc._http_json(f"{base}/v1/extract", "POST", {"imagePath": str(img_p), "requests": [req]})
    assert resp["ok"] and resp["actuationsPerformed"] == 0
    return resp["results"][0]["data"]


def _plan(base: str, img_p: Path, req: dict[str, Any]) -> dict[str, Any]:
    resp = svc._http_json(f"{base}/v1/plan", "POST", {"imagePath": str(img_p), "requests": [req]})
    assert resp["actuationsPerformed"] == 0
    return resp["results"][0]


def _run_live_closed_loop(base: str) -> dict[str, Any]:
    """Execute bounded drag -> re-perceive -> residual-correction loop in guest Safari."""
    tmp_dir = paths.RESULTS_ROOT / "track6_sliders" / "_live_tmp"
    tmp_dir.mkdir(parents=True, exist_ok=True)
    wb_bytes = WORKBENCH_PATH.read_bytes()
    token = secrets.token_urlsafe(12)
    opened = threading.Event()

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:
            return

        def do_GET(self) -> None:
            parsed = urlparse(self.path)
            if parsed.path == "/workbench.html":
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Content-Length", str(len(wb_bytes)))
                self.end_headers()
                self.wfile.write(wb_bytes)
                opened.set()
                return
            if parsed.path == "/open.sh" and secrets.compare_digest(self.headers.get("X-Token", ""), token):
                script = f'#!/bin/bash\nopen -a Safari "http://{HOST_IP}:{srv.server_port}/workbench.html?view=main&theme=light"\n'.encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "text/x-shellscript")
                self.send_header("Content-Length", str(len(script)))
                self.end_headers()
                self.wfile.write(script)
                return
            self.send_response(404)
            self.end_headers()

    srv = ThreadingHTTPServer((HOST_IP, 0), Handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    target_r = 0.73
    tol = 0.05
    wb_win = [16, 108, 1248, 616]
    history: list[dict[str, Any]] = []
    before_p = tmp_dir / "before.png"
    after_p = tmp_dir / "after.png"
    try:
        # Bring Terminal to front via Dock icon (NEVER cmd+tab, which can leave macOS switcher stuck!)
        _run_tm("click", "840", "768")
        time.sleep(0.8)
        _run_tm("click", "300", "300")
        time.sleep(0.4)
        _run_tm("type", f'curl -fsS -H "X-Token: {token}" http://{HOST_IP}:{srv.server_port}/open.sh | bash')
        time.sleep(0.3)
        _run_tm("key", "return")
        opened.wait(timeout=15.0)
        time.sleep(2.4)

        _run_tm("screenshot", "--output", str(before_p))
        cur_p = before_p
        final_ratio = None
        final_readout = ""
        final_ok = False
        for attempt in range(3):  # 1 initial drag + up to 2 bounded residual corrections
            pl = _plan(base, cur_p, {"reqId": f"live_{attempt}", "app": "Safari", "windowFrame": wb_win, "intent": "slider.set_value", "label": "系统音量", "targetRatio": target_r})
            if not pl["ok"] or not pl["actions"]:
                dbg_ext = _extract(base, cur_p, {"reqId": f"dbg_{attempt}", "app": "Safari", "windowFrame": wb_win})
                (paths.RESULTS_ROOT / "track6_sliders" / "slider-live-debug.png").write_bytes(cur_p.read_bytes())
                history.append({"attempt": attempt, "planOk": False, "code": pl.get("code"), "seenLabels": [s["label"] for s in dbg_ext["sliders"]], "seenCount": len(dbg_ext["sliders"])})
                break
            cur_ratio = float(pl["slider"]["ratio"])
            if attempt > 0 and abs(cur_ratio - target_r) <= tol:
                final_ratio = cur_ratio
                final_ok = True
                break
            act = pl["actions"][0]
            dr = _run_tm("drag", str(act["startX"]), str(act["startY"]), str(act["endX"]), str(act["endY"]))
            time.sleep(1.0)
            next_p = after_p if attempt == 2 else tmp_dir / f"step_{attempt}.png"
            _run_tm("screenshot", "--output", str(next_p))
            ext = _extract(base, next_p, {"reqId": f"live_chk_{attempt}", "app": "Safari", "windowFrame": wb_win})
            sl_hit = next((s for s in ext["sliders"] if "系统音量" in s["label"]), None)
            actual_r = float(sl_hit["ratio"]) if sl_hit and not isinstance(sl_hit["ratio"], list) else None
            # Check OCR readout near the S1 card
            ocr = run_ocr(str(next_p))
            ro_hits = [str(it["text"]).strip() for it in ocr if 490 <= float(it["cx"]) <= 600 and 245 <= float(it["cy"]) <= 295 and "%" in str(it["text"])]
            final_readout = ro_hits[0] if ro_hits else ""
            history.append({
                "attempt": attempt,
                "dragRc": dr.returncode,
                "start": [act["startX"], act["startY"]],
                "end": [act["endX"], act["endY"]],
                "beforeRatio": cur_ratio,
                "actualRatio": actual_r,
                "err": round(abs(actual_r - target_r), 4) if actual_r is not None else None,
                "readout": final_readout,
            })
            cur_p = next_p
            final_ratio = actual_r
            if actual_r is not None and abs(actual_r - target_r) <= tol:
                final_ok = True
                if next_p != after_p:
                    after_p.write_bytes(next_p.read_bytes())
                break
            if attempt == 2 and next_p != after_p:
                after_p.write_bytes(next_p.read_bytes())

        # Render side-by-side before/after proof image
        if before_p.is_file() and after_p.is_file():
            im1 = cv2.imread(str(before_p))
            im2 = cv2.imread(str(after_p))
            if im1 is not None and im2 is not None:
                cv2.rectangle(im1, (0, 0), (im1.shape[1], 32), (18, 18, 18), -1)
                cv2.putText(im1, f"BEFORE drag | target={target_r:.2f}", (12, 22), cv2.FONT_HERSHEY_SIMPLEX, 0.65, (255, 255, 255), 1, cv2.LINE_AA)
                cv2.rectangle(im2, (0, 0), (im2.shape[1], 32), (18, 18, 18), -1)
                cv2.putText(im2, f"AFTER drag | actual={final_ratio} readout={final_readout} ok={final_ok}", (12, 22), cv2.FONT_HERSHEY_SIMPLEX, 0.65, (0, 230, 0) if final_ok else (0, 0, 255), 1, cv2.LINE_AA)
                grid = np.hstack([cv2.resize(im1, (640, 400)), cv2.resize(im2, (640, 400))])
                cv2.imwrite(str(LIVE_VIZ_PATH), grid)

        # Clean up guest tab & restore Terminal cleanly via Dock icon (never cmd+tab)
        _run_tm("key", "cmd+w")
        time.sleep(0.3)
        _run_tm("click", "840", "768")
        return {
            "passed": final_ok,
            "targetRatio": target_r,
            "tolerance": tol,
            "finalRatio": final_ratio,
            "finalReadout": final_readout,
            "steps": history,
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
    parser.add_argument("--live", action="store_true", help="Also run SL6 live drag closed loop in guest Safari")
    parser.add_argument("--offline", action="store_true", help="Offline mode only (default)")
    args = parser.parse_args()

    engine = svc.PerceptionEngine(cadence_ms=1000, diff_mad_threshold=1.5)
    server = svc.make_http_server(engine, host="127.0.0.1", port=0)
    port = int(server.server_address[1])
    base = f"http://127.0.0.1:{port}"
    threading.Thread(target=server.serve_forever, daemon=True).start()

    ss_win = [284, 65, 717, 626]
    wb_win = [16, 108, 1248, 616]
    try:
        # SL1: ss_sound_sliders (enabled drag -> 0.0 + disabled refused)
        p_sound = RAW_DIR / "ss_sound_sliders.png"
        ext_sound = _extract(base, p_sound, {"reqId": "sl1", "app": "System Settings", "windowFrame": ss_win})
        pl_alert = _plan(base, p_sound, {"reqId": "sl1_ok", "app": "System Settings", "windowFrame": ss_win, "intent": "slider.set_value", "label": "提醒音量", "targetEndpoint": "start"})
        pl_out = _plan(base, p_sound, {"reqId": "sl1_dis", "app": "System Settings", "windowFrame": ss_win, "intent": "slider.set_value", "label": "输出音量", "targetRatio": 0.5})
        sl1_ok = (
            len(ext_sound["sliders"]) == 2
            and pl_alert["ok"] is True
            and len(pl_alert["actions"]) == 1
            and pl_alert["actions"][0]["type"] == "mouse.drag"
            and pl_out["ok"] is False
            and pl_out["code"] == "BLOCKED_DISABLED_SLIDER"
            and pl_out["actions"] == []
        )

        # SL2: ss_keyboard_sliders (tick 6/8) + ss_dock_sliders (大小 -> 0.65)
        p_kb = RAW_DIR / "ss_keyboard_sliders.png"
        p_dock = RAW_DIR / "ss_dock_sliders.png"
        pl_kb = _plan(base, p_kb, {"reqId": "sl2_kb", "app": "System Settings", "windowFrame": ss_win, "intent": "slider.set_value", "label": "键重复速率", "tickCount": 8, "targetTickIndex": 6})
        pl_dock = _plan(base, p_dock, {"reqId": "sl2_dock", "app": "System Settings", "windowFrame": ss_win, "intent": "slider.set_value", "label": "大小", "targetRatio": 0.65})
        sl2_ok = (
            pl_kb["ok"] is True
            and pl_kb["actions"][0]["type"] == "mouse.drag"
            and abs(pl_kb["actions"][0]["targetRatio"] - 6 / 7) <= 0.01
            and pl_dock["ok"] is True
            and pl_dock["actions"][0]["type"] == "mouse.drag"
            and pl_dock["actions"][0]["endX"] > pl_dock["actions"][0]["startX"]
        )

        # SL3: wb_main_light (S1/S2/S3 detected, disabled flagged, 0 FP on progress & separators)
        p_wb_ml = RAW_DIR / "wb_main_light.png"
        ext_ml = _extract(base, p_wb_ml, {"reqId": "sl3", "app": "Safari", "windowFrame": wb_win})
        hn_boxes = [[658, 616, 490, 24], [658, 586, 490, 14], [658, 676, 490, 14]]
        hn_fp = sum(1 for hb in hn_boxes if any(box_iou(s["bbox"], hb) >= 0.30 for s in ext_ml["sliders"]))
        dis_found = any(s["disabled"] for s in ext_ml["sliders"])
        sl3_ok = len(ext_ml["sliders"]) == 7 and dis_found and hn_fp == 0

        # SL4: wb_extra_light (vertical Ch 2 -> 0.80 with endY < startY + dual-thumb non-crossing 2 drags)
        p_wb_el = RAW_DIR / "wb_extra_light.png"
        ext_el = _extract(base, p_wb_el, {"reqId": "sl4", "app": "Safari", "windowFrame": wb_win})
        pl_v = _plan(base, p_wb_el, {"reqId": "sl4_v", "app": "Safari", "windowFrame": wb_win, "intent": "slider.set_value", "label": "Ch 2", "targetRatio": 0.80})
        pl_dual = _plan(base, p_wb_el, {"reqId": "sl4_d", "app": "Safari", "windowFrame": wb_win, "intent": "slider.set_value", "label": "筛选区间", "targetRange": [0.20, 0.75]})
        sl4_ok = (
            len(ext_el["sliders"]) == 5
            and pl_v["ok"] is True
            and pl_v["actions"][0]["endY"] < pl_v["actions"][0]["startY"]
            and pl_dual["ok"] is True
            and len(pl_dual["actions"]) == 2
            and pl_dual["actions"][0]["thumb"] == "low"
            and pl_dual["actions"][1]["thumb"] == "high"
        )

        # SL5: unseen blind dark theme (wb_main_dark + wb_extra_dark)
        p_wb_md = RAW_DIR / "wb_main_dark.png"
        p_wb_ed = RAW_DIR / "wb_extra_dark.png"
        ext_md = _extract(base, p_wb_md, {"reqId": "sl5_m", "app": "Safari", "windowFrame": wb_win})
        ext_ed = _extract(base, p_wb_ed, {"reqId": "sl5_e", "app": "Safari", "windowFrame": wb_win})
        hn_fp_dk = sum(1 for hb in hn_boxes if any(box_iou(s["bbox"], hb) >= 0.30 for s in ext_md["sliders"]))
        sl5_ok = len(ext_md["sliders"]) == 7 and len(ext_ed["sliders"]) == 5 and hn_fp_dk == 0

        report: dict[str, Any] = {
            "schemaVersion": "nn-slider-closed-loop-report.v1",
            "servicePort": port,
            "readOnlyService": True,
            "actuationsByService": 0,
            "SL1_nativeExtractAndDisabledRefusal": {
                "passed": sl1_ok,
                "sliderCount": len(ext_sound["sliders"]),
                "alertPlanOk": pl_alert["ok"],
                "alertAction": pl_alert["actions"][0] if pl_alert["actions"] else None,
                "disabledRefusalCode": pl_out.get("code"),
            },
            "SL2_tickAndDockExtractPlan": {
                "passed": sl2_ok,
                "kbPlanAction": pl_kb["actions"][0] if pl_kb["actions"] else None,
                "dockPlanAction": pl_dock["actions"][0] if pl_dock["actions"] else None,
            },
            "SL3_workbenchMultiAndHardNeg": {
                "passed": sl3_ok,
                "sliderCount": len(ext_ml["sliders"]),
                "disabledFound": dis_found,
                "hardNegFP": hn_fp,
            },
            "SL4_verticalAndDualThumb": {
                "passed": sl4_ok,
                "sliderCount": len(ext_el["sliders"]),
                "verticalAction": pl_v["actions"][0] if pl_v["actions"] else None,
                "dualActions": pl_dual["actions"],
            },
            "SL5_darkThemeBlind": {
                "passed": sl5_ok,
                "wbMainDarkCount": len(ext_md["sliders"]),
                "wbExtraDarkCount": len(ext_ed["sliders"]),
                "hardNegFP": hn_fp_dk,
            },
        }
        overall = all(report[k]["passed"] for k in ("SL1_nativeExtractAndDisabledRefusal", "SL2_tickAndDockExtractPlan", "SL3_workbenchMultiAndHardNeg", "SL4_verticalAndDualThumb", "SL5_darkThemeBlind"))
        if args.live:
            live_res = _run_live_closed_loop(base)
            report["SL6_liveVmDragClosedLoop"] = live_res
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
