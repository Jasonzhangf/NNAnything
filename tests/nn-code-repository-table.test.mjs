import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, rename, rm, stat, unlink, utimes, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

const exec = promisify(execFile);
const bin = process.env.NN_CODE_TABLE_TEST_BIN ?? fileURLToPath(new URL("../dist/bin/nn-code", import.meta.url));
const extractor = process.env.NN_CODE_TABLE_EXTRACTOR
  ?? join(process.env.HOME, ".agents/skills/table-driven-architecture/scripts/table_tool.py");

async function condition(check, description, timeout = 15000) {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    last = await check();
    if (last) return last;
    await setTimeout(80);
  }
  assert.fail(description + ": " + JSON.stringify(last));
}

function api(socketPath, path) {
  return new Promise((resolve, reject) => {
    request({ socketPath, path, agent: false }, response => {
      let body = "";
      response.setEncoding("utf8").on("data", chunk => { body += chunk; });
      response.on("error", reject);
      response.on("end", () => resolve({ status: response.statusCode, body: JSON.parse(body) }));
    }).on("error", reject).end();
  });
}

async function fixture(t, options = {}) {
  const temp = await mkdtemp("/tmp/nn-table-");
  const repo = join(temp, "code");
  const db = join(temp, "state.sqlite3");
  await mkdir(repo);
  await exec("git", ["init", "-q", repo]);
  const env = { ...process.env, NN_CODE_NO_AUTO_DAEMON: "1", NN_CODE_TABLE_HOME: join(temp, "data"),
    NN_CODE_HOME: temp, NN_CODE_DB_PATH: db, ...options };
  const workspaces = new Set([repo]);
  async function table(path, op, ...args) {
    workspaces.add(path);
    try {
      const { stdout } = await exec(bin, ["table", "index", op, "--repo", path, ...args], { env, timeout: 20000 });
      return JSON.parse(stdout);
    } catch (error) {
      error.message += "\n" + error.stdout;
      throw error;
    }
  }
  t.after(async () => {
    for (const path of workspaces) await table(path, "stop").catch(() => {});
    await rm(temp, { recursive: true, force: true });
  });
  const ready = (path = repo, version = 0, state = "ready") => condition(async () => {
    const result = await table(path, "status");
    if (state === "ready") assert.notEqual(result.status, "failed", JSON.stringify(result));
    return result.status === state && (state !== "ready" || result.version > version) && result;
  }, "expected repository state " + state);
  return { temp, repo, db, env, table, ready };
}

test("native table index watches saved sources and rebuilds only affected relations", { timeout: 60000 }, async t => {
  const { repo, db, table, ready } = await fixture(t);
  await writeFile(join(repo, "package.json"), '{"type":"module"}\n');
  await writeFile(join(repo, ".gitignore"), "ignored.ts\n");
  await writeFile(join(repo, "ignored.ts"), "export const ignored = 1;\n");
  await writeFile(join(repo, "main.ts"), 'import { item } from "./target.js";\nexport const result = item;\n');
  await writeFile(join(repo, "target.ts"), "export const item = 1;\n");
  await writeFile(join(repo, "unrelated.mjs"), "export const untouched = 1;\n");
  await writeFile(join(repo, "traced.ts"), "// @table:events object=Fixture module=fixture\nconst rules = [{ event: 'saved', producer: 'editor', consumer: 'index', targetOp: 'refresh', mode: 'sync' }];\n");
  await writeFile(join(repo, "dynamic.mjs"), "export const load = name => import(name);\n");
  await mkdir(join(repo, ".tables/modules"), { recursive: true });
  await writeFile(join(repo, ".tables/modules/fixture.md"), [
    "---", "module: fixture", "mode: manual", "source_paths: [target.ts]", "---", "## Relations", "",
    "| From | Relation | To | Cardinality | Direction | Cascade |", "| --- | --- | --- | --- | --- | --- |",
    "| Fixture | owns | Target | 1 | outgoing | none |", "",
  ].join("\n"));
  const [a, b] = await Promise.all([table(repo, "build"), table(repo, "build")]);
  assert.equal(a.workspace, b.workspace);
  assert.equal(a.socket, b.socket);
  assert.equal((await stat(a.socket)).mode & 0o077, 0);
  const first = await ready();
  const query = (...args) => table(repo, "query", ...args);
  const initial = await query("--file", "main.ts", "--kind", "imports");
  assert.deepEqual(initial.rows.map(row => row.to), ["target.ts"]);
  assert.equal(initial.rows[0].evidence, "compiler");
  assert.ok(initial.rows[0].sourceVersion);
  assert.equal((await api(a.socket, "/v1/query?file=main.ts&kind=imports")).body.version, initial.version);
  const steady = await table(repo, "status");
  for (let i = 0; i < 4; i += 1) assert.equal((await query("--file", "main.ts")).version, initial.version);
  assert.equal((await table(repo, "status")).version, steady.version);
  assert.equal((await query("--file", "ignored.ts")).rows.length, 0);
  assert.ok((await query("--file", "dynamic.mjs")).gaps.some(gap => gap.code === "DYNAMIC_MODULE_TARGET"));
  assert.ok((await query("--file", "traced.ts", "--kind", "events")).rows.some(row => row.evidence === "source_table"));
  const map = await query("--evidence", "project_map", "--kind", "relations");
  assert.deepEqual(map.rows.map(row => [row.from, row.to, row.freshness]), [["Fixture", "Target", "unknown"]]);

  const target = join(repo, "target.ts");
  const before = await stat(target);
  await writeFile(target, "export const next = 2;\n");
  await utimes(target, before.atime, before.mtime);
  const edited = await ready(repo, first.version);
  assert.deepEqual(edited.changes.extracted, ["target.ts"]);
  assert.deepEqual(edited.changes.revalidated, ["main.ts", "target.ts"]);
  assert.equal((await query("--file", "target.ts", "--kind", "declares")).rows[0].to, "next");
  assert.equal((await query("--file", "unrelated.mjs", "--kind", "declares")).rows[0].to, "untouched");

  await rename(target, join(repo, "moved.ts"));
  const moved = await ready(repo, edited.version);
  assert.deepEqual(moved.changes.removed, ["target.ts"]);
  const missing = await query("--file", "main.ts", "--kind", "imports");
  assert.deepEqual(missing.rows, []);
  assert.ok(missing.gaps.some(gap => gap.code === "MODULE_TARGET_UNRESOLVED"));
  await unlink(join(repo, "moved.ts"));
  const deleted = await ready(repo, moved.version);
  assert.deepEqual(deleted.changes.removed, ["moved.ts"]);
  await table(repo, "stop");
  const offline = await query("--file", "unrelated.mjs", "--kind", "declares");
  assert.equal(offline.status, "offline");
  assert.equal(offline.version, deleted.version);
  assert.equal(offline.rows[0].to, "untouched");
  await writeFile(target, "export const restored = 3;\n");
  await table(repo, "build");
  const restarted = await ready(repo, deleted.version);
  assert.equal((await query("--from", "main.ts", "--to", "target.ts", "--depth", "1")).rows[0].to, "target.ts");
  const sql = new DatabaseSync(db);
  try {
    assert.equal(sql.prepare("SELECT version FROM repository_index_snapshots WHERE workspace=?").get(a.workspace).version, restarted.version);
  } finally { sql.close(); }
});

test("Git worktrees and branches stay isolated and a failed SQLite publication preserves the previous version", { timeout: 60000 }, async t => {
  const { temp, repo, db, table, ready } = await fixture(t);
  const linked = join(temp, "linked");
  await writeFile(join(repo, "value.ts"), "export const mainValue = 1;\n");
  await exec("git", ["-C", repo, "add", "."]);
  await exec("git", ["-C", repo, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "fixture"]);
  await exec("git", ["-C", repo, "worktree", "add", "-qb", "linked", linked]);
  await writeFile(join(linked, "value.ts"), "export const linkedValue = 2;\n");
  const [a, b] = await Promise.all([table(repo, "build"), table(linked, "build")]);
  assert.notEqual(a.workspace, b.workspace);
  await ready(linked);
  const first = await ready();
  const value = path => table(path, "query", "--file", "value.ts", "--kind", "declares");
  assert.equal((await value(repo)).rows[0].to, "mainValue");
  assert.equal((await value(linked)).rows[0].to, "linkedValue");
  const sql = new DatabaseSync(db);
  try {
    sql.exec(`CREATE TRIGGER publication_fixture BEFORE UPDATE ON repository_index_snapshots
      BEGIN SELECT RAISE(ABORT, 'publication fixture'); END;`);
    await writeFile(join(repo, "value.ts"), "export const latestValue = 3;\n");
    const failure = await ready(repo, first.version, "failed");
    assert.equal(failure.error.code, "INDEX_PUBLISH_FAILED");
    assert.match(failure.error.message, /publication fixture/);
    const old = await value(repo);
    assert.equal(old.version, first.version);
    assert.equal(old.rows[0].to, "mainValue");
    sql.exec("DROP TRIGGER publication_fixture");
    await table(repo, "build");
    const recovered = await ready(repo, first.version);
    assert.equal((await value(repo)).rows[0].to, "latestValue");
    await exec("git", ["-C", repo, "switch", "-qc", "other"]);
    await writeFile(join(repo, "value.ts"), "export const branchValue = 4;\n");
    await exec("git", ["-C", repo, "add", "."]);
    await exec("git", ["-C", repo, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "branch"]);
    const branch = await ready(repo, recovered.version);
    assert.ok(branch.changes.reasons.includes("GIT_CONTEXT_CHANGED"));
    assert.equal((await value(repo)).rows[0].to, "branchValue");
    assert.equal((await value(linked)).rows[0].to, "linkedValue");
  } finally { sql.close(); }
});

test("edits after capture stay pending until the next stable batch and cold queries do not invent empty results", { timeout: 45000 }, async t => {
  const { temp, repo, table, ready, env } = await fixture(t);
  const injected = join(temp, "extractor.py");
  env.NN_CODE_TABLE_EXTRACTOR = injected;
  await writeFile(injected, [
    "import time", "from pathlib import Path",
    `original = Path(${JSON.stringify(extractor)})`,
    "exec(compile(original.read_text(), str(original), 'exec'))",
    "extract = extract_from_file_detailed",
    `fixture = Path(${JSON.stringify(temp)})`,
    "def extract_from_file_detailed(root, file):",
    "    if file.name == 'target.ts' and (fixture / 'arm').exists():",
    "        (fixture / 'arm').unlink()",
    "        (fixture / 'captured').write_text('')",
    "        for _ in range(1000):",
    "            if (fixture / 'release').exists(): break",
    "            time.sleep(0.01)",
    "    return extract(root, file)", "",
  ].join("\n"));
  await writeFile(join(repo, "target.ts"), "export const firstValue = 1;\n");
  await writeFile(join(temp, "arm"), "");
  const started = await table(repo, "build");
  await condition(() => access(join(temp, "captured")).then(() => true, () => false), "capture did not start");
  const pending = await api(started.socket, "/v1/query?file=target.ts");
  assert.equal(pending.status, 409);
  assert.equal(pending.body.status, "building");
  assert.equal(Object.hasOwn(pending.body, "rows"), false);
  await writeFile(join(repo, "target.ts"), "export const finalValue = 2;\n");
  await writeFile(join(temp, "release"), "");
  await ready();
  const query = await table(repo, "query", "--file", "target.ts", "--kind", "declares");
  assert.equal(query.rows[0].to, "finalValue");
  assert.equal(query.version, 1);
});

test("a local Node ESM target resolves outside a TS-only compiler project", async t => {
  const { repo, table, ready } = await fixture(t);
  await writeFile(join(repo, "package.json"), '{"type":"module"}\n');
  await writeFile(join(repo, "tsconfig.json"), '{"compilerOptions":{"module":"NodeNext","moduleResolution":"NodeNext"},"include":["*.ts"]}\n');
  await writeFile(join(repo, "in.ts"), "export const member = 1;\n");
  await writeFile(join(repo, "entry.mjs"), 'export { value } from "./value.mjs";\n');
  await writeFile(join(repo, "value.mjs"), "export const value = 1;\n");
  await table(repo, "build");
  await ready();
  const query = await table(repo, "query", "--file", "entry.mjs", "--kind", "reexports");
  assert.deepEqual(query.rows.map(row => [row.to, row.resolution]), [["value.mjs", "node_esm_exact"]]);
});
