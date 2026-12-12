import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const BIN = process.env.NN_CODE_TEST_BIN ?? join(ROOT, "dist/bin/nn-code");
const MODEL = join(ROOT, "dist/models/nn-code-policy.nnbin");
const OPS = ["RG_EXACT", "RG_DECL_PATTERN", "RG_IMPORT_EXPORT", "RG_CALLSITE", "RG_CONFIG", "READ_SLICE", "VERIFY_DECL_AT", "VERIFY_REF_AT", "VERIFY_CALL_AT", "STOP_ACHIEVED", "STOP_NOT_FOUND", "STOP_INCOMPLETE"];

function run(args) {
  const res = spawnSync(BIN, args, { cwd: ROOT, encoding: "utf8", timeout: 25_000,
    env: { ...process.env, NN_CODE_NO_AUTO_DAEMON: "1" } });
  assert.ifError(res.error);
  return { status: res.status, json: JSON.parse(res.stdout), stderr: res.stderr };
}

test("operation, query and ordered stop rules have one static authority", () => {
  const encoder = readFileSync(join(ROOT, "scripts/native/encoder64.rs"), "utf8");
  const policy = readFileSync(join(ROOT, "scripts/native/table_policy.rs"), "utf8");
  assert.match(encoder, /const OPERATION_SPECS:/);
  assert.match(encoder, /const QUERY_SPECS:/);
  assert.match(policy, /const STOP_RULES:/);
});

test("stop gate preserves refusal priority and one/all boundaries", () => {
  const dir = mkdtempSync(join(tmpdir(), "nn-stop-gate-"));
  try {
    const bin = join(dir, "gate-tests");
    const build = spawnSync(join(homedir(), ".cargo/bin/rustc"), ["--edition", "2021", "--test",
      join(ROOT, "scripts/native/nn_code.rs"), "-o", bin], { encoding: "utf8", timeout: 60_000 });
    assert.ifError(build.error);
    assert.equal(build.status, 0, build.stderr);
    const result = spawnSync(bin, ["operation_spec_tests", "--nocapture"], { encoding: "utf8", timeout: 10_000 });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /2 passed/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("public CLI trace and persisted features preserve operation/query slots and one/all closure", () => {
  const dir = mkdtempSync(join(tmpdir(), "nn-operation-spec-"));
  try {
    const db = join(dir, "state.sqlite3");
    writeFileSync(join(dir, "sample.ts"), "export const seed = 1;\nexport function useSeed() { return seed; }\n");
    for (const [command, extra, query, slot] of [
      ["symbols", [], "symbols", 0], ["calls", [], "calls", 1],
      ["value-flow", ["--direction", "origin"], "value_flow_origin", 2],
      ["value-flow", ["--direction", "sink"], "value_flow_sink", 3],
    ]) {
      for (const mode of ["one", "all"]) {
        const out = run([command, "--repo", dir, "--scope", "sample.ts", "--language", "ts",
          "--symbol", command === "calls" ? "useSeed" : "seed", "--result-mode", mode,
          "--model", MODEL, "--db-path", db, ...extra]);
        assert.ok([0, 1].includes(out.status), JSON.stringify(out));
        const trace = run(["trace", "--run-id", out.json.runId, "--db-path", db]);
        assert.equal(trace.status, 0);
        assert.equal(trace.json.queryKind, query);
        assert.equal(trace.json.resultMode, mode);
        assert.equal(trace.json.gaps.length, 0);
        assert.equal(trace.json.unverifiedCandidates.length, 0);
        assert.ok(trace.json.decisionPath.length > 0);
        const rows = spawnSync("sqlite3", ["-json", db,
          `SELECT step_idx, cand_idx, op, hex(features_blob) AS features FROM decision_steps WHERE run_id='${out.json.runId}' ORDER BY step_idx, cand_idx`],
          { encoding: "utf8", timeout: 5_000 });
        assert.ifError(rows.error);
        assert.equal(rows.status, 0, rows.stderr);
        for (const row of JSON.parse(rows.stdout)) {
          const blob = Buffer.from(row.features, "hex");
          assert.equal(blob.length, 512);
          const features = Array.from({ length: 64 }, (_, i) => blob.readDoubleLE(i * 8));
          const decision = trace.json.decisionPath.find(d => d.stepIdx === row.step_idx && d.op === row.op);
          assert.ok(decision, `trace is missing ${row.step_idx}:${row.op}`);
          for (const [i, value] of features.entries()) {
            assert.ok(Number.isFinite(value) && value >= 0 && value <= 1, `slot ${i}: ${value}`);
          }
          assert.deepEqual(features.slice(0, 4), [0, 1, 2, 3].map(i => Number(i === slot)));
          assert.equal(features[4], Number(mode === "all"));
          assert.ok(OPS.includes(row.op), row.op);
          assert.deepEqual(features.slice(5, 17), OPS.map(op => Number(op === row.op)));
          assert.deepEqual(features.slice(17, 24), [1, 0, 0, 0, 0, 0, 0]);
          if (row.step_idx === 0 && row.op === "RG_EXACT") {
            // Independent cold-state contract, including every aggregate/local slot and missingness.
            const expected = Array(64).fill(0);
            for (const i of [slot, 5, 17, 37, 42, 61, 62, 63]) expected[i] = 1;
            expected[4] = Number(mode === "all");
            assert.deepEqual(features, expected);
          }
          if (features[62] === 1) assert.deepEqual(features.slice(57, 61), [0, 0, 0, 0]);
          if (row.op.startsWith("STOP_")) assert.deepEqual(features.slice(40, 63), Array(23).fill(0));
          assert.equal(features[63], 1);
        }
      }
    }
    const rejected = run(["symbols", "--repo", dir, "--scope", "sample.ts", "--language", "invalid",
      "--symbol", "seed", "--model", MODEL, "--db-path", db]);
    assert.equal(rejected.status, 4);
    assert.equal(rejected.json.reasonCode, "UNSUPPORTED_LANGUAGE");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
