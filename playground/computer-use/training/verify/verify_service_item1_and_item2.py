#!/usr/bin/env python3
"""Unified E2E verification for Item 1 (auto-layout + hierarchical-v4) and Item 2 (ext_widgets + widget_state).

Strictly read-only over real HTTP (port=0, zero actuation).
Modes:
  --offline (default): uses captured multi_safari_iterm.png for E2 (no VM dependency).
  --live: captures a fresh read-only VM screenshot via terminal-mac for E2.
"""

from __future__ import annotations

import argparse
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

OUT_PATH = paths.resolve_result("service_e2e/item1-item2-e2e-verification.json")
LIVE_SHOT = paths.RESULTS_ROOT / "_runtime_tmp" / "_e2e_final_live.png"


def _has_state_fields(st: dict[str, Any] | None) -> bool:
    if not isinstance(st, dict):
        return False
    return all(
        k in st
        for k in ("focused", "disabled", "enabled", "selected", "checked", "scores", "modelUsed")
    )


def main() -> int:
    ap = argparse.ArgumentParser()
    grp = ap.add_mutually_exclusive_group()
    grp.add_argument("--offline", action="store_true", help="Use captured frame for E2 (default)")
    grp.add_argument("--live", action="store_true", help="Capture live VM screenshot via terminal-mac for E2")
    args = ap.parse_args()
    use_live = bool(args.live)

    f_ms = str(paths.TRACK3_LAYOUT_FRAMES_DIR / "multi_finder_syssettings.png")
    f_si = str(paths.TRACK3_LAYOUT_FRAMES_DIR / "multi_safari_iterm.png")
    f_cc = str(paths.TRACK4_ITEM2_FRAMES_DIR / "ss_controlcenter.png")
    f_it = str(paths.TRACK4_ITEM2_FRAMES_DIR / "iterm_find.png")
    f_fm = str(paths.TRACK4_ITEM2_FRAMES_DIR / "finder_menu.png")
    f_maps = str(paths.TRACK1_UNSEEN_DIR / "maps.png")
    f_wc = str(paths.TRACK1_FRAMES_DIR / "wechat_multi_msg_01.png")

    if use_live:
        LIVE_SHOT.parent.mkdir(parents=True, exist_ok=True)
        env = {**os.environ, "TERMINAL_MAC_HOME": paths.TERMINAL_MAC_HOME}
        subprocess.run(
            [paths.TERMINAL_MAC_BIN, "action", "default", "screenshot", "--output", str(LIVE_SHOT)],
            check=True,
            capture_output=True,
            env=env,
        )
        e2_frame = str(LIVE_SHOT)
    else:
        e2_frame = f_si

    engine = svc.PerceptionEngine(cadence_ms=1000, diff_mad_threshold=1.5)
    server = svc.make_http_server(engine, host="127.0.0.1", port=0)
    port = int(server.server_address[1])
    base = f"http://127.0.0.1:{port}"
    threading.Thread(target=server.serve_forever, daemon=True).start()

    try:
        report: dict[str, Any] = {
            "servicePort": port,
            "mode": "live" if use_live else "offline",
            "readOnlyNoActuation": True,
            "actuationsPerformed": 0,
        }

        # 1. Auto multi-window + regions + hierarchical-v4 + ext_widgets + widget_state
        svc._http_json(f"{base}/v1/subscriptions", "POST", {
            "subId": "auto_front",
            "app": "unknown",
            "autoWindow": True,
            "parsers": ["layout", "pixel_change", "base_controls", "ext_widgets"],
            "roles": ["search_box", "text_input", "btn_confirm_agree"],
        })
        t_ms = svc._http_json(f"{base}/v1/tick", "POST", {"imagePath": f_ms, "force": True})
        snap_ms = svc._http_json(f"{base}/v1/snapshot")
        af_ms = snap_ms["subscriptions"]["auto_front"]
        bc_ms = af_ms["parsers"]["base_controls"]
        ew_ms = af_ms["parsers"]["ext_widgets"]
        t1_ok = (
            len(snap_ms["windows"]) >= 3
            and len(af_ms["regions"]) >= 2
            and bc_ms["engine"] == "hierarchical-v4"
            and ew_ms["engine"] == "item2-ext-v1"
            and t_ms["actuationsPerformed"] == 0
            and _has_state_fields(bc_ms["roles"]["search_box"].get("state"))
        )
        report["actuationsPerformed"] += int(t_ms.get("actuationsPerformed", 0))
        report["E1_autoLayoutAndDualHeads"] = {
            "passed": t1_ok,
            "windowCount": len(snap_ms["windows"]),
            "regions": [r["type"] for r in af_ms["regions"]],
            "baseEngine": bc_ms["engine"],
            "extEngine": ew_ms["engine"],
            "searchBoxState": bc_ms["roles"]["search_box"].get("state"),
            "dropdownCountOnMulti": len(ew_ms["widgets"].get("dropdown_select", [])),
            "layoutMs": t_ms["layoutMs"],
        }

        # 2. Live VM (or offline captured) auto-window + hierarchical-v4 + ext_widgets
        t_lv = svc._http_json(f"{base}/v1/tick", "POST", {"imagePath": e2_frame, "force": True})
        snap_lv = svc._http_json(f"{base}/v1/snapshot")
        af_lv = snap_lv["subscriptions"]["auto_front"]
        t2_ok = (
            len(snap_lv["windows"]) >= 1
            and af_lv["parsers"]["base_controls"]["engine"] == "hierarchical-v4"
            and af_lv["parsers"]["ext_widgets"]["engine"] == "item2-ext-v1"
            and t_lv["actuationsPerformed"] == 0
        )
        report["actuationsPerformed"] += int(t_lv.get("actuationsPerformed", 0))
        report["E2_liveVmFrame"] = {
            "passed": t2_ok,
            "sourceMode": "live" if use_live else "offline_captured",
            "windowCount": len(snap_lv["windows"]),
            "frontFrame": af_lv["windowFrame"],
            "regions": [r["type"] for r in af_lv["regions"]],
            "extCounts": {k: len(v) for k, v in af_lv["parsers"]["ext_widgets"]["widgets"].items()},
        }

        # 3. Unseen blind_item2 frames via /v1/plan click_role for ext_widgets + explicit state JSON
        p_cc_dd = svc._http_json(f"{base}/v1/plan", "POST", {
            "imagePath": f_cc,
            "requests": [{"reqId": "cc_dd", "app": "System Settings", "windowFrame": [284, 65, 717, 626], "intent": "click_role", "role": "dropdown_select"}],
        })["results"][0]
        p_cc_tg = svc._http_json(f"{base}/v1/plan", "POST", {
            "imagePath": f_cc,
            "requests": [{"reqId": "cc_tg", "app": "System Settings", "windowFrame": [284, 65, 717, 626], "intent": "click_role", "role": "toggle_checkbox"}],
        })["results"][0]
        p_it_tab = svc._http_json(f"{base}/v1/plan", "POST", {
            "imagePath": f_it,
            "requests": [{"reqId": "it_tab", "app": "iTerm", "windowFrame": [348, 174, 586, 464], "intent": "click_role", "role": "tab_item"}],
        })["results"][0]
        p_fm_menu = svc._http_json(f"{base}/v1/plan", "POST", {
            "imagePath": f_fm,
            "requests": [{"reqId": "fm_menu", "app": "Finder", "windowFrame": [179, 95, 918, 435], "intent": "click_role", "role": "menu_item"}],
        })["results"][0]

        p_cc_dd2 = svc._http_json(f"{base}/v1/plan", "POST", {
            "imagePath": f_cc,
            "requests": [{
                "reqId": "cc_dd2",
                "app": "System Settings",
                "windowFrame": [284, 65, 717, 626],
                "intent": "click_role",
                "role": "dropdown_select",
                "failedBboxes": [p_cc_dd["matchedBbox"]],
            }],
        })["results"][0]

        t3_ok = (
            p_cc_dd["ok"] and _has_state_fields(p_cc_dd.get("state"))
            and p_cc_tg["ok"] and _has_state_fields(p_cc_tg.get("state"))
            and p_it_tab["ok"] and _has_state_fields(p_it_tab.get("state"))
            and p_fm_menu["ok"] and _has_state_fields(p_fm_menu.get("state"))
            and p_cc_dd2["ok"] and p_cc_dd2["matchedBbox"] != p_cc_dd["matchedBbox"]
        )
        report["E3_item2BlindPlanAndState"] = {
            "passed": t3_ok,
            "dropdown": {"ok": p_cc_dd["ok"], "bbox": p_cc_dd.get("matchedBbox"), "state": p_cc_dd.get("state")},
            "dropdownAfterExclude": {"ok": p_cc_dd2["ok"], "bbox": p_cc_dd2.get("matchedBbox")},
            "toggle": {"ok": p_cc_tg["ok"], "bbox": p_cc_tg.get("matchedBbox"), "state": p_cc_tg.get("state")},
            "tab": {"ok": p_it_tab["ok"], "bbox": p_it_tab.get("matchedBbox"), "state": p_it_tab.get("state")},
            "menu": {"ok": p_fm_menu["ok"], "bbox": p_fm_menu.get("matchedBbox"), "state": p_fm_menu.get("state")},
        }

        # 4. Hierarchical-v4 backtrack + WeChat flat override preserved
        p_maps = svc._http_json(f"{base}/v1/plan", "POST", {
            "imagePath": f_maps,
            "requests": [{"reqId": "maps_ok", "app": "Maps", "windowFrame": "auto", "intent": "click_role", "role": "btn_confirm_agree"}],
        })["results"][0]
        p_maps_bt = svc._http_json(f"{base}/v1/plan", "POST", {
            "imagePath": f_maps,
            "requests": [{"reqId": "maps_bt", "app": "Maps", "windowFrame": "auto", "intent": "click_role", "role": "btn_confirm_agree", "failedBboxes": [p_maps["matchedBbox"]]}],
        })["results"][0]
        p_wc = svc._http_json(f"{base}/v1/plan", "POST", {
            "imagePath": f_wc,
            "requests": [{"reqId": "wc_s", "app": "微信", "windowFrame": [200, 80, 880, 640], "intent": "click_role", "role": "search_box"}],
        })["results"][0]

        t4_ok = (
            p_maps["ok"] and p_maps["engine"] == "hierarchical-v4" and _has_state_fields(p_maps.get("state"))
            and (p_maps_bt["roleInfo"]["passUsed"] == 2)
            and p_wc["ok"] and p_wc["engine"] == "flat-wechat-v2" and _has_state_fields(p_wc.get("state"))
        )
        report["E4_hierBacktrackAndWechatOverride"] = {
            "passed": t4_ok,
            "mapsEngine": p_maps.get("engine"),
            "mapsRegion": p_maps.get("region"),
            "mapsState": p_maps.get("state"),
            "mapsBacktrackPassUsed": p_maps_bt["roleInfo"].get("passUsed"),
            "wechatEngine": p_wc.get("engine"),
            "wechatModel": p_wc.get("modelUsed"),
            "wechatState": p_wc.get("state"),
        }

        report["overallPassed"] = bool(t1_ok and t2_ok and t3_ok and t4_ok)
    finally:
        engine.stop_cadence()
        server.shutdown()
        server.server_close()

    report["portClosedCleanly"] = svc._verify_port_closed(port)
    OUT_PATH.parent.mkdir(parents=True, exist_ok=True)
    OUT_PATH.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(report, ensure_ascii=False, indent=2))
    return 0 if report["overallPassed"] and report["portClosedCleanly"] and report["actuationsPerformed"] == 0 else 1


if __name__ == "__main__":
    raise SystemExit(main())
