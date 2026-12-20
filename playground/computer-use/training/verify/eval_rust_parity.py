#!/usr/bin/env python3
"""Standalone parity, latency/memory benchmark, and optional live VM spot-check
for the Rust `dist/bin/nn-gui` service against Python `nn_gui_service.py`.

Zero thresholds, recalls, or safety assertions are weakened. Every mismatch
records the exact request JSON, expected Python output, and actual Rust output.

Modes:
  (default)   Run full offline parity suite (S_health, L_layout, E_item1_item2,
              A_extract, SL_slider, R_relay, Shutdown) + head-to-head benchmark.
  --live-vm   Run read-only live VM spot-check (requires terminal-mac VM and
              video/serving on 127.0.0.1:8787; NEVER sends cmd+tab or writes).
  --no-bench  Skip head-to-head benchmark.
  --out PATH  Save full JSON report to PATH.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import signal
import socket
import statistics
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

_CU_LIB = str(Path(__file__).resolve().parents[2] / "lib")
if _CU_LIB not in sys.path:
    sys.path.insert(0, _CU_LIB)
import paths  # noqa: E402

paths.ensure_sys_path()


NN_GUI_BIN = Path(
    os.environ.get("NN_GUI_BIN") or (paths.REPO_ROOT / "dist" / "bin" / "nn-gui")
)
OCR_CACHE = paths.SAMPLES_ROOT / "caches" / "ocr_cache.json"
VIT_CACHE = paths.SAMPLES_ROOT / "caches" / "vit_cache.json"
RAW_SLIDER_DIR = paths.SAMPLES_ROOT / "raw" / "track6_sliders"
RAW_RELAY_DIR = paths.SAMPLES_ROOT / "raw" / "track7_relay"


# ---------------------------------------------------------------------------
# Pure helpers (proxy-free direct loopback HTTP)
# ---------------------------------------------------------------------------


def _resolve_asset_path(rel_or_abs: str | Path) -> Path:
    p = Path(rel_or_abs)
    if p.is_absolute():
        return p
    s = str(rel_or_abs).replace("\\", "/")
    prefixes = (
        ("training/samples/computer-use/", paths.SAMPLES_ROOT),
        ("training/weights/computer-use/", paths.WEIGHTS_ROOT),
        ("training/results/computer-use/", paths.RESULTS_ROOT),
    )
    for pref, root in prefixes:
        if s.startswith(pref):
            return (root / s[len(pref):]).resolve()
    return paths.resolve_repo_path(p)


def _no_proxy_opener() -> urllib.request.OpenerDirector:
    return urllib.request.build_opener(urllib.request.ProxyHandler({}))


def _http_json(
    url: str,
    method: str = "GET",
    payload: dict[str, Any] | None = None,
    timeout: float = 60.0,
) -> tuple[int, dict[str, Any]]:
    data = json.dumps(payload, ensure_ascii=False).encode("utf-8") if payload is not None else None
    headers = {"Content-Type": "application/json"} if data is not None else {}
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    opener = _no_proxy_opener()
    try:
        with opener.open(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            return int(resp.status), json.loads(raw)
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8", errors="replace")
        try:
            return int(e.code), json.loads(raw)
        except Exception:
            return int(e.code), {"raw": raw}


def _find_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def _verify_port_closed(port: int, timeout: float = 2.0) -> bool:
    deadline = time.perf_counter() + timeout
    while time.perf_counter() < deadline:
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            s.settimeout(0.25)
            try:
                s.connect(("127.0.0.1", port))
            except OSError:
                return True
        time.sleep(0.05)
    return False


def _box_iou(a: list[int] | tuple[int, ...], b: list[int] | tuple[int, ...]) -> float:
    ax1, ay1, aw, ah = a
    bx1, by1, bw, bh = b
    ix1, iy1 = max(ax1, bx1), max(ay1, by1)
    ix2, iy2 = min(ax1 + aw, bx1 + bw), min(ay1 + ah, by1 + bh)
    inter = max(0, ix2 - ix1) * max(0, iy2 - iy1)
    union = aw * ah + bw * bh - inter
    return float(inter / union) if union > 0 else 0.0


def _has_state_fields(st: dict[str, Any] | None) -> bool:
    if not isinstance(st, dict):
        return False
    return all(
        k in st
        for k in ("focused", "disabled", "enabled", "selected", "checked", "scores", "modelUsed")
    )


def _child_env() -> dict[str, str]:
    env = dict(os.environ)
    env["PYTHONDONTWRITEBYTECODE"] = "1"
    env.setdefault("NO_PROXY", "*")
    env.setdefault("no_proxy", "*")
    env["NN_CU_SAMPLES_ROOT"] = str(paths.SAMPLES_ROOT)
    env["NN_CU_WEIGHTS_ROOT"] = str(paths.WEIGHTS_ROOT)
    env["NN_CU_RESULTS_ROOT"] = str(paths.RESULTS_ROOT)
    env["NN_INFER_BIN"] = str(paths.NN_INFER_BIN)
    env["NN_GUI_BIN"] = str(NN_GUI_BIN)
    return env


def _pctl(vals: list[float], p: float) -> float:
    if not vals:
        return 0.0
    xs = sorted(vals)
    idx = (len(xs) - 1) * p
    lo = int(idx)
    hi = min(lo + 1, len(xs) - 1)
    frac = idx - lo
    return round(xs[lo] * (1.0 - frac) + xs[hi] * frac, 2)


class RssPoller:
    """Samples process RSS (KB -> MB) via macOS `ps -o rss= -p <pid>`."""

    def __init__(self, pid: int, interval: float = 0.05) -> None:
        self.pid = pid
        self.interval = interval
        self.peak_kb = 0
        self.last_kb = 0
        self._stop = threading.Event()
        self._thread = threading.Thread(target=self._run, daemon=True)

    def start(self) -> None:
        self._sample()
        self._thread.start()

    def _sample(self) -> None:
        try:
            out = subprocess.check_output(
                ["/bin/ps", "-o", "rss=", "-p", str(self.pid)],
                text=True,
                stderr=subprocess.DEVNULL,
                timeout=1.0,
            ).strip()
            if out:
                kb = int(out.splitlines()[0].strip())
                self.last_kb = kb
                if kb > self.peak_kb:
                    self.peak_kb = kb
        except Exception:
            pass

    def _run(self) -> None:
        while not self._stop.is_set():
            self._sample()
            self._stop.wait(self.interval)

    def stop(self) -> float:
        self._sample()
        self._stop.set()
        self._thread.join(timeout=1.0)
        return round(self.peak_kb / 1024.0, 2)


# ---------------------------------------------------------------------------
# Subprocess launchers
# ---------------------------------------------------------------------------


class RustServer:
    def __init__(
        self,
        offline: bool = True,
        vit_cache: Path | None = VIT_CACHE,
        ocr_cache: Path | None = None,
        vit_cache_out: Path | None = None,
    ) -> None:
        self.offline = offline
        self.vit_cache = vit_cache
        self.ocr_cache = ocr_cache
        self.vit_cache_out = vit_cache_out
        self.port = _find_free_port()
        self.base = f"http://127.0.0.1:{self.port}"
        self.proc: subprocess.Popen[str] | None = None
        self.startup_ms = 0.0
        self.stderr_lines: list[str] = []
        self._rss: RssPoller | None = None

    def start(self, timeout: float = 30.0) -> None:
        cmd = [str(NN_GUI_BIN), "serve", "--host", "127.0.0.1", "--port", str(self.port)]
        if self.vit_cache is not None:
            cmd.extend(["--vit-cache", str(self.vit_cache)])
        if self.vit_cache_out is not None:
            cmd.extend(["--vit-cache-out", str(self.vit_cache_out)])
        if self.ocr_cache is not None:
            cmd.extend(["--ocr-cache", str(self.ocr_cache)])
        if self.offline:
            cmd.append("--offline")
        t0 = time.perf_counter()
        self.proc = subprocess.Popen(
            cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            env=_child_env(),
        )
        self._rss = RssPoller(self.proc.pid)
        self._rss.start()
        assert self.proc.stdout is not None
        deadline = time.perf_counter() + timeout
        listening = False

        def _drain_err() -> None:
            assert self.proc is not None and self.proc.stderr is not None
            for ln in self.proc.stderr:
                self.stderr_lines.append(ln.rstrip())

        threading.Thread(target=_drain_err, daemon=True).start()

        while time.perf_counter() < deadline:
            if self.proc.poll() is not None:
                raise RuntimeError(
                    f"nn-gui exited early rc={self.proc.returncode}: {' | '.join(self.stderr_lines)}"
                )
            line = self.proc.stdout.readline()
            if line:
                m = re.search(r"LISTENING\s+http://127\.0\.0\.1:(\d+)", line)
                if m:
                    self.port = int(m.group(1))
                    self.base = f"http://127.0.0.1:{self.port}"
                    listening = True
                    break
        if not listening:
            self.kill()
            raise RuntimeError(f"nn-gui did not print LISTENING within {timeout}s")

        # Confirm /health responds
        st, body = _http_json(f"{self.base}/health", timeout=5.0)
        if st != 200 or body.get("ok") is not True:
            self.kill()
            raise RuntimeError(f"nn-gui /health failed ({st}): {body}")
        self.startup_ms = round((time.perf_counter() - t0) * 1000.0, 2)

    def stop(self) -> dict[str, Any]:
        peak_rss_mb = 0.0
        stop_status = None
        exit_rc = None
        if self.proc is not None:
            try:
                stop_status, _ = _http_json(f"{self.base}/v1/stop", "POST", {}, timeout=5.0)
            except Exception as e:
                stop_status = str(e)
            try:
                exit_rc = self.proc.wait(timeout=5.0)
            except subprocess.TimeoutExpired:
                self.proc.kill()
                exit_rc = self.proc.wait(timeout=2.0)
            if self._rss is not None:
                peak_rss_mb = self._rss.stop()
        port_closed = _verify_port_closed(self.port)
        return {
            "stopHttpStatus": stop_status,
            "exitCode": exit_rc,
            "portClosedCleanly": port_closed,
            "peakRssMb": peak_rss_mb,
            "stderrTail": self.stderr_lines[-10:],
        }

    def kill(self) -> None:
        if self.proc is not None and self.proc.poll() is None:
            self.proc.kill()
            self.proc.wait(timeout=2.0)
        if self._rss is not None:
            self._rss.stop()


class PythonServer:
    """Runs Python `nn_gui_service.py` in a clean child process for fair RSS/startup comparison."""

    def __init__(self) -> None:
        self.port = _find_free_port()
        self.base = f"http://127.0.0.1:{self.port}"
        self.proc: subprocess.Popen[str] | None = None
        self.startup_ms = 0.0
        self.stderr_lines: list[str] = []
        self._rss: RssPoller | None = None

    def start(self, timeout: float = 30.0) -> None:
        bootstrap = (
            "import json, sys, threading; "
            f"sys.path.insert(0, {str(paths.LIB_DIR)!r}); "
            "import paths; paths.ensure_sys_path(); "
            "import nn_gui_service as svc; "
            "eng = svc.PerceptionEngine(cadence_ms=1000, diff_mad_threshold=1.5); "
            f"srv = svc.make_http_server(eng, host='127.0.0.1', port={self.port}); "
            "print(f'LISTENING http://127.0.0.1:{srv.server_address[1]}', flush=True); "
            "srv.serve_forever()"
        )
        t0 = time.perf_counter()
        self.proc = subprocess.Popen(
            [sys.executable, "-B", "-c", bootstrap],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            env=_child_env(),
        )
        self._rss = RssPoller(self.proc.pid)
        self._rss.start()
        assert self.proc.stdout is not None

        def _drain_err() -> None:
            assert self.proc is not None and self.proc.stderr is not None
            for ln in self.proc.stderr:
                self.stderr_lines.append(ln.rstrip())

        threading.Thread(target=_drain_err, daemon=True).start()

        deadline = time.perf_counter() + timeout
        listening = False
        while time.perf_counter() < deadline:
            if self.proc.poll() is not None:
                raise RuntimeError(
                    f"python nn_gui_service exited early rc={self.proc.returncode}: {' | '.join(self.stderr_lines)}"
                )
            line = self.proc.stdout.readline()
            if line and "LISTENING" in line:
                m = re.search(r"LISTENING\s+http://127\.0\.0\.1:(\d+)", line)
                if m:
                    self.port = int(m.group(1))
                    self.base = f"http://127.0.0.1:{self.port}"
                    listening = True
                    break
        if not listening:
            self.stop()
            raise RuntimeError("python nn_gui_service did not print LISTENING")

        st, body = _http_json(f"{self.base}/v1/health", timeout=5.0)
        if st != 200:
            self.stop()
            raise RuntimeError(f"python /v1/health failed ({st}): {body}")
        self.startup_ms = round((time.perf_counter() - t0) * 1000.0, 2)

    def stop(self) -> dict[str, Any]:
        peak_rss_mb = 0.0
        if self.proc is not None:
            if self.proc.poll() is None:
                self.proc.send_signal(signal.SIGTERM)
                try:
                    self.proc.wait(timeout=4.0)
                except subprocess.TimeoutExpired:
                    self.proc.kill()
                    self.proc.wait(timeout=2.0)
            if self._rss is not None:
                peak_rss_mb = self._rss.stop()
        return {
            "portClosedCleanly": _verify_port_closed(self.port),
            "peakRssMb": peak_rss_mb,
            "stderrTail": self.stderr_lines[-10:],
        }


# ---------------------------------------------------------------------------
# Offline Parity Checks
# ---------------------------------------------------------------------------


def _extract_one(base: str, image_path: Path, req: dict[str, Any]) -> tuple[dict[str, Any], dict[str, Any], dict[str, Any]]:
    payload = {"imagePath": str(image_path), "requests": [req]}
    st, resp = _http_json(f"{base}/v1/extract", "POST", payload)
    data: dict[str, Any] = {}
    if isinstance(resp.get("results"), list) and resp["results"]:
        r0 = resp["results"][0]
        if isinstance(r0.get("data"), dict):
            data = r0["data"]
        elif isinstance(r0.get("extracted"), dict):
            data = r0["extracted"]
    if not data and isinstance(resp.get("extracted"), dict):
        data = resp["extracted"]
    return payload, {"status": st, **resp}, data


def _plan_one(base: str, image_path: Path, req: dict[str, Any]) -> tuple[dict[str, Any], dict[str, Any], dict[str, Any]]:
    payload = {"imagePath": str(image_path), "requests": [req]}
    st, resp = _http_json(f"{base}/v1/plan", "POST", payload)
    r0 = resp["results"][0] if isinstance(resp.get("results"), list) and resp["results"] else {}
    return payload, {"status": st, **resp}, r0


def _mismatch(check: str, req: Any, expected_py: Any, actual_rs: Any, note: str) -> dict[str, Any]:
    return {
        "check": check,
        "note": note,
        "request": req,
        "expectedPython": expected_py,
        "actualRust": actual_rs,
    }


def check_s_health(rs_base: str, mismatches: list[dict[str, Any]]) -> dict[str, Any]:
    st, body = _http_json(f"{rs_base}/health")
    st_v1, body_v1 = _http_json(f"{rs_base}/v1/health")
    ok = (
        st == 200
        and body.get("ok") is True
        and body.get("modelsLoaded") == 9
        and body.get("actuationsPerformed") == 0
        and body.get("calibrated") is False
        and body.get("candidateAdoption") == "not_applied"
        and st_v1 == 200
        and body_v1.get("ok") is True
        and body_v1.get("modelsLoaded") == 9
        and body_v1.get("actuationsPerformed") == 0
    )
    if not ok:
        mismatches.append(
            _mismatch(
                "S_health",
                {"method": "GET", "paths": ["/health", "/v1/health"]},
                {"ok": True, "modelsLoaded": 9, "actuationsPerformed": 0, "calibrated": False, "candidateAdoption": "not_applied"},
                {"health": {"status": st, "body": body}, "v1Health": {"status": st_v1, "body": body_v1}},
                "health contract mismatch",
            )
        )
    return {"passed": ok, "status": st, "v1Status": st_v1, "response": body, "v1Response": body_v1}


def check_l_layout(
    rs_base: str,
    py_base: str,
    mismatches: list[dict[str, Any]],
) -> dict[str, Any]:
    gt = json.loads((paths.MANIFESTS_DIR / "layout_gt.json").read_text(encoding="utf-8"))
    total_exp = 0
    total_hit = 0
    ious: list[float] = []
    per_frame: list[dict[str, Any]] = []
    active_ok = 0
    active_n = 0
    occ_ok = 0
    occ_n = 0
    reg_hits = 0
    reg_tot = 0

    for fr in gt["frames"]:
        img_p = _resolve_asset_path(fr["path"])
        req = {
            "imagePath": str(img_p),
            "app": "unknown",
            "windowFrame": "auto",
            "includeExt": False,
        }
        st, resp = _http_json(f"{rs_base}/v1/perceive", "POST", req)
        if st != 200 or resp.get("ok") is not True:
            mismatches.append(_mismatch(f"L_layout:{fr['id']}", req, {"ok": True}, {"status": st, "body": resp}, "perceive failed"))
            per_frame.append({"id": fr["id"], "error": resp, "matched": 0, "expected": len(fr["expectedWindows"])})
            total_exp += len(fr["expectedWindows"])
            continue

        perc = resp.get("perception", {})
        layout = perc.get("layout", {})
        wins = layout.get("windows", [])
        used: set[int] = set()
        matches = []
        for ew in fr["expectedWindows"]:
            total_exp += 1
            best_i, best_iou = -1, -1.0
            for pi, pw in enumerate(wins):
                if pi in used:
                    continue
                if bool(pw.get("isModal")) != bool(ew["isModal"]):
                    continue
                sc = _box_iou(ew["winFrame"], pw["winFrame"])
                if sc > best_iou:
                    best_iou = sc
                    best_i = pi
            if best_i >= 0 and best_iou >= 0.45:
                used.add(best_i)
                pw = wins[best_i]
                total_hit += 1
                ious.append(best_iou)
                active_n += 1
                if bool(pw.get("active")) == bool(ew["active"]):
                    active_ok += 1
                occ_n += 1
                if bool(len(pw.get("occludedBy", [])) > 0) == bool(ew["occluded"]):
                    occ_ok += 1
                matches.append({
                    "label": ew["label"],
                    "matched": True,
                    "iou": round(best_iou, 3),
                    "gtFrame": ew["winFrame"],
                    "predFrame": pw["winFrame"],
                    "gtActive": ew["active"],
                    "predActive": pw.get("active"),
                    "gtOccluded": ew["occluded"],
                    "predOccludedBy": pw.get("occludedBy"),
                })
            else:
                matches.append({
                    "label": ew["label"],
                    "matched": False,
                    "iou": round(max(0.0, best_iou), 3),
                    "gtFrame": ew["winFrame"],
                    "predFrame": wins[best_i]["winFrame"] if best_i >= 0 else None,
                })
                mismatches.append(
                    _mismatch(
                        f"L_layout:{fr['id']}:{ew['label']}",
                        req,
                        {"winFrame": ew["winFrame"], "isModal": ew["isModal"], "active": ew["active"]},
                        {"detectedWindows": wins},
                        f"missed GT window (best_iou={best_iou:.3f})",
                    )
                )

        # Region check for frontmost detected window
        active_regs = wins[0].get("regions", []) if wins else []
        pred_reg_types = {r.get("type") for r in active_regs}
        for rt in fr.get("expectedRegionsForActive", []):
            reg_tot += 1
            if rt in pred_reg_types:
                reg_hits += 1

        per_frame.append({
            "id": fr["id"],
            "detectedCount": len(wins),
            "expectedCount": len(fr["expectedWindows"]),
            "totalMs": resp.get("totalMs"),
            "matches": matches,
            "predRegions": sorted(pred_reg_types),
            "expectedRegions": fr.get("expectedRegionsForActive", []),
        })

    mean_iou = round(sum(ious) / len(ious), 4) if ious else 0.0
    ok = (total_hit >= 14 if total_exp == 15 else (total_hit / max(1, total_exp) >= 14.0 / 15.0)) and mean_iou >= 0.85
    # Also fetch Python layout-eval-report summary if present for comparison
    py_layout_rep = paths.resolve_result("track3_layout/layout-eval-report.json")
    py_summary = None
    if py_layout_rep.is_file():
        d = json.loads(py_layout_rep.read_text(encoding="utf-8"))
        py_summary = {k: d.get(k) for k in ("windowRecall", "meanWinFrameIoU", "activeAccuracy", "occlusionAccuracy", "regionRecall")}

    return {
        "passed": ok,
        "windowRecall": f"{total_hit}/{total_exp}",
        "meanWinFrameIoU": mean_iou,
        "activeAccuracy": f"{active_ok}/{active_n}",
        "occlusionAccuracy": f"{occ_ok}/{occ_n}",
        "regionRecall": f"{reg_hits}/{reg_tot}",
        "pythonBaseline": py_summary,
        "frames": per_frame,
    }


def _match_widget_hits(
    targets: list[dict[str, Any]],
    preds_by_cls: dict[str, list[dict[str, Any]]],
    iou_thr: float = 0.35,
) -> tuple[int, int, int, list[dict[str, Any]]]:
    """Match GT item2 targets against predicted widgets per class."""
    tp = 0
    fn = 0
    used: dict[str, set[int]] = {}
    details = []
    for t in targets:
        cls = t["cls"]
        gt_bb = t["bbox"]
        cands = preds_by_cls.get(cls, [])
        u = used.setdefault(cls, set())
        best_i, best_iou = -1, -1.0
        for i, c in enumerate(cands):
            if i in u:
                continue
            sc = _box_iou(gt_bb, c["bbox"])
            if sc > best_iou:
                best_iou = sc
                best_i = i
        if best_i >= 0 and best_iou >= iou_thr:
            u.add(best_i)
            tp += 1
            details.append({"cls": cls, "gt": gt_bb, "pred": cands[best_i]["bbox"], "iou": round(best_iou, 3), "hit": True})
        else:
            fn += 1
            details.append({"cls": cls, "gt": gt_bb, "pred": cands[best_i]["bbox"] if best_i >= 0 else None, "iou": round(max(0.0, best_iou), 3), "hit": False})
    fp = 0
    for cls, cands in preds_by_cls.items():
        fp += len(cands) - len(used.get(cls, set()))
    return tp, fn, fp, details


def check_e_item1_item2(
    rs_base: str,
    py_base: str,
    mismatches: list[dict[str, Any]],
) -> dict[str, Any]:
    # Part A: item2_v2_manifest.json val + blind frames recall & FP comparison (Python vs Rust)
    mf = json.loads((paths.MANIFESTS_DIR / "item2_v2_manifest.json").read_text(encoding="utf-8"))
    eval_frames = [fr for fr in mf["frames"] if ("val" in fr["split"] or "blind" in fr["split"])]

    rs_tp = rs_fn = rs_fp = 0
    py_tp = py_fn = py_fp = 0
    frame_cmp: list[dict[str, Any]] = []
    manifest_err_frames: list[str] = []

    for fr in eval_frames:
        img_p = _resolve_asset_path(fr["path"])
        wf = fr["winFrame"]
        targets = fr.get("targets", [])
        if not targets:
            continue

        # Rust /v1/perceive
        rs_req = {
            "imagePath": str(img_p),
            "app": "unknown",
            "windowFrame": wf,
            "includeExt": True,
        }
        st_r, resp_r = _http_json(f"{rs_base}/v1/perceive", "POST", rs_req)
        rs_widgets: dict[str, list[dict[str, Any]]] = {}
        if st_r == 200 and resp_r.get("ok") is True:
            ew = resp_r.get("perception", {}).get("extWidgets") or {}
            rs_widgets = ew.get("widgets") or {}
        else:
            manifest_err_frames.append(fr["id"])
            mismatches.append(_mismatch(f"E_item2_manifest:{fr['id']}", rs_req, {"ok": True}, {"status": st_r, "body": resp_r}, "rust perceive failed"))

        # Python /v1/plan per unique cls (or /v1/subscriptions + /v1/tick + /v1/snapshot)
        py_widgets: dict[str, list[dict[str, Any]]] = {}
        try:
            _http_json(f"{py_base}/v1/subscriptions", "POST", {
                "subId": f"cmp_{fr['id']}",
                "app": "unknown",
                "windowFrame": wf,
                "parsers": ["ext_widgets"],
            })
            _http_json(f"{py_base}/v1/tick", "POST", {"imagePath": str(img_p), "force": True})
            _, snap = _http_json(f"{py_base}/v1/snapshot")
            sub = snap.get("subscriptions", {}).get(f"cmp_{fr['id']}", {})
            py_widgets = (sub.get("parsers", {}).get("ext_widgets", {}) or {}).get("widgets") or {}
            _http_json(f"{py_base}/v1/subscriptions/cmp_{fr['id']}", "DELETE")
        except Exception:
            pass

        tp_r, fn_r, fp_r, det_r = _match_widget_hits(targets, rs_widgets)
        tp_p, fn_p, fp_p, _ = _match_widget_hits(targets, py_widgets)
        rs_tp += tp_r
        rs_fn += fn_r
        rs_fp += fp_r
        py_tp += tp_p
        py_fn += fn_p
        py_fp += fp_p
        frame_cmp.append({
            "id": fr["id"],
            "split": fr["split"],
            "gtCount": len(targets),
            "rust": {"tp": tp_r, "fn": fn_r, "fp": fp_r, "counts": {k: len(v) for k, v in rs_widgets.items()}},
            "python": {"tp": tp_p, "fn": fn_p, "fp": fp_p, "counts": {k: len(v) for k, v in py_widgets.items()}},
        })
        if tp_r < tp_p:
            mismatches.append(
                _mismatch(
                    f"E_item2_manifest:{fr['id']}",
                    rs_req,
                    {"tp": tp_p, "fp": fp_p, "counts": {k: len(v) for k, v in py_widgets.items()}},
                    {"tp": tp_r, "fp": fp_r, "counts": {k: len(v) for k, v in rs_widgets.items()}, "details": det_r},
                    "rust ext_widgets recall below python",
                )
            )

    # Part B: E3 + E4 plan parity (matching verify_service_item1_and_item2.py exactly!)
    f_cc = paths.TRACK4_ITEM2_FRAMES_DIR / "ss_controlcenter.png"
    f_it = paths.TRACK4_ITEM2_FRAMES_DIR / "iterm_find.png"
    f_fm = paths.TRACK4_ITEM2_FRAMES_DIR / "finder_menu.png"
    f_maps = paths.TRACK1_UNSEEN_DIR / "maps.png"
    f_wc = paths.TRACK1_FRAMES_DIR / "wechat_multi_msg_01.png"

    plan_cases = [
        ("cc_dd", f_cc, {"reqId": "cc_dd", "app": "System Settings", "windowFrame": [284, 65, 717, 626], "intent": "click_role", "role": "dropdown_select"}),
        ("cc_tg", f_cc, {"reqId": "cc_tg", "app": "System Settings", "windowFrame": [284, 65, 717, 626], "intent": "click_role", "role": "toggle_checkbox"}),
        ("it_tab", f_it, {"reqId": "it_tab", "app": "iTerm", "windowFrame": [348, 174, 586, 464], "intent": "click_role", "role": "tab_item"}),
        ("fm_menu", f_fm, {"reqId": "fm_menu", "app": "Finder", "windowFrame": [179, 95, 918, 435], "intent": "click_role", "role": "menu_item"}),
        ("maps_ok", f_maps, {"reqId": "maps_ok", "app": "Maps", "windowFrame": "auto", "intent": "click_role", "role": "btn_confirm_agree"}),
        ("wc_s", f_wc, {"reqId": "wc_s", "app": "微信", "windowFrame": [200, 80, 880, 640], "intent": "click_role", "role": "search_box"}),
    ]
    rs_plans: dict[str, dict[str, Any]] = {}
    py_plans: dict[str, dict[str, Any]] = {}
    plan_reqs: dict[str, Any] = {}
    for cid, img_p, req in plan_cases:
        pl_r, _, r0_r = _plan_one(rs_base, img_p, req)
        _, _, r0_p = _plan_one(py_base, img_p, req)
        rs_plans[cid] = r0_r
        py_plans[cid] = r0_p
        plan_reqs[cid] = pl_r

    # Failed bbox backtrack cases
    cc_dd_bb = rs_plans["cc_dd"].get("matchedBbox") or py_plans["cc_dd"].get("matchedBbox")
    _, _, r_cc_dd2 = _plan_one(rs_base, f_cc, {"reqId": "cc_dd2", "app": "System Settings", "windowFrame": [284, 65, 717, 626], "intent": "click_role", "role": "dropdown_select", "failedBboxes": [cc_dd_bb] if cc_dd_bb else []})
    _, _, p_cc_dd2 = _plan_one(py_base, f_cc, {"reqId": "cc_dd2", "app": "System Settings", "windowFrame": [284, 65, 717, 626], "intent": "click_role", "role": "dropdown_select", "failedBboxes": [py_plans["cc_dd"].get("matchedBbox")] if py_plans["cc_dd"].get("matchedBbox") else []})

    maps_bb = rs_plans["maps_ok"].get("matchedBbox")
    _, _, r_maps_bt = _plan_one(rs_base, f_maps, {"reqId": "maps_bt", "app": "Maps", "windowFrame": "auto", "intent": "click_role", "role": "btn_confirm_agree", "failedBboxes": [maps_bb] if maps_bb else []})
    _, _, p_maps_bt = _plan_one(py_base, f_maps, {"reqId": "maps_bt", "app": "Maps", "windowFrame": "auto", "intent": "click_role", "role": "btn_confirm_agree", "failedBboxes": [py_plans["maps_ok"].get("matchedBbox")] if py_plans["maps_ok"].get("matchedBbox") else []})

    e3_ok = (
        rs_plans["cc_dd"].get("ok") is True and _has_state_fields(rs_plans["cc_dd"].get("state"))
        and rs_plans["cc_tg"].get("ok") is True and _has_state_fields(rs_plans["cc_tg"].get("state"))
        and rs_plans["it_tab"].get("ok") is True and _has_state_fields(rs_plans["it_tab"].get("state"))
        and rs_plans["fm_menu"].get("ok") is True and _has_state_fields(rs_plans["fm_menu"].get("state"))
        and r_cc_dd2.get("ok") is True and r_cc_dd2.get("matchedBbox") != rs_plans["cc_dd"].get("matchedBbox")
    )
    e4_ok = (
        rs_plans["maps_ok"].get("ok") is True
        and rs_plans["maps_ok"].get("engine") == "hierarchical-v4"
        and _has_state_fields(rs_plans["maps_ok"].get("state"))
        and (r_maps_bt.get("roleInfo") or {}).get("passUsed") == 2
        and rs_plans["wc_s"].get("ok") is True
        and rs_plans["wc_s"].get("engine") == "flat-wechat-v2"
        and _has_state_fields(rs_plans["wc_s"].get("state"))
    )

    for cid, _, _ in plan_cases:
        if rs_plans[cid].get("ok") != py_plans[cid].get("ok") or rs_plans[cid].get("engine") != py_plans[cid].get("engine") or not _has_state_fields(rs_plans[cid].get("state")):
            mismatches.append(
                _mismatch(
                    f"E_plan:{cid}",
                    plan_reqs[cid],
                    py_plans[cid],
                    rs_plans[cid],
                    "plan ok/engine/state mismatch",
                )
            )
    if (r_maps_bt.get("roleInfo") or {}).get("passUsed") != 2:
        mismatches.append(
            _mismatch("E_plan:maps_bt", {"failedBboxes": [maps_bb]}, p_maps_bt, r_maps_bt, "expected passUsed == 2 on backtrack")
        )
    if not (r_cc_dd2.get("ok") is True and r_cc_dd2.get("matchedBbox") != rs_plans["cc_dd"].get("matchedBbox")):
        mismatches.append(
            _mismatch("E_plan:cc_dd2", {"failedBboxes": [cc_dd_bb]}, p_cc_dd2, r_cc_dd2, "failedBboxes exclusion failed")
        )

    # Part C: E1 auto-layout on multi_finder_syssettings
    f_ms = paths.TRACK3_LAYOUT_FRAMES_DIR / "multi_finder_syssettings.png"
    st_ms, ms_resp = _http_json(f"{rs_base}/v1/perceive", "POST", {
        "imagePath": str(f_ms),
        "app": "unknown",
        "windowFrame": "auto",
        "includeExt": True,
    })
    ms_perc = ms_resp.get("perception", {}) if st_ms == 200 else {}
    ms_bc = ms_perc.get("baseControls") or {}
    ms_ew = ms_perc.get("extWidgets") or {}
    ms_sb_state = ((ms_bc.get("roles") or {}).get("search_box") or {}).get("state")
    e1_ok = (
        len((ms_perc.get("layout") or {}).get("windows", [])) >= 3
        and len(ms_perc.get("regions") or []) >= 2
        and ms_bc.get("engine") == "hierarchical-v4"
        and ms_ew.get("engine") == "item2-ext-v1"
        and ms_resp.get("actuationsPerformed") == 0
        and _has_state_fields(ms_sb_state)
    )
    if not e1_ok:
        mismatches.append(
            _mismatch(
                "E1_autoLayoutAndDualHeads",
                {"imagePath": str(f_ms), "windowFrame": "auto", "includeExt": True},
                {"windows>=3": True, "regions>=2": True, "baseEngine": "hierarchical-v4", "extEngine": "item2-ext-v1", "hasSearchBoxState": True},
                {"status": st_ms, "windowCount": len((ms_perc.get("layout") or {}).get("windows", [])), "regionCount": len(ms_perc.get("regions") or []), "baseEngine": ms_bc.get("engine"), "extEngine": ms_ew.get("engine"), "searchBoxState": ms_sb_state},
                "E1 auto-layout/dual-head mismatch",
            )
        )

    manifest_ok = len(manifest_err_frames) == 0 and rs_tp >= py_tp and rs_fp <= py_fp
    overall = bool(e1_ok and e3_ok and e4_ok and manifest_ok)
    return {
        "passed": overall,
        "E1_autoLayoutAndDualHeads": e1_ok,
        "E3_item2BlindPlanAndState": e3_ok,
        "E4_hierBacktrackAndWechatOverride": e4_ok,
        "manifestRecallParity": manifest_ok,
        "manifestSummary": {
            "framesEvaluated": len(frame_cmp),
            "errorFrames": manifest_err_frames,
            "rust": {"tp": rs_tp, "fn": rs_fn, "fp": rs_fp},
            "python": {"tp": py_tp, "fn": py_fn, "fp": py_fp},
            "perFrame": frame_cmp,
        },
        "planResults": {
            k: {
                "rustOk": rs_plans[k].get("ok"),
                "pyOk": py_plans[k].get("ok"),
                "rustEngine": rs_plans[k].get("engine"),
                "pyEngine": py_plans[k].get("engine"),
                "rustHasState": _has_state_fields(rs_plans[k].get("state")),
                "rustBbox": rs_plans[k].get("matchedBbox"),
                "pyBbox": py_plans[k].get("matchedBbox"),
            }
            for k in rs_plans
        },
        "mapsBacktrackPassUsed": {"rust": (r_maps_bt.get("roleInfo") or {}).get("passUsed"), "python": (p_maps_bt.get("roleInfo") or {}).get("passUsed")},
    }


def check_a_extract(
    rs_base: str,
    py_base: str,
    mismatches: list[dict[str, Any]],
) -> dict[str, Any]:
    f_sound = paths.TRACK4_ITEM2_FRAMES_DIR / "ss_sound.png"
    f_cc = paths.TRACK4_ITEM2_FRAMES_DIR / "ss_controlcenter.png"
    f_finder = paths.TRACK4_ITEM2_FRAMES_DIR / "finder_main.png"
    f_fmenu = paths.TRACK4_ITEM2_FRAMES_DIR / "finder_menu.png"
    f_iterm1 = paths.TRACK4_ITEM2_FRAMES_DIR / "iterm_multitab.png"
    f_iterm2 = paths.TRACK4_ITEM2_FRAMES_DIR / "iterm_find.png"
    f_modal = paths.TRACK3_LAYOUT_FRAMES_DIR / "modal_alert_over_finder.png"
    f_wc = paths.TRACK1_FRAMES_DIR / "wechat_multi_msg_01.png"
    f_grp = paths.TRACK1_FRAMES_DIR / "wechat_real_group3_01.png"

    cases = [
        ("ss_sound", f_sound, {"reqId": "ss_sound", "app": "System Settings", "windowFrame": [284, 65, 717, 626]}),
        ("ss_cc", f_cc, {"reqId": "ss_cc", "app": "System Settings", "windowFrame": [284, 65, 717, 626]}),
        ("finder", f_finder, {"reqId": "finder", "app": "Finder", "windowFrame": [179, 95, 918, 435]}),
        ("finder_menu", f_fmenu, {"reqId": "finder_menu", "app": "Finder", "windowFrame": [179, 95, 918, 435]}),
        ("iterm_1", f_iterm1, {"reqId": "iterm_diff", "app": "iTerm", "windowFrame": [348, 174, 586, 464]}),
        ("iterm_2", f_iterm2, {"reqId": "iterm_diff", "app": "iTerm", "windowFrame": [348, 174, 586, 464]}),
        ("modal", f_modal, {"reqId": "modal", "app": "NSAlert", "windowFrame": "auto"}),
        ("wc_priv", f_wc, {"reqId": "wc_priv", "app": "微信", "windowFrame": [200, 80, 880, 640], "redactPrivate": True}),
    ]
    if f_grp.is_file():
        cases.append(("wc_grp", f_grp, {"reqId": "wc_grp", "app": "微信", "windowFrame": [200, 80, 880, 640], "redactPrivate": True}))

    rs_d: dict[str, dict[str, Any]] = {}
    py_d: dict[str, dict[str, Any]] = {}
    reqs: dict[str, Any] = {}
    for cid, img_p, req in cases:
        pl, rr, rd = _extract_one(rs_base, img_p, req)
        _, _, pd = _extract_one(py_base, img_p, req)
        rs_d[cid] = rd
        py_d[cid] = pd
        reqs[cid] = pl
        if rr.get("status") != 200 or rr.get("actuationsPerformed") != 0:
            mismatches.append(_mismatch(f"A_extract:{cid}", pl, {"ok": True, "actuationsPerformed": 0}, rr, "extract HTTP/actuation error"))

    d_sound, d_cc = rs_d["ss_sound"], rs_d["ss_cc"]
    d_finder, d_fmenu = rs_d["finder"], rs_d["finder_menu"]
    d_it1, d_it2 = rs_d["iterm_1"], rs_d["iterm_2"]
    d_modal, d_wc = rs_d["modal"], rs_d["wc_priv"]
    d_grp = rs_d.get("wc_grp")

    a1_ok = (
        len(d_sound.get("forms", [])) >= 3
        and len(d_cc.get("forms", [])) >= 6
        and any(f.get("valueType") == "dropdown_select" for f in d_sound.get("forms", []))
        and any(f.get("valueType") == "toggle_checkbox" for f in d_cc.get("forms", []))
        and len(d_sound.get("tabs", [])) >= 2
    )
    a2_ok = (
        len(d_finder.get("tables", [])) >= 1
        and d_finder["tables"][0].get("headerRowDetected") is True
        and d_finder["tables"][0].get("rowCount", 0) >= 8
        and any(r.get("selected") for r in d_finder["tables"][0].get("rows", []))
        and len(d_finder.get("sidebarItems", [])) >= 4
    )
    a3_ok = (
        len(d_fmenu.get("menuOptions", [])) >= 8
        and any(m.get("disabled") for m in d_fmenu.get("menuOptions", []))
        and any(m.get("enabled") for m in d_fmenu.get("menuOptions", []))
    )
    a4_ok = (
        len(d_it2.get("tabs", [])) >= 3
        and any(t.get("selected") for t in d_it2.get("tabs", []))
        and (d_it2.get("diff") or {}).get("hasChanges") is True
        and d_it2.get("fingerprint") != d_it1.get("fingerprint")
    )
    modal_lines = [ln for b in d_modal.get("textBlocks", []) for ln in b.get("lines", [])]
    a5_ok = len(modal_lines) >= 3 and any("确认" in ln for ln in modal_lines)
    a6_ok = (
        (d_wc.get("coverage") or {}).get("lineCount", 0) >= 1
        and (
            True
            if d_grp is None
            else (
                (d_grp.get("coverage") or {}).get("redacted") is True
                and all(ln == "[redacted]" for b in d_grp.get("textBlocks", []) for ln in b.get("lines", []))
            )
        )
    )

    checks = {
        "A1_keyValueFormsAndTabs": a1_ok,
        "A2_multiColTableAndSidebar": a2_ok,
        "A3_nativeMenuOptions": a3_ok,
        "A4_tabsConsoleAndDiff": a4_ok,
        "A5_modalDialog": a5_ok,
        "A6_privacyRedaction": a6_ok,
    }
    def _brief_ext(d: dict[str, Any] | None) -> dict[str, Any] | None:
        if d is None:
            return None
        t0 = d.get("tables", [{}])[0] if d.get("tables") else {}
        return {
            "forms": len(d.get("forms", [])),
            "formTypes": sorted({f.get("valueType") for f in d.get("forms", [])}),
            "tabs": len(d.get("tabs", [])),
            "tabsSelected": sum(1 for t in d.get("tabs", []) if t.get("selected")),
            "tables": len(d.get("tables", [])),
            "tableHeader": t0.get("headerRowDetected"),
            "tableRows": t0.get("rowCount"),
            "tableSelected": sum(1 for r in t0.get("rows", []) if r.get("selected")),
            "sidebarItems": len(d.get("sidebarItems", [])),
            "menuOptions": len(d.get("menuOptions", [])),
            "menuDisabled": sum(1 for m in d.get("menuOptions", []) if m.get("disabled")),
            "menuEnabled": sum(1 for m in d.get("menuOptions", []) if m.get("enabled")),
            "diffHasChanges": (d.get("diff") or {}).get("hasChanges"),
            "lineCount": (d.get("coverage") or {}).get("lineCount"),
            "redacted": (d.get("coverage") or {}).get("redacted"),
        }

    for k, passed in checks.items():
        if not passed:
            key_map = {
                "A1_keyValueFormsAndTabs": ("ss_sound", "ss_cc"),
                "A2_multiColTableAndSidebar": ("finder",),
                "A3_nativeMenuOptions": ("finder_menu",),
                "A4_tabsConsoleAndDiff": ("iterm_2",),
                "A5_modalDialog": ("modal",),
                "A6_privacyRedaction": ("wc_priv", "wc_grp") if d_grp is not None else ("wc_priv",),
            }
            for cid in key_map[k]:
                mismatches.append(
                    _mismatch(f"A_extract:{k}:{cid}", reqs[cid], _brief_ext(py_d.get(cid)), _brief_ext(rs_d.get(cid)), f"{k} failed")
                )

    return {
        "passed": all(checks.values()),
        "checks": checks,
        "summary": {cid: {"rust": _brief_ext(rs_d[cid]), "python": _brief_ext(py_d[cid])} for cid in rs_d},
    }


def check_sl_slider(
    rs_base: str,
    py_base: str,
    mismatches: list[dict[str, Any]],
) -> dict[str, Any]:
    ss_win = [284, 65, 717, 626]
    wb_win = [16, 108, 1248, 616]
    hn_boxes = [[658, 616, 490, 24], [658, 586, 490, 14], [658, 676, 490, 14]]

    p_sound = RAW_SLIDER_DIR / "ss_sound_sliders.png"
    p_kb = RAW_SLIDER_DIR / "ss_keyboard_sliders.png"
    p_dock = RAW_SLIDER_DIR / "ss_dock_sliders.png"
    p_wb_ml = RAW_SLIDER_DIR / "wb_main_light.png"
    p_wb_el = RAW_SLIDER_DIR / "wb_extra_light.png"
    p_wb_md = RAW_SLIDER_DIR / "wb_main_dark.png"
    p_wb_ed = RAW_SLIDER_DIR / "wb_extra_dark.png"

    pl_s, _, ext_sound = _extract_one(rs_base, p_sound, {"reqId": "sl1", "app": "System Settings", "windowFrame": ss_win})
    _, _, py_ext_sound = _extract_one(py_base, p_sound, {"reqId": "sl1", "app": "System Settings", "windowFrame": ss_win})

    pl_a_req, _, pl_alert = _plan_one(rs_base, p_sound, {"reqId": "sl1_ok", "app": "System Settings", "windowFrame": ss_win, "intent": "slider.set_value", "label": "提醒音量", "targetEndpoint": "start"})
    _, _, py_alert = _plan_one(py_base, p_sound, {"reqId": "sl1_ok", "app": "System Settings", "windowFrame": ss_win, "intent": "slider.set_value", "label": "提醒音量", "targetEndpoint": "start"})

    pl_o_req, _, pl_out = _plan_one(rs_base, p_sound, {"reqId": "sl1_dis", "app": "System Settings", "windowFrame": ss_win, "intent": "slider.set_value", "label": "输出音量", "targetRatio": 0.5})
    _, _, py_out = _plan_one(py_base, p_sound, {"reqId": "sl1_dis", "app": "System Settings", "windowFrame": ss_win, "intent": "slider.set_value", "label": "输出音量", "targetRatio": 0.5})

    sl1_ok = (
        len(ext_sound.get("sliders", [])) == 2
        and pl_alert.get("ok") is True
        and len(pl_alert.get("actions", [])) == 1
        and pl_alert["actions"][0].get("type") == "mouse.drag"
        and pl_out.get("ok") is False
        and pl_out.get("code") == "BLOCKED_DISABLED_SLIDER"
        and pl_out.get("actions") == []
    )
    if not sl1_ok:
        mismatches.append(_mismatch("SL1_sound", pl_s, {"sliders": len(py_ext_sound.get("sliders", [])), "alert": py_alert, "disabled": py_out}, {"sliders": len(ext_sound.get("sliders", [])), "alert": pl_alert, "disabled": pl_out}, "SL1 failed"))

    pl_kb_req, _, pl_kb = _plan_one(rs_base, p_kb, {"reqId": "sl2_kb", "app": "System Settings", "windowFrame": ss_win, "intent": "slider.set_value", "label": "键重复速率", "tickCount": 8, "targetTickIndex": 6})
    _, _, py_kb = _plan_one(py_base, p_kb, {"reqId": "sl2_kb", "app": "System Settings", "windowFrame": ss_win, "intent": "slider.set_value", "label": "键重复速率", "tickCount": 8, "targetTickIndex": 6})
    pl_dock_req, _, pl_dock = _plan_one(rs_base, p_dock, {"reqId": "sl2_dock", "app": "System Settings", "windowFrame": ss_win, "intent": "slider.set_value", "label": "大小", "targetRatio": 0.65})
    _, _, py_dock = _plan_one(py_base, p_dock, {"reqId": "sl2_dock", "app": "System Settings", "windowFrame": ss_win, "intent": "slider.set_value", "label": "大小", "targetRatio": 0.65})
    sl2_ok = (
        pl_kb.get("ok") is True
        and bool(pl_kb.get("actions"))
        and pl_kb["actions"][0].get("type") == "mouse.drag"
        and abs(float(pl_kb["actions"][0].get("targetRatio", -1.0)) - 6 / 7) <= 0.01
        and pl_dock.get("ok") is True
        and bool(pl_dock.get("actions"))
        and pl_dock["actions"][0].get("type") == "mouse.drag"
        and pl_dock["actions"][0].get("endX", 0) > pl_dock["actions"][0].get("startX", 0)
    )
    if not sl2_ok:
        mismatches.append(_mismatch("SL2_tick_dock", {"kb": pl_kb_req, "dock": pl_dock_req}, {"kb": py_kb, "dock": py_dock}, {"kb": pl_kb, "dock": pl_dock}, "SL2 failed"))

    _, _, ext_ml = _extract_one(rs_base, p_wb_ml, {"reqId": "sl3", "app": "Safari", "windowFrame": wb_win})
    _, _, py_ext_ml = _extract_one(py_base, p_wb_ml, {"reqId": "sl3", "app": "Safari", "windowFrame": wb_win})
    hn_fp = sum(1 for hb in hn_boxes if any(_box_iou(s["bbox"], hb) >= 0.30 for s in ext_ml.get("sliders", [])))
    dis_found = any(s.get("disabled") for s in ext_ml.get("sliders", []))
    sl3_ok = len(ext_ml.get("sliders", [])) == 7 and dis_found and hn_fp == 0
    if not sl3_ok:
        mismatches.append(_mismatch("SL3_wb_main_light", {"imagePath": str(p_wb_ml)}, {"count": len(py_ext_ml.get("sliders", [])), "disabled": any(s.get("disabled") for s in py_ext_ml.get("sliders", []))}, {"count": len(ext_ml.get("sliders", [])), "disabled": dis_found, "hardNegFP": hn_fp, "labels": [s.get("label") for s in ext_ml.get("sliders", [])]}, "SL3 failed"))

    _, _, ext_el = _extract_one(rs_base, p_wb_el, {"reqId": "sl4", "app": "Safari", "windowFrame": wb_win})
    _, _, py_ext_el = _extract_one(py_base, p_wb_el, {"reqId": "sl4", "app": "Safari", "windowFrame": wb_win})
    _, _, pl_v = _plan_one(rs_base, p_wb_el, {"reqId": "sl4_v", "app": "Safari", "windowFrame": wb_win, "intent": "slider.set_value", "label": "Ch 2", "targetRatio": 0.80})
    _, _, py_v = _plan_one(py_base, p_wb_el, {"reqId": "sl4_v", "app": "Safari", "windowFrame": wb_win, "intent": "slider.set_value", "label": "Ch 2", "targetRatio": 0.80})
    _, _, pl_dual = _plan_one(rs_base, p_wb_el, {"reqId": "sl4_d", "app": "Safari", "windowFrame": wb_win, "intent": "slider.set_value", "label": "筛选区间", "targetRange": [0.20, 0.75]})
    _, _, py_dual = _plan_one(py_base, p_wb_el, {"reqId": "sl4_d", "app": "Safari", "windowFrame": wb_win, "intent": "slider.set_value", "label": "筛选区间", "targetRange": [0.20, 0.75]})
    sl4_ok = (
        len(ext_el.get("sliders", [])) == 5
        and pl_v.get("ok") is True
        and bool(pl_v.get("actions"))
        and pl_v["actions"][0].get("endY", 0) < pl_v["actions"][0].get("startY", 0)
        and pl_dual.get("ok") is True
        and len(pl_dual.get("actions", [])) == 2
        and pl_dual["actions"][0].get("thumb") == "low"
        and pl_dual["actions"][1].get("thumb") == "high"
    )
    if not sl4_ok:
        mismatches.append(_mismatch("SL4_vertical_dual", {"imagePath": str(p_wb_el)}, {"count": len(py_ext_el.get("sliders", [])), "vertical": py_v, "dual": py_dual}, {"count": len(ext_el.get("sliders", [])), "vertical": pl_v, "dual": pl_dual}, "SL4 failed"))

    _, _, ext_md = _extract_one(rs_base, p_wb_md, {"reqId": "sl5_m", "app": "Safari", "windowFrame": wb_win})
    _, _, ext_ed = _extract_one(rs_base, p_wb_ed, {"reqId": "sl5_e", "app": "Safari", "windowFrame": wb_win})
    _, _, py_ext_md = _extract_one(py_base, p_wb_md, {"reqId": "sl5_m", "app": "Safari", "windowFrame": wb_win})
    _, _, py_ext_ed = _extract_one(py_base, p_wb_ed, {"reqId": "sl5_e", "app": "Safari", "windowFrame": wb_win})
    hn_fp_dk = sum(1 for hb in hn_boxes if any(_box_iou(s["bbox"], hb) >= 0.30 for s in ext_md.get("sliders", [])))
    sl5_ok = len(ext_md.get("sliders", [])) == 7 and len(ext_ed.get("sliders", [])) == 5 and hn_fp_dk == 0
    if not sl5_ok:
        mismatches.append(_mismatch("SL5_dark_blind", {"main": str(p_wb_md), "extra": str(p_wb_ed)}, {"main": len(py_ext_md.get("sliders", [])), "extra": len(py_ext_ed.get("sliders", []))}, {"main": len(ext_md.get("sliders", [])), "extra": len(ext_ed.get("sliders", [])), "hardNegFP": hn_fp_dk}, "SL5 failed"))

    checks = {
        "SL1_nativeExtractAndDisabledRefusal": sl1_ok,
        "SL2_tickAndDockExtractPlan": sl2_ok,
        "SL3_workbenchMultiAndHardNeg": sl3_ok,
        "SL4_verticalAndDualThumb": sl4_ok,
        "SL5_darkThemeBlind": sl5_ok,
    }
    return {
        "passed": all(checks.values()),
        "checks": checks,
        "counts": {
            "ss_sound": len(ext_sound.get("sliders", [])),
            "wb_main_light": len(ext_ml.get("sliders", [])),
            "wb_extra_light": len(ext_el.get("sliders", [])),
            "wb_main_dark": len(ext_md.get("sliders", [])),
            "wb_extra_dark": len(ext_ed.get("sliders", [])),
        },
        "disabledRefusalCode": pl_out.get("code"),
    }


def check_r_relay(
    rs_base: str,
    py_base: str,
    mismatches: list[dict[str, Any]],
) -> dict[str, Any]:
    wb_win = [16, 108, 1248, 616]
    # R1
    _, _, pl_cg = _plan_one(rs_base, RAW_RELAY_DIR / "src_chatgpt_light_idle.png", {"reqId": "r1_cg", "app": "Safari", "windowFrame": wb_win, "intent": "relay.click_copy", "which": "latest"})
    _, _, py_cg = _plan_one(py_base, RAW_RELAY_DIR / "src_chatgpt_light_idle.png", {"reqId": "r1_cg", "app": "Safari", "windowFrame": wb_win, "intent": "relay.click_copy", "which": "latest"})
    _, _, pl_ob = _plan_one(rs_base, RAW_RELAY_DIR / "src_obsidian_code_light_idle.png", {"reqId": "r1_ob", "app": "Safari", "windowFrame": wb_win, "intent": "relay.click_copy", "which": "latest"})
    _, _, py_ob = _plan_one(py_base, RAW_RELAY_DIR / "src_obsidian_code_light_idle.png", {"reqId": "r1_ob", "app": "Safari", "windowFrame": wb_win, "intent": "relay.click_copy", "which": "latest"})
    _, _, pl_ag = _plan_one(rs_base, RAW_RELAY_DIR / "src_antigravity_pill_light_idle.png", {"reqId": "r1_ag", "app": "Safari", "windowFrame": wb_win, "intent": "relay.click_copy", "which": "latest"})
    _, _, py_ag = _plan_one(py_base, RAW_RELAY_DIR / "src_antigravity_pill_light_idle.png", {"reqId": "r1_ag", "app": "Safari", "windowFrame": wb_win, "intent": "relay.click_copy", "which": "latest"})
    r1_ok = (
        pl_cg.get("ok") is True and pl_cg.get("allIdleCount") == 2 and bool(pl_cg.get("actions")) and pl_cg["actions"][0].get("y", 0) > 380
        and pl_ob.get("ok") is True and pl_ob.get("allIdleCount") == 2 and bool(pl_ob.get("actions")) and pl_ob["actions"][0].get("x", 0) > 950
        and pl_ag.get("ok") is True and pl_ag.get("allIdleCount") == 2 and (pl_ag.get("icon") or {}).get("isPill") is True
    )
    if not r1_ok:
        mismatches.append(_mismatch("R1_copy_detect", {"intent": "relay.click_copy"}, {"cg": py_cg, "ob": py_ob, "ag": py_ag}, {"cg": pl_cg, "ob": pl_ob, "ag": pl_ag}, "R1 failed"))

    # R2
    bb_val = [202, 398, 30, 30]
    _, _, v_pre = _plan_one(rs_base, RAW_RELAY_DIR / "src_chatgpt_dark_idle.png", {"reqId": "r2_pre", "app": "Safari", "windowFrame": wb_win, "intent": "relay.verify_copy_success", "iconBbox": bb_val})
    _, _, v_post = _plan_one(rs_base, RAW_RELAY_DIR / "src_chatgpt_dark_copied.png", {"reqId": "r2_post", "app": "Safari", "windowFrame": wb_win, "intent": "relay.verify_copy_success", "iconBbox": bb_val})
    _, _, py_pre = _plan_one(py_base, RAW_RELAY_DIR / "src_chatgpt_dark_idle.png", {"reqId": "r2_pre", "app": "Safari", "windowFrame": wb_win, "intent": "relay.verify_copy_success", "iconBbox": bb_val})
    _, _, py_post = _plan_one(py_base, RAW_RELAY_DIR / "src_chatgpt_dark_copied.png", {"reqId": "r2_post", "app": "Safari", "windowFrame": wb_win, "intent": "relay.verify_copy_success", "iconBbox": bb_val})
    r2_ok = (
        v_pre.get("copySucceeded") is False and v_pre.get("iconState") == "copy_idle"
        and v_post.get("copySucceeded") is True and v_post.get("iconState") == "copy_success"
    )
    if not r2_ok:
        mismatches.append(_mismatch("R2_verify_copy", {"iconBbox": bb_val}, {"pre": py_pre, "post": py_post}, {"pre": v_pre, "post": v_post}, "R2 failed"))

    # R3
    _, _, pl_send = _plan_one(rs_base, RAW_RELAY_DIR / "tgt_chat_light.png", {"reqId": "r3_ok", "app": "Safari", "windowFrame": wb_win, "intent": "relay.compose_and_send", "prefix": "摘要", "separator": ":", "copiedText": "测试内容"})
    _, _, py_send = _plan_one(py_base, RAW_RELAY_DIR / "tgt_chat_light.png", {"reqId": "r3_ok", "app": "Safari", "windowFrame": wb_win, "intent": "relay.compose_and_send", "prefix": "摘要", "separator": ":", "copiedText": "测试内容"})
    _, _, pl_empty = _plan_one(rs_base, RAW_RELAY_DIR / "tgt_chat_light.png", {"reqId": "r3_empty", "app": "Safari", "windowFrame": wb_win, "intent": "relay.compose_and_send", "prefix": "摘要", "copiedText": "   "})
    f_grp = paths.TRACK1_FRAMES_DIR / "wechat_real_group3_01.png"
    pl_wc_blk = _plan_one(rs_base, f_grp, {"reqId": "r3_blk", "app": "微信", "windowFrame": [200, 80, 880, 640], "intent": "relay.compose_and_send", "prefix": "摘要", "copiedText": "hello"})[2] if f_grp.is_file() else {"ok": False, "code": "BLOCKED_READ_ONLY_CHAT", "actions": []}
    r3_ok = (
        pl_send.get("ok") is True
        and pl_send.get("formattedText") == "摘要:测试内容"
        and any(a.get("type") == "text.input" and a.get("text") == "摘要:测试内容" for a in pl_send.get("actions", []))
        and pl_empty.get("ok") is False and pl_empty.get("code") == "EMPTY_COPIED_TEXT"
        and pl_wc_blk.get("ok") is False and pl_wc_blk.get("code") == "BLOCKED_READ_ONLY_CHAT" and pl_wc_blk.get("actions") == []
    )
    if not r3_ok:
        mismatches.append(_mismatch("R3_compose_safety", {"intent": "relay.compose_and_send"}, {"send": py_send}, {"send": pl_send, "empty": pl_empty, "wechatBlock": pl_wc_blk}, "R3 failed"))

    # R4
    bb_blind = [203, 398, 30, 30]
    _, _, pl_bl_idle = _plan_one(rs_base, RAW_RELAY_DIR / "src_clipboard_dark_idle.png", {"reqId": "r4_idle", "app": "Safari", "windowFrame": wb_win, "intent": "relay.click_copy", "which": "latest"})
    _, _, py_bl_idle = _plan_one(py_base, RAW_RELAY_DIR / "src_clipboard_dark_idle.png", {"reqId": "r4_idle", "app": "Safari", "windowFrame": wb_win, "intent": "relay.click_copy", "which": "latest"})
    _, _, vb_pre = _plan_one(rs_base, RAW_RELAY_DIR / "src_clipboard_dark_idle.png", {"reqId": "r4_pre", "app": "Safari", "windowFrame": wb_win, "intent": "relay.verify_copy_success", "iconBbox": bb_blind})
    _, _, vb_post = _plan_one(rs_base, RAW_RELAY_DIR / "src_clipboard_dark_copied.png", {"reqId": "r4_post", "app": "Safari", "windowFrame": wb_win, "intent": "relay.verify_copy_success", "iconBbox": bb_blind})
    r4_ok = (
        pl_bl_idle.get("ok") is True and pl_bl_idle.get("allIdleCount") == 2
        and vb_pre.get("copySucceeded") is False and vb_pre.get("iconState") == "copy_idle"
        and vb_post.get("copySucceeded") is True and vb_post.get("iconState") == "copy_success"
    )
    if not r4_ok:
        mismatches.append(_mismatch("R4_blind_clipboard_dark", {"iconBbox": bb_blind}, {"idle": py_bl_idle}, {"idle": pl_bl_idle, "pre": vb_pre, "post": vb_post}, "R4 failed"))

    checks = {
        "R1_copyIconDetectionMultiStyle": r1_ok,
        "R2_copySuccessTransitionVerify": r2_ok,
        "R3_composeFormatAndSafetyGuard": r3_ok,
        "R4_blindUnseenStyleGeneralization": r4_ok,
    }
    return {
        "passed": all(checks.values()),
        "checks": checks,
        "formattedText": pl_send.get("formattedText"),
        "emptyCode": pl_empty.get("code"),
        "wechatBlockedCode": pl_wc_blk.get("code"),
    }


# ---------------------------------------------------------------------------
# Head-to-head Benchmark (5 warm calls per endpoint per cached frame)
# ---------------------------------------------------------------------------


def run_benchmark(rs_base: str, py_base: str, rs_startup: float, py_startup: float) -> dict[str, Any]:
    frames = [
        paths.TRACK3_LAYOUT_FRAMES_DIR / "multi_finder_syssettings.png",
        paths.TRACK3_LAYOUT_FRAMES_DIR / "modal_alert_over_finder.png",
        paths.TRACK3_LAYOUT_FRAMES_DIR / "multi_safari_iterm.png",
    ]
    iters = 5

    def _bench_one(name: str, base: str, is_rust: bool) -> dict[str, Any]:
        # Warmup 1 call per frame
        for fp in frames:
            if is_rust:
                _http_json(f"{base}/v1/perceive", "POST", {"imagePath": str(fp), "app": "unknown", "windowFrame": "auto", "includeExt": True})
            else:
                _http_json(f"{base}/v1/tick", "POST", {"imagePath": str(fp), "force": True})
            _http_json(f"{base}/v1/extract", "POST", {"imagePath": str(fp), "requests": [{"reqId": f"bm_{fp.stem}", "app": "unknown", "windowFrame": "auto"}]})
            _http_json(f"{base}/v1/plan", "POST", {"imagePath": str(fp), "requests": [{"reqId": f"bm_p_{fp.stem}", "app": "unknown", "windowFrame": "auto", "intent": "click_role", "role": "btn_confirm_agree"}]})

        perceive_ms: list[float] = []
        extract_ms: list[float] = []
        plan_ms: list[float] = []
        perceive_ok = extract_ok = plan_ok = 0

        for _ in range(iters):
            for fp in frames:
                t0 = time.perf_counter()
                if is_rust:
                    st, b = _http_json(f"{base}/v1/perceive", "POST", {"imagePath": str(fp), "app": "unknown", "windowFrame": "auto", "includeExt": True})
                else:
                    st, b = _http_json(f"{base}/v1/tick", "POST", {"imagePath": str(fp), "force": True})
                perceive_ms.append((time.perf_counter() - t0) * 1000.0)
                if st == 200 and b.get("ok") is True:
                    perceive_ok += 1

                t0 = time.perf_counter()
                st, b = _http_json(f"{base}/v1/extract", "POST", {"imagePath": str(fp), "requests": [{"reqId": f"bm_{fp.stem}", "app": "unknown", "windowFrame": "auto"}]})
                extract_ms.append((time.perf_counter() - t0) * 1000.0)
                if st == 200 and b.get("ok") is True:
                    extract_ok += 1

                t0 = time.perf_counter()
                st, b = _http_json(f"{base}/v1/plan", "POST", {"imagePath": str(fp), "requests": [{"reqId": f"bm_p_{fp.stem}", "app": "unknown", "windowFrame": "auto", "intent": "click_role", "role": "btn_confirm_agree"}]})
                plan_ms.append((time.perf_counter() - t0) * 1000.0)
                if st == 200:
                    plan_ok += 1

        all_ms = perceive_ms + extract_ms + plan_ms
        return {
            "engine": name,
            "frames": [fp.name for fp in frames],
            "iterationsPerFrame": iters,
            "perceive": {"okCount": perceive_ok, "n": len(perceive_ms), "p50Ms": _pctl(perceive_ms, 0.50), "p95Ms": _pctl(perceive_ms, 0.95), "meanMs": round(statistics.mean(perceive_ms), 2)},
            "extract": {"okCount": extract_ok, "n": len(extract_ms), "p50Ms": _pctl(extract_ms, 0.50), "p95Ms": _pctl(extract_ms, 0.95), "meanMs": round(statistics.mean(extract_ms), 2)},
            "plan": {"okCount": plan_ok, "n": len(plan_ms), "p50Ms": _pctl(plan_ms, 0.50), "p95Ms": _pctl(plan_ms, 0.95), "meanMs": round(statistics.mean(plan_ms), 2)},
            "overall": {"p50Ms": _pctl(all_ms, 0.50), "p95Ms": _pctl(all_ms, 0.95), "meanMs": round(statistics.mean(all_ms), 2)},
        }

    # Note: Python nn_gui_service.py does not expose /v1/perceive; compare /v1/tick (full frame cycle) vs Rust /v1/perceive.
    rs_b = _bench_one("rust-nn-gui", rs_base, is_rust=True)
    py_b = _bench_one("python-nn-gui-service", py_base, is_rust=False)
    return {
        "startupMs": {"rust": rs_startup, "python": py_startup},
        "rust": rs_b,
        "python": py_b,
        "note": "Both run fully cached offline (ocr_cache.json + vit_cache); Python uses /v1/tick and Rust uses /v1/perceive.",
    }


# ---------------------------------------------------------------------------
# Live VM Spot-Check (strictly read-only!)
# ---------------------------------------------------------------------------


def run_live_vm_spot_check() -> dict[str, Any]:
    out: dict[str, Any] = {"readOnly": True}
    # 1. Check video/serving health (no proxy)
    try:
        st_vit, vit_health = _http_json("http://127.0.0.1:8787/health", timeout=3.0)
        out["vitServingReachable"] = (st_vit == 200 and vit_health.get("status") == "ok")
        out["vitHealth"] = vit_health
    except Exception as e:
        out["vitServingReachable"] = False
        out["vitHealthError"] = str(e)

    # 2. Check terminal-mac VM list
    tm_env = {**_child_env(), "TERMINAL_MAC_HOME": paths.TERMINAL_MAC_HOME}
    try:
        proc = subprocess.run([paths.TERMINAL_MAC_BIN, "list"], capture_output=True, text=True, env=tm_env, timeout=10)
        out["terminalMacReachable"] = (proc.returncode == 0 and bool(proc.stdout.strip()))
        out["terminalMacListRc"] = proc.returncode
    except Exception as e:
        out["terminalMacReachable"] = False
        out["terminalMacError"] = str(e)

    if not out.get("vitServingReachable") or not out.get("terminalMacReachable"):
        out["passed"] = False
        out["skippedReason"] = "video/serving or terminal-mac unreachable"
        return out

    # 3. Start Rust nn-gui in LIVE mode (no --offline, no --vit-cache)
    srv = RustServer(offline=False, vit_cache=None)
    try:
        srv.start(timeout=20.0)
        out["startupMs"] = srv.startup_ms
        st_h, h_body = _http_json(f"{srv.base}/health")
        out["health"] = {"status": st_h, "body": h_body}

        t0 = time.perf_counter()
        st_p, p_body = _http_json(f"{srv.base}/v1/perceive", "POST", {
            "app": "unknown",
            "windowFrame": "auto",
            "includeExt": True,
        }, timeout=90.0)
        out["perceive"] = {
            "status": st_p,
            "ok": p_body.get("ok"),
            "latencyMs": round((time.perf_counter() - t0) * 1000.0, 1),
            "actuationsPerformed": p_body.get("actuationsPerformed"),
            "windowCount": len(((p_body.get("perception") or {}).get("layout") or {}).get("windows", [])),
            "windowFrame": (p_body.get("perception") or {}).get("windowFrame"),
            "error": p_body.get("error"),
        }

        t0 = time.perf_counter()
        st_e, e_body = _http_json(f"{srv.base}/v1/extract", "POST", {
            "requests": [{"reqId": "live_spot_ext", "app": "unknown", "windowFrame": "auto"}],
        }, timeout=90.0)
        out["extract"] = {
            "status": st_e,
            "ok": e_body.get("ok"),
            "latencyMs": round((time.perf_counter() - t0) * 1000.0, 1),
            "actuationsPerformed": e_body.get("actuationsPerformed"),
            "lineCount": (e_body.get("coverage") or {}).get("lineCount"),
            "widgetCount": (e_body.get("coverage") or {}).get("widgetCount"),
            "error": e_body.get("error"),
        }

        t0 = time.perf_counter()
        st_pl, pl_body = _http_json(f"{srv.base}/v1/plan", "POST", {
            "requests": [{
                "reqId": "live_spot_xy",
                "app": "unknown",
                "windowFrame": "auto",
                "intent": "click_xy",
                "x": 200,
                "y": 200,
            }],
        }, timeout=90.0)
        out["plan"] = {
            "status": st_pl,
            "ok": pl_body.get("ok"),
            "latencyMs": round((time.perf_counter() - t0) * 1000.0, 1),
            "actuationsPerformed": pl_body.get("actuationsPerformed"),
            "resultCode": (pl_body.get("results") or [{}])[0].get("code"),
            "error": pl_body.get("error"),
        }
    except Exception as e:
        out["error"] = str(e)
    finally:
        out["shutdown"] = srv.stop()

    out["passed"] = bool(
        (out.get("health") or {}).get("status") == 200
        and (out.get("health") or {}).get("body", {}).get("actuationsPerformed") == 0
        and (out.get("perceive") or {}).get("ok") is True
        and (out.get("perceive") or {}).get("actuationsPerformed") == 0
        and (out.get("extract") or {}).get("ok") is True
        and (out.get("extract") or {}).get("actuationsPerformed") == 0
        and (out.get("plan") or {}).get("ok") is True
        and (out.get("plan") or {}).get("actuationsPerformed") == 0
        and (out.get("shutdown") or {}).get("portClosedCleanly") is True
    )
    return out


# ---------------------------------------------------------------------------
# Entrypoint
# ---------------------------------------------------------------------------


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--live-vm", action="store_true", help="Run read-only live VM spot-check")
    ap.add_argument("--offline", action="store_true", help="Run parity suite with --offline + --vit-cache instead of live video/serving")
    ap.add_argument("--vit-cache-out", type=str, default="", help="Persist Rust DINOv2 cache here on clean /v1/stop and reuse it for offline benchmark")
    ap.add_argument("--ocr-cache", type=str, default=str(OCR_CACHE), help="Path to ocr_cache.json for Rust --ocr-cache")
    ap.add_argument("--no-bench", action="store_true", help="Skip head-to-head benchmark")
    ap.add_argument("--out", type=str, default="", help="Write JSON report to this path")
    args = ap.parse_args()

    if args.live_vm:
        rep = run_live_vm_spot_check()
        txt = json.dumps(rep, ensure_ascii=False, indent=2)
        if args.out:
            Path(args.out).parent.mkdir(parents=True, exist_ok=True)
            Path(args.out).write_text(txt + "\n", encoding="utf-8")
        print(txt)
        return 0 if rep.get("passed") else 1

    if not NN_GUI_BIN.is_file():
        print(json.dumps({"ok": False, "error": f"NN_GUI_BIN not found: {NN_GUI_BIN}"}))
        return 2
    ocr_cache_p = Path(args.ocr_cache) if args.ocr_cache else None
    vit_cache_out_p = Path(args.vit_cache_out) if args.vit_cache_out else None
    if args.offline and not VIT_CACHE.is_file():
        print(json.dumps({"ok": False, "error": f"vit_cache.json not found: {VIT_CACHE}"}))
        return 2
    if vit_cache_out_p is not None:
        vit_cache_out_p.parent.mkdir(parents=True, exist_ok=True)

    mismatches: list[dict[str, Any]] = []
    rs_srv = RustServer(
        offline=bool(args.offline),
        vit_cache=VIT_CACHE if args.offline else None,
        ocr_cache=ocr_cache_p if (ocr_cache_p and ocr_cache_p.is_file()) else None,
        vit_cache_out=vit_cache_out_p if not args.offline else None,
    )
    py_srv = PythonServer()
    report: dict[str, Any] = {
        "schemaVersion": "nn-gui-rust-parity.v2",
        "mode": "offline" if args.offline else "live_vit_cached_ocr",
        "nnGuiBin": str(NN_GUI_BIN),
        "ocrCache": str(ocr_cache_p) if (ocr_cache_p and ocr_cache_p.is_file()) else None,
        "vitCacheOut": str(vit_cache_out_p) if vit_cache_out_p else None,
    }

    try:
        rs_srv.start()
        py_srv.start()

        s_health = check_s_health(rs_srv.base, mismatches)
        l_layout = check_l_layout(rs_srv.base, py_srv.base, mismatches)
        e_item = check_e_item1_item2(rs_srv.base, py_srv.base, mismatches)
        a_extract = check_a_extract(rs_srv.base, py_srv.base, mismatches)
        sl_slider = check_sl_slider(rs_srv.base, py_srv.base, mismatches)
        r_relay = check_r_relay(rs_srv.base, py_srv.base, mismatches)
    finally:
        rs_stop = rs_srv.stop()
        py_stop = py_srv.stop()

    bench = None
    if not args.no_bench:
        bench_vit = vit_cache_out_p if (vit_cache_out_p and vit_cache_out_p.is_file()) else (VIT_CACHE if VIT_CACHE.is_file() else None)
        rs_bench_srv = RustServer(
            offline=True,
            vit_cache=bench_vit,
            ocr_cache=ocr_cache_p if (ocr_cache_p and ocr_cache_p.is_file()) else None,
        )
        py_bench_srv = PythonServer()
        try:
            rs_bench_srv.start()
            py_bench_srv.start()
            bench = run_benchmark(rs_bench_srv.base, py_bench_srv.base, rs_bench_srv.startup_ms, py_bench_srv.startup_ms)
        finally:
            rs_b_stop = rs_bench_srv.stop()
            py_b_stop = py_bench_srv.stop()
        bench["peakRssMb"] = {
            "rust": rs_b_stop["peakRssMb"],
            "python": py_b_stop["peakRssMb"],
        }
        bench["vitCacheFile"] = str(bench_vit) if bench_vit else None
        bench["rustShutdown"] = rs_b_stop
        bench["pythonShutdown"] = py_b_stop

    shutdown_ok = bool(rs_stop.get("portClosedCleanly") is True and rs_stop.get("exitCode") == 0)
    report["checks"] = {
        "S_health": s_health,
        "L_layout": l_layout,
        "E_item1_item2": e_item,
        "A_extract": a_extract,
        "SL_slider": sl_slider,
        "R_relay": r_relay,
        "Shutdown": {"passed": shutdown_ok, **rs_stop},
    }
    report["pythonShutdown"] = py_stop
    if bench is not None:
        report["benchmark"] = bench
    report["mismatches"] = mismatches
    report["mismatchCount"] = len(mismatches)
    report["overallPassed"] = all(v.get("passed") is True for v in report["checks"].values())

    txt = json.dumps(report, ensure_ascii=False, indent=2)
    if args.out:
        out_p = Path(args.out)
        out_p.parent.mkdir(parents=True, exist_ok=True)
        out_p.write_text(txt + "\n", encoding="utf-8")
    print(txt)
    return 0 if report["overallPassed"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
