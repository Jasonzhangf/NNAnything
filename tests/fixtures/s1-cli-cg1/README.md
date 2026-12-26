# S1 C-G1 schema parameter-role fixtures (CG1-DATA)

Read-only tool family fixtures for the `C-G1` schema parameter-role mapping prototype.
Contract: `docs/implementation/cli.md` §2 slice C4; `docs/objectives/cli.md` items 17, 28, 41.
This directory holds only `--help` text and JSON Schema descriptions. No fitting, training, weights, thresholds, gold labels or adoption state live here.

## Partitions (family-grouped, no family crosses partitions)

| partition | family | parameter style |
| --- | --- | --- |
| train | walkscan | `--flag <TYPE>` with camelCase JSON Schema properties |
| train | nameharp | bare positional arguments plus `--flag VALUE` options, snake_case JSON Schema properties |
| dev | indexpeek | camelCase flags and camelCase JSON Schema properties |
| verification | probelex | `--flag=<VALUE>` equals-joined snake_case options; never present in train/dev |

Every family fixture carries at least one ambiguous field (multi-role description leads to `DEFER`) and one over-privileged field (write/delete/network parameter leads to zero-execution masking).
