import { mkdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

export function databasePath(explicit) {
  const path = resolve(explicit ?? process.env.NN_CODE_DB_PATH
    ?? join(process.env.NN_CODE_HOME ?? join(process.env.NN_CODE_USER_HOME ?? homedir(), ".nn-node"), "nn_code_state.sqlite3"));
  // Resolve existing symlinks, including parent aliases before the first creation.
  function canonical(value) {
    try { return realpathSync(value); }
    catch (error) {
      if (error.code !== "ENOENT") throw error;
      return join(canonical(dirname(value)), basename(value));
    }
  }
  return canonical(path);
}

// One row is the last atomically published version for a workspace identity.
// @table:objects object=RepositoryIndex module=repository-table
export const STORAGE = Object.freeze([
  { object: "RepositoryIndex", idField: "workspace", authorityStore: "repository_index_snapshots", owner: "publishSnapshot", stateful: "true" },
  { object: "RepositoryRequest", idField: "run_id", authorityStore: "repository_index_requests", owner: "recordRequest", stateful: "false" },
]);

function connect(path) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path, { timeout: 15000 });
  try {
    // Only journal initialization is retried. Publication is never replayed.
    const deadline = performance.now() + 1500;
    db.exec("PRAGMA busy_timeout=50");
    for (;;) {
      try {
        if (db.prepare("PRAGMA journal_mode").get().journal_mode === "wal") break;
        const mode = db.prepare("PRAGMA journal_mode=WAL").get().journal_mode;
        if (mode !== "wal") throw new Error("SQLite journal mode did not become WAL: " + mode);
        break;
      } catch (error) {
        // SQLite's low byte is the primary result, including BUSY_RECOVERY (261).
        if ((error.errcode & 0xff) !== 5 || performance.now() >= deadline) throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
      }
    }
    db.exec("PRAGMA busy_timeout=15000");
    db.exec(`CREATE TABLE IF NOT EXISTS repository_index_snapshots (
      workspace TEXT PRIMARY KEY, repo TEXT NOT NULL, version INTEGER NOT NULL,
      published_at TEXT NOT NULL, snapshot_json TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS repository_index_requests (
      run_id TEXT PRIMARY KEY, timestamp_ms INTEGER NOT NULL,
      request_json TEXT NOT NULL, response_json TEXT NOT NULL
    );`);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function loadSnapshot(path, workspace) {
  const db = connect(path);
  try {
    const row = db.prepare("SELECT snapshot_json FROM repository_index_snapshots WHERE workspace = ?").get(workspace);
    if (!row) return null;
    const snapshot = JSON.parse(row.snapshot_json);
    if (snapshot.schema !== 1) throw new Error("Unsupported repository-table snapshot version");
    return snapshot;
  } finally {
    db.close();
  }
}

export function publishSnapshot(path, workspace, repo, snapshot) {
  const db = connect(path);
  try {
    const result = db.prepare(`INSERT INTO repository_index_snapshots
      SELECT ?, ?, ?, ?, ? WHERE ? = 1 OR EXISTS (
        SELECT 1 FROM repository_index_snapshots WHERE workspace = ? AND version = ?)
      ON CONFLICT(workspace) DO UPDATE SET repo=excluded.repo, version=excluded.version,
      published_at=excluded.published_at, snapshot_json=excluded.snapshot_json
      WHERE repository_index_snapshots.version = excluded.version - 1`)
      .run(workspace, repo, snapshot.version, snapshot.builtAt, JSON.stringify(snapshot),
        snapshot.version, workspace, snapshot.version - 1);
    if (result.changes !== 1) throw new Error("Repository index publication baseline is stale or missing");
  } finally {
    db.close();
  }
}

export function recordRequest(path, request, response) {
  const db = connect(path);
  try {
    db.prepare("INSERT INTO repository_index_requests VALUES (?, ?, ?, ?)")
      .run(request.runId, request.timestampMs, JSON.stringify(request), JSON.stringify(response));
  } finally {
    db.close();
  }
}
