#!/usr/bin/env python3
"""Modular Single-Head Partial Updater for NNAnything Computer Use 64-dim NNBIN001 heads.

Updates ONLY ONE head at a time while leaving all other .nnbin heads, frozen PCA,
and cached historical DINOv2 embeddings 100% untouched.

Supports two update modes:
  - `full_head`: fast single-head retrain from scratch (~1-3s CPU on that head's samples only)
  - `warm_anchor`: loads previous .nnbin weights and minimizes BCE + anchor_lambda * ||W - W_prev||^2
                   (MAP parameter anchor preventing catastrophic forgetting)

CLI usage:
  python3 playground/computer-use/training/update_head.py --head ext_widgets --mode warm_anchor
  python3 playground/computer-use/training/update_head.py --head widget_state --mode full_head
"""

from __future__ import annotations

import argparse
import json
import struct
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

import numpy as np

CU_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(CU_ROOT / "training" / "common"))

import paths

paths.ensure_sys_path()
from train_and_eval import HIDDEN_DIM, INPUT_DIM, NNBIN_MAGIC, OUTPUT_DIM, forward_batch, init_params

HEAD_REGISTRY: dict[str, dict[str, str]] = {
    "coarse": {
        "currentWeight": "track2_hierarchical/v4/mac-coarse-v4.nnbin",
        "retrainScript": "training/track2_hierarchical/train_hierarchical_v4.py",
        "scope": "Head 1: input_field / button / list_item",
    },
    "fine_input": {
        "currentWeight": "track2_hierarchical/v4/mac-fine-input-v4.nnbin",
        "retrainScript": "training/track2_hierarchical/train_hierarchical_v4.py",
        "scope": "Head 2a: search_box / text_input",
    },
    "fine_button": {
        "currentWeight": "track2_hierarchical/v4/mac-fine-button-v4.nnbin",
        "retrainScript": "training/track2_hierarchical/train_hierarchical_v4.py",
        "scope": "Head 2b: button subtypes + slots 5..7 relational margin",
    },
    "ext_widgets": {
        "currentWeight": "track4_item2/mac-ext-widgets-v2.nnbin",
        "retrainScript": "training/track4_item2_widgets_states/train_item2_v2.py",
        "scope": "Head 3: dropdown_select / toggle_checkbox / tab_item / menu_item",
    },
    "widget_state": {
        "currentWeight": "track4_item2/mac-widget-state-v2.nnbin",
        "retrainScript": "training/track4_item2_widgets_states/train_item2_v2.py",
        "scope": "Head 4: focused / disabled(enabled) / selected / checked",
    },
    "slider": {
        "currentWeight": "track6_sliders/mac-slider-v1.nnbin",
        "retrainScript": "training/track6_sliders/train_slider_v1.py",
        "scope": "Head 5 (Track 6): standard OS/form UI slider detector (light/dark, h/v, ticks, dual-thumb, disabled)",
    },
    "copy_icon": {
        "currentWeight": "track7_relay/mac-copy-icon-v1.nnbin",
        "retrainScript": "training/track7_relay/train_copy_icon_v1.py",
        "scope": "Head 6 (Track 7): copy_idle / copy_success icon & pill detector vs sibling hard negatives",
    },
}


def load_nnbin_params(path: Path) -> tuple[dict[str, np.ndarray], dict[str, Any]]:
    """Read exact NNBIN001 binary weights (W1,b1,W2,b2,W3,b3) and metadata JSON."""
    raw = path.read_bytes()
    if raw[:8] != NNBIN_MAGIC:
        raise ValueError(f"invalid NNBIN magic in {path}: {raw[:8]!r}")
    ver, in_dim, hid_dim, out_dim, meta_len = struct.unpack("<IIIII", raw[8:28])
    if (in_dim, hid_dim, out_dim) != (INPUT_DIM, HIDDEN_DIM, OUTPUT_DIM):
        raise ValueError(f"unexpected dims in {path}: {(in_dim, hid_dim, out_dim)}")
    meta_bytes = raw[28 : 28 + meta_len]
    meta = json.loads(meta_bytes.decode("utf-8"))
    offset = 28 + meta_len
    arr = np.frombuffer(raw, dtype="<f8", offset=offset)

    idx = 0
    w1_n = HIDDEN_DIM * INPUT_DIM
    W1 = arr[idx : idx + w1_n].reshape((HIDDEN_DIM, INPUT_DIM)).copy(); idx += w1_n
    b1 = arr[idx : idx + HIDDEN_DIM].copy(); idx += HIDDEN_DIM
    w2_n = HIDDEN_DIM * HIDDEN_DIM
    W2 = arr[idx : idx + w2_n].reshape((HIDDEN_DIM, HIDDEN_DIM)).copy(); idx += w2_n
    b2 = arr[idx : idx + HIDDEN_DIM].copy(); idx += HIDDEN_DIM
    W3 = arr[idx : idx + HIDDEN_DIM].copy(); idx += HIDDEN_DIM
    b3 = arr[idx : idx + 1].copy(); idx += 1
    if idx != len(arr):
        raise ValueError(f"trailing float64 elements in {path}: read={idx} total={len(arr)}")
    return {"W1": W1, "b1": b1, "W2": W2, "b2": b2, "W3": W3, "b3": b3}, meta


def train_head_single(
    X_pos: np.ndarray,
    X_neg: np.ndarray,
    mode: str = "full_head",
    init_from: Path | None = None,
    anchor_lambda: float = 0.05,
    seed: int = 42,
    epochs: int = 180,
    lr: float = 0.012,
    wd: float = 2e-3,
    pos_weight: float = 1.5,
) -> tuple[dict[str, np.ndarray], dict[str, Any]]:
    """Train ONE 64->64->64->1 head in `full_head` or `warm_anchor` (MAP) mode."""
    t0 = time.perf_counter()
    X = np.vstack([X_pos, X_neg]).astype(np.float64)
    y = np.concatenate([np.ones(len(X_pos)), np.zeros(len(X_neg))]).astype(np.float64)
    sample_w = np.where(y > 0.5, pos_weight, 1.0)
    n = len(X)

    if mode == "warm_anchor":
        if init_from is None or not init_from.exists():
            raise FileNotFoundError(f"warm_anchor requires existing init_from: {init_from}")
        p, prev_meta = load_nnbin_params(init_from)
        p_anchor = {k: v.copy() for k, v in p.items()}
        eff_lr = lr * 0.65
        eff_anchor = float(anchor_lambda)
        init_tag = str(prev_meta.get("modelId", init_from.name))
    elif mode == "full_head":
        p = init_params(seed)
        p_anchor = None
        eff_lr = lr
        eff_anchor = 0.0
        init_tag = "random_he"
    else:
        raise ValueError(f"unknown update mode: {mode}")

    m = {k: np.zeros_like(v) for k, v in p.items()}
    v = {k: np.zeros_like(v) for k, v in p.items()}
    b1, b2, eps = 0.9, 0.999, 1e-8
    rng = np.random.default_rng(seed)

    for ep in range(1, epochs + 1):
        perm = rng.permutation(n)
        Xp, yp, wp = X[perm], y[perm], sample_w[perm]
        scores, cache = forward_batch(Xp, p)
        probs = 1.0 / (1.0 + np.exp(-np.clip(scores, -30.0, 30.0)))
        dloss = ((probs - yp) * wp) / max(1.0, float(np.sum(wp)))

        gW3 = dloss @ cache["h2"]
        gb3 = np.array([float(np.sum(dloss))])
        dh2 = np.outer(dloss, p["W3"]) * (cache["z2"] > 0.0)
        gW2 = dh2.T @ cache["h1"]
        gb2 = np.sum(dh2, axis=0)
        dh1 = (dh2 @ p["W2"]) * (cache["z1"] > 0.0)
        gW1 = dh1.T @ cache["X"]
        gb1 = np.sum(dh1, axis=0)

        grads = {"W1": gW1, "b1": gb1, "W2": gW2, "b2": gb2, "W3": gW3, "b3": gb3}
        cur_lr = eff_lr * (0.25 + 0.75 * 0.5 * (1.0 + np.cos(np.pi * ep / epochs)))
        for k in p:
            g = grads[k]
            if k.startswith("W"):
                g = g + wd * p[k]
            if p_anchor is not None and eff_anchor > 0.0:
                g = g + eff_anchor * (p[k] - p_anchor[k])
            m[k] = b1 * m[k] + (1.0 - b1) * g
            v[k] = b2 * v[k] + (1.0 - b2) * (g * g)
            mhat = m[k] / (1.0 - b1**ep)
            vhat = v[k] / (1.0 - b2**ep)
            p[k] -= cur_lr * mhat / (np.sqrt(vhat) + eps)

    elapsed_ms = round((time.perf_counter() - t0) * 1000.0, 1)
    stats = {
        "mode": mode,
        "initFrom": init_tag,
        "anchorLambda": eff_anchor,
        "posCount": int(len(X_pos)),
        "negCount": int(len(X_neg)),
        "epochs": int(epochs),
        "elapsedMs": elapsed_ms,
    }
    return p, stats


def main() -> int:
    parser = argparse.ArgumentParser(description="Modular single-head partial updater")
    parser.add_argument("--list", action="store_true", help="List registered modular heads")
    parser.add_argument("--head", choices=sorted(HEAD_REGISTRY.keys()))
    parser.add_argument("--mode", choices=["full_head", "warm_anchor"], default="warm_anchor")
    args = parser.parse_args()

    if args.list or not args.head:
        print(json.dumps({"heads": HEAD_REGISTRY}, ensure_ascii=False, indent=2))
        return 0

    spec = HEAD_REGISTRY[args.head]
    script_path = CU_ROOT / spec["retrainScript"]
    print(f"[update_head] head={args.head} mode={args.mode} -> {script_path.relative_to(paths.REPO_ROOT)}")
    if args.head in ("ext_widgets", "widget_state"):
        cmd = [sys.executable, str(script_path), "--only-head", args.head, "--mode", args.mode]
    else:
        cmd = [sys.executable, str(script_path)]
    return subprocess.run(cmd, check=False).returncode


if __name__ == "__main__":
    raise SystemExit(main())
