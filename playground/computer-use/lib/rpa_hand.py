#!/usr/bin/env python3
"""Six-primitive pure-GUI RPA helper for terminal-mac default VM."""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import tempfile
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

_CU_LIB = str(Path(__file__).resolve().parent)
if _CU_LIB not in sys.path:
    sys.path.insert(0, _CU_LIB)
import paths
paths.ensure_sys_path()

TERMINAL_MAC = paths.TERMINAL_MAC_BIN
OCR_FRAME = str(paths.OCR_BIN)
RUNTIME_TMP_DIR = paths.RESULTS_ROOT / "_runtime_tmp"
TRACE_PATH = paths.resolve_result("service_e2e/rpa-hand-trace.jsonl")
SPOTLIGHT_XY = (1035, 16)
NOTIFY_REGION = (900, 35, 1275, 145)
NOTIFY_HOVER_XY = (950, 75)
NOTIFY_CLOSE_XY = (922, 52)
MENU_BAR_REGION = (30, 0, 300, 35)


class RpaError(RuntimeError):
    """Explicit failure without silent fallback."""


def log_trace(event: str, data: dict[str, Any]) -> None:
    record = {
        "ts": datetime.now(timezone.utc).isoformat(),
        "event": event,
        **data,
    }
    TRACE_PATH.parent.mkdir(parents=True, exist_ok=True)
    with TRACE_PATH.open("a", encoding="utf-8") as fh:
        fh.write(json.dumps(record, ensure_ascii=False) + "\n")


def run_tm(*args: str) -> str:
    cmd = [TERMINAL_MAC, "action", "default", *args]
    env = {**os.environ, "TERMINAL_MAC_HOME": paths.TERMINAL_MAC_HOME}
    res = subprocess.run(cmd, capture_output=True, text=True, check=False, env=env)
    if res.returncode != 0:
        raise RpaError(
            f"terminal-mac failed ({res.returncode}): {' '.join(args)} | {res.stderr.strip()}"
        )
    return res.stdout.strip()


def capture_ocr(tag: str = "step") -> tuple[str, dict[str, Any]]:
    RUNTIME_TMP_DIR.mkdir(parents=True, exist_ok=True)
    fd, tmp_path = tempfile.mkstemp(prefix=f"rpa-{tag}-", suffix=".png", dir=str(RUNTIME_TMP_DIR))
    os.close(fd)
    try:
        run_tm("screenshot", "--output", tmp_path)
        res = subprocess.run([OCR_FRAME, tmp_path], capture_output=True, text=True, check=False)
        if res.returncode != 0:
            raise RpaError(f"ocr_frame failed ({res.returncode}): {res.stderr.strip()}")
        ocr = json.loads(res.stdout)
        return tmp_path, ocr
    except Exception:
        Path(tmp_path).unlink(missing_ok=True)
        raise


def parse_region(spec: str) -> tuple[int, int, int, int]:
    parts = [p.strip() for p in spec.split(",")]
    if len(parts) != 4:
        raise RpaError(f"Invalid region '{spec}', expected x1,y1,x2,y2")
    x1, y1, x2, y2 = (int(p) for p in parts)
    if x1 >= x2 or y1 >= y2:
        raise RpaError(f"Invalid region bounds '{spec}'")
    return x1, y1, x2, y2


def filter_items(
    ocr: dict[str, Any], region: tuple[int, int, int, int] | None
) -> list[dict[str, Any]]:
    items = ocr.get("items", [])
    if region is None:
        return list(items)
    x1, y1, x2, y2 = region
    return [
        it
        for it in items
        if x1 <= float(it.get("cx", -1)) <= x2 and y1 <= float(it.get("cy", -1)) <= y2
    ]


def group_lines(items: list[dict[str, Any]], y_tol: float = 12.0) -> list[str]:
    if not items:
        return []
    sorted_items = sorted(items, key=lambda it: (float(it["cy"]), float(it["cx"])))
    rows: list[list[dict[str, Any]]] = []
    for it in sorted_items:
        if not rows or abs(float(it["cy"]) - float(rows[-1][0]["cy"])) > y_tol:
            rows.append([it])
        else:
            rows[-1].append(it)
    lines: list[str] = []
    for row in rows:
        row.sort(key=lambda it: float(it["cx"]))
        lines.append(" | ".join(str(it["text"]) for it in row))
    return lines


def find_unique_match(
    items: list[dict[str, Any]], target: str, context: str
) -> dict[str, Any]:
    exact = [it for it in items if str(it.get("text", "")).strip() == target]
    if len(exact) == 1:
        return exact[0]
    if len(exact) > 1:
        raise RpaError(
            f"Ambiguous exact matches ({len(exact)}) for '{target}' in {context}: "
            + str([{"text": it["text"], "cx": it["cx"], "cy": it["cy"]} for it in exact])
        )
    sub = [it for it in items if target.lower() in str(it.get("text", "")).lower()]
    if len(sub) == 1:
        return sub[0]
    if len(sub) > 1:
        raise RpaError(
            f"Ambiguous substring matches ({len(sub)}) for '{target}' in {context}: "
            + str([{"text": it["text"], "cx": it["cx"], "cy": it["cy"]} for it in sub])
        )
    raise RpaError(
        f"No OCR match for '{target}' in {context}. Visible items: "
        + str([it.get("text") for it in items[:25]])
    )


def find_spotlight_xy() -> tuple[int, int]:
    """Dynamically locate macOS menu bar Spotlight icon (adapts to clock width)."""
    shot, ocr = capture_ocr("spot-loc")
    Path(shot).unlink(missing_ok=True)
    top_right = [
        it for it in ocr.get("items", [])
        if float(it.get("cy", 99)) < 35 and float(it.get("cx", 0)) > 900
    ]
    for it in top_right:
        txt = str(it.get("text", "")).strip()
        if txt in ("Q", "🔍") and float(it.get("cx", 0)) < 1100:
            return (int(round(float(it["cx"]))), 14)
    # Anchor left of Control Center icon (~36px) or clock text (~67px)
    clock_items = [it for it in top_right if ":" in str(it.get("text", "")) or "月" in str(it.get("text", ""))]
    if clock_items:
        clock_x1 = min(float(it["x"]) for it in clock_items)
        cc_items = [it for it in top_right if float(it.get("cx", 0)) < clock_x1 - 5 and float(it.get("cx", 0)) > clock_x1 - 55]
        if cc_items:
            cc_cx = max(float(it["cx"]) for it in cc_items)
            return (int(round(cc_cx - 36)), 14)
        return (int(round(clock_x1 - 67)), 14)
    return (SPOTLIGHT_XY[0], 14)


def _verify_spotlight_opened(before_path: str, after_path: str, after_ocr: dict[str, Any]) -> bool:
    spot_band = filter_items(after_ocr, (340, 110, 940, 290))
    joined = " ".join(str(it.get("text", "")) for it in spot_band)
    if any(k in joined for k in ("聚焦搜索", "Spotlight", "搜索")):
        return True
    try:
        import cv2
        import numpy as np
        b = cv2.imread(before_path)
        a = cv2.imread(after_path)
        if b is not None and a is not None and b.shape == a.shape:
            diff = float(np.mean(np.abs(a[140:250, 420:860].astype(np.float32) - b[140:250, 420:860].astype(np.float32))))
            return diff > 8.0
    except Exception:
        pass
    return False


def _click_dock_app_fallback(name: str, shot_path: str) -> tuple[bool, list[int] | None]:
    import cv2
    import numpy as np
    img = cv2.imread(shot_path)
    if img is None:
        return False, None
    y1, y2 = 730, min(img.shape[0], 795)
    dock = img[y1:y2, :]
    hsv = cv2.cvtColor(dock, cv2.COLOR_BGR2HSV)
    key = name.strip().lower()
    if key in ("微信", "wechat"):
        mask = ((hsv[..., 0] >= 48) & (hsv[..., 0] <= 88) & (hsv[..., 1] >= 110) & (hsv[..., 2] >= 130)).astype(np.uint8) * 255
        cnts, _ = cv2.findContours(mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
        cands = []
        for c in cnts:
            x, y, bw, bh = cv2.boundingRect(c)
            if 850 <= x <= 1160 and cv2.contourArea(c) >= 400:
                cands.append((cv2.contourArea(c), x + bw // 2, y1 + y + bh // 2))
        if cands:
            cands.sort(reverse=True)
            _, cx, cy = cands[0]
            run_tm("click", str(cx), str(cy))
            return True, [cx, cy]
    elif key in ("终端", "terminal"):
        mask = (hsv[..., 2] <= 72).astype(np.uint8) * 255
        cnts, _ = cv2.findContours(mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
        cands = []
        for c in cnts:
            x, y, bw, bh = cv2.boundingRect(c)
            if 880 <= x <= 1080 and 30 <= bw <= 52 and 30 <= bh <= 52 and cv2.contourArea(c) >= 500:
                cands.append((cv2.contourArea(c), x + bw // 2, y1 + y + bh // 2))
        if cands:
            cands.sort(reverse=True)
            _, cx, cy = cands[0]
            run_tm("click", str(cx), str(cy))
            return True, [cx, cy]
    return False, None


def app_open(name: str, verify_title: str | None = None, timeout: float = 10.0) -> dict[str, Any]:
    expected = (verify_title or name).strip()

    # 1. Idempotent check: if already frontmost, return immediately with zero clicks
    pre_shot, pre_ocr = capture_ocr("pre-front")
    pre_menu = filter_items(pre_ocr, MENU_BAR_REGION)
    pre_lines = group_lines(pre_menu)
    pre_joined = " ".join(str(it.get("text", "")) for it in pre_menu)
    if expected.lower() in pre_joined.lower():
        Path(pre_shot).unlink(missing_ok=True)
        result = {
            "ok": True,
            "app": name,
            "expected": expected,
            "alreadyFront": True,
            "spotlightOpened": False,
            "usedDockFallback": False,
            "menuBarLines": pre_lines,
        }
        log_trace("app-open", result)
        return result
    Path(pre_shot).unlink(missing_ok=True)

    # 2. Try Spotlight up to 2 attempts — NEVER type unless Spotlight visually/OCR verified open!
    spotlight_opened = False
    spotlight_matched = False
    used_dock_fallback = False
    dock_clicked: list[int] | None = None
    last_after_shot = ""
    sx, sy = find_spotlight_xy()

    for _attempt in range(2):
        before_shot, _ = capture_ocr("spot-before")
        run_tm("move", str(sx), str(sy))
        time.sleep(0.15)
        run_tm("click", str(sx), str(sy))
        time.sleep(0.65)
        after_shot, after_ocr = capture_ocr("spot-after")
        if _verify_spotlight_opened(before_shot, after_shot, after_ocr):
            spotlight_opened = True
            Path(before_shot).unlink(missing_ok=True)
            Path(after_shot).unlink(missing_ok=True)
            break
        Path(before_shot).unlink(missing_ok=True)
        if last_after_shot and Path(last_after_shot).exists():
            Path(last_after_shot).unlink(missing_ok=True)
        last_after_shot = after_shot

    if spotlight_opened:
        run_tm("key", "cmd+a")
        run_tm("key", "backspace")
        run_tm("type", name)
        time.sleep(0.8)
        shot_spot, ocr_spot = capture_ocr("spotlight")
        spot_items = filter_items(ocr_spot, (250, 120, 1030, 600))
        spotlight_matched = any(expected.lower() in str(it.get("text", "")).lower() for it in spot_items)
        Path(shot_spot).unlink(missing_ok=True)
        run_tm("key", "return")
    else:
        # Dynamic Dock icon fallback — strictly zero blind typing!
        if last_after_shot and Path(last_after_shot).exists():
            used_dock_fallback, dock_clicked = _click_dock_app_fallback(name, last_after_shot)
            Path(last_after_shot).unlink(missing_ok=True)
            last_after_shot = ""

    if last_after_shot and Path(last_after_shot).exists():
        Path(last_after_shot).unlink(missing_ok=True)

    if not spotlight_opened and not used_dock_fallback:
        log_trace(
            "app-open-failed",
            {
                "app": name,
                "expected": expected,
                "spotlightOpened": False,
                "usedDockFallback": False,
                "menuBarLines": pre_lines,
            },
        )
        raise RpaError(f"Failed to open Spotlight or locate Dock icon for '{name}'")

    deadline = time.monotonic() + timeout
    last_menu_lines: list[str] = []
    while time.monotonic() < deadline:
        time.sleep(0.6)
        shot_menu, ocr_menu = capture_ocr("menu")
        menu_items = filter_items(ocr_menu, MENU_BAR_REGION)
        last_menu_lines = group_lines(menu_items)
        Path(shot_menu).unlink(missing_ok=True)
        joined = " ".join(str(it.get("text", "")) for it in menu_items)
        if expected.lower() in joined.lower():
            result = {
                "ok": True,
                "app": name,
                "expected": expected,
                "alreadyFront": False,
                "spotlightOpened": spotlight_opened,
                "spotlightMatched": spotlight_matched,
                "usedDockFallback": used_dock_fallback,
                "dockClicked": dock_clicked,
                "menuBarLines": last_menu_lines,
            }
            log_trace("app-open", result)
            return result

    log_trace(
        "app-open-failed",
        {
            "app": name,
            "expected": expected,
            "spotlightOpened": spotlight_opened,
            "usedDockFallback": used_dock_fallback,
            "menuBarLines": last_menu_lines,
        },
    )
    raise RpaError(
        f"Timed out waiting for menu bar '{expected}'. Last menu bar lines: {last_menu_lines}"
    )


def dismiss_notification() -> dict[str, Any]:
    shot1, ocr1 = capture_ocr("notify-check")
    items1 = filter_items(ocr1, NOTIFY_REGION)
    Path(shot1).unlink(missing_ok=True)
    if not items1:
        res = {"ok": True, "found": False, "dismissed": False, "beforeLines": []}
        log_trace("dismiss-notification", res)
        return res

    before_lines = group_lines(items1)
    run_tm("move", str(NOTIFY_HOVER_XY[0]), str(NOTIFY_HOVER_XY[1]))
    time.sleep(0.4)
    run_tm("click", str(NOTIFY_CLOSE_XY[0]), str(NOTIFY_CLOSE_XY[1]))
    time.sleep(0.5)
    shot2, ocr2 = capture_ocr("notify-after")
    items2 = filter_items(ocr2, NOTIFY_REGION)
    Path(shot2).unlink(missing_ok=True)
    after_lines = group_lines(items2)
    res = {
        "ok": True,
        "found": True,
        "dismissed": len(items2) == 0,
        "beforeLines": before_lines,
        "afterLines": after_lines,
    }
    log_trace("dismiss-notification", res)
    return res


def find_input(
    anchor: str | None = None,
    region: tuple[int, int, int, int] | None = None,
    icon_hint: tuple[int, int] | None = None,
) -> dict[str, Any]:
    if anchor:
        shot, ocr = capture_ocr("find-input")
        items = filter_items(ocr, region)
        Path(shot).unlink(missing_ok=True)
        match = find_unique_match(items, anchor, "find-input")
        cx = int(round(float(match["cx"])))
        cy = int(round(float(match["cy"])))
        run_tm("click", str(cx), str(cy))
        res = {"ok": True, "mode": "ocr_anchor", "anchor": anchor, "clicked": [cx, cy]}
        log_trace("find-input", res)
        return res
    if icon_hint is not None:
        hx, hy = icon_hint
        run_tm("click", str(hx), str(hy))
        res = {"ok": True, "mode": "icon_hint", "clicked": [hx, hy]}
        log_trace("find-input", res)
        return res
    raise RpaError("find-input requires either --anchor or --icon-hint")


def type_verify(
    text: str,
    region: tuple[int, int, int, int],
    expect: str | None = None,
    no_clear: bool = False,
    enter: bool = False,
) -> dict[str, Any]:
    if not no_clear:
        run_tm("key", "cmd+a")
        run_tm("key", "backspace")
        time.sleep(0.15)
    run_tm("type", text)
    time.sleep(0.5)
    shot, ocr = capture_ocr("type-verify")
    items = filter_items(ocr, region)
    Path(shot).unlink(missing_ok=True)
    lines = group_lines(items)
    joined = " ".join(str(it.get("text", "")) for it in items)
    needle = expect if expect is not None else text
    if needle.lower() not in joined.lower():
        log_trace(
            "type-verify-failed",
            {"text": text, "expect": needle, "region": list(region), "lines": lines},
        )
        raise RpaError(
            f"Type verification failed: '{needle}' not found in region {list(region)}. Observed: {lines}"
        )
    if enter:
        run_tm("key", "return")
    res = {
        "ok": True,
        "text": text,
        "expect": needle,
        "region": list(region),
        "entered": enter,
        "lines": lines,
    }
    log_trace("type-verify", res)
    return res


def select_item(
    text: str, region: tuple[int, int, int, int], double: bool = False
) -> dict[str, Any]:
    shot, ocr = capture_ocr("select-item")
    items = filter_items(ocr, region)
    Path(shot).unlink(missing_ok=True)
    match = find_unique_match(items, text, f"select-item region {list(region)}")
    cx = int(round(float(match["cx"])))
    cy = int(round(float(match["cy"])))
    if double:
        run_tm("click", str(cx), str(cy), "--double")
    else:
        run_tm("click", str(cx), str(cy))
    res = {
        "ok": True,
        "target": text,
        "matchedText": match["text"],
        "clicked": [cx, cy],
        "double": double,
    }
    log_trace("select-item", res)
    return res


def extract_region(region: tuple[int, int, int, int]) -> dict[str, Any]:
    shot, ocr = capture_ocr("extract-region")
    items = filter_items(ocr, region)
    Path(shot).unlink(missing_ok=True)
    lines = group_lines(items)
    res = {
        "region": list(region),
        "count": len(items),
        "lines": lines,
        "items": items,
    }
    log_trace("extract-region", {"region": list(region), "count": len(items), "lines": lines})
    return res


def main() -> int:
    parser = argparse.ArgumentParser(description="6-primitive pure-GUI RPA helper")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_open = sub.add_parser("app-open")
    p_open.add_argument("name")
    p_open.add_argument("--verify-title", default=None)
    p_open.add_argument("--timeout", type=float, default=10.0)

    sub.add_parser("dismiss-notification")

    p_find = sub.add_parser("find-input")
    p_find.add_argument("--anchor", default=None)
    p_find.add_argument("--region", default=None)
    p_find.add_argument("--icon-hint", default=None)

    p_type = sub.add_parser("type-verify")
    p_type.add_argument("text")
    p_type.add_argument("--region", required=True)
    p_type.add_argument("--expect", default=None)
    p_type.add_argument("--no-clear", action="store_true")
    p_type.add_argument("--enter", action="store_true")

    p_sel = sub.add_parser("select-item")
    p_sel.add_argument("text")
    p_sel.add_argument("--region", required=True)
    p_sel.add_argument("--double", action="store_true")

    p_ext = sub.add_parser("extract-region")
    p_ext.add_argument("region")

    args = parser.parse_args()
    try:
        if args.cmd == "app-open":
            out = app_open(args.name, args.verify_title, args.timeout)
        elif args.cmd == "dismiss-notification":
            out = dismiss_notification()
        elif args.cmd == "find-input":
            reg = parse_region(args.region) if args.region else None
            hint = None
            if args.icon_hint:
                hx, hy = (int(v.strip()) for v in args.icon_hint.split(","))
                hint = (hx, hy)
            out = find_input(args.anchor, reg, hint)
        elif args.cmd == "type-verify":
            out = type_verify(
                args.text,
                parse_region(args.region),
                args.expect,
                args.no_clear,
                args.enter,
            )
        elif args.cmd == "select-item":
            out = select_item(args.text, parse_region(args.region), args.double)
        elif args.cmd == "extract-region":
            out = extract_region(parse_region(args.region))
        else:
            raise RpaError(f"Unknown command: {args.cmd}")
        print(json.dumps(out, ensure_ascii=False, indent=2))
        return 0
    except RpaError as exc:
        print(json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False), file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
