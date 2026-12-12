import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test from "node:test";
import { loadSnapshot, publishSnapshot } from "../application/repository-table/storage.mjs";

const exec = promisify(execFile);
const bin = fileURLToPath(new URL("../dist/bin/nn-code", import.meta.url));

async function fixture(t) {
  const root = await mkdtemp("/tmp/nn-writer-");
  const repo = join(root, "repo");
  await mkdir(repo);
  await exec("git", ["init", "-q", repo]);
  await writeFile(join(repo, "value.ts"), "export const original = 1;\n");
  const db = join(root, "state.sqlite3");
  const clients = [];
  function client(home = join(root, "run"), store = db, path = repo) {
    const run = async (op, ...args) => {
      const result = await exec(bin, ["table", "index", op, "--repo", path, "--db-path", store, ...args], {
        timeout: 25000, env: { ...process.env, NN_CODE_NO_AUTO_DAEMON: "1", NN_CODE_HOME: root, NN_CODE_TABLE_HOME: home },
      }).catch(error => { if (typeof error.code !== "number") throw error; return error; });
      return { exit: result.code ?? 0, body: JSON.parse(result.stdout), stderr: result.stderr };
    };
    clients.push(run);
    return run;
  }
  t.after(async () => {
    for (const run of clients) {
      const stopped = await run("stop");
      assert.equal(stopped.exit, 0, JSON.stringify(stopped));
    }
    await rm(root, { recursive: true, force: true });
  });
  return { root, repo, db, client };
}

async function ready(run, after = 0) {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const value = await run("status");
    assert.equal(value.exit, 0, JSON.stringify(value));
    assert.notEqual(value.body.status, "failed", JSON.stringify(value));
    if (value.body.status === "ready" && value.body.version > after) return value.body;
    await delay(80);
  }
  assert.fail("index did not publish the expected version");
}

test("one database workspace has one writer across runtime homes and database aliases", { timeout: 60000 }, async t => {
  const { root, repo, db, client } = await fixture(t);
  const first = client();
  assert.equal((await first("build")).exit, 0);
  const initial = await ready(first);
  const alias = join(root, "alias.sqlite3");
  await symlink(db, alias);
  const second = client(join(root, "other-run"), alias);
  const attempted = await second("build");
  assert.equal(attempted.exit, 4, "a second runtime home must not acquire publication ownership");
  assert.match(attempted.body.message, /writer.*active/i);
  await writeFile(join(repo, "value.ts"), "export const updated = 2;\n");
  const updated = await ready(first, initial.version);
  const query = await first("query", "--version", String(updated.version));
  assert.equal(query.exit, 0);
  assert.equal(loadSnapshot(db, initial.workspace).version, updated.version);
  assert.deepEqual((await first("query", "--version", String(updated.version))).body.rows, query.body.rows);
  assert.equal((await first("stop")).exit, 0);
  assert.equal((await second("build")).exit, 0, "stopping the owner must release the database workspace lock");
  assert.equal((await ready(second)).version, updated.version);
});

test("cross-database build and stop are rejected before target API receipts or effects", { timeout: 40000 }, async t => {
  const { root, db, client } = await fixture(t);
  const first = client();
  assert.equal((await first("build")).exit, 0);
  const initial = await ready(first);
  const other = client(join(root, "run"), join(root, "other.sqlite3"));
  const sql = new DatabaseSync(db);
  try {
    for (const op of ["build", "stop"]) {
      const before = sql.prepare("SELECT count(*) AS n FROM repository_index_requests").get().n;
      const rejected = await other(op);
      assert.equal(rejected.exit, 4);
      assert.equal(sql.prepare("SELECT count(*) AS n FROM repository_index_requests").get().n, before,
        "wrong database request must not write a receipt in the target database");
      assert.equal(rejected.body.code, "TABLE_DATABASE_MISMATCH");
      const status = await first("status");
      assert.equal(status.exit, 0);
      assert.equal(status.body.version, initial.version);
    }
  } finally { sql.close(); }
});

test("publication rejects reused or skipped baselines and preserves committed content", async t => {
  const { db } = await fixture(t);
  const snapshot = version => ({ schema: 1, version, builtAt: new Date().toISOString(), content: version });
  publishSnapshot(db, "workspace", "repo", snapshot(1));
  assert.throws(() => publishSnapshot(db, "workspace", "repo", { ...snapshot(1), content: "overwrite" }), /baseline/i);
  assert.throws(() => publishSnapshot(db, "workspace", "repo", snapshot(3)), /baseline/i);
  publishSnapshot(db, "workspace", "repo", snapshot(2));
  assert.throws(() => publishSnapshot(db, "workspace", "repo", snapshot(1)), /baseline/i);
  assert.equal(loadSnapshot(db, "workspace").content, 2);
});

test("fresh shared databases support concurrent worktree startup repeatedly", { timeout: 120000 }, async t => {
  for (let round = 0; round < 4; round += 1) {
    await t.test(`fresh database ${round + 1}`, async t => {
      const { root, repo, client } = await fixture(t);
      const otherRepo = join(root, "other-repo");
      await exec("git", ["-C", repo, "add", "."]);
      await exec("git", ["-C", repo, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "fixture"]);
      await exec("git", ["-C", repo, "worktree", "add", "-qb", "other", otherRepo]);
      const first = client();
      const second = client(join(root, "run"), undefined, otherRepo);
      const results = await Promise.all([first("build"), second("build")]);
      for (const result of results) {
        assert.equal(result.exit, 0, JSON.stringify(result));
        assert.equal(result.body.logError, undefined);
        assert.equal(result.body.apiLogError, undefined);
      }
      const [a, b] = await Promise.all([ready(first), ready(second)]);
      assert.notEqual(a.workspace, b.workspace);
    });
  }
});
