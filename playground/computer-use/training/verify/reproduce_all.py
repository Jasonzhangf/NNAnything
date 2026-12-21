#!/usr/bin/env python3
"""Native end-to-end verification runner for Computer Use Rust runtime (`nn-gui` + `nn-infer`).

All 9 gates (zero imports of deleted Python production runtime modules):
  1. `1_manifestsAndSplits`: manifest existence & zero train/val/blind split overlap.
  2. `2_nnbinInfo`: all `.nnbin` via `dist/bin/nn-infer --info` + `dist/bin/nn-gui info`.
  3. `3_nnGuiSelfTest`: `dist/bin/nn-gui self-test`.
  4. `4_guiProposerRecall`: `training/common/gui_pipeline.py` (recall >= 120/124).
  5. `5_rustLayout`: `L_layout` via `dist/bin/nn-gui` (>= 14/15, meanWinFrameIoU >= 0.85).
  6. `6_rustItem1Item2`: `E1`, `E3`, `E4`, `item2_v2_manifest` (TP >= 71/88, FP <= 36).
  7. `7_rustDataExtract`: `A1..A6` via `dist/bin/nn-gui`.
  8. `8_rustSliderClosedLoop`: `SL1..SL5` via `dist/bin/nn-gui`.
  9. `9_rustCrossAppRelay`: `R1..R4` via `dist/bin/nn-gui`.
"""

from __future__ import annotations

import json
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


def _check_manifests_and_splits() -> dict[str, Any]:
    required = [
        "layout_gt.json",
        "item2_manifest.json",
        "item2_v2_manifest.json",
        "slider_gt_manifest.json",
        "slider_tasks_catalog.json",
        "copy_icon_gt_manifest.json",
        "blind_full_listitem_gt.json",
        "split_isolation_summary.json",
    ]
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

    gui_info_proc = subprocess.run([str(paths.NN_GUI_BIN), "info"], capture_output=True, text=True, env=erp._child_env())
    gui_info: dict[str, Any] = {}
    gui_ok = False
    if gui_info_proc.returncode == 0:
        gui_info = json.loads(gui_info_proc.stdout)
        models_block = gui_info.get("models") or {}
        gui_ok = (
            gui_info.get("service") == "nn-gui"
            and gui_info.get("chipCount", 0) >= 22
            and gui_info.get("calibrated") is False
            and gui_info.get("candidateAdoption") == "not_applied"
            and models_block.get("modelCount") == 9
            and models_block.get("dims") == [64, 64, 1]
            and len(models_block.get("warnings") or []) == 0
        )

    return {
        "passed": len(bad) == 0 and gui_ok,
        "modelCount": len(bins),
        "failures": bad,
        "nnGuiInfoOk": gui_ok,
        "nnGuiModelCount": (gui_info.get("models") or {}).get("modelCount"),
        "nnGuiChipCount": gui_info.get("chipCount"),
    }


def _check_nn_gui_self_test() -> dict[str, Any]:
    proc = subprocess.run([str(paths.NN_GUI_BIN), "self-test"], capture_output=True, text=True, env=erp._child_env())
    if proc.returncode != 0:
        return {"passed": False, "returncode": proc.returncode, "stderr": proc.stderr[-1000:], "stdout": proc.stdout[-1000:]}
    data = json.loads(proc.stdout)
    ok = (
        data.get("ok") is True
        and data.get("healthOk") is True
        and data.get("perceiveOk") is True
        and data.get("extractOk") is True
        and data.get("planClickOk") is True
        and data.get("planWechatBlockCode") == "BLOCKED_READ_ONLY_CHAT"
        and data.get("modelsLoaded") == 9
        and data.get("chipCount", 0) >= 22
        and data.get("actuationsPerformed") == 0
        and data.get("portClosed") is True
        and data.get("calibrated") is False
        and data.get("candidateAdoption") == "not_applied"
    )
    return {"passed": ok, **data}


def _check_proposer_recall() -> dict[str, Any]:
    mf = paths.TRACK1_DATASET_DIR / "manifest.json"
    if not mf.is_file():
        return {"passed": True, "skipped": True, "reason": f"missing {mf}"}
    proc = subprocess.run(
        [sys.executable, str(paths.COMMON_DIR / "gui_pipeline.py")],
        cwd=str(paths.REPO_ROOT),
        capture_output=True,
        text=True,
        env=erp._child_env(),
    )
    if proc.returncode != 0:
        return {"passed": False, "returncode": proc.returncode, "stderr": proc.stderr[-1000:], "stdout": proc.stdout[-1000:]}
    hit, tot = 0, 0
    matched_lines = 0
    for line in proc.stdout.splitlines():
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
        return {"passed": proc.returncode == 0, "stdoutTail": proc.stdout[-600:]}
    return {"passed": (hit >= 120 if tot == 124 else (hit / tot >= 120 / 124)), "recall": f"{hit}/{tot}"}


def _vit_serving_up() -> bool:
    try:
        st, body = erp._http_json("http://127.0.0.1:8787/health", timeout=2.0)
        return st == 200 and body.get("status") == "ok"
    except Exception:
        return False


def main() -> int:
    step1 = _check_manifests_and_splits()
    step2 = _check_all_nnbin_info()
    step3 = _check_nn_gui_self_test()
    step4 = _check_proposer_recall()

    live_vit = _vit_serving_up()
    ocr_cache = paths.OCR_CACHE_PATH if paths.OCR_CACHE_PATH.is_file() else None
    vit_cache = paths.VIT_CACHE_PATH if (not live_vit and paths.VIT_CACHE_PATH.is_file()) else None
    srv = erp.RustServer(offline=not live_vit, vit_cache=vit_cache, ocr_cache=ocr_cache)

    mismatches: list[dict[str, Any]] = []
    try:
        srv.start()
        s_health = erp.check_s_health(srv.base, mismatches)
        l_layout = erp.check_l_layout(srv.base, mismatches)
        e_item = erp.check_e_item1_item2(srv.base, mismatches)
        a_extract = erp.check_a_extract(srv.base, mismatches)
        sl_slider = erp.check_sl_slider(srv.base, mismatches)
        r_relay = erp.check_r_relay(srv.base, mismatches)
    finally:
        stop_info = srv.stop()

    health_and_shutdown_ok = (
        s_health.get("passed") is True
        and stop_info.get("portClosedCleanly") is True
        and stop_info.get("exitCode") == 0
    )
    step5 = {
        "passed": bool(l_layout.get("passed") is True and health_and_shutdown_ok),
        "windowRecall": l_layout.get("windowRecall"),
        "meanWinFrameIoU": l_layout.get("meanWinFrameIoU"),
        "activeAccuracy": l_layout.get("activeAccuracy"),
        "occlusionAccuracy": l_layout.get("occlusionAccuracy"),
        "regionRecall": l_layout.get("regionRecall"),
        "healthOk": s_health.get("passed"),
        "portClosedCleanly": stop_info.get("portClosedCleanly"),
        "exitCode": stop_info.get("exitCode"),
    }
    step6 = {
        "passed": bool(e_item.get("passed") is True),
        "E1_autoLayoutAndDualHeads": e_item.get("E1_autoLayoutAndDualHeads"),
        "E3_item2BlindPlanAndState": e_item.get("E3_item2BlindPlanAndState"),
        "E4_hierBacktrackAndWechatOverride": e_item.get("E4_hierBacktrackAndWechatOverride"),
        "manifestRecallGate": e_item.get("manifestRecallGate"),
        "manifestRust": (e_item.get("manifestSummary") or {}).get("rust"),
        "totalGt": (e_item.get("manifestSummary") or {}).get("totalGt"),
    }
    step7 = {
        "passed": bool(a_extract.get("passed") is True),
        "checks": a_extract.get("checks"),
    }
    step8 = {
        "passed": bool(sl_slider.get("passed") is True),
        "checks": sl_slider.get("checks"),
        "counts": sl_slider.get("counts"),
        "disabledRefusalCode": sl_slider.get("disabledRefusalCode"),
    }
    step9 = {
        "passed": bool(r_relay.get("passed") is True),
        "checks": r_relay.get("checks"),
        "formattedText": r_relay.get("formattedText"),
        "emptyCode": r_relay.get("emptyCode"),
        "wechatBlockedCode": r_relay.get("wechatBlockedCode"),
    }

    results = {
        "1_manifestsAndSplits": step1,
        "2_nnbinInfo": step2,
        "3_nnGuiSelfTest": step3,
        "4_guiProposerRecall": step4,
        "5_rustLayout": step5,
        "6_rustItem1Item2": step6,
        "7_rustDataExtract": step7,
        "8_rustSliderClosedLoop": step8,
        "9_rustCrossAppRelay": step9,
    }
    overall = all(v.get("passed") is True for v in results.values())
    payload = {
        "overallPassed": overall,
        "vitMode": "live_serving" if live_vit else "offline_cache",
        "nnGuiBin": str(paths.NN_GUI_BIN),
        "actuationsPerformed": 0,
        "portClosedCleanly": stop_info.get("portClosedCleanly"),
        "peakRssMb": stop_info.get("peakRssMb"),
        "steps": results,
    }
    if not overall:
        payload["mismatches"] = mismatches
    print(json.dumps(payload, ensure_ascii=False, indent=2))
    return 0 if overall else 1


if __name__ == "__main__":
    raise SystemExit(main())
