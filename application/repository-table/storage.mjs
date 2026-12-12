import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

export function databasePath(explicit) {
  return resolve(explicit ?? process.env.NN_CODE_DB_PATH
    ?? join(process.env.NN_CODE_HOME ?? join(process.env.NN_CODE_USER_HOME ?? homedir(), ".nn-node"), "nn_code_state.sqlite3"));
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
    db.exec("PRAGMA busy_timeout=15000");
    if (db.prepare("PRAGMA journal_mode").get().journal_mode !== "wal") db.exec("PRAGMA journal_mode=WAL");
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
    db.prepare(`INSERT INTO repository_index_snapshots VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(workspace) DO UPDATE SET repo=excluded.repo, version=excluded.version,
      published_at=excluded.published_at, snapshot_json=excluded.snapshot_json`)
      .run(workspace, repo, snapshot.version, snapshot.builtAt, JSON.stringify(snapshot));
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
