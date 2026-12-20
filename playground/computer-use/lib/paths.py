#!/usr/bin/env python3
"""Single path owner for playground/computer-use scripts.

All script paths resolve relative to the repository root by default, with
environment overrides for external/relocated data directories:
  - NN_CU_SAMPLES_ROOT
  - NN_CU_WEIGHTS_ROOT
  - NN_CU_RESULTS_ROOT
  - NN_INFER_BIN
  - NN_CU_HOST_IP
  - TERMINAL_MAC_HOME
  - TERMINAL_MAC_BIN
"""

from __future__ import annotations

import os
import shutil
import sys
from pathlib import Path

LIB_DIR: Path = Path(__file__).resolve().parent
CU_ROOT: Path = LIB_DIR.parent
REPO_ROOT: Path = CU_ROOT.parent.parent

TABLES_DIR: Path = CU_ROOT / "tables"
MANIFESTS_DIR: Path = CU_ROOT / "manifests"

SAMPLES_ROOT: Path = Path(
    os.environ.get("NN_CU_SAMPLES_ROOT", str(REPO_ROOT / "training" / "samples" / "computer-use"))
).resolve()
WEIGHTS_ROOT: Path = Path(
    os.environ.get("NN_CU_WEIGHTS_ROOT", str(REPO_ROOT / "training" / "weights" / "computer-use"))
).resolve()
RESULTS_ROOT: Path = Path(
    os.environ.get("NN_CU_RESULTS_ROOT", str(REPO_ROOT / "training" / "results" / "computer-use"))
).resolve()

NN_INFER_BIN: Path = Path(
    os.environ.get("NN_INFER_BIN", str(REPO_ROOT / "dist" / "bin" / "nn-infer"))
).resolve()

CACHES_DIR: Path = SAMPLES_ROOT / "caches"
OCR_BIN: Path = CACHES_DIR / "ocr_frame"
OCR_CACHE_PATH: Path = CACHES_DIR / "ocr_cache.json"
VIT_CACHE_PATH: Path = CACHES_DIR / "vit_cache.json"

DEFAULT_HOST_IP: str = os.environ.get("NN_CU_HOST_IP", "192.168.64.1")
TERMINAL_MAC_HOME: str = os.environ.get("TERMINAL_MAC_HOME", "/Volumes/extension/terminal-mac")
TERMINAL_MAC_BIN: str = os.environ.get(
    "TERMINAL_MAC_BIN",
    shutil.which("terminal-mac") or str(Path.home() / ".local" / "bin" / "terminal-mac"),
)

# Standard dataset subdirectories under SAMPLES_ROOT
TRACK1_DATASET_DIR: Path = SAMPLES_ROOT / "raw" / "track1_base_and_wechat"
TRACK1_FRAMES_DIR: Path = TRACK1_DATASET_DIR / "frames"
TRACK1_UNSEEN_DIR: Path = SAMPLES_ROOT / "raw" / "track1_unseen_native"
TRACK1_HOST_EVAL_DIR: Path = SAMPLES_ROOT / "raw" / "track1_host_apps_eval" / "host_apps_eval"
TRACK1_HOST_V3_EXTRA_DIR: Path = SAMPLES_ROOT / "raw" / "track1_host_apps_eval" / "host_apps_v3_extra"
TRACK2_HIER_EXTRA_ROOT: Path = SAMPLES_ROOT / "raw" / "track2_hier_extra"
TRACK3_LAYOUT_FRAMES_DIR: Path = SAMPLES_ROOT / "raw" / "track3_layout_frames"
TRACK4_ITEM2_FRAMES_DIR: Path = SAMPLES_ROOT / "raw" / "track4_item2_frames"
HIER_CROPS_DIR: Path = SAMPLES_ROOT / "crops" / "hierarchical_v1_v5"
ITEM2_CROPS_DIR: Path = SAMPLES_ROOT / "crops" / "item2_widgets_states"


def resolve_repo_path(rel_or_abs: str | Path) -> Path:
    """Resolve a path relative to REPO_ROOT, honoring relocated computer-use roots."""
    p = Path(rel_or_abs)
    if p.is_absolute():
        return p
    norm = rel_or_abs.as_posix() if isinstance(rel_or_abs, Path) else str(rel_or_abs).replace("\\", "/")
    prefixes = (
        ("training/samples/computer-use/", SAMPLES_ROOT),
        ("training/weights/computer-use/", WEIGHTS_ROOT),
        ("training/results/computer-use/", RESULTS_ROOT),
    )
    for pref, root in prefixes:
        if norm.startswith(pref):
            return (root / norm[len(pref):]).resolve()
    return (REPO_ROOT / p).resolve()


def resolve_weight(rel: str | Path) -> Path:
    """Resolve a model/PCA/threshold path relative to WEIGHTS_ROOT if not absolute."""
    p = Path(rel)
    return p if p.is_absolute() else (WEIGHTS_ROOT / p).resolve()


def resolve_sample(rel: str | Path) -> Path:
    """Resolve a sample/frame/cache path relative to SAMPLES_ROOT if not absolute."""
    p = Path(rel)
    return p if p.is_absolute() else (SAMPLES_ROOT / p).resolve()


def resolve_table(rel: str | Path) -> Path:
    """Resolve a declarative JSON table relative to TABLES_DIR if not absolute."""
    p = Path(rel)
    return p if p.is_absolute() else (TABLES_DIR / p).resolve()


def resolve_result(rel: str | Path) -> Path:
    """Resolve a report/visualization path relative to RESULTS_ROOT if not absolute."""
    p = Path(rel)
    return p if p.is_absolute() else (RESULTS_ROOT / p).resolve()


def ensure_sys_path() -> None:
    """Ensure playground/computer-use/lib and training track dirs are importable."""
    ordered = [
        LIB_DIR,
        CU_ROOT / "training" / "track1_flat",
        CU_ROOT / "training" / "track2_hierarchical",
        CU_ROOT / "training" / "track3_layout",
        CU_ROOT / "training" / "track4_item2_widgets_states",
    ]
    for d in reversed(ordered):
        ds = str(d)
        if ds not in sys.path:
            sys.path.insert(0, ds)
