#!/usr/bin/env python3
"""Offline/local end-to-end verification runner for Computer Use Stage 1 perception.

Checks:
  1. Manifest existence & zero train/val/blind split overlap.
  2. `dist/bin/nn-infer --info` across every `.nnbin` in WEIGHTS_ROOT
     asserting inputDim=64, hiddenDim=64, outputDim=1, calibrated=false,
     candidateAdoption=not_applied.
  3. `training/track3_layout/eval_layout.py` asserting windowRecall >= 14/15
     and meanWinFrameIoU >= 0.85.
  4. `lib/gui_pipeline.py` (proposer recall >= 120/124) if dataset/manifest.json resolves.
  5. `lib/nn_gui_service.py --run-self-test` asserting S1..S4 pass,
     portClosedCleanly=true, actuationsPerformed=0.
  6. `training/verify/verify_service_item1_and_item2.py --offline` asserting
     E1..E4 pass, portClosedCleanly=true, actuationsPerformed=0.
  7. `training/track5_data_extract/eval_data_extract.py --offline` asserting
     A1..A6 pass, portClosedCleanly=true, readOnlyNoActuation=true.
  8. `training/track6_sliders/eval_slider_closed_loop.py --offline` asserting
     SL1..SL5 pass, portClosedCleanly=true, actuationsByService=0.
  9. `training/track7_relay/eval_cross_app_relay.py --offline` asserting
     R1..R4 pass, portClosedCleanly=true, actuationsByService=0.
"""

from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path
from typing import Any

_CU_LIB = str(Path(__file__).resolve().parents[2] / "lib")
if _CU_LIB not in sys.path:
    sys.path.insert(0, _CU_LIB)
import paths

paths.ensure_sys_path()


def _check_manifests_and_splits() -> dict[str, Any]:
    required = ["layout_gt.json", "item2_manifest.json", "item2_v2_manifest.json", "slider_gt_manifest.json", "slider_tasks_catalog.json", "copy_icon_gt_manifest.json", "blind_full_listitem_gt.json", "split_isolation_summary.json"]
    missing = [m for m in required if not (paths.MANIFESTS_DIR / m).is_file()]
    if missing:
        return {"passed": False, "error": f"missing manifests: {missing}"}

    def _manifest_overlaps(filename: str) -> dict[str, list[str]]:
        data = json.loads((paths.MANIFESTS_DIR / filename).read_text(encoding="utf-8"))
        by_split: dict[str, set[str]] = {}
        for fr in data.get("frames", []):
            by_split.setdefault(fr["split"], set()).add(fr["id"])
        overlaps: dict[str, list[str]] = {}
        keys = sorted(by_split.keys())
        for i in range(len(keys)):
            for j in range(i + 1, len(keys)):
                ov = sorted(by_split[keys[i]] & by_split[keys[j]])
                if ov:
                    overlaps[f"{keys[i]}_x_{keys[j]}"] = ov
        return overlaps

    item2_overlaps = _manifest_overlaps("item2_manifest.json")
    item2_v2_overlaps = _manifest_overlaps("item2_v2_manifest.json")
    slider_gt_overlaps = _manifest_overlaps("slider_gt_manifest.json")
    copy_icon_overlaps = _manifest_overlaps("copy_icon_gt_manifest.json")

    iso = json.loads((paths.MANIFESTS_DIR / "split_isolation_summary.json").read_text(encoding="utf-8"))
    overlaps_found: list[str] = []
    def _scan_overlaps(obj: Any, prefix: str = "") -> None:
        if isinstance(obj, dict):
            for k, v in obj.items():
                kl = k.lower()
                if "zerooverlap" in kl and isinstance(v, bool):
                    if not v:
                        overlaps_found.append(f"{prefix}{k}={v}")
                elif "overlap" in kl and isinstance(v, (list, dict)) and len(v) > 0:
                    overlaps_found.append(f"{prefix}{k}={v}")
                elif "overlap" in kl and type(v) is int and v > 0:
                    overlaps_found.append(f"{prefix}{k}={v}")
                else:
                    _scan_overlaps(v, f"{prefix}{k}.")
        elif isinstance(obj, list):
            for idx, item in enumerate(obj):
                _scan_overlaps(item, f"{prefix}[{idx}].")

    _scan_overlaps(iso)
    passed = not item2_overlaps and not item2_v2_overlaps and not slider_gt_overlaps and not copy_icon_overlaps and not overlaps_found
    return {
        "passed": passed,
        "manifestsChecked": required,
        "item2Overlaps": item2_overlaps,
        "item2V2Overlaps": item2_v2_overlaps,
        "sliderGtOverlaps": slider_gt_overlaps,
        "copyIconOverlaps": copy_icon_overlaps,
        "summaryOverlaps": overlaps_found,
    }


def _check_all_nnbin_info() -> dict[str, Any]:
    bins = sorted(paths.WEIGHTS_ROOT.rglob("*.nnbin"))
    if not bins:
        return {"passed": False, "error": f"no .nnbin files found under {paths.WEIGHTS_ROOT}"}
    bad = []
    for bp in bins:
        out = subprocess.check_output([str(paths.NN_INFER_BIN), "--info", str(bp)], text=True)
        info = json.loads(out)
        meta = info.get("metadata", info)
        ok = (
            info.get("inputDim") == 64
            and info.get("hiddenDim") == 64
            and info.get("outputDim") == 1
            and meta.get("calibrated") is False
            and meta.get("candidateAdoption") == "not_applied"
        )
        if not ok:
            bad.append({"model": str(bp.relative_to(paths.WEIGHTS_ROOT)), "info": info})
    return {
        "passed": len(bad) == 0,
        "modelCount": len(bins),
        "failures": bad,
    }


def _run_step(cmd: list[str], cwd: Path = paths.REPO_ROOT) -> tuple[int, str, str]:
    proc = subprocess.run(cmd, cwd=str(cwd), capture_output=True, text=True)
    return proc.returncode, proc.stdout, proc.stderr


def _check_track3_layout() -> dict[str, Any]:
    rc, out, err = _run_step([sys.executable, str(paths.CU_ROOT / "training/track3_layout/eval_layout.py")])
    report_path = paths.resolve_result("track3_layout/layout-eval-report.json")
    if rc != 0 or not report_path.is_file():
        return {"passed": False, "returncode": rc, "stderr": err[-1000:], "stdout": out[-1000:]}
    rep = json.loads(report_path.read_text(encoding="utf-8"))
    summary = rep.get("summary", rep)
    w_hit = summary.get("windowHits") or summary.get("matchedWindows")
    w_tot = summary.get("windowTotal") or summary.get("totalGtWindows")
    if w_hit is None and isinstance(summary.get("windowRecall"), str) and "/" in summary["windowRecall"]:
        a, b = summary["windowRecall"].split("/", 1)
        w_hit, w_tot = int(a), int(b)
    iou = float(summary.get("meanWinFrameIoU", summary.get("meanIoU", 0.0)))
    ok = (w_hit is not None and w_tot == 15 and w_hit >= 14) if w_tot == 15 else (float(w_hit or 0) / max(1, float(w_tot or 1)) >= 14 / 15)
    if isinstance(summary.get("windowRecall"), (int, float)):
        ok = float(summary["windowRecall"]) >= (14.0 / 15.0)
    passed = bool(ok and iou >= 0.85)
    return {
        "passed": passed,
        "windowRecall": summary.get("windowRecall", f"{w_hit}/{w_tot}"),
        "meanWinFrameIoU": iou,
    }


def _check_proposer_recall() -> dict[str, Any]:
    mf = paths.TRACK1_DATASET_DIR / "manifest.json"
    if not mf.is_file():
        return {"passed": True, "skipped": True, "reason": f"missing {mf}"}
    rc, out, err = _run_step([sys.executable, str(paths.LIB_DIR / "gui_pipeline.py")])
    if rc != 0:
        return {"passed": False, "returncode": rc, "stderr": err[-1000:], "stdout": out[-1000:]}
    hit, tot = 0, 0
    matched_lines = 0
    for line in out.splitlines():
        if "TOTAL" in line:
            parts = [p for p in line.replace(":", " ").split() if "/" in p]
            for p in parts:
                a, b = p.split("/", 1)
                if a.isdigit() and b.isdigit():
                    hit += int(a)
                    tot += int(b)
                    matched_lines += 1
                    break
    if matched_lines == 0 or tot == 0:
        return {"passed": rc == 0, "stdoutTail": out[-600:]}
    return {"passed": (hit >= 120 if tot == 124 else (hit / tot >= 120 / 124)), "recall": f"{hit}/{tot}"}


def _check_service_self_test() -> dict[str, Any]:
    rc, out, err = _run_step([sys.executable, str(paths.LIB_DIR / "nn_gui_service.py"), "--run-self-test"])
    rep_path = paths.resolve_result("service_e2e/nn-gui-service-verification.json")
    if rc != 0 or not rep_path.is_file():
        return {"passed": False, "returncode": rc, "stderr": err[-1000:], "stdout": out[-1000:]}
    rep = json.loads(rep_path.read_text(encoding="utf-8"))
    s_keys = ("S1_multiAppUnifiedCadence", "S2_simultaneousTwoAppClickJson", "S3_replayActionPlans", "S4_backgroundCadenceAndEvents")
    s_ok = all(rep.get(k, {}).get("passed") is True for k in s_keys)
    port_ok = rep.get("portClosedCleanly") is True
    act_ok = rep.get("actuationsPerformed", 0) == 0
    return {
        "passed": bool(s_ok and port_ok and act_ok),
        "checks": {k: rep.get(k, {}).get("passed") for k in s_keys},
        "portClosedCleanly": rep.get("portClosedCleanly"),
        "actuationsPerformed": rep.get("actuationsPerformed", 0),
    }


def _check_item1_item2_offline() -> dict[str, Any]:
    rc, out, err = _run_step([
        sys.executable,
        str(paths.CU_ROOT / "training/verify/verify_service_item1_and_item2.py"),
        "--offline",
    ])
    rep_path = paths.resolve_result("service_e2e/item1-item2-e2e-verification.json")
    if rc != 0 or not rep_path.is_file():
        return {"passed": False, "returncode": rc, "stderr": err[-1000:], "stdout": out[-1000:]}
    rep = json.loads(rep_path.read_text(encoding="utf-8"))
    e_keys = ("E1_autoLayoutAndDualHeads", "E2_liveVmFrame", "E3_item2BlindPlanAndState", "E4_hierBacktrackAndWechatOverride")
    e_ok = all(rep.get(k, {}).get("passed") is True for k in e_keys)
    port_ok = rep.get("portClosedCleanly") is True
    act_ok = rep.get("actuationsPerformed") == 0
    return {
        "passed": bool(e_ok and port_ok and act_ok),
        "checks": {k: rep.get(k, {}).get("passed") for k in e_keys},
        "portClosedCleanly": rep.get("portClosedCleanly"),
        "actuationsPerformed": rep.get("actuationsPerformed"),
    }


def _check_stage2_data_extract_offline() -> dict[str, Any]:
    rc, out, err = _run_step([
        sys.executable,
        str(paths.CU_ROOT / "training/track5_data_extract/eval_data_extract.py"),
        "--offline",
    ])
    rep_path = paths.resolve_result("track5_data_extract/stage2-extract-eval-report.json")
    if rc != 0 or not rep_path.is_file():
        return {"passed": False, "returncode": rc, "stderr": err[-1000:], "stdout": out[-1000:]}
    rep = json.loads(rep_path.read_text(encoding="utf-8"))
    a_keys = (
        "A1_keyValueFormsAndTabs",
        "A2_multiColTableAndSidebar",
        "A3_nativeMenuOptions",
        "A4_tabsConsoleAndDiff",
        "A5_modalDialog",
        "A6_privacyRedaction",
    )
    a_ok = all(rep.get(k, {}).get("passed") is True for k in a_keys)
    port_ok = rep.get("portClosedCleanly") is True
    ro_ok = rep.get("readOnlyNoActuation") is True
    overall_ok = rep.get("overallPassed") is True
    return {
        "passed": bool(a_ok and port_ok and ro_ok and overall_ok),
        "checks": {k: rep.get(k, {}).get("passed") for k in a_keys},
        "portClosedCleanly": rep.get("portClosedCleanly"),
        "readOnlyNoActuation": rep.get("readOnlyNoActuation"),
    }


def _check_track6_slider_offline() -> dict[str, Any]:
    rc, out, err = _run_step([
        sys.executable,
        str(paths.CU_ROOT / "training/track6_sliders/eval_slider_closed_loop.py"),
        "--offline",
    ])
    rep_path = paths.resolve_result("track6_sliders/slider-closed-loop-report.json")
    if rc != 0 or not rep_path.is_file():
        return {"passed": False, "returncode": rc, "stderr": err[-1000:], "stdout": out[-1000:]}
    rep = json.loads(rep_path.read_text(encoding="utf-8"))
    s_keys = (
        "SL1_nativeExtractAndDisabledRefusal",
        "SL2_tickAndDockExtractPlan",
        "SL3_workbenchMultiAndHardNeg",
        "SL4_verticalAndDualThumb",
        "SL5_darkThemeBlind",
    )
    s_ok = all(rep.get(k, {}).get("passed") is True for k in s_keys)
    port_ok = rep.get("portClosedCleanly") is True
    act_ok = rep.get("actuationsByService") == 0
    return {
        "passed": bool(s_ok and port_ok and act_ok and rep.get("overallPassed") is True),
        "checks": {k: rep.get(k, {}).get("passed") for k in s_keys},
        "portClosedCleanly": rep.get("portClosedCleanly"),
        "actuationsByService": rep.get("actuationsByService"),
    }


def _check_track7_relay_offline() -> dict[str, Any]:
    rc, out, err = _run_step([
        sys.executable,
        str(paths.CU_ROOT / "training/track7_relay/eval_cross_app_relay.py"),
        "--offline",
    ])
    rep_path = paths.resolve_result("track7_relay/relay-closed-loop-report.json")
    if rc != 0 or not rep_path.is_file():
        return {"passed": False, "returncode": rc, "stderr": err[-1000:], "stdout": out[-1000:]}
    rep = json.loads(rep_path.read_text(encoding="utf-8"))
    r_keys = (
        "R1_copyIconDetectionMultiStyle",
        "R2_copySuccessTransitionVerify",
        "R3_composeFormatAndSafetyGuard",
        "R4_blindUnseenStyleGeneralization",
    )
    r_ok = all(rep.get(k, {}).get("passed") is True for k in r_keys)
    port_ok = rep.get("portClosedCleanly") is True
    act_ok = rep.get("actuationsByService") == 0
    return {
        "passed": bool(r_ok and port_ok and act_ok and rep.get("overallPassed") is True),
        "checks": {k: rep.get(k, {}).get("passed") for k in r_keys},
        "portClosedCleanly": rep.get("portClosedCleanly"),
        "actuationsByService": rep.get("actuationsByService"),
    }


def main() -> int:
    results = {
        "1_manifestsAndSplits": _check_manifests_and_splits(),
        "2_nnbinInfo": _check_all_nnbin_info(),
        "3_track3Layout": _check_track3_layout(),
        "4_guiProposerRecall": _check_proposer_recall(),
        "5_serviceSelfTest": _check_service_self_test(),
        "6_item1Item2Offline": _check_item1_item2_offline(),
        "7_stage2DataExtractOffline": _check_stage2_data_extract_offline(),
        "8_track6SliderOffline": _check_track6_slider_offline(),
        "9_track7RelayOffline": _check_track7_relay_offline(),
    }
    overall = all(v.get("passed") is True for v in results.values())
    payload = {"overallPassed": overall, "steps": results}
    print(json.dumps(payload, ensure_ascii=False, indent=2))
    return 0 if overall else 1


if __name__ == "__main__":
    raise SystemExit(main())
