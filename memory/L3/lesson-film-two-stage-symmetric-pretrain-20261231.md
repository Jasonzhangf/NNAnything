# Two-Stage Symmetric Multi-Positive Pretraining & Modular Zero-Forgetting Law (2026-12-31)

- **Category**: `lesson`
- **Tags**: `benchmark`, `calibration`, `continual-learning`, `film`, `lesson`, `nn-code`, `nnbin-v2`
- **Evidence**: `docs/implementation/nncode-modular-foundry-and-dual-promotion.md` §4 & `/Volumes/Intel/nn-code-foundry/experiments/comparative_benchmark_20261231/COMPARISON_REPORT.md`

## Verified Findings

1. **Symmetric Stage-1 Pretraining Requirement under Strong MAP Anchoring**: Under `s1-train-entry-v1` (`anchor_lambda = 1.0`, `lr = 0.001`, `epochs = 200`), cold-starting directly from random weights or an asymmetrically biased v1 trunk leaves post-anchor margins too narrow or one-sided (`ECE > 0.15`, rejected by Gate 4). Stage-1 Goal-agnostic trunk pretraining must optimize a uniform multi-positive target across valid competing declarations with antithetic hidden initialization—rejecting decoys and `slice_unobserved` traps while keeping neutral prior across Goal-dependent pairs—so Stage-2 FiLM breaks symmetry cleanly in both Goal directions.
2. **Monolithic Sequential Interference vs. Modular Isolation**: Across 144 unseen cross-repo holdout groups (48 Goal-flip pairs), sequential accumulation (`Op1 -> Op6`) on a single shared `NNBIN v2` model caused 45 cross-operator regressions (`111/144` = 77.1%), whereas modular per-operator FiLM cartridges achieved `144/144` (100.0%), `48/48` Goal-flips, `0` cross-operator regressions, and bitwise SHA-256 invariance on untouched chips during `op-cg1-schema` `encoder.v2` slot refinement.
