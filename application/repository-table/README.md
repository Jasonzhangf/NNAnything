# Repository table operators

The native `nn-code` entry forwards only `table index` and `table audit` here. The original native `table query` continues to project query site facts.

`service.mjs` owns one workspace writer and uses the existing pure table engine. `build-worker.mjs` observes the workspace, extracts changed sources, rebinds dependents and returns a complete candidate. `storage.mjs` atomically replaces the workspace's published snapshot in the same SQLite database used by the native CLI. CLI and API request receipts also use this database. Socket/lock/startup diagnostics live under the private repository index directory; they contain no second published fact store.

The extraction, TS/JS module resolution and six language declared-call audit operators were reviewed against `759c26f^` and reused individually. They do not depend on LayerFS or the retired request-log binary.
