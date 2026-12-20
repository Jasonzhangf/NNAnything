#!/usr/bin/env python3
"""Verification suite extracted from nn_gui_ops.py (unit/replay + live VM black-box).

Keeps synthetic login card fixtures and visualization rendering outside production
runtime modules.
"""

from __future__ import annotations

import json
import sys
import time
from pathlib import Path
from typing import Any

import cv2
from PIL import Image, ImageDraw, ImageFont

_CU_LIB = str(Path(__file__).resolve().parents[2] / "lib")
if _CU_LIB not in sys.path:
    sys.path.insert(0, _CU_LIB)

import paths

paths.ensure_sys_path()

from nn_gui_ops import (  # noqa: E402
    BLOCKED_CODE,
    _choose_candidate_from_list,
    _now_iso,
    op_app_bring_to_front,
    op_app_state,
    op_chat_read_dm_latest,
    op_chat_read_group_latest,
    op_input_inspect,
    op_input_send,
    op_input_type,
    op_mention_detect_in_chat,
    op_mention_scan_sessions,
    op_search_close,
    op_search_list_candidates,
    op_search_query,
    op_search_select_candidate,
    op_wechat_ensure_ready,
)
from rpa_hand import app_open  # noqa: E402

FDIR = paths.TRACK1_FRAMES_DIR
EXTRA_WECHAT_DIR = paths.TRACK1_DATASET_DIR / "extra_fixtures"
OPS_OUT_DIR = paths.resolve_result("service_e2e")
VERIFY_REPORT_PATH = OPS_OUT_DIR / "nn-gui-ops-verification.json"
SEARCH_LIVE_PATH = OPS_OUT_DIR / "nn-ops-search-live.png"
SEARCH_VIZ_PATH = OPS_OUT_DIR / "nn-ops-search-candidates-viz.png"
SYNTH_CLICK_LOGIN_PATH = OPS_OUT_DIR / "nn-ops-synth-click-login.png"
SYNTH_WAIT_CONFIRM_PATH = OPS_OUT_DIR / "nn-ops-synth-wait-confirm.png"


def _load_cjk_font(size: int) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
    for p in (
        "/System/Library/Fonts/PingFang.ttc",
        "/System/Library/Fonts/STHeiti Light.ttc",
        "/System/Library/Fonts/STHeiti Medium.ttc",
        "/System/Library/Fonts/Hiragino Sans GB.ttc",
        "/System/Library/Fonts/Supplemental/Arial Unicode.ttf",
    ):
        if Path(p).exists():
            try:
                return ImageFont.truetype(p, size=size)
            except Exception:
                continue
    return ImageFont.load_default()


def _make_synth_login_cards() -> None:
    base = EXTRA_WECHAT_DIR / "wechat-login.png"
    rgb = cv2.cvtColor(cv2.imread(str(base)), cv2.COLOR_BGR2RGB)
    font_lg = _load_cjk_font(18)
    font_md = _load_cjk_font(15)

    # Synthetic CLICK_LOGIN_REQUIRED card
    im1 = Image.fromarray(rgb.copy())
    d1 = ImageDraw.Draw(im1)
    d1.rounded_rectangle([510, 210, 770, 520], radius=10, fill=(255, 255, 255))
    d1.rounded_rectangle([580, 255, 700, 375], radius=8, fill=(90, 140, 200))
    d1.rounded_rectangle([558, 405, 722, 448], radius=6, fill=(7, 193, 96))
    d1.text((604, 416), "进入微信", fill=(255, 255, 255), font=font_lg)
    d1.text((608, 468), "切换账号", fill=(87, 107, 149), font=font_md)
    im1.save(SYNTH_CLICK_LOGIN_PATH)

    # Synthetic WAITING_PHONE_CONFIRM card
    im2 = Image.fromarray(rgb.copy())
    d2 = ImageDraw.Draw(im2)
    d2.rounded_rectangle([510, 210, 770, 520], radius=10, fill=(255, 255, 255))
    d2.rounded_rectangle([580, 255, 700, 375], radius=8, fill=(90, 140, 200))
    d2.text((572, 408), "请在手机上确认", fill=(30, 30, 30), font=font_lg)
    d2.text((608, 468), "取消登录", fill=(87, 107, 149), font=font_md)
    im2.save(SYNTH_WAIT_CONFIRM_PATH)


def _render_search_candidates_viz(image_path: str, search_data: dict[str, Any], out_path: Path) -> None:
    img = cv2.imread(image_path)
    H, W = img.shape[:2]

    def blur_rect(x1: int, y1: int, x2: int, y2: int, k: int = 35) -> None:
        rx1, ry1, rx2, ry2 = max(0, x1), max(0, y1), min(W, x2), min(H, y2)
        if rx2 - rx1 >= 2 and ry2 - ry1 >= 2:
            img[ry1:ry2, rx1:rx2] = cv2.GaussianBlur(img[ry1:ry2, rx1:rx2], (k, k), 14)

    # Blur all non-allowlisted session rows underneath & full dropdown width for non-file-helper/non-web candidate rows
    dd = search_data.get("dropdownBoxRefined", search_data["dropdownBox"])
    blur_rect(260, 205, 496, 705, 45)
    for c in search_data.get("candidates", []):
        if not c.get("isFileHelper") and not c.get("isWebSearch") and not c.get("isActionLink"):
            bx, by, bw, bh = c["bbox"]
            blur_rect(dd[0] + 4, by - 4, dd[0] + dd[2] - 4, by + bh + 22, 29)
    # Also blur bottom sliver of dropdown if it contains web/private rows below session list
    for c in search_data.get("candidates", []):
        if c.get("isWebSearch"):
            bx, by, bw, bh = c["bbox"]
            if by > 540:
                blur_rect(dd[0] + 4, by - 4, dd[0] + dd[2] - 4, by + bh + 6, 25)

    dd = search_data.get("dropdownBoxRefined", search_data["dropdownBox"])
    # Draw search_box and refined dropdown box
    sb = search_data["searchBox"]
    cv2.rectangle(img, (sb[0], sb[1]), (sb[0] + sb[2], sb[1] + sb[3]), (0, 170, 0), 2)
    cv2.rectangle(img, (dd[0], dd[1]), (dd[0] + dd[2], dd[1] + dd[3]), (200, 110, 20), 2)

    for c in search_data.get("candidates", []):
        bx, by, bw, bh = c["bbox"]
        if c["isActionLink"]:
            col = (130, 130, 130)
            lbl = "action"
        elif c["isWebSearch"]:
            col = (0, 130, 230)
            lbl = "web"
        elif c["isFileHelper"]:
            col = (0, 165, 0)
            lbl = "local:fh"
        else:
            col = (200, 90, 20)
            lbl = f"local:{c['section']}"
        cv2.rectangle(img, (bx - 2, by - 2), (bx + bw + 2, by + bh + 2), col, 2)
        cv2.putText(img, lbl, (bx + bw + 6, by + max(12, bh - 2)), cv2.FONT_HERSHEY_SIMPLEX, 0.36, col, 1, cv2.LINE_AA)
    cv2.imwrite(str(out_path), img)


def run_verification_suite() -> dict[str, Any]:
    _make_synth_login_cards()
    report: dict[str, Any] = {"ts": _now_iso(), "unitTests": {}, "liveTests": {}}

    # ---------- UNIT / REPLAY TESTS ----------
    u_qr = op_wechat_ensure_ready(clickLogin=True, imagePath=str(EXTRA_WECHAT_DIR / "wechat-login.png"))
    u_click = op_wechat_ensure_ready(clickLogin=True, imagePath=str(SYNTH_CLICK_LOGIN_PATH))
    u_wait = op_wechat_ensure_ready(clickLogin=True, imagePath=str(SYNTH_WAIT_CONFIRM_PATH))
    qr_pass = (not u_qr["ok"]) and u_qr["code"] == "QR_LOGIN_REQUIRED"
    click_pass = u_click["ok"] and u_click["data"]["plannedAction"] == "click_login" and u_click["data"]["loginButton"] is not None
    wait_pass = (not u_wait["ok"]) and u_wait["code"] == "WAITING_PHONE_CONFIRM"
    report["unitTests"]["loginFsm"] = {
        "passed": qr_pass and click_pass and wait_pass,
        "qrPass": qr_pass,
        "clickLoginPass": click_pass,
        "waitingConfirmPass": wait_pass,
        "qrCode": u_qr["code"],
        "clickLoginPlanned": u_click["data"].get("plannedAction"),
        "waitCode": u_wait["code"],
    }

    u_search = op_search_list_candidates(imagePath=str(EXTRA_WECHAT_DIR / "wechat-rpa-01-search.png"), redactPrivate=True)
    sd = u_search["data"]
    fh_in_func = any(c["isFileHelper"] and c["section"] == "功能" and not c["isWebSearch"] for c in sd["localCandidates"])
    web_sep = sd["webCandidateCount"] >= 3
    action_sep = any(c["isActionLink"] for c in sd["candidates"])
    report["unitTests"]["searchParserReplay"] = {
        "passed": bool(sd["dropdownOpen"] and fh_in_func and web_sep and action_sep),
        "dropdownOpen": sd["dropdownOpen"],
        "candidateCount": sd["candidateCount"],
        "localCandidateCount": sd["localCandidateCount"],
        "webCandidateCount": sd["webCandidateCount"],
        "fileHelperInFunctionSection": fh_in_func,
        "actionLinkSeparated": action_sep,
        "subtitleAttachedCount": sum(1 for c in sd["candidates"] if c.get("subtitle") or c.get("subtitleLen")),
    }

    # Ambiguity guard unit test
    ok_amb, code_amb, _, amb_matches = _choose_candidate_from_list(
        [
            {"index": 0, "section": "联系人", "isWebSearch": False, "isActionLink": False, "title": "测试项目A"},
            {"index": 1, "section": "群聊", "isWebSearch": False, "isActionLink": False, "title": "测试项目B"},
        ],
        matchTitle="测试项目",
        excludeWebSearch=True,
    )
    report["unitTests"]["searchAmbiguityGuard"] = {
        "passed": (not ok_amb) and code_amb == "AMBIGUOUS_CANDIDATE" and len(amb_matches) == 2,
        "code": code_amb,
        "matchCount": len(amb_matches),
    }

    # Read-only safety guard unit tests on captured group frame
    ro_grp_path = str(FDIR / "wechat_real_group3_01.png")
    ro_type = op_input_type("SHOULD_BE_BLOCKED", imagePath=ro_grp_path)
    ro_send = op_input_send(imagePath=ro_grp_path)
    report["unitTests"]["readOnlySafetyGuard"] = {
        "passed": (not ro_type["ok"]) and ro_type["code"] == BLOCKED_CODE and (not ro_send["ok"]) and ro_send["code"] == BLOCKED_CODE,
        "typeCode": ro_type["code"],
        "sendCode": ro_send["code"],
    }

    # Group latest reader (3-msg group + 2-speaker chat + cursor idempotency)
    g3_first = op_chat_read_group_latest(limit=5, imagePath=ro_grp_path, redactPrivate=True)
    g3_repoll = op_chat_read_group_latest(limit=5, cursor=g3_first["data"]["nextCursor"], imagePath=ro_grp_path, redactPrivate=True)
    g2_first = op_chat_read_group_latest(limit=5, imagePath=str(FDIR / "wechat_group_ro_01.png"), redactPrivate=True)
    report["unitTests"]["groupLatestReplay"] = {
        "passed": (
            g3_first["data"]["readOnlyEnforced"]
            and g3_first["data"]["chatMode"] == "group"
            and g3_first["data"]["speakerNameCount"] == 3
            and (not g3_repoll["data"]["hasNew"])
            and len(g2_first["data"]["reidStats"]["uniqueSpeakers"]) >= 2
        ),
        "g3ChatMode": g3_first["data"]["chatMode"],
        "g3Paired": f"{g3_first['data']['pairedMessageCount']}/{g3_first['data']['messageCount']}",
        "g3SpeakerNames": g3_first["data"]["speakerNameCount"],
        "g3CursorIdempotent": not g3_repoll["data"]["hasNew"],
        "g2Speakers": g2_first["data"]["reidStats"]["uniqueSpeakers"],
        "g2IntraMean": g2_first["data"]["reidStats"]["intraSpeakerCosineMean"],
        "g2InterMax": g2_first["data"]["reidStats"]["interSpeakerCosineMax"],
    }

    # Mention session scanner replay on synthetic [有人@我] vs [草稿]
    m_synth = op_mention_scan_sessions(imagePath=str(EXTRA_WECHAT_DIR / "wechat-mention-synth-input.png"), redactPrivate=True)
    report["unitTests"]["mentionSessionSynth"] = {
        "passed": m_synth["data"]["mentionedRowCount"] == 1 and m_synth["data"]["unreadRowCount"] == 1 and m_synth["data"]["fileHelperRow"] is not None,
        "rowCount": m_synth["data"]["rowCount"],
        "mentionedRowCount": m_synth["data"]["mentionedRowCount"],
        "unreadRowCount": m_synth["data"]["unreadRowCount"],
        "fileHelperFound": m_synth["data"]["fileHelperRow"] is not None,
    }

    # ---------- LIVE VM BLACK-BOX TESTS ----------
    # T1: Switch to 终端 -> confirm NOT_FRONT -> bring WeChat to front -> ensure_ready idempotent
    app_open("终端", verify_title="终端", timeout=10.0)
    time.sleep(0.35)
    t1_away = op_app_state(app="微信")
    t1_bring = op_app_bring_to_front(app="微信", timeoutSec=10.0)
    t1_ready = op_wechat_ensure_ready(clickLogin=True)
    report["liveTests"]["T1_appForegroundAndReady"] = {
        "passed": (
            (not t1_away["data"]["isTargetFront"])
            and t1_away["data"]["uiState"] == "NOT_FRONT"
            and t1_bring["ok"]
            and t1_bring["data"]["state"]["isTargetFront"]
            and t1_ready["ok"]
            and t1_ready["code"] == "MAIN_READY"
            and t1_ready["data"]["actionTaken"] == "none"
        ),
        "awayState": t1_away["data"]["uiState"],
        "broughtFront": t1_bring["data"]["state"]["isTargetFront"],
        "ensureReadyCode": t1_ready["code"],
        "ensureReadyAction": t1_ready["data"]["actionTaken"],
        "uiState": t1_ready["data"]["state"]["uiState"],
    }

    # T2: Negative query -> close -> target query 文件助手 -> privacy viz -> select 文件传输助手
    t2_neg = op_search_query("NN_NO_SUCH_999", redactPrivate=True)
    t2_close = op_search_close()
    t2_fh = op_search_query("文件助手", redactPrivate=True, saveScreenshot=str(SEARCH_LIVE_PATH))
    _render_search_candidates_viz(str(SEARCH_LIVE_PATH), t2_fh["data"], SEARCH_VIZ_PATH)
    t2_sel = op_search_select_candidate(matchTitle="文件传输助手", excludeWebSearch=True, redactPrivate=True)
    report["liveTests"]["T2_searchLifecycle"] = {
        "passed": (
            t2_neg["data"]["localCandidateCount"] == 0
            and t2_close["ok"]
            and (not t2_close["data"]["dropdownOpen"])
            and t2_fh["data"]["dropdownOpen"]
            and any(c["isFileHelper"] for c in t2_fh["data"]["localCandidates"])
            and t2_sel["ok"]
            and t2_sel["data"]["dropdownClosed"]
            and t2_sel["data"]["writable"]
        ),
        "negLocalCount": t2_neg["data"]["localCandidateCount"],
        "negDropdownOpen": t2_neg["data"]["dropdownOpen"],
        "closeCode": t2_close["code"],
        "fhUsedPasteFallback": t2_fh["data"]["usedPasteFallback"],
        "fhLocalCount": t2_fh["data"]["localCandidateCount"],
        "fhWebCount": t2_fh["data"]["webCandidateCount"],
        "selectedCode": t2_sel["code"],
        "selectedChatMode": t2_sel["data"].get("chatMode"),
        "selectedWritable": t2_sel["data"].get("writable"),
        "vizPath": str(SEARCH_VIZ_PATH),
    }

    # T3: Incremental cursor + input.inspect + input.type + input.send strictly in 文件助手
    t3_pre = op_chat_read_dm_latest(limit=5, redactPrivate=False)
    pre_cursor = t3_pre["data"]["nextCursor"]
    t3_repoll = op_chat_read_dm_latest(limit=5, cursor=pre_cursor, redactPrivate=False)
    t3_in_pre = op_input_inspect(redactPrivate=False)
    t3_type = op_input_type("NN_OPS_FOUNDATION_OK 独立能力验证")
    t3_send = op_input_send(expectSubstring="NN_OPS_FOUNDATION_OK")
    t3_after = op_chat_read_dm_latest(limit=5, cursor=pre_cursor, redactPrivate=False)
    report["liveTests"]["T3_inputSendAndDmCursor"] = {
        "passed": (
            (not t3_repoll["data"]["hasNew"])
            and t3_in_pre["data"]["writable"]
            and t3_in_pre["data"]["btnSend"]["state"] == "disabled"
            and t3_type["ok"]
            and t3_type["data"]["afterSendState"] == "enabled"
            and t3_send["ok"]
            and t3_send["data"]["sendReset"]
            and t3_after["data"]["hasNew"]
            and t3_after["data"]["latestMessage"]["paired"]
            and t3_after["data"]["latestMessage"]["speakerId"] == "self_0"
        ),
        "cursorIdempotent": not t3_repoll["data"]["hasNew"],
        "sendPreState": t3_in_pre["data"]["btnSend"]["state"],
        "typeVerified": t3_type["data"].get("verifiedEcho"),
        "typeUsedPasteFallback": t3_type["data"].get("usedPasteFallback"),
        "sendArmedState": t3_type["data"].get("afterSendState"),
        "sendCode": t3_send["code"],
        "sendReset": t3_send["data"].get("sendReset"),
        "newMessageDetected": t3_after["data"]["hasNew"],
        "latestText": t3_after["data"]["latestMessage"].get("text") if t3_after["data"].get("latestMessage") else None,
        "latestSpeakerId": t3_after["data"]["latestMessage"].get("speakerId") if t3_after["data"].get("latestMessage") else None,
    }

    # T4: Live mention.scan_sessions & mention.detect_in_chat
    t4_sess = op_mention_scan_sessions(redactPrivate=True)
    t4_chat = op_mention_detect_in_chat(botAliases=["Jason", "所有人"], redactPrivate=True)
    report["liveTests"]["T4_mentionPerceptionLive"] = {
        "passed": (
            t4_sess["ok"]
            and t4_sess["data"]["fileHelperRow"] is not None
            and t4_chat["ok"]
            and t4_chat["data"]["mentionSummary"]["mentionToMeCount"] >= 1
        ),
        "sessionRowCount": t4_sess["data"]["rowCount"],
        "sessionMentionedCount": t4_sess["data"]["mentionedRowCount"],
        "fileHelperRowFound": t4_sess["data"]["fileHelperRow"] is not None,
        "inChatMentionToMeCount": t4_chat["data"]["mentionSummary"]["mentionToMeCount"],
        "jumpBannerFound": t4_chat["data"]["jumpBanner"]["found"],
    }

    all_unit_ok = all(v["passed"] for v in report["unitTests"].values())
    all_live_ok = all(v["passed"] for v in report["liveTests"].values())
    report["allUnitPassed"] = all_unit_ok
    report["allLivePassed"] = all_live_ok
    report["overallPassed"] = all_unit_ok and all_live_ok
    VERIFY_REPORT_PATH.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    return report


def main() -> int:
    out = run_verification_suite()
    print(json.dumps(out, ensure_ascii=False, indent=2))
    return 0 if out["overallPassed"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
