import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..");
const NN_CODE_BIN = join(REPO_ROOT, "dist", "bin", "nn-code");
const SINGLE_TABLE_MODEL = join(REPO_ROOT, "dist", "models", "nn-code-policy.nnbin");
const LIVE_FOUNDRY_DIR = "/Volumes/Intel/nn-code-foundry";

function makeV2CartridgeBytes(operatorId, encoderVersion, l1WeightSlot20 = 1.25, goal0GammaDelta = 0.5) {
  const COND_DIM = 16;
  const INPUT_DIM = 64;
  const HIDDEN = 64;
  const OUTPUT_DIM = 1;
  const FLOAT_COUNT =
    INPUT_DIM * HIDDEN +
    HIDDEN +
    HIDDEN * HIDDEN +
    HIDDEN +
    HIDDEN * OUTPUT_DIM +
    OUTPUT_DIM +
    4 * (COND_DIM * HIDDEN + HIDDEN); // 12,737 f64s

  const metaJson = Buffer.from(
    JSON.stringify({
      modelId: operatorId,
      version: "0.1.0-foundry-test",
      encoderVersion,
      status: "calibrated",
      adoption: "blessed",
      parentDigest: null,
    }),
    "utf8",
  );

  const headerSize = 40;
  const buf = Buffer.alloc(headerSize + metaJson.length + FLOAT_COUNT * 8);
  buf.write("NNBIN001", 0, "ascii");
  buf.writeUInt32LE(2, 8); // format_version = 2
  buf.writeUInt32LE(INPUT_DIM, 12);
  buf.writeUInt32LE(HIDDEN, 16);
  buf.writeUInt32LE(OUTPUT_DIM, 20);
  buf.writeUInt32LE(metaJson.length, 24);
  buf.writeUInt32LE(COND_DIM, 28);
  buf.writeUInt32LE(0, 32); // head_kind = policy (0)
  buf.writeUInt32LE(3, 36); // film_flags = L1 | L2 (3)
  metaJson.copy(buf, headerSize);

  const weightsOffset = headerSize + metaJson.length;
  const f64 = new Float64Array(FLOAT_COUNT);
  // Deterministic non-degenerate FiLM policy weights:
  // W1[20, 0] = l1WeightSlot20, W2[0, 0] = 1.0, W3[0, 0] = 1.0, film1_gamma_w[0, 0] = goal0GammaDelta
  f64[20 * HIDDEN + 0] = l1WeightSlot20;
  const b1Off = INPUT_DIM * HIDDEN;
  const w2Off = b1Off + HIDDEN;
  const b2Off = w2Off + HIDDEN * HIDDEN;
  const w3Off = b2Off + HIDDEN;
  const b3Off = w3Off + HIDDEN * OUTPUT_DIM;
  const film1GammaWOff = b3Off + OUTPUT_DIM;
  f64[w2Off + 0] = 1.0;
  f64[w3Off + 0] = 1.0;
  f64[film1GammaWOff + 0] = goal0GammaDelta;

  for (let i = 0; i < FLOAT_COUNT; i += 1) {
    buf.writeDoubleLE(f64[i], weightsOffset + i * 8);
  }
  return buf;
}

function runNnCode(args, extraEnv = {}) {
  const res = spawnSync(NN_CODE_BIN, args, {
    cwd: REPO_ROOT,
    encoding: "utf8",
    env: {
      ...process.env,
      NN_CODE_NO_AUTO_DAEMON: "1",
      ...extraEnv,
    },
  });
  return {
    status: res.status ?? 4,
    stdout: (res.stdout || "").trim(),
    stderr: (res.stderr || "").trim(),
  };
}

test("nn-code flywheel sync-chips validates 5-gate evaluator receipts and NNBIN v2 headers", () => {
  const work = mkdtempSync(join(tmpdir(), "nncode-modchips-sync-"));
  try {
    const foundryDir = join(work, "foundry");
    const chipsDir = join(work, "chips");

    // 1. Empty chips-status succeeds cleanly with installedCount == 0
    const emptyRes = runNnCode(["flywheel", "chips-status", "--chips-dir", chipsDir]);
    assert.equal(emptyRes.status, 0, emptyRes.stderr || emptyRes.stdout);
    const emptyStatus = JSON.parse(emptyRes.stdout);
    assert.equal(emptyStatus.installedCount, 0);
    assert.equal(emptyStatus.registeredOperators, 6);

    // 2. Populate synthetic foundry with blessed cartridges (including v2 encoder for op-cg1-schema)
    const operators = [
      ["op-symbol-disambig", "nnanything.nn-code.op-symbol-disambig.encoder.v1"],
      ["op-call-hop-rank", "nnanything.nn-code.op-call-hop-rank.encoder.v1"],
      ["op-value-flow", "nnanything.nn-code.op-value-flow.encoder.v1"],
      ["op-diagnose-rank", "nnanything.nn-code.op-diagnose-rank.encoder.v1"],
      ["op-cg1-schema", "nnanything.nn-code.op-cg1-schema.encoder.v2"],
      ["op-route-select", "nnanything.nn-code.op-route-select.encoder.v1"],
    ];
    for (const [opId, encVer] of operators) {
      const relDir = join(foundryDir, "operators", opId, "releases");
      mkdirSync(relDir, { recursive: true });
      writeFileSync(join(relDir, `${opId}.blessed.nnbin`), makeV2CartridgeBytes(opId, encVer));
      writeFileSync(
        join(relDir, "receipt_evaluator.json"),
        JSON.stringify({ allowed: true, operator: opId }),
      );
    }

    const syncRes = runNnCode([
      "flywheel",
      "sync-chips",
      "--foundry-dir",
      foundryDir,
      "--chips-dir",
      chipsDir,
    ]);
    assert.equal(syncRes.status, 0, syncRes.stderr || syncRes.stdout);
    const syncJson = JSON.parse(syncRes.stdout);
    assert.equal(syncJson.syncedCount, 6);

    const statusRes = runNnCode(["flywheel", "chips-status", "--chips-dir", chipsDir]);
    assert.equal(statusRes.status, 0);
    const statusJson = JSON.parse(statusRes.stdout);
    assert.equal(statusJson.installedCount, 6);
    assert.ok(statusJson.chips.every((c) => c.installed && c.formatVersion === 2 && c.condDim === 16));

    // 3. Refuses unblessed cartridge (`allowed: false` in receipt_evaluator.json)
    writeFileSync(
      join(foundryDir, "operators", "op-value-flow", "releases", "receipt_evaluator.json"),
      JSON.stringify({ allowed: false, reason: "ECE_ABOVE_LIMIT" }),
    );
    const refusedSync = runNnCode([
      "flywheel",
      "sync-chips",
      "--foundry-dir",
      foundryDir,
      "--chips-dir",
      join(work, "chips-refused"),
    ]);
    assert.equal(refusedSync.status, 4);
    const refusedJson = JSON.parse(refusedSync.stdout);
    assert.equal(refusedJson.status, "rejected");
    assert.match(refusedJson.message, /UNBLESSED_CARTRIDGE_REFUSED/);

    // 4. If real /Volumes/Intel/nn-code-foundry exists on this machine, verify real 6 blessed chips sync too
    if (existsSync(join(LIVE_FOUNDRY_DIR, "operators", "op-symbol-disambig", "releases", "op-symbol-disambig.blessed.nnbin"))) {
      const realChipsDir = join(work, "real-chips");
      const realSync = runNnCode([
        "flywheel",
        "sync-chips",
        "--foundry-dir",
        LIVE_FOUNDRY_DIR,
        "--chips-dir",
        realChipsDir,
      ]);
      assert.equal(realSync.status, 0, realSync.stderr || realSync.stdout);
      const realJson = JSON.parse(realSync.stdout);
      assert.equal(realJson.syncedCount, 6);
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("nn-code executes live FiLM micro-chips, preserves 2.0.0-single-table ABI, and harvests immutable Git-blob daily shards", () => {
  const work = mkdtempSync(join(tmpdir(), "nncode-modchips-live-"));
  try {
    const repoDir = join(work, "repo");
    const dbPath = join(work, "state.sqlite3");
    const chipsDir = join(work, "chips");
    const foundryDir = join(work, "foundry");
    mkdirSync(join(repoDir, "src"), { recursive: true });
    mkdirSync(join(repoDir, "tests"), { recursive: true });
    mkdirSync(chipsDir, { recursive: true });

    // Create a multi-candidate TypeScript symbol/call repository triggering >= 4 steps and competing pools
    const coreTs = [
      "export function verifyToken(raw: string): boolean {",
      "  return raw.startsWith('tok_');",
      "}",
      "",
    ].join("\n");
    const barrelTs = [
      "import { verifyToken as coreVerify } from './auth';",
      "export function verifyToken(token: string): boolean {",
      "  return coreVerify(token);",
      "}",
      "",
    ].join("\n");
    const callerTs = [
      "import { verifyToken } from './index';",
      "export function handleLogin(hdr: string): boolean {",
      "  // verifyToken comment distractor",
      "  return verifyToken(hdr);",
      "}",
      "",
    ].join("\n");
    const testTs = [
      "import { verifyToken } from '../src/index';",
      "export function testVerify(): boolean {",
      "  return verifyToken('tok_test');",
      "}",
      "",
    ].join("\n");

    writeFileSync(join(repoDir, "src", "auth.ts"), coreTs, "utf8");
    writeFileSync(join(repoDir, "src", "index.ts"), barrelTs, "utf8");
    writeFileSync(join(repoDir, "src", "handler.ts"), callerTs, "utf8");
    writeFileSync(join(repoDir, "tests", "auth.spec.ts"), testTs, "utf8");

    // Install v2 FiLM micro-chips
    writeFileSync(
      join(chipsDir, "op-symbol-disambig.nnbin"),
      makeV2CartridgeBytes("op-symbol-disambig", "nnanything.nn-code.op-symbol-disambig.encoder.v1"),
    );
    writeFileSync(
      join(chipsDir, "op-call-hop-rank.nnbin"),
      makeV2CartridgeBytes("op-call-hop-rank", "nnanything.nn-code.op-call-hop-rank.encoder.v1"),
    );
    writeFileSync(
      join(chipsDir, "op-value-flow.nnbin"),
      makeV2CartridgeBytes("op-value-flow", "nnanything.nn-code.op-value-flow.encoder.v1"),
    );

    // 1. Version contract stays strictly 2.0.0-single-table
    const verRes = runNnCode(["--version", "--model", SINGLE_TABLE_MODEL]);
    assert.equal(verRes.status, 0);
    assert.equal(JSON.parse(verRes.stdout).version, "2.0.0-single-table");

    // 2. Live `symbols` and `calls` queries with `--chips-dir` and `--foundry-dir`
    const symRes = runNnCode([
      "symbols",
      "--repo",
      repoDir,
      "--scope",
      ".",
      "--language",
      "ts",
      "--symbol",
      "verifyToken",
      "--declarations-only",
      "--model",
      SINGLE_TABLE_MODEL,
      "--chips-dir",
      chipsDir,
      "--foundry-dir",
      foundryDir,
      "--db-path",
      dbPath,
    ]);
    assert.equal(symRes.status, 0, symRes.stderr || symRes.stdout);
    const symOut = JSON.parse(symRes.stdout);
    assert.equal(symOut.status, "achieved");
    assert.ok(symOut.verifiedCount >= 2);
    assert.ok(symOut.stepsExecuted >= 4);

    const callRes = runNnCode([
      "calls",
      "--repo",
      repoDir,
      "--scope",
      ".",
      "--language",
      "ts",
      "--symbol",
      "verifyToken",
      "--model",
      SINGLE_TABLE_MODEL,
      "--chips-dir",
      chipsDir,
      "--db-path",
      dbPath,
    ]);
    assert.equal(callRes.status, 0, callRes.stderr || callRes.stdout);
    const callOut = JSON.parse(callRes.stdout);
    assert.equal(callOut.status, "achieved");

    // 3. Corrupt v1 model masquerading as v2 operator chip fails closed
    const badChipsDir = join(work, "bad-chips");
    mkdirSync(badChipsDir, { recursive: true });
    copyFileSync(SINGLE_TABLE_MODEL, join(badChipsDir, "op-symbol-disambig.nnbin"));
    const badRes = runNnCode([
      "symbols",
      "--repo",
      repoDir,
      "--scope",
      ".",
      "--language",
      "ts",
      "--symbol",
      "verifyToken",
      "--model",
      SINGLE_TABLE_MODEL,
      "--chips-dir",
      badChipsDir,
      "--db-path",
      dbPath,
    ]);
    assert.equal(badRes.status, 4);
    assert.match(JSON.parse(badRes.stdout).message, /CHIP_FORMAT_UNSUPPORTED/);

    // 4. Verify live `--foundry-dir` harvest froze exact Git SHA-1 blobs and daily shards
    const blobsDir = join(foundryDir, "blobs");
    const blobNames = readdirSync(blobsDir);
    assert.ok(blobNames.length >= 2, `expected frozen Git blobs, got ${blobNames.length}`);
    for (const sha40 of blobNames) {
      assert.match(sha40, /^[0-9a-f]{40}$/);
      const rawBytes = readFileSync(join(blobsDir, sha40));
      const actualGitSha = createHash("sha1")
        .update(`blob ${rawBytes.length}\0`, "utf8")
        .update(rawBytes)
        .digest("hex");
      assert.equal(actualGitSha, sha40, "frozen blob filename must equal Git blob SHA-1");
    }

    const symDailyDir = join(foundryDir, "operators", "op-symbol-disambig", "02_daily_shards");
    const shardFiles = readdirSync(symDailyDir).filter((f) => f.endsWith("-live.jsonl"));
    assert.equal(shardFiles.length, 1);
    const shardLines = readFileSync(join(symDailyDir, shardFiles[0]), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.ok(shardLines.length >= 1);
    for (const row of shardLines) {
      assert.equal(row.schema, "nnanything.foundry.live-daily-shard.v1");
      assert.equal(row.op_id, "op-symbol-disambig");
      assert.ok(Array.isArray(row.candidate_costs));
      const unmeasured = row.candidate_costs.filter((c) => c.status === "cost_unavailable");
      assert.ok(unmeasured.length >= 1);
      for (const u of unmeasured) {
        assert.equal(u.calls, null);
        assert.equal(u.bytes, null);
        assert.equal(u.steps, null);
      }
    }

    // 5. Explicit `harvest-foundry` harvests `callOut.runId` once, then deduplicates on repeat
    const harvest1 = runNnCode([
      "flywheel",
      "harvest-foundry",
      "--db-path",
      dbPath,
      "--foundry-dir",
      foundryDir,
      "--run-id",
      callOut.runId,
    ]);
    assert.equal(harvest1.status, 0, harvest1.stderr || harvest1.stdout);
    const h1 = JSON.parse(harvest1.stdout);
    assert.ok(h1.shardsWritten >= 1);

    const harvest2 = runNnCode([
      "flywheel",
      "harvest-foundry",
      "--db-path",
      dbPath,
      "--foundry-dir",
      foundryDir,
      "--run-id",
      callOut.runId,
    ]);
    assert.equal(harvest2.status, 0);
    const h2 = JSON.parse(harvest2.stdout);
    assert.equal(h2.shardsWritten, 0);
    assert.ok(h2.duplicatesSkipped >= 1);

    // 6. Mutating a source file after verification causes harvest into a fresh foundry to skip stale episode
    writeFileSync(join(repoDir, "src", "auth.ts"), `${coreTs}\n// mutated after receipt\n`, "utf8");
    const freshFoundry = join(work, "fresh-foundry");
    const staleHarvest = runNnCode([
      "flywheel",
      "harvest-foundry",
      "--db-path",
      dbPath,
      "--foundry-dir",
      freshFoundry,
      "--run-id",
      symOut.runId,
    ]);
    assert.equal(staleHarvest.status, 0);
    const staleJson = JSON.parse(staleHarvest.stdout);
    assert.equal(staleJson.shardsWritten, 0);
    assert.equal(staleJson.staleOrMissingSkipped, 1);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
