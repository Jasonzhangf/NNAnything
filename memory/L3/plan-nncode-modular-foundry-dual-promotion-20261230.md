# NN-Code Modular Micro-Chip Foundry & Dual Promotion Architecture (2026-12-31)

- **Category**: `plan`
- **Tags**: `architecture`, `cli`, `film`, `flywheel`, `foundry`, `nn-code`, `nnbin-v2`
- **Canonical Spec**: `docs/implementation/nncode-modular-foundry-and-dual-promotion.md`
- **External Foundry Root**: `/Volumes/Intel/nn-code-foundry`

## Summary

1. **Dual-Track CLI Organization**: Unambiguous read-only commands (`files`, `search`, `slice`, `git`, `struct`, `batch`, `trace`) execute deterministically via tables (`flywheel_queued = 0`). Multi-candidate disambiguation, hop cost ranking, stack-trace root-cause ranking, and `L4 C-G1` external CLI schema role binding execute as isolated ~102 KB `NNBIN v2` FiLM micro-chips (`op-route-select`, `op-symbol-disambig`, `op-call-hop-rank`, `op-value-flow`, `op-diagnose-rank`, `op-cg1-schema`) orchestrated by SESE workflow DAGs.
2. **Split `16 + 64` Tensor Contract**: `g[0..15]` FiLM condition vector + `x[0..19]` universal CLI meta-core (including permutation-invariant pool contrast) + `x[20..51]` operator-exclusive representation wires (unused slots hard-zeroed) + `x[52..62]` explicit fail-closed missingness masks (`x[62] = slice_unobserved`) + `x[63] = 1.0` bias.
3. **Three-Disk Isolation**: Code/contracts in `/Volumes/extension/code/NNAnything`, read-only active runtime in `~/.nn-node/`, and raw content-addressed snapshots (`blobs/<sha40>`) + append-only daily shards in `/Volumes/Intel/nn-code-foundry/`.
