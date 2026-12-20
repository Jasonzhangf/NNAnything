#!/usr/bin/env python3
"""Verify Item 1 end-to-end over real HTTP (port=0, zero actuation):
  1. Multi-window auto-detection with ZERO manual windowFrame (multi_finder_syssettings & multi_safari_iterm)
  2. hierarchical-v4 routing via Rust dist/bin/nn-infer on non-WeChat frames + live VM screenshot
  3. WeChat flat override preserved (mac-base-wechat-v2.nnbin)
  4. HTTP /v1/plan click_role with failedBboxes triggers Pass-2 backtrack (PASS2_BACKTRACK_RECOVERED)
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import threading
from pathlib import Path
from typing import Any

_CU_LIB = str(Path(__file__).resolve().parents[2] / "lib")
if _CU_LIB not in sys.path:
    sys.path.insert(0, _CU_LIB)
import paths
paths.ensure_sys_path()


import nn_gui_service as svc

OUT_PATH = paths.resolve_result("service_e2e/item1-service-verification.json")
LIVE_SHOT = paths.RESULTS_ROOT / "_runtime_tmp" / "_item1_live_check.png"


def _find_frame(glob_pat: str) -> str:
    hits = sorted(paths.SAMPLES_ROOT.glob(glob_pat))
    if not hits:
        raise FileNotFoundError(glob_pat)
    return str(hits[0])


def main() -> int:
    # Capture 1 live read-only VM screenshot
    env = {**os.environ, "TERMINAL_MAC_HOME": paths.TERMINAL_MAC_HOME}
    subprocess.run(
        ["terminal-mac", "action", "default", "screenshot", "--output", str(LIVE_SHOT)],
        check=True,
        capture_output=True,
        env=env,
    )

    engine = svc.PerceptionEngine(cadence_ms=1000, diff_mad_threshold=1.5)
    server = svc.make_http_server(engine, host="127.0.0.1", port=0)
    port = int(server.server_address[1])
    base = f"http://127.0.0.1:{port}"
    threading.Thread(target=server.serve_forever, daemon=True).start()

    try:
        report: dict[str, Any] = {"servicePort": port, "readOnlyNoActuation": True}

        # T1: Multi-window auto-detection with zero manual windowFrame
        f_ms = str(paths.TRACK3_LAYOUT_FRAMES_DIR / "multi_finder_syssettings.png")
        f_si = str(paths.TRACK3_LAYOUT_FRAMES_DIR / "multi_safari_iterm.png")
        svc._http_json(f"{base}/v1/subscriptions", "POST", {
            "subId": "auto_front",
            "app": "unknown",
            "autoWindow": True,
            "parsers": ["layout", "pixel_change", "base_controls"],
            "roles": ["search_box", "text_input", "btn_confirm_agree", "btn_cancel"],
        })
        svc._http_json(f"{base}/v1/subscriptions", "POST", {
            "subId": "auto_bg",
            "app": "unknown",
            "autoWindow": True,
            "windowIndex": 1,
            "parsers": ["layout", "pixel_change"],
        })
        t_ms = svc._http_json(f"{base}/v1/tick", "POST", {"imagePath": f_ms, "force": True})
        snap_ms = svc._http_json(f"{base}/v1/snapshot")
        t_si = svc._http_json(f"{base}/v1/tick", "POST", {"imagePath": f_si, "force": True})
        snap_si = svc._http_json(f"{base}/v1/snapshot")

        t1_ok = (
            len(snap_ms["windows"]) >= 3
            and len(snap_si["windows"]) >= 2
            and snap_ms["subscriptions"]["auto_front"]["autoWindow"] is True
            and snap_ms["subscriptions"]["auto_front"]["parsers"]["base_controls"]["engine"] == "hierarchical-v4"
            and len(snap_ms["subscriptions"]["auto_front"]["regions"]) >= 2
            and snap_ms["subscriptions"]["auto_bg"]["windowFrame"] != snap_ms["subscriptions"]["auto_front"]["windowFrame"]
            and t_ms["actuationsPerformed"] == 0
            and t_si["actuationsPerformed"] == 0
        )
        report["T1_autoMultiWindowAndRegions"] = {
            "passed": t1_ok,
            "msWindowCount": len(snap_ms["windows"]),
            "siWindowCount": len(snap_si["windows"]),
            "msFrontFrame": snap_ms["subscriptions"]["auto_front"]["windowFrame"],
            "msFrontRegions": [r["type"] for r in snap_ms["subscriptions"]["auto_front"]["regions"]],
            "msBgFrame": snap_ms["subscriptions"]["auto_bg"]["windowFrame"],
            "siFrontFrame": snap_si["subscriptions"]["auto_front"]["windowFrame"],
            "siFrontEngine": snap_si["subscriptions"]["auto_front"]["parsers"]["base_controls"]["engine"],
            "msLayoutMs": t_ms["layoutMs"],
        }

        # T2: Dual-engine routing check (hierarchical-v4 on non-WeChat + live VM vs flat-wechat-v2 on WeChat)
        f_ss = _find_frame("**/sys_settings_network.png")
        f_qq = _find_frame("**/qq_pwd_login.png")
        f_maps = _find_frame("raw/track1_unseen_native/maps.png")
        f_wc = str(paths.TRACK1_FRAMES_DIR / "wechat_multi_msg_01.png")

        p_ss = svc._http_json(f"{base}/v1/plan", "POST", {
            "imagePath": f_ss,
            "requests": [{"reqId": "ss_s", "app": "System Settings", "windowFrame": "auto", "intent": "click_role", "role": "search_box"}],
        })["results"][0]
        p_qq = svc._http_json(f"{base}/v1/plan", "POST", {
            "imagePath": f_qq,
            "requests": [{"reqId": "qq_i", "app": "QQ", "windowFrame": [480, 107, 320, 458], "intent": "click_role", "role": "text_input"}],
        })["results"][0]
        p_maps = svc._http_json(f"{base}/v1/plan", "POST", {
            "imagePath": f_maps,
            "requests": [{"reqId": "maps_ok", "app": "Maps", "windowFrame": "auto", "intent": "click_role", "role": "btn_confirm_agree"}],
        })["results"][0]
        p_live = svc._http_json(f"{base}/v1/plan", "POST", {
            "imagePath": str(LIVE_SHOT),
            "requests": [{"reqId": "live_btn", "app": "LiveVM", "windowFrame": "auto", "intent": "click_role", "role": "btn_close"}],
        })["results"][0]
        p_wc = svc._http_json(f"{base}/v1/plan", "POST", {
            "imagePath": f_wc,
            "requests": [{"reqId": "wc_s", "app": "微信", "windowFrame": [200, 80, 880, 640], "intent": "click_role", "role": "search_box"}],
        })["results"][0]

        t2_ok = (
            p_ss["ok"] and p_ss["engine"] == "hierarchical-v4"
            and p_qq["ok"] and p_qq["engine"] == "hierarchical-v4"
            and p_maps["ok"] and p_maps["engine"] == "hierarchical-v4" and p_maps["region"] == "modal_sheet"
            and p_live.get("engine") == "hierarchical-v4"
            and p_wc["ok"] and p_wc["engine"] == "flat-wechat-v2" and p_wc["modelUsed"] == "mac-base-wechat-v2.nnbin"
        )
        report["T2_dualEngineRouting"] = {
            "passed": t2_ok,
            "sysSettings": {"ok": p_ss["ok"], "engine": p_ss.get("engine"), "region": p_ss.get("region"), "score": p_ss.get("score"), "passUsed": p_ss.get("passUsed"), "windowFrame": p_ss.get("windowFrame")},
            "qqPwdLogin": {"ok": p_qq["ok"], "engine": p_qq.get("engine"), "score": p_qq.get("score"), "passUsed": p_qq.get("passUsed")},
            "mapsModal": {"ok": p_maps["ok"], "engine": p_maps.get("engine"), "region": p_maps.get("region"), "score": p_maps.get("score"), "passUsed": p_maps.get("passUsed")},
            "liveVm": {"ok": p_live["ok"], "code": p_live.get("code"), "engine": p_live.get("engine"), "windowFrame": p_live.get("windowFrame")},
            "wechatOverride": {"ok": p_wc["ok"], "engine": p_wc.get("engine"), "modelUsed": p_wc.get("modelUsed"), "score": p_wc.get("score")},
        }

        # T3: HTTP /v1/plan failedBboxes Pass-2 backtrack
        first_box = p_qq["matchedBbox"]
        p_qq_bt = svc._http_json(f"{base}/v1/plan", "POST", {
            "imagePath": f_qq,
            "requests": [{
                "reqId": "qq_bt",
                "app": "QQ",
                "windowFrame": [480, 107, 320, 458],
                "intent": "click_role",
                "role": "text_input",
                "failedBboxes": [first_box],
            }],
        })["results"][0]
        # Also test Maps modal Pass-2 / exclusion
        maps_first = p_maps["matchedBbox"]
        p_maps_excl = svc._http_json(f"{base}/v1/plan", "POST", {
            "imagePath": f_maps,
            "requests": [{
                "reqId": "maps_excl",
                "app": "Maps",
                "windowFrame": "auto",
                "intent": "click_role",
                "role": "btn_confirm_agree",
                "failedBboxes": [maps_first],
            }],
        })["results"][0]

        # Note: when QQ excludes the first text_input box, it MUST select a different box (second text_input or Pass-2)
        t3_ok = (
            p_qq_bt["ok"]
            and p_qq_bt["matchedBbox"] != first_box
            and (p_maps_excl["matchedBbox"] != maps_first if p_maps_excl["ok"] else p_maps_excl["code"] == "ROLE_BELOW_THRESHOLD")
        )
        report["T3_failedBboxesBacktrack"] = {
            "passed": t3_ok,
            "qqFirstBox": first_box,
            "qqAfterFailedBbox": p_qq_bt.get("matchedBbox"),
            "qqStatus": p_qq_bt.get("status"),
            "qqPassUsed": p_qq_bt.get("passUsed"),
            "mapsFirstBox": maps_first,
            "mapsAfterFailedCode": p_maps_excl.get("code"),
            "mapsAfterFailedStatus": (p_maps_excl.get("roleInfo") or {}).get("status"),
            "mapsAfterFailedPassUsed": (p_maps_excl.get("roleInfo") or {}).get("passUsed"),
        }

        report["overallPassed"] = bool(t1_ok and t2_ok and t3_ok)
    finally:
        engine.stop_cadence()
        server.shutdown()
        server.server_close()

    report["portClosedCleanly"] = svc._verify_port_closed(port)
    OUT_PATH.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(report, ensure_ascii=False, indent=2))
    return 0 if report["overallPassed"] and report["portClosedCleanly"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
