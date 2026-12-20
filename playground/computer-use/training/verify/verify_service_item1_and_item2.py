#!/usr/bin/env python3
"""Unified native E2E verification for Item 1 (auto-layout + hierarchical-v4)
and Item 2 (ext_widgets + widget_state) against Rust `dist/bin/nn-gui`.

Strictly read-only over real HTTP (port=0, zero actuation).
Modes:
  --offline (default): uses captured frames (no VM dependency).
  --live: captures a fresh read-only VM screenshot via terminal-mac for E2.
"""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
from pathlib import Path
from typing import Any

_CU_COMMON = str(Path(__file__).resolve().parents[1] / "common")
if _CU_COMMON not in sys.path:
    sys.path.insert(0, _CU_COMMON)
import paths  # noqa: E402

paths.ensure_sys_path()

_VERIFY_DIR = str(Path(__file__).resolve().parent)
if _VERIFY_DIR not in sys.path:
    sys.path.insert(0, _VERIFY_DIR)
import eval_rust_parity as erp  # noqa: E402

OUT_PATH = paths.resolve_result("service_e2e/item1-item2-e2e-verification.json")
LIVE_SHOT = paths.RESULTS_ROOT / "_runtime_tmp" / "_e2e_final_live.png"


def _vit_serving_up() -> bool:
    try:
        st, body = erp._http_json("http://127.0.0.1:8787/health", timeout=2.0)
        return st == 200 and body.get("status") == "ok"
    except Exception:
        return False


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

    live_vit = _vit_serving_up()
    srv = erp.RustServer(
        offline=not live_vit,
        vit_cache=paths.VIT_CACHE_PATH if (not live_vit and paths.VIT_CACHE_PATH.is_file()) else None,
        ocr_cache=paths.OCR_CACHE_PATH if paths.OCR_CACHE_PATH.is_file() else None,
    )
    try:
        srv.start()
        report: dict[str, Any] = {
            "servicePort": srv.port,
            "mode": "live" if use_live else "offline",
            "vitMode": "live_serving" if live_vit else "offline_cache",
            "readOnlyNoActuation": True,
            "actuationsPerformed": 0,
        }

        # 1. Auto multi-window + regions + hierarchical-v4 + ext_widgets + widget_state
        _, ms_resp = erp._http_json(f"{srv.base}/v1/perceive", "POST", {
            "imagePath": f_ms,
            "app": "unknown",
            "windowFrame": "auto",
            "includeExt": True,
        })
        ms_perc = ms_resp.get("perception") or {}
        ms_bc = ms_perc.get("baseControls") or {}
        ms_ew = ms_perc.get("extWidgets") or {}
        ms_sb_state = ((ms_bc.get("roles") or {}).get("search_box") or {}).get("state")
        t1_ok = (
            len((ms_perc.get("layout") or {}).get("windows", [])) >= 3
            and len(ms_perc.get("regions") or []) >= 2
            and ms_bc.get("engine") == "hierarchical-v4"
            and ms_ew.get("engine") == "item2-ext-v1"
            and ms_resp.get("actuationsPerformed") == 0
            and erp._has_state_fields(ms_sb_state)
        )
        report["actuationsPerformed"] += int(ms_resp.get("actuationsPerformed", 0))
        report["E1_autoLayoutAndDualHeads"] = {
            "passed": t1_ok,
            "windowCount": len((ms_perc.get("layout") or {}).get("windows", [])),
            "regions": [r["type"] for r in ms_perc.get("regions") or []],
            "baseEngine": ms_bc.get("engine"),
            "extEngine": ms_ew.get("engine"),
            "searchBoxState": ms_sb_state,
            "dropdownCountOnMulti": len((ms_ew.get("widgets") or {}).get("dropdown_select", [])),
        }

        # 2. Live VM (or offline captured) auto-window + hierarchical-v4 + ext_widgets
        _, lv_resp = erp._http_json(f"{srv.base}/v1/perceive", "POST", {
            "imagePath": e2_frame,
            "app": "unknown",
            "windowFrame": "auto",
            "includeExt": True,
        })
        lv_perc = lv_resp.get("perception") or {}
        lv_bc = lv_perc.get("baseControls") or {}
        lv_ew = lv_perc.get("extWidgets") or {}
        t2_ok = (
            len((lv_perc.get("layout") or {}).get("windows", [])) >= 1
            and lv_bc.get("engine") == "hierarchical-v4"
            and lv_ew.get("engine") == "item2-ext-v1"
            and lv_resp.get("actuationsPerformed") == 0
        )
        report["actuationsPerformed"] += int(lv_resp.get("actuationsPerformed", 0))
        report["E2_liveVmFrame"] = {
            "passed": t2_ok,
            "sourceMode": "live" if use_live else "offline_captured",
            "windowCount": len((lv_perc.get("layout") or {}).get("windows", [])),
            "frontFrame": lv_perc.get("windowFrame"),
            "regions": [r["type"] for r in lv_perc.get("regions") or []],
            "extCounts": {k: len(v) for k, v in (lv_ew.get("widgets") or {}).items()},
        }

        # 3. Blind item2 frames via /v1/plan click_role + explicit state JSON
        _, _, p_cc_dd = erp._plan_one(srv.base, Path(f_cc), {"reqId": "cc_dd", "app": "System Settings", "windowFrame": [284, 65, 717, 626], "intent": "click_role", "role": "dropdown_select"})
        _, _, p_cc_tg = erp._plan_one(srv.base, Path(f_cc), {"reqId": "cc_tg", "app": "System Settings", "windowFrame": [284, 65, 717, 626], "intent": "click_role", "role": "toggle_checkbox"})
        _, _, p_it_tab = erp._plan_one(srv.base, Path(f_it), {"reqId": "it_tab", "app": "iTerm", "windowFrame": [348, 174, 586, 464], "intent": "click_role", "role": "tab_item"})
        _, _, p_fm_menu = erp._plan_one(srv.base, Path(f_fm), {"reqId": "fm_menu", "app": "Finder", "windowFrame": [179, 95, 918, 435], "intent": "click_role", "role": "menu_item"})
        _, _, p_cc_dd2 = erp._plan_one(srv.base, Path(f_cc), {
            "reqId": "cc_dd2",
            "app": "System Settings",
            "windowFrame": [284, 65, 717, 626],
            "intent": "click_role",
            "role": "dropdown_select",
            "failedBboxes": [p_cc_dd["matchedBbox"]] if p_cc_dd.get("matchedBbox") else [],
        })
        t3_ok = (
            p_cc_dd.get("ok") is True and erp._has_state_fields(p_cc_dd.get("state"))
            and p_cc_tg.get("ok") is True and erp._has_state_fields(p_cc_tg.get("state"))
            and p_it_tab.get("ok") is True and erp._has_state_fields(p_it_tab.get("state"))
            and p_fm_menu.get("ok") is True and erp._has_state_fields(p_fm_menu.get("state"))
            and p_cc_dd2.get("ok") is True and p_cc_dd2.get("matchedBbox") != p_cc_dd.get("matchedBbox")
        )
        report["E3_item2BlindPlanAndState"] = {
            "passed": t3_ok,
            "dropdown": {"ok": p_cc_dd.get("ok"), "bbox": p_cc_dd.get("matchedBbox"), "state": p_cc_dd.get("state")},
            "dropdownAfterExclude": {"ok": p_cc_dd2.get("ok"), "bbox": p_cc_dd2.get("matchedBbox")},
            "toggle": {"ok": p_cc_tg.get("ok"), "bbox": p_cc_tg.get("matchedBbox"), "state": p_cc_tg.get("state")},
            "tab": {"ok": p_it_tab.get("ok"), "bbox": p_it_tab.get("matchedBbox"), "state": p_it_tab.get("state")},
            "menu": {"ok": p_fm_menu.get("ok"), "bbox": p_fm_menu.get("matchedBbox"), "state": p_fm_menu.get("state")},
        }

        # 4. Hierarchical-v4 backtrack + WeChat flat override preserved
        _, _, p_maps = erp._plan_one(srv.base, Path(f_maps), {"reqId": "maps_ok", "app": "Maps", "windowFrame": "auto", "intent": "click_role", "role": "btn_confirm_agree"})
        _, _, p_maps_bt = erp._plan_one(srv.base, Path(f_maps), {
            "reqId": "maps_bt",
            "app": "Maps",
            "windowFrame": "auto",
            "intent": "click_role",
            "role": "btn_confirm_agree",
            "failedBboxes": [p_maps["matchedBbox"]] if p_maps.get("matchedBbox") else [],
        })
        _, _, p_wc = erp._plan_one(srv.base, Path(f_wc), {"reqId": "wc_s", "app": "微信", "windowFrame": [200, 80, 880, 640], "intent": "click_role", "role": "search_box"})
        t4_ok = (
            p_maps.get("ok") is True and p_maps.get("engine") == "hierarchical-v4" and erp._has_state_fields(p_maps.get("state"))
            and (p_maps_bt.get("roleInfo") or {}).get("passUsed") == 2
            and p_wc.get("ok") is True and p_wc.get("engine") == "flat-wechat-v2" and erp._has_state_fields(p_wc.get("state"))
        )
        report["E4_hierBacktrackAndWechatOverride"] = {
            "passed": t4_ok,
            "mapsEngine": p_maps.get("engine"),
            "mapsRegion": p_maps.get("region"),
            "mapsState": p_maps.get("state"),
            "mapsBacktrackPassUsed": (p_maps_bt.get("roleInfo") or {}).get("passUsed"),
            "wechatEngine": p_wc.get("engine"),
            "wechatModel": p_wc.get("modelUsed"),
            "wechatState": p_wc.get("state"),
        }

        report["overallPassed"] = bool(t1_ok and t2_ok and t3_ok and t4_ok)
    finally:
        stop_info = srv.stop()

    report["portClosedCleanly"] = stop_info.get("portClosedCleanly")
    report["exitCode"] = stop_info.get("exitCode")
    OUT_PATH.parent.mkdir(parents=True, exist_ok=True)
    OUT_PATH.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(report, ensure_ascii=False, indent=2))
    return 0 if report["overallPassed"] and report["portClosedCleanly"] and report["actuationsPerformed"] == 0 else 1


if __name__ == "__main__":
    raise SystemExit(main())
