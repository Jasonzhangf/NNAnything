import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const BIN = process.env.NN_CODE_TEST_BIN ?? join(ROOT, "dist", "bin", "nn-code");
const MODEL = join(ROOT, "dist", "models", "nn-code-policy.nnbin");

// Use the same public process boundary and isolated database as the single-table suite.
function run(args, env = {}) {
  const res = spawnSync(BIN, args, {
    cwd: ROOT, encoding: "utf8", timeout: 25_000,
    env: { ...process.env, NN_CODE_NO_AUTO_DAEMON: "1", ...env },
  });
  assert.ifError(res.error);
  return { status: res.status, json: JSON.parse(res.stdout), stderr: res.stderr };
}

// rg runs with --no-config, so RIPGREP_CONFIG_PATH can no longer inject --pre.
// Trigger the edit at the real rg process boundary: a shim first on PATH
// forwards to the real rg with --pre, while the sandbox denies the hard-coded
// Homebrew candidates so resolve_rg_bin() falls through to PATH.
const RG_CANDIDATES = ["/opt/homebrew/bin/rg", "/usr/local/bin/rg"];

function runWithPre(args, pre, dir) {
  const shimDir = join(dir, "rg-shim");
  mkdirSync(shimDir, { recursive: true });
  const present = RG_CANDIDATES.filter(existsSync);
  const real = present.length > 0 ? realpathSync(present[0])
    : spawnSync("sh", ["-c", "command -v rg"], { encoding: "utf8" }).stdout.trim();
  writeFileSync(join(shimDir, "rg"),
    `#!/bin/sh\nexec ${JSON.stringify(real)} --threads=1 --pre=${JSON.stringify(pre)} "$@"\n`, { mode: 0o755 });
  const env = { ...process.env, NN_CODE_NO_AUTO_DAEMON: "1", PATH: `${shimDir}:${process.env.PATH}` };
  const denied = present
    .map(p => `(deny file-read* file-read-metadata (literal ${JSON.stringify(p)}))`).join("");
  const res = denied.length > 0
    ? spawnSync("/usr/bin/sandbox-exec", ["-p", `(version 1)(allow default)${denied}`, BIN, ...args],
        { cwd: ROOT, encoding: "utf8", timeout: 25_000, env })
    : spawnSync(BIN, args, { cwd: ROOT, encoding: "utf8", timeout: 25_000, env });
  assert.ifError(res.error);
  return { status: res.status, json: JSON.parse(res.stdout), stderr: res.stderr };
}

test("calls rejects discovery whose complete hit set predates the recorded file version", () => {
  const dir = mkdtempSync(join(tmpdir(), "nn-code-discovery-edit-"));
  try {
    const db = join(dir, "state.sqlite3");
    const source = join(dir, "many.ts");
    const initial = "export function seed() {}\nseed();\n";
    writeFileSync(source, initial);
    // rg searches the bytes read before the edit. The operator then observes
    // the appended call on disk, while every original hit remains unchanged.
    const pre = join(dir, "read-then-edit");
    writeFileSync(pre, `#!${process.execPath}\n` +
      `const fs = require('node:fs');\n` +
      `const file = process.argv[2];\n` +
      `const before = fs.readFileSync(file);\n` +
      `if (before.toString() === ${JSON.stringify(initial)}) fs.appendFileSync(file, 'seed();\\n');\n` +
      `process.stdout.write(before);\n`, { mode: 0o755 });
    const result = runWithPre(["calls", "--repo", dir, "--scope", "many.ts", "--language", "ts",
      "--symbol", "seed", "--model", MODEL, "--db-path", db, "--full"], pre, dir);
    assert.equal(readFileSync(source, "utf8"), initial + "seed();\n");
    assert.equal(result.status, 4, JSON.stringify(result.json));
    assert.equal(result.json.reasonCode, "EPISODE_EXECUTION_FAILED");
    assert.match(result.json.message, /RG_SOURCE_VERSION_MISMATCH/);
    const state = spawnSync("sqlite3", [db,
      "SELECT COUNT(*) FROM site_facts WHERE fact_state = 'verified_match'; SELECT COUNT(*) FROM receipts WHERE op LIKE 'VERIFY_%';",
    ], { encoding: "utf8", timeout: 5_000 });
    assert.ifError(state.error);
    assert.equal(state.status, 0, state.stderr);
    assert.equal(state.stdout.trim(), "0\n0");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const scenario of ["zero-file-edit", "all-zero-edit", "file-added", "file-deleted", "transient-zero"]) {
  test(`directory discovery rejects ${scenario} after rg reads its input`, () => {
    const dir = mkdtempSync(join(tmpdir(), "nn-code-zero-coverage-"));
    try {
      const repo = join(dir, "repo");
      mkdirSync(repo);
      const db = join(dir, "state.sqlite3");
      const source = join(repo, "zero.ts");
      const initial = scenario === "transient-zero" ? "seed();\n" : "export const other = 1;\n";
      writeFileSync(source, initial);
      if (scenario !== "all-zero-edit") writeFileSync(join(repo, "hit.ts"), "export function seed() {}\nseed();\n");
      const mutation = scenario === "transient-zero"
        ? `fs.writeFileSync(file, ''); const during = fs.readFileSync(file); fs.writeFileSync(file, before); process.stdout.write(during); process.exit(0);`
        : scenario === "file-added"
        ? `fs.writeFileSync(${JSON.stringify(join(repo, "added.ts"))}, 'seed();\\n');`
        : scenario === "file-deleted" ? "fs.unlinkSync(file);" : "fs.appendFileSync(file, 'seed();\\n');";
      const pre = join(dir, "read-then-edit");
      writeFileSync(pre, `#!${process.execPath}\nconst fs = require('node:fs');\n` +
        `const file = process.argv[2]; const before = fs.readFileSync(file);\n` +
        `if (file.endsWith('zero.ts') && before.toString() === ${JSON.stringify(initial)}) { ${mutation} }\n` +
        "process.stdout.write(before);\n", { mode: 0o755 });
      const result = runWithPre(["calls", "--repo", repo, "--scope", ".", "--language", "ts",
        "--symbol", "seed", "--model", MODEL, "--db-path", db, "--full"], pre, dir);
      assert.equal(result.status, 4, JSON.stringify(result.json));
      assert.match(result.json.message, /RG_SOURCE_VERSION_MISMATCH/);
      const state = spawnSync("sqlite3", [db, "SELECT COUNT(*) FROM receipts WHERE op LIKE 'VERIFY_%';"],
        { encoding: "utf8", timeout: 5_000 });
      assert.ifError(state.error);
      assert.equal(state.status, 0, state.stderr);
      assert.equal(state.stdout.trim(), "0");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test("directory discovery records zero-hit versions in the same glob scope", () => {
  const dir = mkdtempSync(join(tmpdir(), "nn-code-zero-proof-"));
  try {
    const repo = join(dir, "repo");
    mkdirSync(repo);
    writeFileSync(join(repo, "zero.ts"), "export const other = 1;\n");
    writeFileSync(join(repo, "line\nbreak.ts"), "// no target\n");
    writeFileSync(join(repo, "excluded.py"), "seed()\n");
    mkdirSync(join(repo, "node_modules"));
    writeFileSync(join(repo, "node_modules", "excluded.ts"), "seed();\n");
    const result = run(["calls", "--repo", repo, "--scope", "./", "--language", "ts",
      "--symbol", "seed", "--model", MODEL, "--db-path", join(dir, "state.sqlite3"), "--full"]);
    assert.equal(result.status, 1, JSON.stringify(result.json));
    const receipt = result.json.receipts.find(r => r.op === "RG_EXACT");
    assert.deepEqual(receipt.payload.fileVersions.map(v => v.file).sort(), ["line\nbreak.ts", "zero.ts"]);
    assert.ok(receipt.payload.fileVersions.every(v => v.version.length > 0));
    assert.equal(receipt.payload.coverageVersion, 1);
    assert.equal(receipt.payload.scopeKey, "ts:.");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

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

test("READ_SLICE preserves discovery provenance and cannot bless an edited file", () => {
  const dir = mkdtempSync(join(tmpdir(), "nn-code-slice-version-"));
  try {
    const db = join(dir, "state.sqlite3");
    const source = join(dir, "many.ts");
    writeFileSync(source, "export function seed() {}\nseed();\n");
    const discovered = run(["calls", "--repo", dir, "--scope", "many.ts", "--language", "ts",
      "--symbol", "seed", "--max-steps", "1", "--model", MODEL, "--db-path", db, "--full"]);
    assert.equal(discovered.status, 2);
    const receipt = discovered.json.receipts.find(r => r.op === "RG_EXACT");
    assert.ok(receipt);
    writeFileSync(source, "export function seed() {}\nseed();\nseed();\n");
    // Exercise the existing operator boundary without changing model weights
    // or adding any diagnostic path to the production CLI.
    const harness = join(dir, "slice.rs");
    writeFileSync(harness, "#![allow(dead_code)]\n" +
      ["ast_verify", "cpp_call_verify", "encoder64", "json", "lexer", "rg_exec", "sha256", "sqlite"]
        .map(name => `#[path = ${JSON.stringify(join(ROOT, "scripts/native", name + ".rs"))}] mod ${name};\n`).join("") + `
fn main() {
    let args: Vec<String> = std::env::args().collect();
    let db = sqlite::Db::open_unified(std::path::Path::new(&args[1])).unwrap();
    let ep = rg_exec::EpisodeMeta {
        run_id: args[2].clone(), repo_id: args[3].clone(), repo_root: args[3].clone().into(),
        query_kind: encoder64::QueryKind::Calls, target_symbol: "seed".into(), lang: encoder64::Lang::Ts,
        authorized_scopes: vec!["many.ts".into()], result_mode_all: true,
        anchor_file: None, anchor_line: None, anchor_col: None,
        max_depth: 2, max_steps: 48, steps_executed: 1,
    };
    let target = r#"{"file":"many.ts","line":2,"col":1}"#;
    rg_exec::execute_atomic_operator(&db, &ep, 1, encoder64::AtomicOp::ReadSlice, target, 0).unwrap();
    let error = rg_exec::execute_atomic_operator(&db, &ep, 2, encoder64::AtomicOp::VerifyCallAt, target, 0).unwrap_err();
    assert!(error.contains("VERIFY_SOURCE_VERSION_UNRESOLVED"), "{error}");
}
`);
    const bin = join(dir, "slice");
    const build = spawnSync(join(homedir(), ".cargo/bin/rustc"), ["--edition", "2021", harness, "-o", bin],
      { encoding: "utf8", timeout: 60_000 });
    assert.ifError(build.error);
    assert.equal(build.status, 0, build.stderr);
    const result = spawnSync(bin, [db, discovered.json.runId, discovered.json.repoRoot],
      { encoding: "utf8", timeout: 10_000 });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const trace = run(["trace", "--run-id", discovered.json.runId, "--db-path", db]);
    assert.ok(trace.json.receipts.some(r => r.op === "READ_SLICE"));
    assert.ok(!trace.json.receipts.some(r => r.op.startsWith("VERIFY_")));
    const state = spawnSync("sqlite3", [db, "SELECT DISTINCT receipt_id FROM site_facts WHERE fact_state = 'slice_observed';"],
      { encoding: "utf8", timeout: 5_000 });
    assert.ifError(state.error);
    assert.equal(state.status, 0, state.stderr);
    assert.equal(state.stdout.trim(), receipt.receiptId);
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
