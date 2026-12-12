import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const BIN = process.env.NN_CODE_TEST_BIN ?? join(ROOT, "dist", "bin", "nn-code");
const MODEL = join(ROOT, "dist", "models", "nn-code-policy.nnbin");

// Use the same public process boundary and isolated database as the single-table suite.
function run(args) {
  const res = spawnSync(BIN, args, {
    cwd: ROOT, encoding: "utf8", timeout: 25_000,
    env: { ...process.env, NN_CODE_NO_AUTO_DAEMON: "1" },
  });
  assert.ifError(res.error);
  return { status: res.status, json: JSON.parse(res.stdout), stderr: res.stderr };
}

test("81 call positions finish within the default budget with traceable batch evidence", () => {
  const dir = mkdtempSync(join(tmpdir(), "nn-code-batch-"));
  try {
    const db = join(dir, "state.sqlite3");
    writeFileSync(join(dir, "many.ts"), [
      "export function seed() { return 1; }",
      ...Array.from({ length: 80 }, () => "seed();"),
    ].join("\n") + "\n");
    const result = run(["calls", "--repo", dir, "--scope", "many.ts", "--language", "ts",
      "--symbol", "seed", "--model", MODEL, "--db-path", db, "--full"]);
    assert.equal(result.status, 0, `${result.json.status}: ${result.json.terminalReason}`);
    assert.equal(result.json.verifiedCount, 80);
    assert.deepEqual(result.json.verifiedMatches.map(m => m.line), Array.from({ length: 80 }, (_, i) => i + 2));
    assert.deepEqual(result.json.unverifiedCandidates, []);
    assert.deepEqual(result.json.gaps, []);
    assert.ok(result.json.stepsExecuted < 48);
    const verifies = result.json.receipts.filter(r => r.op === "VERIFY_CALL_AT");
    assert.equal(verifies.length, 1);
    const receipt = verifies[0];
    assert.equal(receipt.payload.sites.length, 81);
    assert.equal(receipt.payload.parseCount, 1);
    assert.ok(receipt.payload.sites.every(s => result.json.receipts.some(r => r.receiptId === s.sourceReceiptId)));
    assert.equal(receipt.payload.sites.filter(s => s.factState === "verified_non_match").length, 1);
    for (const match of result.json.verifiedMatches) {
      assert.equal(match.receiptId, receipt.receiptId);
      assert.equal(match.fileBlake3, receipt.fileBlake3);
      assert.ok(receipt.payload.sites.some(s => s.line === match.line && s.col === match.col && s.factState === "verified_match"));
    }
    const decisions = result.json.decisionPath.filter(d => d.selected && d.op === "VERIFY_CALL_AT");
    assert.equal(decisions.length, 1, "batched sites must not invent model selections");
    assert.equal(decisions[0].receiptId, receipt.receiptId);
    const trace = run(["trace", "--run-id", result.json.runId, "--db-path", db]);
    assert.deepEqual(trace.json.receipts, result.json.receipts);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("missing discovery version stays unresolved and does not create verification evidence", t => {
  const dir = mkdtempSync(join(tmpdir(), "nn-code-batch-unresolved-"));
  try {
    const db = join(dir, "state.sqlite3");
    writeFileSync(join(dir, "many.ts"), "seed();\n".repeat(81));
    assert.equal(run(["table", "status", "--db-path", db]).status, 0);
    const trigger = spawnSync("sqlite3", [db,
      "CREATE TRIGGER omit_version AFTER INSERT ON receipts WHEN NEW.op = 'RG_EXACT' BEGIN UPDATE receipts SET raw_payload = json_remove(raw_payload, '$.fileVersions') WHERE receipt_id = NEW.receipt_id; END;",
    ], { encoding: "utf8", timeout: 5_000 });
    if (trigger.error?.code === "ENOENT") {
      t.skip("sqlite3 CLI unavailable");
      return;
    }
    assert.ifError(trigger.error);
    assert.equal(trigger.status, 0, trigger.stderr);
    const result = run(["calls", "--repo", dir, "--scope", "many.ts", "--language", "ts",
      "--symbol", "seed", "--model", MODEL, "--db-path", db]);
    assert.equal(result.status, 4);
    assert.equal(result.json.reasonCode, "EPISODE_EXECUTION_FAILED");
    assert.match(result.json.message, /VERIFY_SOURCE_VERSION_UNRESOLVED/);
    const state = spawnSync("sqlite3", [db,
      "SELECT COUNT(*) FROM site_facts WHERE fact_state = 'rg_unverified'; SELECT COUNT(*) FROM receipts WHERE op LIKE 'VERIFY_%';",
    ], { encoding: "utf8", timeout: 5_000 });
    assert.ifError(state.error);
    assert.equal(state.status, 0, state.stderr);
    assert.equal(state.stdout.trim(), "81\n0");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("same-file batches keep comment exclusions, macro gaps, and file/symbol boundaries", () => {
  const dir = mkdtempSync(join(tmpdir(), "nn-code-batch-gap-"));
  try {
    const db = join(dir, "state.sqlite3");
    mkdirSync(join(dir, "src"));
    writeFileSync(join(dir, "src", "a.rs"), "pub fn seed() {}\nseed(); seed();\n// seed\nopaque! { seed }\n");
    writeFileSync(join(dir, "src", "b.rs"), "seed();\nother();\n");
    const result = run(["calls", "--repo", dir, "--scope", "src", "--language", "rust",
      "--symbol", "seed", "--model", MODEL, "--db-path", db, "--full"]);
    assert.equal(result.status, 2);
    assert.equal(result.json.verifiedCount, 3);
    assert.ok(result.json.gaps.some(g => g.code === "RUST_SITE_INSIDE_UNEXPANDED_MACRO"));
    assert.deepEqual(result.json.unverifiedCandidates, []);
    const verifies = result.json.receipts.filter(r => r.op === "VERIFY_CALL_AT");
    assert.equal(verifies.length, 2);
    for (const receipt of verifies) {
      assert.ok(receipt.payload.sites.every(s => s.file === receipt.payload.file && s.symbol === "seed"));
    }
    assert.ok(verifies.flatMap(r => r.payload.sites).some(s => s.entityKind === "comment_or_string_literal"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("symbol verification reuses its semantics for declarations and references without crossing symbols", () => {
  const dir = mkdtempSync(join(tmpdir(), "nn-code-batch-symbol-"));
  try {
    const db = join(dir, "state.sqlite3");
    writeFileSync(join(dir, "many.ts"), "export const seed = 1;\n" + "console.log(seed);\n".repeat(80) + "const other = 2;\n");
    const result = run(["symbols", "--repo", dir, "--scope", "many.ts", "--language", "ts",
      "--symbol", "seed", "--model", MODEL, "--db-path", db, "--full"]);
    assert.equal(result.status, 0);
    assert.equal(result.json.verifiedCount, 81);
    assert.ok(result.json.verifiedMatches.some(m => m.kind === "declaration"));
    assert.ok(result.json.verifiedMatches.every(m => m.line <= 81));
    const verifies = result.json.receipts.filter(r => r.op.startsWith("VERIFY_"));
    assert.equal(verifies.length, 1);
    assert.equal(verifies[0].payload.sites.length, 81);
    assert.ok(verifies[0].payload.sites.every(s => s.symbol === "seed"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("batch completion preserves discovery truncation and does not invent omitted positions", () => {
  const dir = mkdtempSync(join(tmpdir(), "nn-code-batch-cap-"));
  try {
    const db = join(dir, "state.sqlite3");
    writeFileSync(join(dir, "many.ts"), "seed();\n".repeat(513));
    const result = run(["calls", "--repo", dir, "--scope", "many.ts", "--language", "ts",
      "--symbol", "seed", "--model", MODEL, "--db-path", db, "--full"]);
    assert.equal(result.status, 2);
    assert.equal(result.json.status, "incomplete");
    assert.equal(result.json.verifiedCount, 512);
    assert.ok(result.json.receipts.some(r => r.op === "RG_EXACT" && r.truncated));
    const verifies = result.json.receipts.filter(r => r.op === "VERIFY_CALL_AT");
    assert.equal(verifies.length, 1);
    assert.equal(verifies[0].payload.sites.length, 512);
    assert.ok(verifies[0].payload.sites.every(s => s.line <= 512));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
