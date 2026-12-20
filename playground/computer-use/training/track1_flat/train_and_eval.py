#!/usr/bin/env python3
"""Two-stage pure-GUI 64-dim [64, 64] ReLU -> 1 trainer & Rust nn-infer evaluator."""

from __future__ import annotations

import json
import struct
import subprocess
from pathlib import Path
from typing import Any

import numpy as np

import sys
_CU_LIB = str(Path(__file__).resolve().parents[1] / "common")
if _CU_LIB not in sys.path:
    sys.path.insert(0, _CU_LIB)
import paths
paths.ensure_sys_path()

from gui_pipeline import (
    CLASSES,
    encode_64d,
    fit_pca_20d,
    flush_caches,
    get_vit_embedding,
    matches_gt,
    project_pca,
    propose_candidates,
)

MANIFEST_PATH = paths.TRACK1_DATASET_DIR / "manifest.json"
NN_INFER_BIN = str(paths.NN_INFER_BIN)
STAGE1_BIN = paths.resolve_weight("track1_flat/mac-base-stage1.nnbin")
STAGE2_BIN = paths.resolve_weight("track1_flat/mac-base-stage2-wechat.nnbin")
REPORT_PATH = paths.resolve_result("track1_flat/mac-base-training-report.json")

NNBIN_MAGIC = b"NNBIN001"
INPUT_DIM = 64
HIDDEN_DIM = 64
OUTPUT_DIM = 1


def init_params(seed: int = 42) -> dict[str, np.ndarray]:
    rng = np.random.default_rng(seed)
    return {
        "W1": rng.normal(0.0, np.sqrt(2.0 / INPUT_DIM), size=(HIDDEN_DIM, INPUT_DIM)),
        "b1": np.zeros(HIDDEN_DIM, dtype=np.float64),
        "W2": rng.normal(0.0, np.sqrt(2.0 / HIDDEN_DIM), size=(HIDDEN_DIM, HIDDEN_DIM)),
        "b2": np.zeros(HIDDEN_DIM, dtype=np.float64),
        "W3": rng.normal(0.0, np.sqrt(1.0 / HIDDEN_DIM), size=(HIDDEN_DIM,)),
        "b3": np.zeros(1, dtype=np.float64),
    }


def clone_params(p: dict[str, np.ndarray]) -> dict[str, np.ndarray]:
    return {k: v.copy() for k, v in p.items()}


def forward_batch(X: np.ndarray, p: dict[str, np.ndarray]) -> tuple[np.ndarray, dict[str, np.ndarray]]:
    z1 = X @ p["W1"].T + p["b1"]
    h1 = np.maximum(0.0, z1)
    z2 = h1 @ p["W2"].T + p["b2"]
    h2 = np.maximum(0.0, z2)
    scores = h2 @ p["W3"] + p["b3"][0]
    return scores, {"X": X, "z1": z1, "h1": h1, "z2": z2, "h2": h2}


def serialize_nnbin(p: dict[str, np.ndarray], path: Path, model_id: str, version: str) -> None:
    meta = {
        "modelId": model_id,
        "version": version,
        "route": "computer-use-base-elements",
        "encoderVersion": "gui-64d-v1-sqvit20",
        "calibrated": False,
        "candidateAdoption": "not_applied",
    }
    meta_bytes = json.dumps(meta, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    header = NNBIN_MAGIC + struct.pack("<IIIII", 1, INPUT_DIM, HIDDEN_DIM, OUTPUT_DIM, len(meta_bytes))
    chunks = [
        p["W1"].reshape(-1).astype("<f8").tobytes(),
        p["b1"].reshape(-1).astype("<f8").tobytes(),
        p["W2"].reshape(-1).astype("<f8").tobytes(),
        p["b2"].reshape(-1).astype("<f8").tobytes(),
        p["W3"].reshape(-1).astype("<f8").tobytes(),
        p["b3"].reshape(-1).astype("<f8").tobytes(),
    ]
    path.write_bytes(header + meta_bytes + b"".join(chunks))


def rust_info(model_path: Path) -> dict[str, Any]:
    out = subprocess.check_output([NN_INFER_BIN, "--info", str(model_path)], text=True)
    return json.loads(out.strip())


def rust_score_batch(model_path: Path, X: np.ndarray) -> np.ndarray:
    if len(X) == 0:
        return np.zeros(0, dtype=np.float64)
    # Chunk safely so stdin JSON stays compact
    all_scores: list[float] = []
    chunk = 1024
    for start in range(0, len(X), chunk):
        sub = X[start : start + chunk]
        payload = json.dumps({"inputs": sub.tolist()}, separators=(",", ":")) + "\n"
        res = subprocess.run(
            [NN_INFER_BIN, "--model", str(model_path)],
            input=payload,
            capture_output=True,
            text=True,
            check=True,
        )
        obj = json.loads(res.stdout.strip())
        all_scores.extend(float(v) for v in obj["scores"])
    return np.asarray(all_scores, dtype=np.float64)


def prepare_frames(manifest: dict[str, Any]) -> list[dict[str, Any]]:
    prepared: list[dict[str, Any]] = []
    s1_train_embs: list[np.ndarray] = []

    print("Extracting pure-GUI candidates & cached square-padded DINOv2 embeddings...")
    for fr in manifest["frames"]:
        cands, img_rgb = propose_candidates(fr["path"], fr["winFrame"])
        embs = []
        for c in cands:
            e = get_vit_embedding(img_rgb, c["bbox"])
            embs.append(e)
            if fr["split"] == "stage1_train":
                s1_train_embs.append(e)
        prepared.append({
            **fr,
            "cands": cands,
            "img_rgb": img_rgb,
            "embs": embs,
        })
    flush_caches()
    print(f"ViT extracted for {sum(len(f['cands']) for f in prepared)} candidates ({len(s1_train_embs)} in stage1_train).")

    pca_model = fit_pca_20d(np.stack(s1_train_embs, axis=0), out_dim=20)
    for pf in prepared:
        feats_by_role: dict[int, np.ndarray] = {}
        projs = [project_pca(e, pca_model) for e in pf["embs"]]
        for r_idx in range(len(CLASSES)):
            rows = [
                encode_64d(c, pf["cands"], pf["img_rgb"], pf["winFrame"], r_idx, projs[i])
                for i, c in enumerate(pf["cands"])
            ]
            feats_by_role[r_idx] = np.stack(rows, axis=0) if rows else np.zeros((0, 64), dtype=np.float64)
        pf["feats_by_role"] = feats_by_role
        # Precompute GT matching matrix per candidate
        cand_roles: list[set[int]] = [set() for _ in pf["cands"]]
        for t in pf["targets"]:
            r_idx = CLASSES.index(t["cls"])
            for ci, c in enumerate(pf["cands"]):
                if matches_gt(c["bbox"], t["bbox"]):
                    cand_roles[ci].add(r_idx)
        pf["cand_roles"] = cand_roles
    return prepared


def build_training_arrays(
    frames: list[dict[str, Any]],
    pos_weight_cap: float = 12.0,
    boost_split: str | None = None,
    boost_factor: float = 1.0,
) -> tuple[np.ndarray, np.ndarray, np.ndarray, list[tuple[np.ndarray, np.ndarray]]]:
    """Return (X, y, sample_weights, rank_pairs) where each rank pair is (x_pos, x_neg).

    Applies domain state-invariance augmentation to positive `text_input` rows:
    a text input remains a `text_input` whether empty, placeholder, or filled.
    """
    Xs: list[np.ndarray] = []
    ys: list[float] = []
    row_boost: list[float] = []
    pair_list: list[tuple[np.ndarray, np.ndarray]] = []
    ti_idx = CLASSES.index("text_input")

    def augment_text_input(vec: np.ndarray, rng_aug: np.random.Generator) -> list[np.ndarray]:
        out = [vec]
        # Domain invariant: a `text_input` remains a `text_input` regardless of text occupancy
        # or inner-text ViT appearance drift (blank vs placeholder vs typed text).
        for char_len in (0.35, 0.75):
            v = vec.copy()
            v[36] = 0.0
            v[37] = char_len
            v[44:64] = np.clip(v[44:64] + rng_aug.normal(0.0, 0.45, size=20), -1.0, 1.0)
            out.append(v)
        # Pure structure copy (zeroed ViT) to guarantee content-agnostic fallback
        v_zero = vec.copy()
        v_zero[36] = 0.0
        v_zero[37] = 0.5
        v_zero[44:64] = 0.0
        out.append(v_zero)
        return out

    rng_aug = np.random.default_rng(777)

    for pf in frames:
        n_c = len(pf["cands"])
        present_roles = {CLASSES.index(t["cls"]) for t in pf["targets"]}
        bf = boost_factor if (boost_split is not None and pf["split"] == boost_split) else 1.0
        for r_idx in range(len(CLASSES)):
            F = pf["feats_by_role"][r_idx]
            pos_idxs = [ci for ci in range(n_c) if r_idx in pf["cand_roles"][ci]]
            neg_idxs = [ci for ci in range(n_c) if r_idx not in pf["cand_roles"][ci]]
            for ci in pos_idxs:
                pos_vecs = augment_text_input(F[ci], rng_aug) if r_idx == ti_idx else [F[ci]]
                for pv in pos_vecs:
                    Xs.append(pv)
                    ys.append(1.0)
                    row_boost.append(bf)
            # Hard negatives: all wrong-role candidates + distractors
            for ci in neg_idxs:
                Xs.append(F[ci])
                ys.append(0.0)
                row_boost.append(bf)
            # Pairwise ranking pairs strictly for present roles
            if r_idx in present_roles and pos_idxs and neg_idxs:
                for pi in pos_idxs:
                    pos_vecs = augment_text_input(F[pi], rng_aug) if r_idx == ti_idx else [F[pi]]
                    for pv in pos_vecs:
                        for ni in neg_idxs:
                            pair_list.append((pv, F[ni]))
    X = np.stack(Xs, axis=0)
    y = np.asarray(ys, dtype=np.float64)
    rb = np.asarray(row_boost, dtype=np.float64)
    n_pos = max(1.0, float(np.sum(y > 0.5)))
    n_neg = max(1.0, float(np.sum(y <= 0.5)))
    pw = min(pos_weight_cap, n_neg / n_pos)
    w = np.where(y > 0.5, pw, 1.0) * rb
    w = w / np.mean(w)
    return X, y, w, pair_list


def train_mlp(
    X: np.ndarray,
    y: np.ndarray,
    sw: np.ndarray,
    pairs: list[tuple[np.ndarray, np.ndarray]],
    init_p: dict[str, np.ndarray],
    epochs: int = 320,
    lr: float = 0.012,
    l2: float = 1e-4,
    anchor_p: dict[str, np.ndarray] | None = None,
    anchor_lambda: float = 0.0,
    rank_weight: float = 0.35,
    seed: int = 123,
) -> tuple[dict[str, np.ndarray], list[float]]:
    rng = np.random.default_rng(seed)
    p = clone_params(init_p)
    m = {k: np.zeros_like(v) for k, v in p.items()}
    v = {k: np.zeros_like(v) for k, v in p.items()}
    b1, b2, eps = 0.9, 0.999, 1e-8

    XP = np.stack([a for a, _ in pairs], axis=0) if pairs else np.zeros((0, 64))
    XN = np.stack([b for _, b in pairs], axis=0) if pairs else np.zeros((0, 64))
    losses: list[float] = []

    def backprop(Xc: np.ndarray, dlogits: np.ndarray, cache: dict[str, np.ndarray]) -> dict[str, np.ndarray]:
        gW3 = dlogits @ cache["h2"]
        gb3 = np.array([np.sum(dlogits)], dtype=np.float64)
        dh2 = np.outer(dlogits, p["W3"])
        dz2 = dh2 * (cache["z2"] > 0.0)
        gW2 = dz2.T @ cache["h1"]
        gb2 = np.sum(dz2, axis=0)
        dh1 = dz2 @ p["W2"]
        dz1 = dh1 * (cache["z1"] > 0.0)
        gW1 = dz1.T @ Xc
        gb1 = np.sum(dz1, axis=0)
        return {"W1": gW1, "b1": gb1, "W2": gW2, "b2": gb2, "W3": gW3, "b3": gb3}

    n = len(X)
    for ep in range(1, epochs + 1):
        # Full-batch weighted BCE
        logits, cache = forward_batch(X, p)
        logits_c = np.clip(logits, -30.0, 30.0)
        probs = 1.0 / (1.0 + np.exp(-logits_c))
        bce = -np.mean(sw * (y * np.log(np.clip(probs, 1e-12, 1.0)) + (1.0 - y) * np.log(np.clip(1.0 - probs, 1e-12, 1.0))))
        dlogits = sw * (probs - y) / n
        grads = backprop(X, dlogits, cache)

        # Pairwise ranking hinge loss on subsampled batch of hard pairs
        rank_loss = 0.0
        if len(XP) > 0 and rank_weight > 0.0:
            bs = min(len(XP), 512)
            idx = rng.choice(len(XP), size=bs, replace=False)
            sp, cp = forward_batch(XP[idx], p)
            sn, cn = forward_batch(XN[idx], p)
            margin = 1.2 - (sp - sn)
            active = margin > 0.0
            if np.any(active):
                rank_loss = float(np.mean(np.maximum(0.0, margin)))
                scale = rank_weight / bs
                gp = backprop(XP[idx], np.where(active, -scale, 0.0), cp)
                gn = backprop(XN[idx], np.where(active, scale, 0.0), cn)
                for k in grads:
                    grads[k] = grads[k] + gp[k] + gn[k]

        reg_loss = 0.0
        for k in ("W1", "W2", "W3"):
            reg_loss += 0.5 * l2 * float(np.sum(p[k] * p[k]))
            grads[k] = grads[k] + l2 * p[k]

        anc_loss = 0.0
        if anchor_p is not None and anchor_lambda > 0.0:
            for k in grads:
                diff = p[k] - anchor_p[k]
                anc_loss += 0.5 * anchor_lambda * float(np.sum(diff * diff))
                grads[k] = grads[k] + anchor_lambda * diff

        # Adam update
        for k in p:
            m[k] = b1 * m[k] + (1.0 - b1) * grads[k]
            v[k] = b2 * v[k] + (1.0 - b2) * (grads[k] * grads[k])
            mh = m[k] / (1.0 - b1 ** ep)
            vh = v[k] / (1.0 - b2 ** ep)
            p[k] = p[k] - lr * mh / (np.sqrt(vh) + eps)

        total_loss = float(bce + rank_weight * rank_loss + reg_loss + anc_loss)
        if ep in (1, 80, 160, 240, epochs):
            losses.append(total_loss)
    return p, losses


def evaluate_split(
    model_path: Path,
    py_params: dict[str, np.ndarray],
    frames: list[dict[str, Any]],
) -> dict[str, Any]:
    # Concatenate all vectors for ONE parity-checked Rust nn-infer pass
    all_X: list[np.ndarray] = []
    slices: list[tuple[int, int, int, int]] = []  # (frame_idx, role_idx, start, end)
    offset = 0
    for fi, pf in enumerate(frames):
        for r_idx in range(len(CLASSES)):
            F = pf["feats_by_role"][r_idx]
            if len(F) > 0:
                all_X.append(F)
                slices.append((fi, r_idx, offset, offset + len(F)))
                offset += len(F)
    big_X = np.concatenate(all_X, axis=0) if all_X else np.zeros((0, 64))
    py_scores, _ = forward_batch(big_X, py_params)
    rust_scores = rust_score_batch(model_path, big_X)
    max_diff = float(np.max(np.abs(py_scores - rust_scores))) if len(big_X) > 0 else 0.0
    assert max_diff < 1e-10, f"Python/Rust parity mismatch: {max_diff}"

    score_map: dict[tuple[int, int], np.ndarray] = {}
    for fi, r_idx, st, ed in slices:
        score_map[(fi, r_idx)] = rust_scores[st:ed]

    per_class: dict[str, dict[str, int]] = {
        c: {"total_gt": 0, "recalled_gt": 0, "top1_hit": 0} for c in CLASSES
    }
    neg_total = 0
    neg_rejected = 0
    failures: list[dict[str, Any]] = []

    for fi, pf in enumerate(frames):
        present_roles = {CLASSES.index(t["cls"]) for t in pf["targets"]}
        for r_idx, cls in enumerate(CLASSES):
            scores = score_map.get((fi, r_idx), np.zeros(0))
            if r_idx in present_roles:
                gt_boxes = [t["bbox"] for t in pf["targets"] if t["cls"] == cls]
                per_class[cls]["total_gt"] += 1
                recalled = any(any(matches_gt(c["bbox"], gb) for gb in gt_boxes) for c in pf["cands"])
                if recalled:
                    per_class[cls]["recalled_gt"] += 1
                if len(scores) > 0:
                    top_ci = int(np.argmax(scores))
                    top_box = pf["cands"][top_ci]["bbox"]
                    hit = any(matches_gt(top_box, gb) for gb in gt_boxes)
                    if hit:
                        per_class[cls]["top1_hit"] += 1
                    else:
                        failures.append({
                            "frame": pf["id"],
                            "cls": cls,
                            "recalled": recalled,
                            "predBox": top_box,
                            "predSrc": pf["cands"][top_ci]["src"],
                            "predScore": round(float(scores[top_ci]), 4),
                            "gtBoxes": gt_boxes,
                        })
            else:
                # Negative role rejection: all distractors in this frame for absent role should score < 0.0
                for s in scores:
                    neg_total += 1
                    if s < 0.0:
                        neg_rejected += 1

    e2e_hit = sum(v["top1_hit"] for v in per_class.values())
    e2e_tot = sum(v["total_gt"] for v in per_class.values())
    rec_tot = sum(v["recalled_gt"] for v in per_class.values())
    weakest = min(
        ((cls, v["top1_hit"] / v["total_gt"]) for cls, v in per_class.items() if v["total_gt"] > 0),
        key=lambda x: x[1],
        default=("none", 0.0),
    )

    return {
        "frames": len(frames),
        "rustParityMaxAbsDiff": max_diff,
        "endToEndTop1": f"{e2e_hit}/{e2e_tot}",
        "endToEndTop1Rate": round(e2e_hit / max(1, e2e_tot), 4),
        "proposerRecall": f"{rec_tot}/{e2e_tot}",
        "top1GivenRecalled": f"{e2e_hit}/{rec_tot}",
        "top1GivenRecalledRate": round(e2e_hit / max(1, rec_tot), 4),
        "negReject": f"{neg_rejected}/{neg_total}",
        "negRejectRate": round(neg_rejected / max(1, neg_total), 4),
        "weakestClass": {"cls": weakest[0], "rate": round(weakest[1], 4)},
        "perClass": per_class,
        "failures": failures,
    }


def main() -> int:
    manifest = json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))
    prepared = prepare_frames(manifest)

    s1_train = [f for f in prepared if f["split"] == "stage1_train"]
    s1_hold = [f for f in prepared if f["split"] == "stage1_holdout"]
    s2_w_train = [f for f in prepared if f["split"] == "stage2_wechat_train"]
    s2_w_hold = [f for f in prepared if f["split"] == "stage2_wechat_holdout"]
    s2_w_all = s2_w_train + s2_w_hold

    # --- Stage 1 Training (Native Mac Apps + Native Dialogs, ZERO WeChat) ---
    X1, y1, w1, pairs1 = build_training_arrays(s1_train)
    print(f"Stage 1 train matrix: X={X1.shape}, pos={int(y1.sum())}, neg={int((1-y1).sum())}, pairs={len(pairs1)}")
    p_s1, loss_s1 = train_mlp(X1, y1, w1, pairs1, init_params(42), epochs=360, lr=0.012, l2=1e-4, rank_weight=0.35, seed=101)
    serialize_nnbin(p_s1, STAGE1_BIN, "mac-base-elements-stage1", "0.1.0-stage1-native")
    info_s1 = rust_info(STAGE1_BIN)
    print("Stage 1 Rust --info:", json.dumps(info_s1, ensure_ascii=False))

    eval_s1_train = evaluate_split(STAGE1_BIN, p_s1, s1_train)
    eval_s1_hold = evaluate_split(STAGE1_BIN, p_s1, s1_hold)
    eval_s1_wechat_all = evaluate_split(STAGE1_BIN, p_s1, s2_w_all)
    eval_s1_wechat_hold = evaluate_split(STAGE1_BIN, p_s1, s2_w_hold)

    # --- Stage 2 Incremental WeChat Specialization (MAP-anchored warm start + Stage 1 replay) ---
    X2, y2, w2, pairs2 = build_training_arrays(
        s2_w_train + s1_train,
        boost_split="stage2_wechat_train",
        boost_factor=3.0,
    )
    # Upweight WeChat samples gently inside replay without drowning Stage 1 anchor
    p_s2, loss_s2 = train_mlp(
        X2,
        y2,
        w2,
        pairs2,
        init_p=p_s1,
        epochs=180,
        lr=0.004,
        l2=1e-4,
        anchor_p=p_s1,
        anchor_lambda=0.008,
        rank_weight=0.35,
        seed=202,
    )
    serialize_nnbin(p_s2, STAGE2_BIN, "mac-base-elements-stage2-wechat", "0.2.0-stage2-wechat")
    info_s2 = rust_info(STAGE2_BIN)
    print("Stage 2 Rust --info:", json.dumps(info_s2, ensure_ascii=False))

    eval_s2_hold_reg = evaluate_split(STAGE2_BIN, p_s2, s1_hold)
    eval_s2_wechat_train = evaluate_split(STAGE2_BIN, p_s2, s2_w_train)
    eval_s2_wechat_hold = evaluate_split(STAGE2_BIN, p_s2, s2_w_hold)

    report = {
        "modelShape": {"input": 64, "hidden": [64, 64], "output": 1, "params": 8385, "format": "NNBIN001"},
        "stage1": {
            "artifact": str(STAGE1_BIN),
            "rustInfo": info_s1,
            "losses": [round(x, 5) for x in loss_s1],
            "train": eval_s1_train,
            "nativeHoldout": eval_s1_hold,
            "wechatZeroShotAll5": eval_s1_wechat_all,
            "wechatZeroShotHoldout3": eval_s1_wechat_hold,
        },
        "stage2Wechat": {
            "artifact": str(STAGE2_BIN),
            "rustInfo": info_s2,
            "losses": [round(x, 5) for x in loss_s2],
            "nativeHoldoutRegression": eval_s2_hold_reg,
            "wechatTrain2": eval_s2_wechat_train,
            "wechatHoldout3": eval_s2_wechat_hold,
        },
    }
    REPORT_PATH.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")

    print("\n=== SUMMARY (SCORED BY RUST dist/bin/nn-infer) ===")
    for label, ev in [
        ("S1 native train (15)", eval_s1_train),
        ("S1 native holdout (7)", eval_s1_hold),
        ("S1 WeChat 0-shot all (5)", eval_s1_wechat_all),
        ("S1 WeChat 0-shot holdout (3)", eval_s1_wechat_hold),
        ("S2 native holdout regression (7)", eval_s2_hold_reg),
        ("S2 WeChat train (2)", eval_s2_wechat_train),
        ("S2 WeChat holdout (3)", eval_s2_wechat_hold),
    ]:
        print(
            f"{label:34s} | e2e={ev['endToEndTop1']} ({ev['endToEndTop1Rate']:.2%}) "
            f"| rec={ev['proposerRecall']} | negRej={ev['negRejectRate']:.2%} "
            f"| weak={ev['weakestClass']['cls']}({ev['weakestClass']['rate']:.2%}) "
            f"| diff={ev['rustParityMaxAbsDiff']:.2e}"
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
