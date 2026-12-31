# NN-Code External Operator Foundry Path Contract (`/Volumes/Intel/nn-code-foundry`)

- **Category**: `path`
- **Tags**: `cli`, `foundry`, `governance`, `nn-code`, `path`
- **Canonical Spec**: `docs/implementation/nncode-modular-foundry-and-dual-promotion.md`

## Path Boundaries

- `/Volumes/Intel/nn-code-foundry/blobs/<sha40>`: Content-addressed immutable Git SHA-1 source snapshots.
- `/Volumes/Intel/nn-code-foundry/operators/<op_id>/`: Self-contained operator workshop (`manifest.json`, `01_seed_pairs/`, `02_daily_shards/`, `03_dev_calib/`, `04_verify_holdout/`, `releases/<op_id>.blessed.nnbin`).
- Never commit foundry `blobs/`, JSONL training shards, or `.nnbin` binaries into `/Volumes/extension/code/NNAnything`.
