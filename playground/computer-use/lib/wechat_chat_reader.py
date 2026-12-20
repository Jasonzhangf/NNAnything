#!/usr/bin/env python3
"""Pure-GUI WeChat chat pane content reader with:
1. Dynamic NNBIN001 UI localization via Rust `dist/bin/nn-infer` (zero hardcoded coords, zero AX).
2. Left & right speaker avatar detection + avatar<->bubble/card spatial pairing.
3. `dinov2-reid` avatar clustering (`speakerId`: self_0, other_1, other_2, ...).
4. Multi-frame batch scroll stitching & deduplication.
5. Privacy-safe anonymised export for non-`文件助手` read-only chat verification.
"""

from __future__ import annotations

import base64
import hashlib
import io
import json
import math
import re
import urllib.request
from pathlib import Path
from typing import Any

import cv2
import numpy as np
from PIL import Image

import sys
_CU_LIB = str(Path(__file__).resolve().parent)
if _CU_LIB not in sys.path:
    sys.path.insert(0, _CU_LIB)
import paths
paths.ensure_sys_path()

from gui_pipeline import (
    CLASSES,
    INFER_URL,
    PCA_PATH,
    encode_64d,
    flush_caches,
    get_vit_embedding,
    project_pca,
    propose_candidates,
    run_ocr,
)
from train_and_eval import STAGE2_BIN, rust_score_batch

FDIR = paths.TRACK1_FRAMES_DIR
OUT_DIR = paths.resolve_result("wechat_reader")
OUT_BATCH_JSON = OUT_DIR / "wechat-batch-parsed.json"
OUT_BATCH_VIZ = OUT_DIR / "wechat-batch-parsed-viz.png"
OUT_GROUP_JSON = OUT_DIR / "wechat-group-parsed.json"
OUT_GROUP_VIZ = OUT_DIR / "wechat-group-parsed-viz.png"
REID_CACHE_PATH = paths.CACHES_DIR / "reid_cache.json"

PLACEHOLDER_CUES = ("长按鼠标", "语音输入", "按住说话")
TIME_RE = re.compile(r"(昨天|今天|前天|星期|周[一二三四五六日天]|上午|下午|\b\d{1,2}:\d{2}\b)")
AT_MENTION_RE = re.compile(r"@([^\s@，。！？,.!?:：;；]{1,24})")
JUMP_BANNER_RE = re.compile(r"(有人@我|\d+\s*条新消息)")
FILE_EXT_RE = re.compile(r"\.(zip|rar|7z|pdf|png|jpe?g|gif|docx?|xlsx?|pptx?|txt|csv|md|dmg|pkg|mp4|mov|mp3)\b", re.I)
FILE_SIZE_RE = re.compile(r"\b\d+(?:\.\d+)?\s*[KMGTP]B?\b", re.I)

_REID_CACHE: dict[str, dict[str, Any]] = (
    json.loads(REID_CACHE_PATH.read_text(encoding="utf-8")) if REID_CACHE_PATH.exists() else {}
)


def _save_reid_cache() -> None:
    REID_CACHE_PATH.write_text(json.dumps(_REID_CACHE), encoding="utf-8")


def _cosine(a: list[float], b: list[float]) -> float:
    dot = sum(x * y for x, y in zip(a, b))
    na = math.sqrt(sum(x * x for x in a))
    nb = math.sqrt(sum(y * y for y in b))
    return dot / (na * nb) if na and nb else 0.0


def get_avatar_reid_vector(img_rgb: np.ndarray, bbox: list[int]) -> tuple[list[float], str]:
    H, W = img_rgb.shape[:2]
    x, y, w, h = bbox
    crop = img_rgb[max(0, y) : min(H, y + h), max(0, x) : min(W, x + w)]
    if crop.size == 0:
        crop = np.full((32, 32, 3), 240, dtype=np.uint8)
    buf = io.BytesIO()
    Image.fromarray(crop).save(buf, format="PNG")
    raw = buf.getvalue()
    key = hashlib.sha256(raw).hexdigest()
    if key in _REID_CACHE:
        return _REID_CACHE[key]["vec"], _REID_CACHE[key]["svc"]

    b64 = base64.b64encode(raw).decode("ascii")
    try:
        req = urllib.request.Request(
            INFER_URL,
            data=json.dumps({"task": "reid", "service": "dinov2-reid", "input": {"image_base64": b64}}).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=20) as r:
            d = json.loads(r.read().decode("utf-8"))
        desc = d.get("descriptor")
        if isinstance(desc, list) and len(desc) >= 64 and isinstance(desc[0], (int, float)):
            vec = [float(v) for v in desc]
            _REID_CACHE[key] = {"vec": vec, "svc": "dinov2-reid"}
            return vec, "dinov2-reid"
        if isinstance(desc, dict):
            for fld in ("embedding", "vector", "features"):
                arr = desc.get(fld)
                if isinstance(arr, list) and len(arr) >= 64:
                    vec = [float(v) for v in arr]
                    _REID_CACHE[key] = {"vec": vec, "svc": "dinov2-reid"}
                    return vec, "dinov2-reid"
    except Exception:
        pass

    # Explicit fallback to dinov2-small if dinov2-reid descriptor is unavailable
    emb = get_vit_embedding(img_rgb, bbox).tolist()
    _REID_CACHE[key] = {"vec": emb, "svc": "dinov2-small-fallback"}
    return emb, "dinov2-small-fallback"


def localize_controls_via_rust(
    image_path: str, win_frame: list[int], model_path: Path = STAGE2_BIN
) -> tuple[dict[str, Any], np.ndarray]:
    pca_model = json.loads(PCA_PATH.read_text(encoding="utf-8"))
    cands, img_rgb = propose_candidates(image_path, win_frame)
    embs = [get_vit_embedding(img_rgb, c["bbox"]) for c in cands]
    projs = [project_pca(e, pca_model) for e in embs]
    flush_caches()

    results: dict[str, Any] = {}
    for role in ("search_box", "text_input", "btn_send", "btn_close"):
        r_idx = CLASSES.index(role)
        X = np.stack(
            [encode_64d(c, cands, img_rgb, win_frame, r_idx, projs[i]) for i, c in enumerate(cands)],
            axis=0,
        )
        scores = rust_score_batch(model_path, X)
        best_i = int(np.argmax(scores))
        best_s = float(scores[best_i])
        results[role] = {
            "bbox": cands[best_i]["bbox"],
            "score": round(best_s, 4),
            "aboveThreshold": best_s > 0.0,
            "src": cands[best_i]["src"],
            "boxSource": "nn-infer" if best_s > 0.0 else "below_threshold",
        }
    return results, img_rgb


def ocr_in_box(ocr_items: list[dict[str, Any]], box: list[int], pad: int = 2) -> list[dict[str, Any]]:
    x1, y1, w, h = box
    out = []
    for it in ocr_items:
        cx, cy = float(it.get("cx", -1)), float(it.get("cy", -1))
        if x1 - pad <= cx <= x1 + w + pad and y1 - pad <= cy <= y1 + h + pad:
            out.append(it)
    out.sort(key=lambda it: (float(it["cy"]), float(it["cx"])))
    return out


def group_lines_text(items: list[dict[str, Any]], y_tol: float = 12.0) -> list[str]:
    if not items:
        return []
    rows: list[list[dict[str, Any]]] = []
    for it in sorted(items, key=lambda x: (float(x["cy"]), float(x["cx"]))):
        if not rows or abs(float(it["cy"]) - float(rows[-1][0]["cy"])) > y_tol:
            rows.append([it])
        else:
            rows[-1].append(it)
    lines = []
    for row in rows:
        row.sort(key=lambda x: float(x["cx"]))
        lines.append(" ".join(str(x["text"]).strip() for x in row).strip())
    return [ln for ln in lines if ln]


def detect_avatars(img_rgb: np.ndarray, msg_area: list[int], bg_luma: float) -> list[dict[str, Any]]:
    """Pure-GUI square avatar detector in left ('other') and right ('self') lanes."""
    mx, my, mw, mh = msg_area
    lanes = [
        ("other", mx + 6, min(mx + mw, mx + 68)),
        ("self", max(mx, mx + mw - 68), mx + mw - 6),
    ]
    avatars: list[dict[str, Any]] = []
    for side, lx1, lx2 in lanes:
        crop = img_rgb[my : my + mh, lx1:lx2]
        if crop.size == 0:
            continue
        gray = cv2.cvtColor(crop, cv2.COLOR_RGB2GRAY).astype(np.float32)
        hsv = cv2.cvtColor(crop, cv2.COLOR_RGB2HSV)
        mask = ((np.abs(gray - bg_luma) > 12.0) | (hsv[..., 1] > 28)).astype(np.uint8) * 255
        mask = cv2.morphologyEx(mask, cv2.MORPH_CLOSE, np.ones((3, 3), np.uint8))
        cnts, _ = cv2.findContours(mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
        for c in cnts:
            x, y, bw, bh = cv2.boundingRect(c)
            if 26 <= bw <= 48 and 26 <= bh <= 48 and 0.72 <= bw / max(bh, 1) <= 1.38:
                if cv2.contourArea(c) >= 500:
                    avatars.append({"side": side, "bbox": [lx1 + x, my + y, bw, bh]})
    avatars.sort(key=lambda a: (a["bbox"][1], a["bbox"][0]))
    return avatars


def _is_file_card(lines: list[str]) -> bool:
    joined = " ".join(lines)
    return bool(FILE_EXT_RE.search(joined) or FILE_SIZE_RE.search(joined) or "微信电脑版" in joined)


def _extract_file_fields(lines: list[str]) -> dict[str, Any]:
    size = ""
    source = ""
    name_parts: list[str] = []
    for ln in lines:
        clean = ln.strip().lstrip(".").rstrip(".").strip()
        if not size and FILE_SIZE_RE.fullmatch(clean.replace(" ", "")):
            size = clean
        elif "微信电脑版" in clean or "微信手机版" in clean:
            source = clean
        else:
            name_parts.append(ln.strip())
    filename = ""
    for part in name_parts:
        if filename.endswith("-"):
            filename += part
        elif filename:
            filename += " " + part
        else:
            filename = part
    return {"filename": filename, "size": size, "source": source, "rawLines": lines}


def cluster_speakers(
    entries: list[dict[str, Any]],
    img_rgb: np.ndarray,
    sim_thr: float = 0.78,
) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    """Cluster paired avatars by `dinov2-reid` cosine similarity within each side (self vs other)."""
    clusters: list[dict[str, Any]] = []  # {speakerId, side, vecs}
    all_vecs: list[tuple[str, list[float]]] = []
    svc_used = set()

    for e in entries:
        if e.get("kind") != "message" or not e.get("avatarBbox"):
            continue
        vec, svc = get_avatar_reid_vector(img_rgb, e["avatarBbox"])
        svc_used.add(svc)
        side = e["sender"]
        best_c = None
        best_sim = -1.0
        for cl in clusters:
            if cl["side"] != side:
                continue
            sim = _cosine(vec, cl["centroid"])
            if sim > best_sim:
                best_sim = sim
                best_c = cl
        if best_c is not None and best_sim >= sim_thr:
            best_c["vecs"].append(vec)
            best_c["centroid"] = np.mean(best_c["vecs"], axis=0).tolist()
            e["speakerId"] = best_c["speakerId"]
            e["speakerMatchCosine"] = round(best_sim, 4)
        else:
            same_side_count = sum(1 for cl in clusters if cl["side"] == side)
            sid = f"{side}_{same_side_count}"
            clusters.append({"speakerId": sid, "side": side, "vecs": [vec], "centroid": vec})
            e["speakerId"] = sid
            e["speakerMatchCosine"] = 1.0
        all_vecs.append((e["speakerId"], vec))

    intra, inter = [], []
    for i in range(len(all_vecs)):
        for j in range(i + 1, len(all_vecs)):
            s = _cosine(all_vecs[i][1], all_vecs[j][1])
            if all_vecs[i][0] == all_vecs[j][0]:
                intra.append(s)
            else:
                inter.append(s)

    stats = {
        "reidServices": sorted(svc_used),
        "uniqueSpeakers": [cl["speakerId"] for cl in clusters],
        "speakerCounts": {cl["speakerId"]: len(cl["vecs"]) for cl in clusters},
        "intraSpeakerCosineMin": round(min(intra), 4) if intra else None,
        "intraSpeakerCosineMean": round(float(np.mean(intra)), 4) if intra else None,
        "interSpeakerCosineMax": round(max(inter), 4) if inter else None,
        "interSpeakerCosineMean": round(float(np.mean(inter)), 4) if inter else None,
    }
    _save_reid_cache()
    return stats, entries


def parse_message_stream(
    img_rgb: np.ndarray,
    ocr_items: list[dict[str, Any]],
    msg_area: list[int],
) -> tuple[list[dict[str, Any]], list[dict[str, Any]], dict[str, Any]]:
    mx, my, mw, mh = msg_area
    pane_mid_x = mx + mw / 2.0
    pane_ocr = ocr_in_box(ocr_items, msg_area, pad=0)

    crop_bgr = cv2.cvtColor(img_rgb[my : my + mh, mx : mx + mw], cv2.COLOR_RGB2BGR)
    gray = cv2.cvtColor(crop_bgr, cv2.COLOR_BGR2GRAY)
    hsv = cv2.cvtColor(crop_bgr, cv2.COLOR_BGR2HSV)
    bg_luma = float(np.median(gray))

    # 1. Detect speaker avatars in left & right lanes
    avatars = detect_avatars(img_rgb, msg_area, bg_luma)

    # Exclude OCR items sitting inside avatar squares (e.g. accidental face/text noise)
    def in_any_avatar(it: dict[str, Any]) -> bool:
        cx, cy = float(it["cx"]), float(it["cy"])
        return any(a["bbox"][0] - 2 <= cx <= a["bbox"][0] + a["bbox"][2] + 2 and a["bbox"][1] - 2 <= cy <= a["bbox"][1] + a["bbox"][3] + 2 for a in avatars)

    entries: list[dict[str, Any]] = []
    used_ocr_ids: set[int] = set()
    for idx, it in enumerate(pane_ocr):
        if in_any_avatar(it):
            used_ocr_ids.add(idx)
            continue
        txt = str(it.get("text", "")).strip()
        cx = float(it.get("cx", 0))
        if abs(cx - pane_mid_x) < mw * 0.22 and TIME_RE.search(txt) and len(txt) <= 18:
            entries.append({
                "kind": "timestamp",
                "text": txt,
                "bbox": [int(it["x"]), int(it["y"]), int(it["width"]), int(it["height"])],
            })
            used_ocr_ids.add(idx)

    # 2. Detect message bubbles & cards strictly inside middle content area (exclude avatar lanes)
    detected_cards: list[tuple[str, list[int]]] = []
    # 2a. WeChat green outgoing bubbles
    green_mask = cv2.inRange(hsv, (38, 45, 145), (88, 255, 255))
    cs_g, _ = cv2.findContours(green_mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    for c in cs_g:
        x, y, bw, bh = cv2.boundingRect(c)
        if bw >= 36 and bh >= 24 and cv2.contourArea(c) >= 600 and bw < mw * 0.80:
            # Exclude avatar lane boxes
            cx_abs = mx + x + bw / 2.0
            if mx + 60 <= cx_abs <= mx + mw - 58:
                detected_cards.append(("self_green", [mx + x, my + y, bw, bh]))

    # 2b. White bubbles / file cards (WeChat 4.2.1 light-gray bg ~238..244, white bubbles ~254..255)
    thr = max(246.0, min(253.0, bg_luma + 4.0))
    white_mask = (gray >= thr).astype(np.uint8) * 255
    white_mask = cv2.morphologyEx(white_mask, cv2.MORPH_OPEN, np.ones((3, 3), np.uint8))
    cs_w, _ = cv2.findContours(white_mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    for c in cs_w:
        x, y, bw, bh = cv2.boundingRect(c)
        cx_abs = mx + x + bw / 2.0
        if 44 <= bw <= mw * 0.78 and 24 <= bh <= mh * 0.75 and cv2.contourArea(c) >= 900:
            if mx + 58 <= cx_abs <= mx + mw - 58:
                detected_cards.append(("white_bubble", [mx + x, my + y, bw, bh]))

    # Deduplicate overlapping cards
    cards_dedup: list[tuple[str, list[int]]] = []
    for kind, box in sorted(detected_cards, key=lambda t: -(t[1][2] * t[1][3])):
        bx, by, bw, bh = box
        overlaps = False
        for _, kb in cards_dedup:
            ix1, iy1 = max(bx, kb[0]), max(by, kb[1])
            ix2, iy2 = min(bx + bw, kb[0] + kb[2]), min(by + bh, kb[1] + kb[3])
            inter = max(0, ix2 - ix1) * max(0, iy2 - iy1)
            if inter / max(1, min(bw * bh, kb[2] * kb[3])) > 0.55:
                overlaps = True
                break
        if not overlaps:
            cards_dedup.append((kind, box))

    def pair_avatar(cbox: list[int], hint_side: str) -> dict[str, Any] | None:
        best = None
        best_dy = 999
        for av in avatars:
            if av["side"] != hint_side:
                continue
            # Top-aligned or slightly shifted down (group chat nickname above left bubble)
            dy = cbox[1] - av["bbox"][1]
            if -12 <= dy <= 28:
                if abs(dy) < best_dy:
                    best_dy = abs(dy)
                    best = av
        return best

    used_avatar_idx: set[int] = set()
    for kind, cbox in cards_dedup:
        matched_idxs = []
        matched_items = []
        for idx, it in enumerate(pane_ocr):
            if idx in used_ocr_ids:
                continue
            cx, cy = float(it["cx"]), float(it["cy"])
            if cbox[0] - 4 <= cx <= cbox[0] + cbox[2] + 4 and cbox[1] - 4 <= cy <= cbox[1] + cbox[3] + 4:
                matched_idxs.append(idx)
                matched_items.append(it)
        for idx in matched_idxs:
            used_ocr_ids.add(idx)

        lines = group_lines_text(matched_items)
        card_cx = cbox[0] + cbox[2] / 2.0
        hint_side = "self" if (kind == "self_green" or card_cx > pane_mid_x + 12) else "other"
        av = pair_avatar(cbox, hint_side)
        if av is None:
            # Check opposite side only if white_bubble spans near center
            av = pair_avatar(cbox, "self" if hint_side == "other" else "other")
        sender = av["side"] if av is not None else hint_side
        if av is not None:
            used_avatar_idx.add(avatars.index(av))

        # Check optional group-chat sender nickname line above left-aligned bubble
        speaker_name = ""
        if sender == "other" and av is not None:
            av_right = av["bbox"][0] + av["bbox"][2]
            for idx, it in enumerate(pane_ocr):
                if idx in used_ocr_ids:
                    continue
                cy = float(it["cy"])
                cx = float(it["cx"])
                ix = float(it["x"])
                txt = str(it["text"]).strip()
                if (
                    av["bbox"][1] - 4 <= cy <= cbox[1] + 2
                    and ix >= av_right - 2
                    and cx <= cbox[0] + 220
                    and 0 < len(txt) <= 24
                ):
                    speaker_name = txt
                    used_ocr_ids.add(idx)
                    break

        msg_base: dict[str, Any] = {
            "kind": "message",
            "sender": sender,
            "bbox": cbox,
            "avatarBbox": av["bbox"] if av else None,
            "hasSpeakerName": bool(speaker_name),
            "speakerName": speaker_name,
            "detectSource": kind,
        }
        if not lines:
            entries.append({**msg_base, "msgType": "image_or_media", "text": "", "rawLines": []})
        elif _is_file_card(lines):
            entries.append({**msg_base, "msgType": "file_card", **_extract_file_fields(lines)})
        else:
            entries.append({**msg_base, "msgType": "text_bubble", "text": " ".join(lines), "rawLines": lines})

    # 3. Orphan OCR fallback (e.g., low-contrast white file card) + pair with nearest unmatched avatar
    # Exclude standalone group speakerName lines before grouping bubble lines
    def _is_group_speaker_name_line(it: dict[str, Any]) -> tuple[bool, dict[str, Any] | None]:
        cx, cy, ix = float(it["cx"]), float(it["cy"]), float(it["x"])
        txt = str(it.get("text", "")).strip()
        if not (0 < len(txt) <= 24):
            return False, None
        for av in avatars:
            if av["side"] != "other":
                continue
            av_x, av_y, av_w, _ = av["bbox"]
            # Group nickname sits flush next to avatar top edge (x ~ av_right + 10..20, cy ~ av_y + 4..18)
            if av_y - 4 <= cy <= av_y + 20 and av_x + av_w + 2 <= ix <= av_x + av_w + 24 and cx <= av_x + av_w + 240:
                return True, av
        return False, None

    fallback_speaker_names: dict[int, str] = {}
    orphans = []
    for idx, it in enumerate(pane_ocr):
        if idx in used_ocr_ids:
            continue
        is_sn, av = _is_group_speaker_name_line(it)
        if is_sn and av is not None:
            fallback_speaker_names[avatars.index(av)] = str(it.get("text", "")).strip()
            used_ocr_ids.add(idx)
            continue
        orphans.append((idx, it))

    if orphans:
        orphans.sort(key=lambda pair: float(pair[1]["cy"]))
        groups: list[list[dict[str, Any]]] = []
        for _, it in orphans:
            if not groups or float(it["y"]) - (float(groups[-1][-1]["y"]) + float(groups[-1][-1]["height"])) > 22:
                groups.append([it])
            else:
                groups[-1].append(it)
        for grp in groups:
            lines = group_lines_text(grp)
            x1 = min(int(it["x"]) for it in grp)
            y1 = min(int(it["y"]) for it in grp)
            x2 = max(int(it["x"]) + int(it["width"]) for it in grp)
            y2 = max(int(it["y"]) + int(it["height"]) for it in grp)
            ubox = [x1, y1, x2 - x1, y2 - y1]
            hint_side = "self" if (ubox[0] + ubox[2] / 2.0) > pane_mid_x + 12 else "other"
            av = pair_avatar(ubox, hint_side)
            if av is None:
                # Group chat left bubbles sit ~30px below avatar top due to speakerName line
                best_av = None
                best_dy = 999
                for cand in avatars:
                    if cand["side"] != hint_side:
                        continue
                    dy = ubox[1] - cand["bbox"][1]
                    if -12 <= dy <= 44 and abs(dy) < best_dy:
                        best_dy = abs(dy)
                        best_av = cand
                av = best_av
            sn = fallback_speaker_names.get(avatars.index(av), "") if av is not None else ""
            msg_base = {
                "kind": "message",
                "sender": av["side"] if av else hint_side,
                "bbox": ubox,
                "avatarBbox": av["bbox"] if av else None,
                "hasSpeakerName": bool(sn),
                "speakerName": sn,
                "detectSource": "ocr_fallback",
            }
            if _is_file_card(lines):
                entries.append({**msg_base, "msgType": "file_card", **_extract_file_fields(lines)})
            else:
                entries.append({**msg_base, "msgType": "text_bubble", "text": " ".join(lines), "rawLines": lines})

    entries.sort(key=lambda e: (e["bbox"][1], e["bbox"][0]))
    reid_stats, entries = cluster_speakers(entries, img_rgb)
    return entries, avatars, reid_stats


def detect_in_chat_mentions(
    entries: list[dict[str, Any]],
    bot_aliases: tuple[str, ...] = ("Jason", "所有人"),
) -> dict[str, Any]:
    alias_lower = tuple(a.lower() for a in bot_aliases if a)
    total_at = 0
    to_me_count = 0
    for e in entries:
        if e.get("kind") != "message" or e.get("msgType") != "text_bubble":
            if e.get("kind") == "message":
                e["mentions"] = []
                e["hasAtMention"] = False
                e["isMentionToMe"] = False
            continue
        text = str(e.get("text", ""))
        tokens = AT_MENTION_RE.findall(text)
        has_at = len(tokens) > 0
        is_to_me = False
        for tok in tokens:
            tl = tok.lower()
            if tl == "所有人" or any(a in tl or tl in a for a in alias_lower):
                is_to_me = True
                break
        e["mentions"] = tokens
        e["hasAtMention"] = has_at
        e["isMentionToMe"] = is_to_me
        if has_at:
            total_at += 1
        if is_to_me:
            to_me_count += 1
    return {
        "totalAtMentions": total_at,
        "mentionToMeCount": to_me_count,
    }


def detect_jump_banner(
    img_rgb: np.ndarray,
    ocr_items: list[dict[str, Any]],
    msg_area: list[int],
) -> dict[str, Any]:
    mx, my, mw, mh = msg_area
    zone = [mx + mw - 150, my + 2, 146, min(76, max(20, mh))]
    hits = ocr_in_box(ocr_items, zone, pad=2)
    for it in hits:
        txt = str(it.get("text", "")).strip()
        if JUMP_BANNER_RE.search(txt):
            return {
                "found": True,
                "bbox": [int(it["x"]), int(it["y"]), int(it["width"]), int(it["height"])],
                "text": txt,
            }
    return {"found": False, "bbox": None, "text": ""}


def parse_single_frame(
    image_path: str,
    win_frame: list[int],
    frame_id: str,
    bot_aliases: tuple[str, ...] = ("Jason", "所有人"),
) -> dict[str, Any]:
    controls, img_rgb = localize_controls_via_rust(image_path, win_frame)
    ocr_items = run_ocr(image_path)
    flush_caches()

    wx, wy, ww, wh = win_frame
    sb = controls["search_box"]["bbox"]
    bs = controls["btn_send"]["bbox"]
    ti_ctrl = controls["text_input"]
    ti_box = list(ti_ctrl["bbox"])
    ti_source = ti_ctrl["boxSource"]

    gray_full = cv2.cvtColor(img_rgb, cv2.COLOR_RGB2GRAY).astype(np.float32)
    sx1 = max(wx + 20, sb[0] + sb[2] + 8)
    sx2 = min(wx + ww - 200, sb[0] + sb[2] + 140)
    col_diff = np.mean(np.abs(np.diff(gray_full[wy + 20 : wy + wh - 20, sx1:sx2], axis=1)), axis=0)
    pane_x1 = int(sx1 + int(np.argmax(col_diff)) + 2) if len(col_diff) > 0 and float(np.max(col_diff)) > 2.0 else max(wx, ti_box[0] - 14)
    if ti_ctrl["aboveThreshold"] and abs(pane_x1 - ti_box[0]) > 40:
        pane_x1 = max(wx, ti_box[0] - 14)
    pane_x2 = wx + ww
    header_y2 = sb[1] + sb[3] + 14

    if not ti_ctrl["aboveThreshold"]:
        derived_y1 = max(header_y2 + 120, bs[1] - 92)
        derived_h = max(48, bs[1] - derived_y1 - 8)
        ti_box = [pane_x1 + 10, derived_y1, pane_x2 - pane_x1 - 22, derived_h]
        ti_source = "derived_from_btn_send_and_splitter"

    chat_header = [pane_x1, wy, pane_x2 - pane_x1, header_y2 - wy]
    chat_message_area = [pane_x1, header_y2, pane_x2 - pane_x1, max(40, ti_box[1] - header_y2 - 6)]

    header_lines = group_lines_text(ocr_in_box(ocr_items, chat_header, pad=4))
    chat_title = " ".join(header_lines).strip()
    writable = any(k in chat_title for k in ("文件传输助手", "文件助手"))

    input_lines = group_lines_text(ocr_in_box(ocr_items, ti_box, pad=2))
    raw_input = " ".join(input_lines).strip()
    if not raw_input:
        input_state, input_draft = "empty", ""
    elif any(k in raw_input for k in PLACEHOLDER_CUES):
        input_state, input_draft = "placeholder", ""
    else:
        input_state, input_draft = "filled", raw_input

    sx, sy, sw, sh = bs
    s_crop = img_rgb[max(0, sy) : sy + sh, max(0, sx) : sx + sw]
    s_hsv = cv2.cvtColor(s_crop, cv2.COLOR_RGB2HSV)
    green_ratio = float(np.mean((s_hsv[..., 0] >= 48) & (s_hsv[..., 0] <= 88) & (s_hsv[..., 1] >= 80)))
    send_state = "enabled" if green_ratio > 0.20 else "disabled"

    entries, avatars, reid_stats = parse_message_stream(img_rgb, ocr_items, chat_message_area)
    mention_summary = detect_in_chat_mentions(entries, bot_aliases=bot_aliases)
    jump_banner = detect_jump_banner(img_rgb, ocr_items, chat_message_area)
    return {
        "frameId": frame_id,
        "imagePath": image_path,
        "chatTitle": chat_title,
        "writable": writable,
        "controls": {
            "search_box": controls["search_box"],
            "btn_close": controls["btn_close"],
            "btn_send": {**controls["btn_send"], "state": send_state, "greenRatio": round(green_ratio, 3)},
            "text_input": {
                "bbox": ti_box,
                "modelTopScore": ti_ctrl["score"],
                "modelAboveThreshold": ti_ctrl["aboveThreshold"],
                "boxSource": ti_source,
                "state": input_state,
                "draft": input_draft,
            },
        },
        "derivedRegions": {"chat_header": chat_header, "chat_message_area": chat_message_area},
        "avatarCount": len(avatars),
        "reidStats": reid_stats,
        "jumpBanner": jump_banner,
        "mentionSummary": mention_summary,
        "messageCount": sum(1 for e in entries if e["kind"] == "message"),
        "pairedMessageCount": sum(1 for e in entries if e["kind"] == "message" and e.get("avatarBbox")),
        "entries": entries,
    }


def _dedup_key(e: dict[str, Any]) -> tuple[str, ...]:
    if e["kind"] == "timestamp":
        return ("ts", e["text"])
    content = e.get("filename") or e.get("text") or ""
    norm = re.sub(r"\s+", "", content)
    return ("msg", e["sender"], e["msgType"], norm[:40])


def batch_extract_chat_frames(frame_specs: list[tuple[str, str]], win_frame: list[int]) -> dict[str, Any]:
    parsed_frames = [parse_single_frame(path, win_frame, fid) for fid, path in frame_specs]
    merged: list[dict[str, Any]] = []
    seen: set[tuple[str, ...]] = set()
    for pf in parsed_frames:
        for e in pf["entries"]:
            k = _dedup_key(e)
            if k not in seen:
                seen.add(k)
                merged.append({**e, "firstSeenFrame": pf["frameId"]})
    return {
        "frameCount": len(parsed_frames),
        "writable": all(pf["writable"] for pf in parsed_frames),
        "uniqueTimelineCount": len(merged),
        "uniqueMessageCount": sum(1 for e in merged if e["kind"] == "message"),
        "frames": parsed_frames,
        "mergedTimeline": merged,
    }


def render_pairing_viz(parsed: dict[str, Any], out_path: Path, blur_bubble_text: bool = False) -> None:
    img = cv2.imread(parsed["imagePath"])
    H, W = img.shape[:2]

    def blur_rect(x1: int, y1: int, x2: int, y2: int, ksize: tuple[int, int], sigma: float) -> None:
        rx1, ry1 = max(0, int(x1)), max(0, int(y1))
        rx2, ry2 = min(W, int(x2)), min(H, int(y2))
        if rx2 - rx1 >= 2 and ry2 - ry1 >= 2:
            img[ry1:ry2, rx1:rx2] = cv2.GaussianBlur(img[ry1:ry2, rx1:rx2], ksize, sigma)

    # Always blur non-target session list rows for privacy
    blur_rect(260, 128 if blur_bubble_text else 205, 496, 675, (51, 51), 20)
    if blur_bubble_text:
        hx, hy, hw, hh = parsed["derivedRegions"]["chat_header"]
        blur_rect(hx + 6, hy + 8, hx + 260, hy + hh - 8, (35, 35), 14)
        _, my, _, _ = parsed["derivedRegions"]["chat_message_area"]
        for e in parsed["entries"]:
            if e["kind"] == "message":
                bx, by, bw, bh = e["bbox"]
                blur_rect(bx - 2, by - 2, bx + bw + 4, by + bh + 2, (29, 29), 12)
                if e.get("sender") == "other":
                    # Also blur the 38px gray speakerName strip directly above left bubbles
                    blur_rect(bx - 16, max(my, by - 38), bx + max(bw, 190), by + 4, (29, 29), 12)

    def draw(box: list[int], color: tuple[int, int, int], label: str, thick: int = 2) -> None:
        x, y, w, h = box
        cv2.rectangle(img, (x, y), (x + w, y + h), color, thick)
        if label:
            ty = max(14, y - 4)
            (tw, th), _ = cv2.getTextSize(label, cv2.FONT_HERSHEY_SIMPLEX, 0.42, 1)
            cv2.rectangle(img, (x, ty - th - 3), (x + tw + 5, ty + 2), color, -1)
            cv2.putText(img, label, (x + 2, ty - 1), cv2.FONT_HERSHEY_SIMPLEX, 0.42, (255, 255, 255), 1, cv2.LINE_AA)

    c = parsed["controls"]
    dr = parsed["derivedRegions"]
    draw(dr["chat_header"], (180, 90, 20), f"chat_header (writable={str(parsed['writable']).lower()})")
    draw(c["search_box"]["bbox"], (220, 120, 0), f"search_box ({c['search_box']['score']:.2f})")
    draw(c["btn_close"]["bbox"], (0, 0, 210), "close")
    draw(c["text_input"]["bbox"], (200, 80, 0), f"text_input [{c['text_input']['state']}] ({c['text_input']['boxSource']})")
    sc = (0, 160, 0) if c["btn_send"]["state"] == "enabled" else (110, 110, 110)
    draw(c["btn_send"]["bbox"], sc, f"send [{c['btn_send']['state']}]")

    palette = {"self": (0, 150, 0), "other": (200, 90, 20)}
    for e in parsed["entries"]:
        if e["kind"] == "timestamp":
            draw(e["bbox"], (130, 80, 170), "ts", 1)
            continue
        col = palette.get(e["sender"], (100, 100, 100))
        sid = e.get("speakerId", e["sender"])
        draw(e["bbox"], col, f"{sid} {e['msgType']}")
        if e.get("avatarBbox"):
            ax, ay, aw, ah = e["avatarBbox"]
            bx, by, bw, bh = e["bbox"]
            draw(e["avatarBbox"], col, "", 2)
            p1 = (ax, ay + ah // 2) if e["sender"] == "self" else (ax + aw, ay + ah // 2)
            p2 = (bx + bw, by + min(bh // 2, 18)) if e["sender"] == "self" else (bx, by + min(bh // 2, 18))
            cv2.line(img, p1, p2, col, 2, cv2.LINE_AA)

    cv2.imwrite(str(out_path), img)


def anonymise_batch_result(batch: dict[str, Any]) -> dict[str, Any]:
    """Strip all private chat titles, nicknames, and message text for non-文件助手 read-only chat."""
    def clean_entry(e: dict[str, Any]) -> dict[str, Any]:
        if e["kind"] == "timestamp":
            return {"kind": "timestamp", "bbox": e["bbox"], "hasText": True}
        return {
            "kind": "message",
            "sender": e["sender"],
            "speakerId": e.get("speakerId"),
            "speakerMatchCosine": e.get("speakerMatchCosine"),
            "msgType": e["msgType"],
            "bbox": e["bbox"],
            "avatarBbox": e.get("avatarBbox"),
            "paired": bool(e.get("avatarBbox")),
            "hasSpeakerName": e.get("hasSpeakerName", False),
            "hasAtMention": e.get("hasAtMention", False),
            "isMentionToMe": e.get("isMentionToMe", False),
            "textLen": len(e.get("text", "")),
            "detectSource": e.get("detectSource"),
        }

    return {
        "frameCount": batch["frameCount"],
        "writable": batch["writable"],
        "uniqueTimelineCount": batch["uniqueTimelineCount"],
        "uniqueMessageCount": batch["uniqueMessageCount"],
        "frames": [
            {
                "frameId": pf["frameId"],
                "writable": pf["writable"],
                "avatarCount": pf["avatarCount"],
                "messageCount": pf["messageCount"],
                "pairedMessageCount": pf["pairedMessageCount"],
                "jumpBannerFound": bool(pf.get("jumpBanner", {}).get("found", False)),
                "mentionSummary": pf.get("mentionSummary", {"totalAtMentions": 0, "mentionToMeCount": 0}),
                "reidStats": pf["reidStats"],
                "entries": [clean_entry(e) for e in pf["entries"]],
            }
            for pf in batch["frames"]
        ],
    }


def main() -> int:
    win_frame = [200, 80, 880, 640]

    # 1. Batch scroll extraction on 文件助手 (real multi-message frames)
    helper_specs = [
        ("wechat_multi_msg_scroll_up", str(FDIR / "wechat_multi_msg_scroll_up.png")),
        ("wechat_multi_msg_01", str(FDIR / "wechat_multi_msg_01.png")),
        ("wechat_multi_msg_scroll_down", str(FDIR / "wechat_multi_msg_scroll_down.png")),
    ]
    helper_batch = batch_extract_chat_frames(helper_specs, win_frame)
    # Keep only anonymised/test-probe metadata (mask any pre-existing personal URLs/emails in 文件助手!)
    for pf in helper_batch["frames"]:
        for e in pf["entries"]:
            txt = e.get("text", "")
            if txt and ("@" in txt or "http" in txt):
                e["text"] = "[redacted_personal_item]"
                e["rawLines"] = ["[redacted_personal_item]"]
    for e in helper_batch["mergedTimeline"]:
        txt = e.get("text", "")
        if txt and ("@" in txt or "http" in txt):
            e["text"] = "[redacted_personal_item]"
            e["rawLines"] = ["[redacted_personal_item]"]
    OUT_BATCH_JSON.write_text(json.dumps(helper_batch, ensure_ascii=False, indent=2), encoding="utf-8")
    render_pairing_viz(helper_batch["frames"][1], OUT_BATCH_VIZ, blur_bubble_text=False)
    print("=== FILE HELPER BATCH ===")
    print("writable:", helper_batch["writable"], "uniqueMessages:", helper_batch["uniqueMessageCount"],
          "paired_in_main:", f"{helper_batch['frames'][1]['pairedMessageCount']}/{helper_batch['frames'][1]['messageCount']}")
    print("reidStats:", json.dumps(helper_batch["frames"][1]["reidStats"], ensure_ascii=False))
    print("timeline:", [(e["kind"], e.get("speakerId"), e.get("msgType"), e.get("text", e.get("filename", ""))) for e in helper_batch["mergedTimeline"]])

    # 2. Read-only multi-speaker chat verification (strictly anonymised JSON & blurred preview!)
    group_specs = [
        ("wechat_group_ro_02", str(FDIR / "wechat_group_ro_02.png")),
        ("wechat_group_ro_01", str(FDIR / "wechat_group_ro_01.png")),
    ]
    group_batch = batch_extract_chat_frames(group_specs, win_frame)
    anon_group = anonymise_batch_result(group_batch)
    OUT_GROUP_JSON.write_text(json.dumps(anon_group, ensure_ascii=False, indent=2), encoding="utf-8")
    render_pairing_viz(group_batch["frames"][1], OUT_GROUP_VIZ, blur_bubble_text=True)
    print("\n=== READ-ONLY 2-SPEAKER CHAT (ANONYMISED) ===")
    print("writable:", anon_group["writable"], "frames:", anon_group["frameCount"])
    for pf in anon_group["frames"]:
        print(f"  {pf['frameId']}: avatars={pf['avatarCount']} msgs={pf['messageCount']} paired={pf['pairedMessageCount']} reid={pf['reidStats']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
