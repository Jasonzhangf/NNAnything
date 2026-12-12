import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const BIN = process.env.NN_CODE_TEST_BIN ?? join(ROOT, "dist", "bin", "nn-code");
const MODEL = join(ROOT, "dist", "models", "nn-code-policy.nnbin");

function run(args, db) {
  const result = spawnSync(BIN, [...args, "--db-path", db], {
    cwd: ROOT, encoding: "utf8", timeout: 25_000,
    env: { ...process.env, NN_CODE_NO_AUTO_DAEMON: "1" },
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return JSON.parse(result.stdout);
}

function fixture(action) {
  const dir = mkdtempSync(join(tmpdir(), "nn-current-facts-"));
  try {
    const repo = join(dir, "repo");
    mkdirSync(repo);
    const db = join(dir, "state.sqlite3");
    const source = join(repo, "entry.ts");
    writeFileSync(source, "export function seed() { return 1; }\n");
    const timestamp = new Date("2026-01-01T00:00:00.000Z");
    utimesSync(source, timestamp, timestamp);
    const query = (symbol = "seed") => run(["symbols", "--repo", repo, "--scope", "entry.ts", "--language", "ts", "--symbol", symbol, "--model", MODEL], db);
    const first = query();
    assert.equal(first.verifiedCount, 1);
    const table = (extra = [], symbol = "seed") => run(["table", "query", "--repo", repo, "--symbol", symbol, ...extra], db);
    action({ repo, db, source, first, query, table });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

for (const extra of [[], ["--file", "entry.ts"]]) {
  test(`table query excludes edited receipt versions (${extra.length ? "file" : "repository"} view) and preserves trace`, () => fixture(({ source, first, db, table }) => {
    const before = table(extra);
    assert.equal(before.verifiedFacts.length, 1);
    writeFileSync(source, "export function gone() { return 2; }\n");
    const after = table(extra);
    assert.deepEqual(after.verifiedFacts, []);
    assert.ok(after.gaps.some(g => g.code === "SOURCE_VERSION_CHANGED" && g.receiptId === first.verifiedMatches[0].receiptId));
    assert.equal(after.files[0].recordedBlake3, before.files[0].recordedBlake3);
    const trace = run(["trace", "--run-id", first.runId], db);
    assert.deepEqual(trace.verifiedMatches, first.verifiedMatches);
    assert.equal(trace.receipts.find(r => r.receiptId === first.verifiedMatches[0].receiptId).fileBlake3, first.verifiedMatches[0].fileBlake3);
  }));
}

for (const change of ["delete", "rename", "directory"]) {
  test(`table query reports unavailable source after ${change}`, () => fixture(({ source, table }) => {
    if (change === "rename") renameSync(source, source + ".moved");
    else {
      rmSync(source);
      if (change === "directory") mkdirSync(source);
    }
    const current = table();
    assert.deepEqual(current.verifiedFacts, []);
    assert.ok(current.gaps.some(g => g.code === "SOURCE_UNAVAILABLE" && g.file === "entry.ts"));
  }));
}

test("re-querying changed source cannot requalify facts from an old receipt", () => fixture(({ source, first, query, table }) => {
  writeFileSync(source, "// moved declaration\nexport function seed() { return 2; }\n");
  const second = query();
  const current = table();
  assert.equal(current.verifiedFacts.length, 1);
  assert.equal(current.verifiedFacts[0].receiptId, second.verifiedMatches[0].receiptId);
  assert.equal(current.verifiedFacts[0].fileBlake3, second.verifiedMatches[0].fileBlake3);
  assert.ok(current.gaps.some(g => g.receiptId === first.verifiedMatches[0].receiptId && g.code === "SOURCE_VERSION_CHANGED"));
}));

test("current source verification reads bytes even when size and mtime are unchanged", () => fixture(({ source, table }) => {
  const metadata = statSync(source);
  writeFileSync(source, "export function gone() { return 1; }\n");
  utimesSync(source, metadata.atime, metadata.mtime);
  assert.equal(statSync(source).size, metadata.size);
  assert.equal(statSync(source).mtimeMs, metadata.mtimeMs);
  const current = table();
  assert.deepEqual(current.verifiedFacts, []);
  assert.ok(current.gaps.some(g => g.code === "SOURCE_VERSION_CHANGED"));
}));

for (const extra of [[], ["--file", "entry.ts"]]) {
  test(`re-querying an equal-size equal-mtime rename records new facts (${extra.length ? "file" : "repository"} view)`, () => fixture(({ source, first, query, table }) => {
    const metadata = statSync(source, { bigint: true });
    writeFileSync(source, "export function gone() { return 1; }\n");
    const timestamp = new Date("2026-01-01T00:00:00.000Z");
    utimesSync(source, timestamp, timestamp);
    const changed = statSync(source, { bigint: true });
    assert.equal(changed.size, metadata.size);
    assert.equal(changed.mtimeNs, metadata.mtimeNs);

    const second = query("gone");
    assert.equal(second.verifiedCount, 1);
    const current = table(extra, "gone");
    assert.equal(current.verifiedFacts.length, 1);
    assert.equal(current.verifiedFacts[0].receiptId, second.verifiedMatches[0].receiptId);
    assert.equal(current.verifiedFacts[0].fileBlake3, second.verifiedMatches[0].fileBlake3);
    assert.notEqual(second.verifiedMatches[0].fileBlake3, first.verifiedMatches[0].fileBlake3);

    const previous = table(extra);
    assert.deepEqual(previous.verifiedFacts, []);
    assert.ok(previous.gaps.some(g => g.code === "SOURCE_VERSION_CHANGED" && g.receiptId === first.verifiedMatches[0].receiptId));
  }));
}

function editDatabase(db, sql) {
  // Reuse the existing single-table suite's sqlite3 fixture boundary. Query
  // behaviour is still exercised only through the permanent public CLI.
  const result = spawnSync("sqlite3", [db, sql], { encoding: "utf8", timeout: 5_000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
}

test("a legacy receipt without a source version remains an explicit gap", () => fixture(({ db, table }) => {
  editDatabase(db, "UPDATE receipts SET file_blake3 = NULL WHERE file_blake3 IS NOT NULL;");
  const current = table();
  assert.deepEqual(current.verifiedFacts, []);
  assert.ok(current.gaps.some(g => g.code === "RECEIPT_VERSION_MISSING"));
}));

test("the current fact display limit declares omitted current observations", () => fixture(({ db, table }) => {
  editDatabase(db, `
    WITH RECURSIVE copies(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM copies WHERE n < 201)
    INSERT INTO site_facts(run_id, site_key, rel_path, line, col, fact_state, entity_kind, linked_symbol, receipt_id)
    SELECT sf.run_id, sf.site_key || ':copy-' || copies.n, sf.rel_path, sf.line, sf.col,
           sf.fact_state, sf.entity_kind, sf.linked_symbol, sf.receipt_id
    FROM site_facts sf CROSS JOIN copies WHERE sf.fact_state = 'verified_match';
  `);
  const current = table();
  assert.equal(current.verifiedFacts.length, 200);
  assert.equal(current.coverage.recordedFactsExamined, 202);
  assert.equal(current.coverage.truncated, true);
  assert.ok(current.gaps.some(g => g.code === "TABLE_FACT_LIMIT" && g.omittedCurrentFacts === 2));
}));

test("table query declares recorded-only coverage and does not enroll an unobserved file", () => fixture(({ repo, db, table }) => {
  writeFileSync(join(repo, "unknown.ts"), "export const unseen = 1;\n");
  const statusBefore = run(["table", "status"], db);
  const current = table(["--file", "unknown.ts"]);
  assert.deepEqual(current.verifiedFacts, []);
  assert.deepEqual(current.files, []);
  assert.equal(current.coverage.basis, "recorded_receipts");
  assert.equal(current.coverage.repositoryComplete, false);
  assert.ok(current.gaps.some(g => g.code === "FILE_NOT_RECORDED"));
  assert.equal(run(["table", "status"], db).fileBlobs, statusBefore.fileBlobs);
}));
