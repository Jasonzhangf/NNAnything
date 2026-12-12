import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const BIN = process.env.NN_CODE_TEST_BIN ?? join(ROOT, "dist/bin/nn-code");

function run(args, env) {
  const result = spawnSync(BIN, args, {
    cwd: ROOT, encoding: "utf8", timeout: 30_000,
    env: { ...process.env, NN_CODE_NO_AUTO_DAEMON: "1", ...env },
  });
  assert.ifError(result.error);
  return { status: result.status, stdout: result.stdout.trim(), json: result.stdout.trim() ? JSON.parse(result.stdout) : null };
}

test("repository table index builds and queries a worktree through the native CLI", async t => {
  const root = mkdtempSync("/tmp/nn-index-");
  const repo = join(root, "repo");
  const home = join(root, "table-home");
  const db = join(root, "state.sqlite3");
  mkdirSync(join(repo, "src"), { recursive: true });
  writeFileSync(join(repo, "package.json"), '{"type":"module"}\n');
  writeFileSync(join(repo, "src", "entry.ts"), 'import { value } from "./value.js";\nexport const entry = value;\n');
  writeFileSync(join(repo, "src", "value.ts"), "export const value = 7;\n");
  const git = spawnSync("git", ["init", "-q", repo], { encoding: "utf8" });
  assert.equal(git.status, 0, git.stderr);
  let workspace;
  try {
    const built = run(["table", "index", "build", "--repo", repo, "--db-path", db], { NN_CODE_TABLE_HOME: home });
    assert.equal(built.status, 0, built.stdout);
    assert.match(built.json.status, /building|updating|ready/);
    workspace = built.json.workspace;
    assert.ok(workspace);
    const ready = await waitFor(() => run(["table", "index", "status", "--repo", repo, "--db-path", db], { NN_CODE_TABLE_HOME: home }), x => x.json?.status === "ready", 20_000);
    assert.equal(ready.status, 0, ready.stdout);
    const query = run(["table", "index", "query", "--repo", repo, "--db-path", db, "--kind", "imports"], { NN_CODE_TABLE_HOME: home });
    assert.equal(query.status, 0, query.stdout);
    assert.ok(query.json.rows.some(row => row.from === "src/entry.ts" && row.to === "src/value.ts"));
    assert.ok(query.json.version);
  } finally {
    if (workspace) run(["table", "index", "stop", "--repo", repo, "--db-path", db], { NN_CODE_TABLE_HOME: home });
    rmSync(root, { recursive: true, force: true });
  }
});

function waitFor(read, predicate, timeoutMs) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const poll = () => {
      const value = read();
      if (predicate(value)) return resolve(value);
      if (Date.now() - start >= timeoutMs) return reject(new Error("repository table build did not become ready: " + value.stdout));
      setTimeout(poll, 50);
    };
    poll();
  });
}
