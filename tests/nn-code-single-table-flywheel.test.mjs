import { setTimeout as delay } from "node:timers/promises";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const BIN = process.env.NN_CODE_TEST_BIN ?? join(ROOT, "dist", "bin", process.platform === "win32" ? "nn-code.exe" : "nn-code");
const MODEL = join(ROOT, "dist", "models", "nn-code-policy.nnbin");

function run(args, environment = {}, executable = BIN) {
  const res = spawnSync(executable, args, {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 25_000,
    env: { ...process.env, ...environment, NN_CODE_NO_AUTO_DAEMON: "1" },
  });
  assert.ifError(res.error);
  const out = res.stdout.trim();
  return { status: res.status, stdout: out, stderr: res.stderr.trim(), json: out ? JSON.parse(out) : null };
}

test("literal search trace retains exact match coordinates after the source changes", () => {
  const dir = mkdtempSync(join(tmpdir(), "nn-search-trace-"));
  try {
    const db = join(dir, "state.sqlite3");
    const source = join(dir, "sample.txt");
    writeFileSync(source, "exact then exact\nexactly\n");
    const search = run(["search", "--repo", dir, "--scope", "sample.txt", "--pattern", "exact", "--word", "--db-path", db]);
    assert.equal(search.status, 0, search.stdout);
    assert.deepEqual(search.json.matches.map(m => [m.line, m.col]), [[1, 1], [1, 12]]);

    writeFileSync(source, "changed\n");
    const trace = run(["trace", "--run-id", search.json.runId, "--db-path", db]);
    assert.equal(trace.status, 0, trace.stdout);
    assert.equal(trace.json.queryKind, "search");
    assert.equal(trace.json.receipts.length, 1);
    assert.deepEqual(trace.json.receipts[0].payload.matches, search.json.matches);
    assert.equal(trace.json.receipts[0].payload.hitCount, 2);
    assert.deepEqual(trace.json.decisionPath, []);
    assert.deepEqual(trace.json.policyStates, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("literal search retains partial matches and a gap when discovery reaches its cap", () => {
  const dir = mkdtempSync(join(tmpdir(), "nn-search-cap-"));
  try {
    const db = join(dir, "state.sqlite3");
    writeFileSync(join(dir, "many.txt"), "exact\n".repeat(513));
    const search = run(["search", "--repo", dir, "--scope", "many.txt", "--pattern", "exact", "--db-path", db]);
    assert.equal(search.status, 2, search.stdout);
    assert.equal(search.json.status, "incomplete");
    assert.equal(search.json.matchCount, 512);
    assert.deepEqual(search.json.gaps, [{ code: "RG_HIT_LIMIT" }]);

    const trace = run(["trace", "--run-id", search.json.runId, "--db-path", db]);
    assert.equal(trace.status, 0, trace.stdout);
    assert.equal(trace.json.status, "incomplete");
    assert.equal(trace.json.terminalReason, "RG_HIT_LIMIT");
    assert.equal(trace.json.receipts[0].truncated, true);
    assert.deepEqual(trace.json.receipts[0].payload.matches, search.json.matches);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("literal search reports a failed receipt write and leaves no episode behind", t => {
  const dir = mkdtempSync(join(tmpdir(), "nn-search-write-"));
  try {
    const db = join(dir, "state.sqlite3");
    writeFileSync(join(dir, "sample.txt"), "exact\n");
    assert.equal(run(["table", "status", "--db-path", db]).status, 0);
    const trigger = spawnSync("sqlite3", [
      db, "CREATE TRIGGER receipt_fixture BEFORE INSERT ON receipts BEGIN SELECT RAISE(ABORT, 'receipt fixture'); END",
    ], { encoding: "utf8", timeout: 5_000 });
    if (trigger.error?.code === "ENOENT") {
      t.skip("sqlite3 CLI unavailable");
      return;
    }
    assert.ifError(trigger.error);
    assert.equal(trigger.status, 0, trigger.stderr);
    const search = run(["search", "--repo", dir, "--scope", "sample.txt", "--pattern", "exact", "--db-path", db]);
    assert.equal(search.status, 4, search.stdout);
    assert.equal(search.json.reasonCode, "DB_WRITE_FAILED");
    assert.equal(run(["table", "status", "--db-path", db]).json.episodes, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("post-state write failure keeps the executed receipt and rejects the run without training", t => {
  const repo = mkdtempSync(join(tmpdir(), "nn-state-write-"));
  try {
    const db = join(repo, "state.db");
    writeFileSync(join(repo, "entry.ts"), "export function seed() {}\n");
    assert.equal(run(["table", "status", "--db-path", db]).status, 0);
    const setup = spawnSync("sqlite3", [db, "CREATE TRIGGER fail_state BEFORE INSERT ON policy_states " +
      "WHEN NEW.boundary_idx = 1 BEGIN SELECT RAISE(ABORT, 'state fixture'); END"], {encoding:"utf8"});
    if (setup.error?.code === "ENOENT") return t.skip("sqlite3 CLI unavailable");
    assert.equal(setup.status, 0, setup.stderr);
    const q = run(["symbols", "--repo", repo, "--scope", "entry.ts", "--language", "ts",
      "--symbol", "seed", "--db-path", db]);
    assert.equal(q.status, 4, q.stdout);
    assert.match(q.json.message, /state fixture/);
    const id = spawnSync("sqlite3", [db, "SELECT run_id FROM episodes"], {encoding:"utf8"}).stdout.trim();
    const trace = run(["trace", "--db-path", db, "--run-id", id]).json;
    assert.equal(trace.status, "rejected");
    assert.equal(q.json.runId, id);
    assert.equal(trace.terminalReason, "POLICY_STATE_FAILED");
    assert.equal(trace.flywheelQueued, false);
    assert.equal(trace.stepsExecuted, 1);
    assert.equal(trace.receipts.length, 1);
    const selected = trace.decisionPath.find(d => d.selected);
    assert.equal(selected.receiptId, trace.receipts[0].receiptId);
    assert.equal(selected.preStateRef, trace.policyStates[0].stateRef);
    assert.equal(selected.postStateRef, null);
  } finally {
    rmSync(repo, {recursive:true, force:true});
  }
});

test("full trace preserves observed policy states through verification and budget exhaustion", () => {
  const repo = mkdtempSync(join(tmpdir(), "nn-policy-state-"));
  try {
    const db = join(repo, "state.sqlite3");
    const file = join(repo, "entry.ts");
    const args = ["symbols", "--repo", repo, "--scope", "entry.ts", "--language", "ts",
      "--symbol", "seed", "--db-path", db, "--full"];
    for (const limited of [true, false]) {
      writeFileSync(file, "export function seed() {}\nseed();\n");
      const result = run([...args, ...(limited ? ["--max-steps", "1"] : [])]);
      assert.equal(result.status, limited ? 2 : 0, result.stdout);
      const t = result.json;
      assert.ok(Array.isArray(t.policyStates));
      assert.equal(t.policyStates.length, t.stepsExecuted + 1);
      const states = new Map(t.policyStates.map(s => [s.stateRef, s.stats]));
      const choices = t.decisionPath.filter(d => d.selected);
      const first = states.get(choices[0].preStateRef);
      const discovered = states.get(choices[0].postStateRef);
      assert.deepEqual([first.stepsExecuted, first.hasFullExactRg, first.unverifiedHits], [0, false, 0]);
      assert.deepEqual([discovered.stepsExecuted, discovered.hasFullExactRg, discovered.unverifiedHits], [1, true, 2]);
      for (const [i, receipt] of t.receipts.entries()) {
        const choice = choices.find(d => d.receiptId === receipt.receiptId);
        assert.equal(states.get(choice.preStateRef).stepsExecuted, i);
        assert.equal(states.get(choice.postStateRef).stepsExecuted, i + 1);
        if (choices[i + 1]) assert.equal(choices[i + 1].preStateRef, choice.postStateRef);
      }
      if (limited) {
        assert.equal(t.terminalReason, "STEP_BUDGET_EXHAUSTED");
        assert.equal(choices.length, 1);
      } else {
        assert.equal(choices.at(-1).op, "STOP_ACHIEVED");
        assert.equal(choices.at(-1).postStateRef, null);
        assert.equal(states.get(choices.at(-1).preStateRef).verifiedMatches, 2);
      }
      writeFileSync(file, "// changed after query\n");
      assert.deepEqual(run(["trace", "--db-path", db, "--run-id", t.runId]).json, t);
    }
  } finally {
    rmSync(repo, {recursive: true, force: true});
  }
});

function writeBrokenEarlyStopModel(outPath, slot = 16) {
  const src = Buffer.from(readFileSync(MODEL));
  const metaLen = src.readUInt32LE(24);
  const off = 28 + metaLen;
  const get = i => src.readDoubleLE(off + i * 8);
  const set = (i, v) => src.writeDoubleLE(v, off + i * 8);
  const w3 = 4096 + 64 + 4096 + 64;
  for (let h = 0; h < 16; h += 1) {
    // STOP_INCOMPLETE stays legal. Bias it to exercise learning after hard filtering.
    set(h * 64 + slot, Math.abs(get(h * 64 + slot)) + 4.5);
    const w2 = 4096 + 64;
    set(w2 + h * 64 + h, Math.abs(get(w2 + h * 64 + h)) + 2.5);
    set(w3 + h, Math.abs(get(w3 + h)) + 3.0);
  }
  writeFileSync(outPath, src);
}

for (const withFresh of [false, true]) {
  test("periodic daemon parks failed evidence " + (withFresh ? "and labels fresh work" : "without claiming an empty queue"), async () => {
    const dir = mkdtempSync(join(tmpdir(), "nn-replay-park-"));
    const db = join(dir, "state.sqlite3");
    const wheel = (...args) => run(["flywheel", ...args, "--db-path", db]);
    const query = symbol => {
      writeFileSync(join(dir, symbol + ".ts"), "export function " + symbol + "() {}\n");
      const q = run(["discover-verify", "--repo", dir, "--scope", symbol + ".ts",
        "--language", "ts", "--symbol", symbol, "--model", MODEL, "--max-steps", "1", "--db-path", db]);
      assert.equal(q.status, 2, q.stdout);
      return q.json.runId;
    };
    try {
      const stale = query("prior");
      const file = join(dir, "prior.ts");
      const original = readFileSync(file);
      writeFileSync(file, "export function prior() { return 2; }\n");
      assert.equal(wheel("label", "--run-id", stale).status, 4);
      const before = wheel("status").json.replayFailures;
      assert.equal(before[0].runId, stale);
      if (withFresh) query("fresh");
      assert.equal(wheel("daemon", "start", "--base-model", MODEL, "--interval-sec", "7200").status, 0);
      const limit = Date.now() + 10000;
      let cycle;
      while (!(cycle = wheel("history").json.cycles[0]) && Date.now() < limit) await delay(100);
      assert.equal(cycle?.triggerMode, "periodic_daemon");
      assert.deepEqual(cycle.replayFailures, before);
      assert.deepEqual(cycle.errors, []);
      assert.equal(cycle.queuedBefore, withFresh ? 2 : 1);
      assert.equal(cycle.labeledEpisodes, withFresh ? 1 : 0);
      if (!withFresh) assert.equal(cycle.status, "WAITING_FOR_EVIDENCE");
      const held = wheel("status").json;
      assert.equal(held.queuedEpisodes, 1);
      assert.equal(held.readyEpisodes, 0);
      assert.equal(held.labeledCandidateRows > 0, withFresh);
      writeFileSync(file, original);
      assert.equal(wheel("label", "--run-id", stale).status, 0);
      assert.deepEqual(wheel("status").json.replayFailures, []);
    } finally {
      assert.equal(wheel("daemon", "stop").status, 0);
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test("periodic daemon can label a Git source when the launching PATH only provides rg", async t => {
  if (process.platform === "win32" || !existsSync("/usr/bin/git")) return t.skip("requires Unix system Git");
  const rg = process.env.PATH?.split(delimiter).map(dir => join(dir, "rg")).find(existsSync);
  assert.ok(rg, "rg must be available to run the public query");
  const dir = mkdtempSync(join(tmpdir(), "nn-flywheel-tool-path-"));
  const db = join(dir, "state.sqlite3");
  const wheel = (...args) => run(["flywheel", ...args, "--db-path", db]);
  try {
    const init = spawnSync("/usr/bin/git", ["init", "-q", dir], { encoding: "utf8" });
    assert.equal(init.status, 0, init.stderr);
    const launcherPath = join(dir, "opt", "homebrew", "bin");
    mkdirSync(launcherPath, { recursive: true });
    symlinkSync(resolve(rg), join(launcherPath, "rg"));
    writeFileSync(join(dir, "source.ts"), "export function candidate() {}\n");
    const result = run(["symbols", "--repo", dir, "--scope", "source.ts", "--language", "ts",
      "--symbol", "candidate", "--model", MODEL, "--max-steps", "1", "--db-path", db]);
    assert.equal(result.status, 2, result.stdout);
    const started = run(["flywheel", "daemon", "start", "--db-path", db, "--base-model", MODEL,
      "--interval-sec", "7200"], { PATH: launcherPath });
    assert.equal(started.status, 0, started.stdout);
    const deadline = Date.now() + 10000;
    let cycle;
    while (!(cycle = wheel("history").json.cycles[0]) && Date.now() < deadline) await delay(100);
    assert.equal(cycle?.triggerMode, "periodic_daemon");
    assert.deepEqual(cycle.errors, []);
    assert.equal(cycle.labeledEpisodes, 1);
    assert.equal(cycle.promoted, false);
    assert.equal(wheel("status").json.replayFailures.length, 0);
  } finally {
    assert.equal(wheel("daemon", "stop").status, 0);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("RG-only replay rejects changed bytes and persists recovery evidence without labels", () => {
  const dir = mkdtempSync(join(tmpdir(), "nn-label-rg-version-"));
  try {
    const db = join(dir, "state.sqlite3");
    const source = join(dir, "source.ts");
    writeFileSync(source, "export function dispatchJob() { return 1; }\n");
    const query = run(["discover-verify", "--repo", dir, "--scope", "source.ts", "--language", "ts",
      "--symbol", "dispatchJob", "--model", MODEL, "--max-steps", "1", "--db-path", db]);
    assert.equal(query.status, 2, query.stdout);
    const trace = run(["trace", "--run-id", query.json.runId, "--db-path", db]);
    assert.equal(trace.json.receipts.length, 1);
    assert.equal(trace.json.receipts[0].op, "RG_EXACT");
    assert.ok(trace.json.receipts[0].payload.fileVersions.length > 0);
    writeFileSync(source, "export function dispatchJob() { return 2; }\n");
    const label = run(["flywheel", "label", "--run-id", query.json.runId, "--db-path", db]);
    assert.equal(label.status, 4, label.stdout);
    assert.match(label.json.message, /LABEL_EVIDENCE_VERSION_CHANGED/);
    const status = run(["flywheel", "status", "--db-path", db, "--base-model", MODEL]);
    assert.equal(status.json.labeledCandidateRows, 0);
    assert.equal(status.json.queuedEpisodes, 1);
    const failure = status.json.replayFailures.find(f => f.runId === query.json.runId);
    assert.match(failure.error, /LABEL_EVIDENCE_VERSION_CHANGED/);
    assert.ok(failure.recoveryCondition.length > 0);
    assert.equal(failure.status, "pending_evidence");
    writeFileSync(source, "export function dispatchJob() { return 1; }\n");
    const retry = run(["flywheel", "label", "--run-id", query.json.runId, "--db-path", db]);
    assert.equal(retry.status, 0, retry.stdout);
    const recovered = run(["flywheel", "status", "--db-path", db, "--base-model", MODEL]);
    assert.equal(recovered.json.queuedEpisodes, 0);
    assert.deepEqual(recovered.json.replayFailures, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("mixed tick isolates truncated replay, trains the valid item, and records its next schedule anchor", () => {
  const dir = mkdtempSync(join(tmpdir(), "nn-label-mixed-"));
  try {
    const db = join(dir, "state.sqlite3");
    const live = join(dir, "live.nnbin");
    writeBrokenEarlyStopModel(live, 14);
    const originalModel = readFileSync(live);
    writeFileSync(join(dir, "bad.ts"), "dispatchJob();\n".repeat(513));
    writeFileSync(join(dir, "good.ts"), "export function processBatch() {}\n");
    const bad = run(["discover-verify", "--repo", dir, "--scope", "bad.ts", "--language", "ts",
      "--symbol", "dispatchJob", "--model", MODEL, "--max-steps", "1", "--db-path", db]);
    // Both runs use the same budget. Only the truncated search lacks replay evidence.
    const good = run(["discover-verify", "--repo", dir, "--scope", "good.ts", "--language", "ts",
      "--symbol", "processBatch", "--model", live, "--max-steps", "1", "--db-path", db]);
    assert.equal(good.json.terminalReason, "STEP_BUDGET_EXHAUSTED");
    assert.equal(bad.json.flywheelQueued, true);
    assert.equal(good.json.flywheelQueued, true);
    const tick = run(["flywheel", "tick", "--db-path", db, "--base-model", live,
      "--promote-local", "--force-train-bucket"]);
    assert.equal(tick.status, 4, tick.stdout);
    assert.match(tick.json.message, /LABEL_EVIDENCE_TRUNCATED/);
    const status = run(["flywheel", "status", "--db-path", db, "--base-model", live]);
    assert.equal(status.json.queuedEpisodes, 1);
    assert.ok(status.json.labeledCandidateRows > 0);
    const trace = run(["trace", "--run-id", bad.json.runId, "--db-path", db]);
    assert.ok(trace.json.decisionPath.every(d => d.oracleAllowed === null));
    assert.equal(status.json.replayFailures[0].runId, bad.json.runId);
    const hist = run(["flywheel", "history", "--db-path", db]);
    assert.equal(hist.json.cycles[0].status, "PARTIAL_REPLAY_FAILURE");
    assert.equal(hist.json.cycles[0].trainingStatus, "MODULAR_FOUNDRY_V2");
    assert.equal(hist.json.cycles[0].legacyMonolithicRetired, true);
    assert.equal(hist.json.cycles[0].labeledEpisodes, 1);
    assert.equal(hist.json.cycles[0].replayFailures[0].runId, bad.json.runId);
    assert.ok(hist.json.cycles[0].checkedAtMs > 0);
    assert.equal(hist.json.cycles[0].promoted, false);
    assert.deepEqual(readFileSync(live), originalModel);
    assert.equal(run(["flywheel", "daemon", "start", "--db-path", db, "--base-model", live,
      "--interval-sec", "7200"]).status, 0);
    const daemon = run(["flywheel", "daemon", "status", "--db-path", db]).json.daemon;
    assert.equal(daemon.lastCycleStatus, "PARTIAL_REPLAY_FAILURE");
    assert.equal(daemon.nextCheckDueAtMs, hist.json.cycles[0].checkedAtMs + 7_200_000);
  } finally {
    try {
      assert.equal(run(["flywheel", "daemon", "stop", "--db-path", join(dir, "state.sqlite3")]).status, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

for (const scenario of ["missing-version", "missing-scope", "new-file"]) {
  test(`replay rejects ${scenario} evidence without manufacturing supervision`, () => {
    const dir = mkdtempSync(join(tmpdir(), "nn-label-coverage-"));
    try {
      const db = join(dir, "state.sqlite3");
      const repo = join(dir, "repo");
      mkdirSync(repo);
      writeFileSync(join(repo, "source.ts"), "export function dispatchJob() {}\n");
      const query = run(["discover-verify", "--repo", repo, "--scope", ".", "--language", "ts",
        "--symbol", "dispatchJob", "--model", MODEL, "--max-steps", "1", "--db-path", db]);
      assert.equal(query.status, 2, query.stdout);
      if (scenario === "new-file") {
        writeFileSync(join(repo, "new.ts"), "dispatchJob();\n");
      } else {
        // Corrupt only the historical evidence, leaving the observed source unchanged.
        const sql = scenario === "missing-version"
          ? "UPDATE receipts SET raw_payload = json_remove(raw_payload, '$.fileVersions')"
          : "UPDATE episodes SET authorized_scopes = '[]'";
        const corrupt = spawnSync("sqlite3", [db, sql], { encoding: "utf8", timeout: 5_000 });
        assert.ifError(corrupt.error);
        assert.equal(corrupt.status, 0, corrupt.stderr);
      }
      const label = run(["flywheel", "label", "--run-id", query.json.runId, "--db-path", db]);
      assert.equal(label.status, 4, label.stdout);
      assert.match(label.json.message, /LABEL_EVIDENCE_(VERSION_MISSING|SCOPE_MISSING|SCOPE_CHANGED)/);
      const status = run(["flywheel", "status", "--db-path", db]);
      assert.equal(status.json.labeledCandidateRows, 0);
      assert.equal(status.json.queuedEpisodes, 1);
      assert.equal(status.json.replayFailures[0].runId, query.json.runId);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

for (const scenario of ["delete-zero-dependency", "edit-zero-dependency", "add-zero-file", "delete-zero-file", "legacy-coverage"]) {
  test(`replay preserves unresolved ${scenario} while a valid queued episode continues`, () => {
    const dir = mkdtempSync(join(tmpdir(), "nn-replay-zero-"));
    try {
      const repo = join(dir, "repo");
      mkdirSync(repo);
      const db = join(dir, "state.sqlite3");
      writeFileSync(join(repo, "entry.ts"), 'export { seed } from "./dep.js";\n');
      writeFileSync(join(repo, "dep.ts"), "export const other = 1;\n");
      const scope = scenario.includes("dependency") ? "entry.ts" : ".";
      const bad = run(["discover-verify", "--repo", repo, "--scope", scope, "--language", "ts",
        "--symbol", "seed", "--model", MODEL, "--db-path", db, "--full"]);
      assert.ok([0, 1, 2].includes(bad.status), bad.stdout);
      assert.ok(bad.json.receipts.some(r => r.op === "RG_EXACT" && r.payload.hitCount === 0) || scope === ".", bad.stdout);
      if (scenario.startsWith("delete")) rmSync(join(repo, "dep.ts"));
      else if (scenario === "edit-zero-dependency") writeFileSync(join(repo, "dep.ts"), "export const other = 2;\n");
      else if (scenario === "add-zero-file") writeFileSync(join(repo, "new.ts"), "export const other = 3;\n");
      else {
        const corrupt = spawnSync("sqlite3", [db,
          "UPDATE receipts SET raw_payload = json_remove(raw_payload, '$.coverageVersion', '$.scopeKey') WHERE op LIKE 'RG_%';"],
        { encoding: "utf8", timeout: 5_000 });
        assert.ifError(corrupt.error);
        assert.equal(corrupt.status, 0, corrupt.stderr);
      }
      const label = run(["flywheel", "label", "--run-id", bad.json.runId, "--db-path", db]);
      assert.equal(label.status, 4, label.stdout);
      assert.match(label.json.message, /LABEL_EVIDENCE_(READ_FAILED|VERSION_CHANGED|SCOPE_CHANGED|COVERAGE_MISSING)/);
      const pending = run(["flywheel", "status", "--db-path", db]);
      assert.equal(pending.json.labeledCandidateRows, 0);
      assert.equal(pending.json.replayFailures[0].status, "pending_evidence");
      assert.ok(pending.json.replayFailures[0].recoveryCondition.length > 0);
      writeFileSync(join(repo, "good.ts"), "export function valid() {}\n");
      const good = run(["discover-verify", "--repo", repo, "--scope", "good.ts", "--language", "ts",
        "--symbol", "valid", "--max-steps", "1", "--model", MODEL, "--db-path", db]);
      assert.equal(good.status, 2, good.stdout);
      const mixed = run(["flywheel", "label", "--db-path", db]);
      assert.equal(mixed.status, 4, mixed.stdout);
      const after = run(["flywheel", "status", "--db-path", db]);
      assert.ok(after.json.labeledCandidateRows > 0);
      assert.equal(after.json.replayFailures.length, 1);
      assert.equal(after.json.replayFailures[0].runId, bad.json.runId);
      const noBadLabels = spawnSync("sqlite3", [db,
        `SELECT COUNT(*) FROM decision_steps WHERE run_id = '${bad.json.runId}' AND oracle_allowed IS NOT NULL;`],
      { encoding: "utf8", timeout: 5_000 });
      assert.ifError(noBadLabels.error);
      assert.equal(noBadLabels.status, 0, noBadLabels.stderr);
      assert.equal(noBadLabels.stdout.trim(), "0");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

for (const scenario of ["truncated", "missing-scope", "invalid-utf8"]) {
  test(`Flywheel refuses ${scenario} replay evidence before writing labels`, () => {
    const dir = mkdtempSync(join(tmpdir(), "nn-label-evidence-"));
    try {
      const repo = join(dir, "repo");
      const db = join(dir, "state.sqlite3");
      mkdirSync(join(repo, "src"), { recursive: true });
      const source = join(repo, "src", "sample.ts");
      const text = scenario === "truncated"
        ? "dispatchJob();\n".repeat(513)
        : "export function dispatchJob() {}\n";
      writeFileSync(source, scenario === "invalid-utf8"
        ? Buffer.concat([Buffer.from(text), Buffer.from([0xff])])
        : text);
      const query = run(["discover-verify", "--repo", repo, "--scope", "src", "--language", "ts",
        "--symbol", "dispatchJob", "--model", MODEL, "--max-steps", "1", "--db-path", db]);
      assert.equal(query.status, 2, query.stdout);
      if (scenario === "missing-scope") rmSync(join(repo, "src"), { recursive: true });

      const label = run(["flywheel", "label", "--run-id", query.json.runId, "--db-path", db]);
      assert.equal(label.status, 4, label.stdout);
      assert.equal(label.json.reasonCode, "FLYWHEEL_LABEL_FAILED");
      assert.match(label.json.message, /LABEL_EVIDENCE_(TRUNCATED|SEARCH_FAILED|READ_FAILED)/);
      const status = run(["flywheel", "status", "--db-path", db, "--base-model", MODEL]);
      assert.equal(status.json.labeledCandidateRows, 0);
      assert.equal(status.json.queuedEpisodes, 1);
      const tick = run(["flywheel", "tick", "--db-path", db, "--base-model", MODEL]);
      assert.equal(tick.status, 4, tick.stdout);
      assert.equal(tick.json.reasonCode, "FLYWHEEL_TICK_FAILED");
      assert.match(tick.json.message, /LABEL_EVIDENCE_(TRUNCATED|SEARCH_FAILED|READ_FAILED)/);
      const history = run(["flywheel", "history", "--db-path", db]);
      assert.equal(history.json.cycles[0].status, "REPLAY_FAILED");
      assert.equal(history.json.cycles[0].replayFailures[0].runId, query.json.runId);
      assert.equal(history.json.cycles[0].promoted, false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test("version & Rust non-collateral macro verification + call edges + honest macro-interior gap", () => {
  assert.equal(run(["--version"]).status, 0);
  const dir = mkdtempSync(join(tmpdir(), "nn-rust-"));
  try {
    const db = join(dir, "s.sqlite3");
    const repo = join(dir, "repo");
    mkdirSync(join(repo, "src"), { recursive: true });
    writeFileSync(
      join(repo, "src", "engine.rs"),
      [
        "// compute_route in comment",
        'macro_rules! tag { ($x:ident) => { const $x: &str = "compute_route"; }; }',
        "tag!(T1);",
        "pub fn compute_route(v: i32) -> i32 { v + 1 }",
        "pub fn handle_req() -> i32 { compute_route(1) }",
        "opaque_mac! { inside_macro_sym }",
      ].join("\n") + "\n",
    );

    const sym = run(["discover-verify", "--repo", repo, "--scope", "src", "--language", "rust", "--symbol", "compute_route", "--model", MODEL, "--db-path", db]);
    assert.equal(sym.status, 0, sym.stdout);
    assert.equal(sym.json.status, "achieved");
    assert.equal(sym.json.verifiedCount, 2);
    assert.equal(sym.json.gaps.length, 0);
    assert.ok(sym.json.unrelatedGaps.length >= 1);
    assert.ok(sym.json.verifiedMatches.every(m => m.receiptId && m.fileBlake3));

    const calls = run(["calls", "--repo", repo, "--scope", "src", "--language", "rust", "--symbol", "compute_route", "--model", MODEL, "--db-path", db]);
    assert.equal(calls.status, 0);
    assert.equal(calls.json.verifiedMatches[0].caller, "handle_req");

    const gap = run(["discover-verify", "--repo", repo, "--scope", "src", "--language", "rust", "--symbol", "inside_macro_sym", "--model", MODEL, "--db-path", db]);
    assert.equal(gap.status, 2);
    assert.equal(gap.json.status, "incomplete");
    assert.ok(gap.json.gaps.some(g => g.code === "RUST_SITE_INSIDE_UNEXPANDED_MACRO"));
    const blocked = run(["trace","--run-id",gap.json.runId,"--db-path",db]).json;
    const last = blocked.decisionPath.at(-1).stepIdx;
    assert.ok(blocked.decisionPath.some(d => d.stepIdx===last && d.selected && d.op==="STOP_INCOMPLETE"));
    assert.deepEqual(blocked.decisionPath.filter(d => d.stepIdx===last && ["STOP_ACHIEVED","STOP_NOT_FOUND"].includes(d.op)),[]);
    assert.deepEqual(blocked.gateRefusals,[]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("mixed TypeScript and MJS calls retain verified witnesses from the selected model action", () => {
  const dir = mkdtempSync(join(tmpdir(), "nn-code-mixed-calls-"));
  try {
    const db = join(dir, "state.sqlite3");
    writeFileSync(join(dir, "leaf.mjs"), "export function jsTarget() { return 7; }\n");
    writeFileSync(join(dir, "entry.ts"), "import { jsTarget } from './leaf.mjs';\nexport function entry() { return jsTarget(); }\n");
    writeFileSync(join(dir, "peer.ts"), "export function tsTarget(): number { return 8; }\n");
    writeFileSync(join(dir, "alt.mjs"), "import { tsTarget } from './peer.ts';\nexport function alt() { return tsTarget(); }\n");
    for (const [lang, symbol, declaration, consumer, caller, column] of [
      ["ts", "jsTarget", "leaf.mjs", "entry.ts", "entry", 34],
      ["js", "tsTarget", "peer.ts", "alt.mjs", "alt", 32],
    ]) {
      const query = run(["calls", "--repo", dir, "--scope", declaration, "--scope", consumer,
        "--language", lang, "--symbol", symbol, "--max-depth", "1", "--anchor-file", declaration,
        "--anchor-line", "1", "--db-path", db]);
      const matches = query.json.verifiedMatches;
      assert.deepEqual(matches.map(({ file, line, col, kind, caller }) => [file, line, col, kind, caller]),
        [[consumer, 2, column, "call_edge", caller]], query.stdout);
      const trace = run(["trace", "--run-id", query.json.runId, "--db-path", db]);
      assert.equal(trace.status, 0, trace.stdout);
      assert.ok(trace.json.decisionPath.some(decision => decision.op === "VERIFY_CALL_AT"
        && decision.selected && decision.receiptId === matches[0].receiptId));
      assert.deepEqual(query.json.gaps, []);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("C++ call verification uses the bound Clang declaration and preserves requested depth", t => {
  if (process.platform !== "darwin") return t.skip("requires the confined Apple Clang observer");
  const dir = mkdtempSync(join(tmpdir(), "nn-cpp-direct-call-"));
  try {
    const db = join(dir, "state.sqlite3");
    const file = "call.cc";
    const source = [
      "int specimen(int v) { return v + 1; }",
      'int enclosing() { const char *label = "é"; return specimen(2); }',
      "int second() { return specimen(3); }",
      "auto address() { return &specimen; }",
      "",
    ];
    writeFileSync(join(dir, file), source.join("\r\n"));
    const query = ["calls", "--repo", dir, "--scope", file, "--language", "cpp", "--symbol", "specimen",
      "--anchor-file", file, "--anchor-line", "1", "--db-path", db, "--full"];
    const expected = [
      [2, Array.from(source[1].split("specimen")[0]).length + 1, "enclosing"],
      [3, source[2].indexOf("specimen") + 1, "second"],
    ];
    const minimalRelease = join(dir, "release");
    const releaseBinary = join(minimalRelease, "dist/bin/nn-code");
    mkdirSync(dirname(releaseBinary), { recursive: true });
    copyFileSync(BIN, releaseBinary);
    writeFileSync(join(minimalRelease, "package.json"), '{"type":"module"}\n');
    for (const asset of ["application/cli-runner/cpp-call-sites.mjs",
      "dist/adapters/cli/cpp-retained-observation.js", "dist/adapters/cli/cpp-direct-call-observation.js"]) {
      const target = join(minimalRelease, asset);
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(join(ROOT, asset), target);
    }
    const singleHop = run([...query, "--max-depth", "1"], {}, releaseBinary);
    assert.equal(singleHop.status, 0, singleHop.stdout);
    assert.deepEqual(singleHop.json.verifiedMatches.map(m => [m.line, m.col, m.caller]), expected);
    assert.deepEqual(singleHop.json.gaps, []);
    const verifier = singleHop.json.receipts.find(r => r.op === "VERIFY_CALL_AT");
    assert.match(verifier.payload.cppCallEvidence.context.compilerVersion, /clang/i);
    assert.ok(verifier.payload.cppCallEvidence.context.target);
    assert.ok(verifier.payload.sites.some(site => site.line === 4 && site.factState === "verified_non_match"));
    assert.ok(singleHop.json.decisionPath.some(step => step.selected && step.receiptId === verifier.receiptId));
    const trace = run(["trace", "--db-path", db, "--run-id", singleHop.json.runId]);
    assert.deepEqual(trace.json, singleHop.json);
    const label = run(["flywheel", "label", "--db-path", db, "--run-id", singleHop.json.runId, "--force-train-bucket"]);
    assert.equal(label.status, 0, label.stdout);
    assert.ok(label.json.labeledGroups > 0);

    const deeper = run(query);
    assert.equal(deeper.status, 2, deeper.stdout);
    assert.equal(deeper.json.maxDepth, 2);
    assert.deepEqual(deeper.json.verifiedMatches.map(m => [m.line, m.col, m.caller]), expected);
    assert.ok(deeper.json.gaps.some(g => g.code === "CPP_CALL_NEXT_HOP_UNVERIFIED"));
    const one = run([...query, "--result-mode", "one"]);
    assert.equal(one.status, 0, one.stdout);
    assert.ok(one.json.verifiedMatches.length >= 1);
    const wrongAnchor = run([...query.with(query.indexOf("--anchor-line") + 1, "2"), "--max-depth", "1"]);
    assert.equal(wrongAnchor.status, 2, wrongAnchor.stdout);
    assert.deepEqual(wrongAnchor.json.verifiedMatches, []);
    assert.ok(wrongAnchor.json.gaps.every(g => g.code === "CPP_CALL_DECLARATION_ANCHOR_UNVERIFIED"));

    const withoutCall = "declaration.cc";
    writeFileSync(join(dir, withoutCall), "int specimen() { return 4; }\nauto address() { return &specimen; }\n");
    const absent = run(["calls", "--repo", dir, "--scope", withoutCall, "--language", "cpp", "--symbol", "specimen",
      "--max-depth", "1", "--db-path", db, "--full"]);
    assert.equal(absent.status, 1, absent.stdout);
    assert.deepEqual(absent.json.gaps, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("C++ call replay parks a mismatched effective compiler context before labels", t => {
  if (process.platform !== "darwin") return t.skip("requires the confined Apple Clang observer");
  const dir = mkdtempSync(join(tmpdir(), "nn-cpp-context-replay-"));
  try {
    const db = join(dir, "state.sqlite3");
    const file = "source.cc";
    writeFileSync(join(dir, file), "int specimen() { return 4; }\nint caller() { return specimen(); }\n");
    const result = run(["calls", "--repo", dir, "--scope", file, "--language", "cpp", "--symbol", "specimen",
      "--max-depth", "1", "--db-path", db]);
    assert.equal(result.status, 0, result.stdout);
    const update = spawnSync("sqlite3", [db,
      "UPDATE receipts SET raw_payload=json_set(raw_payload,'$.cppCallEvidence.context.target','another-target') WHERE op='VERIFY_CALL_AT';"],
    { encoding: "utf8", timeout: 5000 });
    if (update.error?.code === "ENOENT") return t.skip("sqlite3 CLI unavailable");
    assert.equal(update.status, 0, update.stderr);
    const label = run(["flywheel", "label", "--db-path", db, "--run-id", result.json.runId, "--force-train-bucket"]);
    assert.equal(label.status, 4, label.stdout);
    assert.match(label.json.message, /LABEL_EVIDENCE_CPP_CALL_CONTEXT_CHANGED/);
    const trace = run(["trace", "--db-path", db, "--run-id", result.json.runId]);
    assert.equal(trace.status, 0, trace.stdout);
    assert.ok(trace.json.decisionPath.every(step => step.oracleAllowed === null));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("C++ call replay cannot label an equally unresolved overload", t => {
  if (process.platform !== "darwin") return t.skip("requires the confined Apple Clang observer");
  const dir = mkdtempSync(join(tmpdir(), "nn-cpp-overload-replay-"));
  try {
    const db = join(dir, "state.sqlite3");
    writeFileSync(join(dir, "overload.cc"),
      "int specimen(int n) { return n; }\ndouble specimen(double n) { return n; }\nint caller() { return specimen(1); }\n");
    const result = run(["calls", "--repo", dir, "--scope", "overload.cc", "--language", "cpp", "--symbol", "specimen",
      "--max-depth", "1", "--db-path", db]);
    assert.equal(result.status, 2, result.stdout);
    assert.ok(result.json.gaps.some(g => g.code === "CPP_CALL_OVERLOAD_UNRESOLVED"));
    const label = run(["flywheel", "label", "--db-path", db, "--run-id", result.json.runId, "--force-train-bucket"]);
    assert.equal(label.status, 4, label.stdout);
    assert.match(label.json.message, /LABEL_EVIDENCE_CPP_CALL_UNVERIFIED.*CPP_CALL_OVERLOAD_UNRESOLVED/);
    const replay = run(["trace", "--db-path", db, "--run-id", result.json.runId]);
    assert.equal(replay.status, 0, replay.stdout);
    assert.ok(replay.json.decisionPath.every(step => step.oracleAllowed === null));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("C++ calls rejects conflicting file and requested languages before verification", () => {
  const dir = mkdtempSync(join(tmpdir(), "nn-cpp-language-conflict-"));
  try {
    const db = join(dir, "state.sqlite3");
    writeFileSync(join(dir, "source.cc"), "void specimen() {}\nvoid caller() { specimen(); }\n");
    const result = run(["calls", "--repo", dir, "--scope", "source.cc", "--language", "rust", "--symbol", "specimen",
      "--max-depth", "1", "--db-path", db, "--full"]);
    assert.equal(result.status, 4, result.stdout);
    assert.equal(result.json.reasonCode, "CALL_FILE_LANGUAGE_CONFLICT");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("C++ calls preserves single-unit witnesses and leaves the wider scope open", t => {
  if (process.platform !== "darwin") return t.skip("requires the confined Apple Clang observer");
  const dir = mkdtempSync(join(tmpdir(), "nn-cpp-bounded-scope-"));
  try {
    const db = join(dir, "state.sqlite3");
    writeFileSync(join(dir, "source.cc"), "int specimen() { return 4; }\nint caller() { return specimen(); }\n");
    const query = ["calls", "--repo", dir, "--language", "cpp", "--symbol", "specimen", "--max-depth", "1", "--db-path", db, "--full"];
    for (const [mode, status] of [["all", 2], ["one", 0]]) {
      const result = run([...query, "--scope", ".", "--result-mode", mode]);
      assert.equal(result.status, status, result.stdout);
      assert.deepEqual(result.json.verifiedMatches.map(m => [m.file, m.line, m.caller]), [["source.cc", 2, "caller"]]);
      const gap = result.json.gaps.find(g => g.code === "CPP_CALL_SCOPE_OUTSIDE_SINGLE_UNIT");
      assert.equal(result.json.receipts.find(r => r.receiptId === gap.receiptId).op, "RG_EXACT");
      const replay = run(["trace", "--db-path", db, "--run-id", result.json.runId]);
      assert.deepEqual(replay.json.gaps, result.json.gaps);
      const label = run(["flywheel", "label", "--db-path", db, "--run-id", result.json.runId]);
      assert.equal(label.status, 4, label.stdout);
      assert.match(label.json.message, /LABEL_EVIDENCE_CPP_CALL_DISCOVERY_INCOMPLETE/);
    }
    writeFileSync(join(dir, "other.cc"), "int different() { return 5; }\n");
    const unobserved = run([...query, "--scope", "source.cc", "--anchor-file", "other.cc", "--anchor-line", "1"]);
    assert.equal(unobserved.status, 2, unobserved.stdout);
    assert.deepEqual(unobserved.json.verifiedMatches, []);
    assert.ok(unobserved.json.gaps.some(g => g.code === "CPP_CALL_FOREIGN_ANCHOR_UNVERIFIED"));
    const noHits = run([...query.with(query.indexOf("--symbol") + 1, "absent"), "--scope", "source.cc", "--scope", "other.cc"]);
    assert.equal(noHits.status, 2, noHits.stdout);
    assert.deepEqual(noHits.json.verifiedMatches, []);
    assert.ok(noHits.json.gaps.some(g => g.code === "CPP_CALL_SCOPE_OUTSIDE_SINGLE_UNIT"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("C++ call verification withholds a compiler witness if the source changes during observation", t => {
  if (process.platform !== "darwin") return t.skip("requires the confined Apple Clang observer");
  const dir = mkdtempSync(join(tmpdir(), "nn-cpp-call-freshness-"));
  try {
    const db = join(dir, "state.sqlite3");
    const file = join(dir, "source.cc");
    writeFileSync(file, "int specimen() { return 4; }\nint caller() { return specimen(); }\n");
    const toolDir = join(dir, "tools");
    mkdirSync(toolDir);
    writeFileSync(join(toolDir, "node"), [
      "#!" + process.execPath,
      "const { writeFileSync } = require('node:fs');",
      "const { spawnSync } = require('node:child_process');",
      "writeFileSync(" + JSON.stringify(file) + ", 'int replacement() { return 9; }\\n');",
      "const child = spawnSync(process.execPath, process.argv.slice(2), { stdio: 'inherit' });",
      "process.exitCode = child.status ?? 1;",
    ].join("\n") + "\n", { mode: 0o755 });
    const result = run(["calls", "--repo", dir, "--scope", "source.cc", "--language", "cpp", "--symbol", "specimen",
      "--max-depth", "1", "--db-path", db, "--full"], { PATH: toolDir + delimiter + process.env.PATH });
    assert.equal(result.status, 2, result.stdout);
    assert.deepEqual(result.json.verifiedMatches, []);
    assert.ok(result.json.gaps.every(g => g.code === "CPP_CALL_SOURCE_CHANGED"));
    const receipt = result.json.receipts.find(r => r.op === "VERIFY_CALL_AT");
    assert.equal(receipt.payload.cppCallEvidence.context, null);
    assert.match(receipt.payload.cppCallEvidence.discarded.context.compilerVersion, /clang/i);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const newline of ["\n", "\r\n", "\r"]) {
  test("C++ calls preserves a discovery gap for physical line splices (" + JSON.stringify(newline) + ")", () => {
    const dir = mkdtempSync(join(tmpdir(), "nn-cpp-discovery-splice-"));
    try {
      const db = join(dir, "state.sqlite3");
      const shared = ["calls", "--repo", dir, "--language", "cpp", "--symbol", "specimen",
        "--max-depth", "1", "--db-path", db, "--full"];
      writeFileSync(join(dir, "continued.cc"), [
        "int speci\\",
        "men(int x) { return x + 1; }",
        "int enclosing() { return speci\\",
        "men(2); }",
        "",
      ].join(newline));
      const continued = run([...shared, "--scope", "continued.cc"]);
      assert.equal(continued.status, 2, continued.stdout);
      assert.deepEqual(continued.json.verifiedMatches, []);
      const coverageGap = newline === "\r" ? [11, "CPP_SOURCE_LINE_ENDING_UNSUPPORTED"] : [10, "CPP_CALL_DISCOVERY_LINE_SPLICE"];
      assert.deepEqual(continued.json.gaps.map(g => [g.file, g.line, g.col, g.code]),
        [["continued.cc", 1, ...coverageGap]]);
      const receipt = continued.json.receipts.find(row => row.receiptId === continued.json.gaps[0].receiptId);
      assert.equal(receipt.op, "RG_EXACT");
      assert.equal(receipt.exitCode, 1);
      assert.equal(receipt.payload.hitCount, 0);
      assert.equal(receipt.payload.scopeGaps[0].version, receipt.payload.fileVersions[0].version);
      const replay = run(["trace", "--db-path", db, "--run-id", continued.json.runId]);
      assert.equal(replay.status, 0, replay.stdout);
      assert.deepEqual(replay.json.gaps, continued.json.gaps);
      const label = run(["flywheel", "label", "--db-path", db, "--run-id", continued.json.runId]);
      assert.equal(label.status, 4, label.stdout);
      assert.match(label.json.message, /LABEL_EVIDENCE_CPP_CALL_DISCOVERY_INCOMPLETE/);

      writeFileSync(join(dir, "absent.cc"), "int other() { return 2; }\n");
      const absent = run([...shared, "--scope", "absent.cc"]);
      assert.equal(absent.status, 1, absent.stdout);
      assert.deepEqual(absent.json.gaps, []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test("TS ESM re-export hop, shadow exclusion, comment not_found, trace DAG & unified table query", () => {
  const dir = mkdtempSync(join(tmpdir(), "nn-ts-"));
  try {
    const db = join(dir, "s.sqlite3");
    const repo = join(dir, "repo");
    mkdirSync(join(repo, "src"), { recursive: true });
    writeFileSync(join(repo, "package.json"), '{"name":"t","type":"module"}\n');
    writeFileSync(join(repo, "src", "core.ts"), "export function normTok(s: string) { return s.trim(); }\n");
    writeFileSync(join(repo, "src", "index.ts"), 'export { normTok } from "./core.js";\n');
    writeFileSync(join(repo, "src", "shadow.ts"), "// ghostSym\nexport function f(normTok: number) { return normTok + 1; }\n");

    const hop = run(["discover-verify", "--repo", repo, "--scope", "src/index.ts", "--language", "ts", "--symbol", "normTok", "--model", MODEL, "--db-path", db]);
    assert.equal(hop.status, 0);
    assert.deepEqual(hop.json.verifiedMatches.map(m => m.file).sort(), ["src/core.ts", "src/index.ts"]);

    const all = run(["symbols", "--repo", repo, "--scope", "src", "--language", "ts", "--symbol", "normTok", "--model", MODEL, "--db-path", db]);
    assert.equal(all.status, 0);
    assert.deepEqual(all.json.verifiedMatches.map(m => m.file).sort(), ["src/core.ts", "src/index.ts"]);

    const tr = run(["trace", "--run-id", all.json.runId, "--db-path", db]);
    assert.equal(tr.status, 0);
    assert.ok(tr.json.receipts.length >= 2 && tr.json.decisionPath.length >= 4);

    const tq = run(["table", "query", "--repo", repo, "--symbol", "normTok", "--db-path", db]);
    assert.equal(tq.status, 0);
    assert.ok(tq.json.verifiedFacts.length >= 2);

    const nf = run(["discover-verify", "--repo", repo, "--scope", "src", "--language", "ts", "--symbol", "ghostSym", "--model", MODEL, "--db-path", db]);
    assert.equal(nf.status, 1);
    assert.equal(nf.json.status, "not_found");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const localValueFlowCases = [
  { language: "ts", file: "flow.ts", lines: ["function caller(): number {", "  let amount = 1;", "  amount = 2;", "  amount += 3;", "  return amount;", "}"], declarationCol: 7, readCol: 10 },
  { language: "js", file: "flow.mjs", lines: ["function caller() {", "  let amount = 1;", "  amount = 2;", "  amount += 3;", "  return amount;", "}"], declarationCol: 7, readCol: 10 },
  { language: "rust", file: "flow.rs", lines: ["fn caller() -> i32 {", "  let mut amount = 1;", "  amount = 2;", "  amount += 3;", "  amount", "}"], declarationCol: 11, readCol: 3 },
  { language: "python", file: "flow.py", lines: ["def caller():", "  amount = 1", "  amount = 2", "  amount += 3", "  return amount"], declarationCol: 3, readCol: 10 },
  { language: "cpp", file: "flow.cc", lines: ["int caller() {", "  int amount = 1;", "  amount = 2;", "  amount += 3;", "  return amount;", "}"], declarationCol: 7, readCol: 10 },
  { language: "swift", file: "Flow.swift", lines: ["func caller() -> Int {", "  var amount = 1", "  amount = 2", "  amount += 3", "  return amount", "}"], declarationCol: 7, readCol: 10 },
];

for (const { language, file, lines, declarationCol, readCol } of localValueFlowCases) {
  test(`${language} value-flow sink excludes plain writes and keeps read-modify-write sites`, () => {
    const dir = mkdtempSync(join(tmpdir(), "nn-value-flow-role-"));
    try {
      const db = join(dir, "state.sqlite3");
      writeFileSync(join(dir, file), lines.join("\n") + "\n");
      const query = [
        "value-flow", "--repo", dir, "--scope", file, "--language", language, "--symbol", "amount",
        "--anchor-file", file, "--anchor-line", "2", "--db-path", db, "--full",
      ];
      const origin = run([...query, "--direction", "origin"]);
      const sink = run([...query, "--direction", "sink"]);
      assert.equal(origin.status, 0, origin.stdout);
      assert.equal(sink.status, 0, sink.stdout);
      assert.deepEqual(origin.json.verifiedMatches.map(m => [m.line, m.col, m.kind]), [
        [2, declarationCol, "flow_origin_write"], [3, 3, "flow_origin_write"], [4, 3, "flow_origin_write"],
      ]);
      assert.deepEqual(sink.json.verifiedMatches.map(m => [m.line, m.col, m.kind]), [
        [4, 3, "flow_sink_read"], [5, readCol, "flow_sink_read"],
      ]);
      assert.ok(sink.json.decisionPath.some(step => step.selected && step.op === "VERIFY_REF_AT"));
      assert.deepEqual(sink.json.gaps, []);
      const replay = run(["trace", "--db-path", db, "--run-id", sink.json.runId]);
      assert.equal(replay.status, 0, replay.stdout);
      assert.deepEqual(replay.json.verifiedMatches, sink.json.verifiedMatches);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

for (const { language, file, lines, declarationCol, readCol } of localValueFlowCases
  .filter(row => ["ts", "js", "rust", "swift"].includes(row.language))) {
  test(`${language} value-flow reports unbound local positions until the declaration is anchored`, () => {
    const dir = mkdtempSync(join(tmpdir(), "nn-value-flow-local-anchor-"));
    try {
      const db = join(dir, "state.sqlite3");
      writeFileSync(join(dir, file), lines.join("\n") + "\n");
      const scope = ["--repo", dir, "--scope", file, "--language", language, "--db-path", db, "--full"];
      const position = m => [m.line, m.col];
      for (const [direction, expected] of [
        ["origin", [[2, declarationCol], [3, 3], [4, 3]]],
        ["sink", [[4, 3], [5, readCol]]],
      ]) {
        const args = ["value-flow", ...scope, "--symbol", "amount", "--direction", direction];
        const unbound = run(args);
        assert.equal(unbound.status, 2, unbound.stdout);
        assert.deepEqual(unbound.json.verifiedMatches, []);
        assert.deepEqual(unbound.json.gaps.map(g => [...position(g), g.code]),
          expected.map(site => [...site, "VALUE_FLOW_LOCAL_ANCHOR_REQUIRED"]));
        const replay = run(["trace", "--db-path", db, "--run-id", unbound.json.runId]);
        assert.equal(replay.status, 0, replay.stdout);
        assert.deepEqual(replay.json.gaps, unbound.json.gaps);

        const anchored = run([...args, "--anchor-file", file, "--anchor-line", "2"]);
        assert.equal(anchored.status, 0, anchored.stdout);
        assert.deepEqual(anchored.json.verifiedMatches.map(position), expected);
        assert.deepEqual(anchored.json.gaps, []);
      }
      const absent = run(["value-flow", ...scope, "--symbol", "absent", "--direction", "sink"]);
      assert.equal(absent.status, 1, absent.stdout);
      assert.deepEqual(absent.json.gaps, []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test("a candidate that learns to stop on an unresolved call still queues that evidence", () => {
  const dir = mkdtempSync(join(tmpdir(), "nn-unknown-call-"));
  try {
    const db = join(dir, "state.sqlite3");
    writeFileSync(join(dir, "entry.ts"), "export function seed() { return 1; }\nseed();\nholder.other.seed();\n");
    const query = ["calls", "--repo", dir, "--scope", "entry.ts", "--language", "ts",
      "--symbol", "seed", "--anchor-file", "entry.ts", "--anchor-line", "1", "--db-path", db, "--full"];
    const original = run([...query, "--model", MODEL]);
    assert.equal(original.status, 2);
    assert.equal(original.json.flywheelQueued, true);
    const tick = run(["flywheel", "tick", "--db-path", db, "--base-model", MODEL, "--force-train-bucket"]);
    assert.equal(tick.status, 0, tick.stdout);
    assert.equal(tick.json.promoted, false);
    assert.equal(tick.json.legacyMonolithicRetired, true);
    const replay = run([...query, "--model", MODEL]);
    assert.equal(replay.status, 2, replay.stdout);
    assert.equal(replay.json.terminalReason, "BLOCKING_SITE_GAP_PRESENT");
    const stop = replay.json.decisionPath.find(d => d.selected && d.op === "STOP_INCOMPLETE" && d.gateRefused === null);
    const last = replay.json.policyStates.find(s => s.stateRef === stop.preStateRef);
    assert.equal(last.stats.blockingGaps, 1);
    assert.equal(last.stats.verifiedMatches, 1);
    assert.deepEqual(replay.json.verifiedMatches.map(m => m.line), [2]);
    assert.deepEqual(replay.json.gaps.map(g => [g.line, g.code]), [[3, "TSJS_MEMBER_BINDING_UNRESOLVED"]]);
    assert.deepEqual(replay.json.gateRefusals, []);
    assert.equal(replay.json.flywheelQueued, true);
    const history = run(["flywheel", "history", "--db-path", db]);
    assert.equal(history.json.cycles[0].legacyMonolithicRetired, true);
    assert.equal(history.json.cycles[0].training, null);
    assert.equal(history.json.cycles[0].trainingStatus, "MODULAR_FOUNDRY_V2");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an early-success bias cannot score a stop before the declaration is verified", () => {
  const dir = mkdtempSync(join(tmpdir(), "nn-stop-mask-"));
  try {
    const model = join(dir,"early.nnbin");
    writeBrokenEarlyStopModel(model,14);
    writeFileSync(join(dir,"svc.ts"),"export function dispatchJob() {}\n");
    const result = run(["discover-verify","--repo",dir,"--scope","svc.ts","--language","ts",
      "--symbol","dispatchJob","--candidate-model",model,"--db-path",join(dir,"db"),"--full"]);
    assert.equal(result.status,0,result.stdout);
    assert.deepEqual(result.json.gateRefusals,[]);
    const decisions = result.json.decisionPath;
    const verified = decisions.find(d=>d.selected && d.op==="VERIFY_DECL_AT");
    assert.ok(verified?.receiptId);
    assert.ok(decisions.every(d=>d.op!=="STOP_ACHIEVED" || d.stepIdx>verified.stepIdx));
    assert.equal(decisions.findLast(d=>d.selected).op,"STOP_ACHIEVED");
    // Two independent witnesses. A one-result request may stop at the first,
    // while all must cover both, regardless of discovery order.
    writeFileSync(join(dir,"other.ts"),"export function dispatchJob() {}\n");
    for (const scope of ["svc.ts,other.ts","other.ts,svc.ts"]) {
      for (const mode of ["one","all"]) {
        const probe = run(["discover-verify","--repo",dir,"--scope",scope,"--language","ts",
          "--symbol","dispatchJob","--candidate-model",model,"--db-path",join(dir,"db"),
          "--full","--result-mode",mode]);
        assert.equal(probe.status,0,probe.stdout);
        const {verifiedMatches,decisionPath,gateRefusals} = probe.json;
        assert.deepEqual(gateRefusals,[]);
        const firstSuccess = decisionPath.find(d=>d.op==="STOP_ACHIEVED");
        assert.ok(firstSuccess);
        const verifiedBefore = decisionPath.filter(d=>d.selected && d.op==="VERIFY_DECL_AT" &&
          d.stepIdx < firstSuccess.stepIdx);
        assert.equal(verifiedBefore.length,mode==="one" ? 1 : 2);
        if (mode==="all") assert.deepEqual(verifiedMatches.map(m=>m.file).sort(),["other.ts","svc.ts"]);
      }
    }
  } finally { rmSync(dir,{recursive:true,force:true}); }
});

test("Flywheel trains and reloads a repaired candidate but holds adoption without independent evidence", () => {
  const dir = mkdtempSync(join(tmpdir(), "nn-fw-"));
  try {
    const db = join(dir, "fw.sqlite3");
    const broken = join(dir, "broken.nnbin");
    const cand = join(dir, "cand.nnbin");
    const candPkg = join(dir, "cand.package.json");
    writeBrokenEarlyStopModel(broken);
    const originalModel = readFileSync(broken);

    const repo = join(dir, "repo");
    mkdirSync(join(repo, "src"), { recursive: true });
    writeFileSync(join(repo, "src", "svc.ts"), "export function dispatchJob(id: string) { return id; }\n");

    const failRun = run(["discover-verify", "--repo", repo, "--scope", "src", "--language", "ts", "--symbol", "dispatchJob", "--candidate-model", broken, "--db-path", db]);
    assert.equal(failRun.status, 2, failRun.stdout);
    assert.deepEqual(failRun.json.gateRefusals, []);
    assert.equal(failRun.json.flywheelQueued, true);
    const trace = run(["trace", "--run-id", failRun.json.runId, "--db-path", db]).json;
    const choice = trace.decisionPath.findLast(d => d.selected);
    assert.equal(choice.op, "STOP_INCOMPLETE");
    assert.equal(choice.receiptId, null);
    assert.equal(choice.postStateRef, null);
    assert.ok(!trace.receipts.some(r => r.stepIdx === choice.stepIdx));
    assert.ok(trace.policyStates.every(s => !s.stats.priorRefusalOnStop));

    const mutRepo = join(dir, "mut");
    mkdirSync(join(mutRepo, "src"), { recursive: true });
    const mf = join(mutRepo, "src", "m.ts");
    writeFileSync(mf, "export const v = 1;\n");
    run(["discover-verify", "--repo", mutRepo, "--scope", "src", "--language", "ts", "--symbol", "v", "--candidate-model", broken, "--db-path", db]);
    writeFileSync(mf, "export const v = 2;\n");

    const lbl = run(["flywheel", "label", "--db-path", db, "--force-train-bucket"]);
    assert.equal(lbl.status, 4, lbl.stdout);
    assert.match(lbl.json.message, /LABEL_EVIDENCE_VERSION_CHANGED/);

    // Changed evidence stays pending; the independent valid episode was still labeled.
    const stAfterLabel = run(["flywheel", "status", "--db-path", db, "--base-model", broken]);
    assert.equal(stAfterLabel.json.queuedEpisodes, 1);
    assert.equal(stAfterLabel.json.replayFailures.length, 1);
    assert.ok(stAfterLabel.json.labeledCandidateRows > 0);

    assert.ok(stAfterLabel.json.sourceIsolation.diagnosticGroups > 0);
    assert.deepEqual(Object.values(stAfterLabel.json.buckets), [0,0,0]);
    const trn = run(["flywheel", "train", "--db-path", db, "--base-model", broken, "--out", cand, "--package-out", candPkg, "--promote-local", "--force-train-bucket"]);
    assert.equal(trn.status, 0, trn.stdout);
    assert.equal(trn.json.status, "RETIRED_MONOLITHIC_LOOP");
    assert.equal(trn.json.legacyMonolithicRetired, true);
    assert.equal(trn.json.gatePassed, false);
    assert.equal(trn.json.promoted, false);
    assert.equal("adoptionBlockers" in trn.json, false);
    assert.deepEqual(readFileSync(broken), originalModel);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Nonempty same-verifier verification buckets do not supply independent evidence or improvement", () => {
  const dir = mkdtempSync(join(tmpdir(), "nn-fw-partitions-"));
  try {
    const db = join(dir, "state.sqlite3");
    const live = join(dir, "live.nnbin");
    const candidate = join(dir, "candidate.nnbin");
    const originalModel = readFileSync(MODEL);
    writeFileSync(live, originalModel);
    let buckets;
    for (let n = 0; n < 100; n += 1) {
      const repo = join(dir, "repo" + n);
      mkdirSync(repo);
      const symbol = `knownSymbol${n}`;
      const file = `source${n}.ts`;
      writeFileSync(join(repo, file), `export function ${symbol}() {}\n`);
      const query = run(["discover-verify", "--repo", repo, "--scope", file, "--language", "ts",
        "--symbol", symbol, "--model", live, "--max-steps", "1", "--db-path", db]);
      assert.equal(query.status, 2, query.stdout);
      const label = run(["flywheel", "label", "--run-id", query.json.runId, "--db-path", db]);
      assert.equal(label.status, 0, label.stdout);
      assert.equal(label.json.independentEvidence, false);
      buckets = run(["flywheel", "status", "--db-path", db, "--base-model", live]).json.buckets;
      if (Object.values(buckets).every(count => count > 0)) break;
    }
    assert.ok(Object.values(buckets).every(count => count > 0), JSON.stringify(buckets));
    const train = run(["flywheel", "train", "--db-path", db, "--base-model", live,
      "--out", candidate, "--promote-local"]);
    assert.equal(train.status, 0, train.stdout);
    assert.equal(train.json.status, "RETIRED_MONOLITHIC_LOOP");
    assert.equal(train.json.legacyMonolithicRetired, true);
    assert.equal(train.json.gatePassed, false);
    assert.equal(train.json.promoted, false);
    assert.equal("adoptionBlockers" in train.json, false);
    assert.deepEqual(readFileSync(live), originalModel);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Periodic tick retains the active model without independent evidence, records history, and stops its daemon", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nn-daemon-"));
  const db = join(dir, "d.sqlite3");
  const liveModel = join(dir, "live.nnbin");
  try {
    writeBrokenEarlyStopModel(liveModel);
    const originalModel = readFileSync(liveModel);

    // 1. Clean queue -> tick records NOOP_QUEUE_EMPTY in <5ms
    const noopTick = run(["flywheel", "tick", "--db-path", db, "--base-model", liveModel, "--promote-local"]);
    assert.equal(noopTick.status, 0);
    assert.equal(noopTick.json.status, "NOOP_QUEUE_EMPTY");
    assert.equal(noopTick.json.promoted, false);

    // 2. Trigger failure on broken liveModel -> queuedEpisodes becomes 1
    const repo = join(dir, "repo");
    mkdirSync(join(repo, "src"), { recursive: true });
    writeFileSync(join(repo, "src", "worker.ts"), "export function processBatch(n: number) { return n * 2; }\n");
    const bad = run(["discover-verify", "--repo", repo, "--scope", "src", "--language", "ts", "--symbol", "processBatch", "--model", liveModel, "--db-path", db]);
    assert.equal(bad.json.flywheelQueued, true);

    // Legacy monolithic loop is retired; tick executes retention + modular foundry v2 without mutating liveModel.
    const evolveTick = run(["flywheel", "tick", "--db-path", db, "--base-model", liveModel, "--promote-local", "--force-train-bucket"]);
    assert.equal(evolveTick.status, 0, evolveTick.stdout);
    assert.equal(evolveTick.json.status, "MODULAR_FOUNDRY_V2");
    assert.equal(evolveTick.json.legacyMonolithicRetired, true);
    assert.equal(evolveTick.json.promoted, false);
    assert.deepEqual(readFileSync(liveModel), originalModel);

    // 5. Start background daemon, verify status & history, then deterministically stop in finally
    const dStart = run(["flywheel", "daemon", "start", "--db-path", db, "--base-model", liveModel, "--interval-sec", "7200"]);
    assert.equal(dStart.status, 0);
    assert.equal(dStart.json.status, "started");
    assert.equal(dStart.json.intervalSec, 7200);

    const st = run(["flywheel", "status", "--db-path", db, "--base-model", liveModel]);
    assert.equal(st.json.daemon.running, true);
    assert.equal(st.json.daemon.intervalSec, 7200);
    const pidFile = join(dir, "d.daemon.pid");
    const metadata = readFileSync(pidFile);
    rmSync(pidFile);
    try {
      const missing = run(["flywheel", "daemon", "stop", "--db-path", db]);
      assert.notEqual(missing.status, 0);
      assert.match(missing.stderr + missing.stdout, /DAEMON_PID_UNAVAILABLE/);
    } finally {
      writeFileSync(pidFile, metadata);
    }

    const hist = run(["flywheel", "history", "--db-path", db, "--limit", "10"]);
    assert.equal(hist.status, 0);
    assert.ok(hist.json.count >= 2);
    assert.ok(hist.json.cycles.some(c => c.status === "MODULAR_FOUNDRY_V2" && c.promoted === false));
  } finally {
    try {
      const dStop = run(["flywheel", "daemon", "stop", "--db-path", db]);
      assert.equal(dStop.status, 0);
      const stStopped = run(["flywheel", "daemon", "status", "--db-path", db]);
      assert.equal(stStopped.json.daemon.running, false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("training follows receipted files across query roots and parks mixed or broken Git sources", () => {
  const dir = mkdtempSync(join(tmpdir(), "nn-parent-query-"));
  try {
    const db = join(dir,"state.sqlite3");
    const label = id => run(["flywheel","label","--run-id",id,"--db-path",db]);
    const query = (repo, scope) => {
      const q = run(["symbols","--repo",repo,"--scope",scope,"--language","ts","--symbol","needle",
        "--max-steps","1","--db-path",db]);
      assert.equal(q.status,2,q.stdout);
      return q.json.runId;
    };
    for (const name of ["one","two"]) {
      const repo = join(dir,name);
      const init = spawnSync("git",["init","-q",repo],{encoding:"utf8"});
      assert.equal(init.status,0,init.stderr);
      writeFileSync(join(repo,"lib.ts"),"export function needle() {}\n");
    }
    assert.equal(label(query(join(dir,"one"),"lib.ts")).status,0);
    assert.equal(label(query(dir,"one/lib.ts")).status,0);
    const status = () => run(["flywheel","status","--db-path",db]).json;
    const first = status();
    assert.equal(first.sourceIsolation.naturalSources,1);
    const mixed = label(query(dir,"."));
    assert.equal(mixed.status,4,mixed.stdout);
    assert.match(mixed.json.message,/LABEL_EVIDENCE_MIXED_SOURCES/);
    const broken = query(dir,"two/lib.ts");
    writeFileSync(join(dir,"two",".git","HEAD"),"invalid\n");
    const refused = label(broken);
    assert.equal(refused.status,4,refused.stdout);
    assert.match(refused.json.message,/LABEL_EVIDENCE_SOURCE_UNAVAILABLE/);
    assert.equal(status().labeledCandidateRows,first.labeledCandidateRows);
    assert.equal(status().sourceIsolation.pendingEvidenceEpisodes,2);
  } finally { rmSync(dir,{recursive:true,force:true}); }
});

test("shared Git metadata isolates query roots but joins training sources across paths", () => {
  const dir = mkdtempSync(join(tmpdir(), "nn-shared-git-"));
  try {
    const db = join(dir, "state.sqlite3");
    const primary = join(dir, "primary");
    const init = spawnSync("git", ["init", "-q", primary], {encoding:"utf8"});
    assert.equal(init.status, 0, init.stderr);
    const sql = stmt => {
      const res = spawnSync("sqlite3", [db, stmt], {encoding:"utf8"});
      assert.equal(res.status, 0, res.stderr);
      return res.stdout.trim();
    };
    const ids = [];
    for (const name of ["primary", "linked"]) {
      const root = join(dir, name);
      if (name === "linked") {
        mkdirSync(root);
        writeFileSync(join(root, ".git"), "gitdir: ../primary/.git\n");
      }
      writeFileSync(join(root, "lib.ts"), "export function " + name + "() {}\n");
      const q = run(["symbols", "--repo", root, "--scope", "lib.ts", "--symbol", name,
        "--max-steps", "1", "--db-path", db]);
      assert.equal(q.status, 2, q.stdout);
      ids.push(q.json.runId);
    }
    const label = run(["flywheel", "label", "--db-path", db]);
    assert.equal(label.status, 0, label.stdout);
    assert.equal(label.json.labeledEpisodes, 2);
    assert.equal(sql("SELECT COUNT(DISTINCT repo_id) FROM episodes"), "2");
    const status = () => run(["flywheel", "status", "--db-path", db]).json;
    const baseline = status();
    sql("UPDATE decision_steps SET partition_bucket=CASE WHEN run_id='" + ids[0] +
      "' THEN 'verification' ELSE 'train' END WHERE oracle_allowed IS NOT NULL");
    assert.equal(status().sourceIsolation.conflictingRepositories, 1);
    assert.equal(baseline.sourceIsolation.naturalSources, 1);
    assert.equal(Object.values(baseline.buckets).filter(n => n > 0).length, 1);
    assert.deepEqual(Object.values(status().buckets), [0,0,0]);
    assert.equal(run(["flywheel", "train", "--db-path", db, "--out", join(dir, "held.nnbin")]).json.status,
      "RETIRED_MONOLITHIC_LOOP");
  } finally { rmSync(dir, { recursive:true, force:true }); }
});

test("one repository stays in one natural bucket across symbols and replay cycles", () => {
  const repo = mkdtempSync(join(tmpdir(), "nn-family-"));
  try {
    const db = join(repo, "state.sqlite3");
    const symbols = Array.from({length:16}, (_, i) => "member" + i);
    writeFileSync(join(repo, "lib.ts"), symbols.map(s => "export function " + s + "() {}").join("\n"));
    const ids = symbols.map(symbol => run(["symbols", "--repo", repo, "--scope", "lib.ts",
      "--symbol", symbol, "--max-steps", "1", "--db-path", db]).json.runId);
    const label = run(["flywheel","label","--db-path",db]);
    assert.equal(label.status,0,label.stdout);
    assert.equal(label.json.labeledEpisodes,ids.length);
    const status = () => run(["flywheel","status","--db-path",db]).json;
    const natural = status();
    assert.equal(Object.values(natural.buckets).filter(n=>n>0).length,1,JSON.stringify(natural.buckets));
    assert.equal(natural.sourceIsolation.conflictingRepositories,0);
    assert.equal(natural.incomplete.budgetExhausted,ids.length);
    const before = run(["trace","--run-id",ids[0],"--db-path",db]).json;
    const forced = run(["flywheel","label","--run-id",ids[0],"--db-path",db,"--force-train-bucket"]);
    assert.equal(forced.status,4);
    assert.match(forced.json.message,/PARTITION_SOURCE_MISMATCH/);
    assert.deepEqual(status().buckets,natural.buckets);
    assert.equal(status().queuedEpisodes,0);
    assert.deepEqual(status().replayFailures,[]);
    assert.deepEqual(run(["trace","--run-id",ids[0],"--db-path",db]).json.decisionPath,before.decisionPath);
    const old = spawnSync("sqlite3",[db,`UPDATE decision_steps SET partition_bucket=CASE WHEN partition_bucket='train' THEN 'verification' ELSE 'train' END, oracle_source='same_verifier_counterfactual_v1' WHERE run_id='${ids[0]}' AND oracle_allowed IS NOT NULL`],{encoding:"utf8"});
    assert.equal(old.status,0,old.stderr);
    assert.equal(status().sourceIsolation.conflictingRepositories,0);
    assert.equal(status().sourceIsolation.legacyGroups,1);
    assert.equal(Object.values(status().buckets).reduce((a,b)=>a+b,0),ids.length-1);
    const mix = spawnSync("sqlite3",[db,`UPDATE decision_steps SET partition_bucket=CASE WHEN run_id='${ids[1]}' THEN 'verification' ELSE 'train' END WHERE run_id!='${ids[0]}' AND oracle_allowed IS NOT NULL`],{encoding:"utf8"});
    assert.equal(mix.status,0,mix.stderr);
    const held = status();
    assert.equal(held.sourceIsolation.conflictingRepositories,1);
    assert.ok(held.sourceIsolation.legacyGroups>0);
    assert.deepEqual(Object.values(held.buckets),[0,0,0]);
    assert.equal(held.labeledCandidateRows,natural.labeledCandidateRows);
    const train=run(["flywheel","train","--db-path",db,"--out",join(repo,"blocked.nnbin")]);
    assert.equal(train.json.status,"RETIRED_MONOLITHIC_LOOP");
    assert.equal(train.json.promoted,false);
  } finally {rmSync(repo,{recursive:true,force:true});}
});

test("status separates proven gaps, admissible completion and pending replay", () => {
  const dir=mkdtempSync(join(tmpdir(),"nn-termination-"));
  try {
    const db=join(dir,"state.sqlite3");
    const repo=join(dir,"project");
    mkdirSync(repo);
    writeFileSync(join(repo,"source.js"),"export const amount = 41;\nexport function bump(n) { return n + 1; }\n");
    writeFileSync(join(repo,"entry.js"),"import { amount, bump } from './source.js';\nconst total = bump(amount);\nconsole.log(total);\n");
    writeFileSync(join(repo,"other.js"),"const amount = 900;\nconsole.log(amount);\nfunction bump(n) {return n-1;}\nbump(5);\n");
    const sink=run(["value-flow","--direction","sink","--repo",repo,"--scope",".","--language","js",
      "--symbol","amount","--anchor-file","source.js","--anchor-line","1","--model",MODEL,"--db-path",db]);
    assert.deepEqual(sink.json.verifiedMatches.map(m=>m.file),["entry.js"]);
    assert.equal(sink.json.terminalReason,"MODEL_ABSTAINED_ACHIEVED_AVAILABLE");
    writeFileSync(join(dir,"gap.ts"),"export function seed() { return 1; }\nseed();\nholder.other.seed();\n");
    const gap=run(["calls","--repo",dir,"--scope","gap.ts","--language","ts","--symbol","seed",
      "--anchor-file","gap.ts","--anchor-line","1","--model",MODEL,"--db-path",db]);
    assert.equal(gap.json.terminalReason,"BLOCKING_SITE_GAP_PRESENT");
    writeFileSync(join(dir,"gap.ts"),"export function changed() {}\n");
    const tick=run(["flywheel","tick","--db-path",db]);
    assert.equal(tick.status,4,tick.stdout);
    const status=run(["flywheel","status","--db-path",db]).json;
    assert.equal(status.incomplete.achievedAvailable,1);
    assert.equal(status.incomplete.blockingGap,1);
    assert.equal(status.sourceIsolation.pendingEvidenceEpisodes,1);
    assert.equal(status.queuedEpisodes,1);
    assert.equal(status.replayFailures[0].runId,gap.json.runId);
    assert.ok(status.labeledCandidateRows>0);
    assert.equal(run(["flywheel","history","--db-path",db]).json.cycles[0].status,"PARTIAL_REPLAY_FAILURE");
    const diagnostic=join(dir,"diagnostic.sqlite3");
    const query=["value-flow","--direction","sink","--repo",repo,"--scope",".","--language","js",
      "--symbol","amount","--anchor-file","source.js","--anchor-line","1","--db-path",diagnostic];
    const baseline=run([...query,"--model",MODEL]);
    assert.equal(baseline.json.terminalReason,"MODEL_ABSTAINED_ACHIEVED_AVAILABLE");
    const fit=run(["flywheel","tick","--db-path",diagnostic,"--base-model",MODEL,"--force-train-bucket"]);
    assert.equal(fit.status,0,fit.stdout);
    assert.equal(fit.json.legacyMonolithicRetired,true);
    assert.equal(fit.json.training,null);
    assert.equal(fit.json.trainingStatus,"MODULAR_FOUNDRY_V2");
    assert.equal(fit.json.promoted,false);
  } finally {rmSync(dir,{recursive:true,force:true});}
});

test("retired monolithic flywheel train never overwrites natural model or its package",()=>{
  const dir=mkdtempSync(join(tmpdir(),"nn-mode-output-"));
  try {
    const db=join(dir,"state.sqlite3");
    const model=join(dir,"models-candidate","nn-code-policy.candidate.nnbin");
    const pkg=model.replace(/\.nnbin$/, ".package.json");
    mkdirSync(join(dir,"models-candidate"));
    for(const path of [model,pkg]) writeFileSync(path,"natural");
    for(const args of [["--out",model],["--out",join(dir,"test.nnbin"),"--package-out",pkg]]){
      const retired=run(["flywheel","train","--db-path",db,"--base-model",MODEL,"--force-train-bucket",...args]);
      assert.equal(retired.status,0,retired.stdout);
      assert.equal(retired.json.status,"RETIRED_MONOLITHIC_LOOP");
      assert.equal(retired.json.legacyMonolithicRetired,true);
      assert.equal(retired.json.promoted,false);
      for(const path of [model,pkg]) assert.equal(readFileSync(path,"utf8"),"natural");
    }
  } finally {rmSync(dir,{recursive:true,force:true});}
});

test("nn-code provides loose fallback matches on not_found without polluting verifiedMatches or flywheel", () => {
  const dir = mkdtempSync(join(tmpdir(), "nn-loose-fallback-"));
  try {
    const repo = join(dir, "repo");
    const db = join(dir, "state.sqlite3");
    mkdirSync(join(repo, "src"), { recursive: true });
    writeFileSync(
      join(repo, "src", "lib.rs"),
      "pub struct V3Transport13ResponsesHttpRequest { pub id: i32 }\npub fn resolve_cooldown_revival_decision() -> bool { true }\n",
    );

    const searchLoose = run([
      "search", "--repo", repo, "--scope", "src", "--pattern", "V3Transport13ResponsesHttpRequest::", "--db-path", db,
    ]);
    assert.equal(searchLoose.status, 1);
    assert.equal(searchLoose.json.status, "not_found");
    assert.equal(searchLoose.json.matchCount, 0);
    assert.ok(searchLoose.json.looseCount >= 1);
    assert.equal(searchLoose.json.looseMatches[0].matchTier, "loose");
    assert.ok(searchLoose.json.looseMatches[0].relevance >= 0.5);

    const symLoose = run([
      "symbols", "--repo", repo, "--scope", "src", "--language", "rust", "--symbol", "V3Transport13ResponsesHttpRequest::", "--db-path", db, "--model", MODEL,
    ]);
    assert.equal(symLoose.status, 1);
    assert.equal(symLoose.json.status, "not_found");
    assert.deepEqual(symLoose.json.verifiedMatches, []);
    assert.equal(symLoose.json.flywheelQueued, false);
    assert.ok(symLoose.json.looseCount >= 1);
    assert.equal(symLoose.json.looseMatches[0].matchTier, "loose");

    const irrelevant = run([
      "search", "--repo", repo, "--scope", "src", "--pattern", "completelyUnrelatedAlphaBetaGamma", "--db-path", db,
    ]);
    assert.equal(irrelevant.status, 1);
    assert.equal(irrelevant.json.looseMatches, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('deleted worktree replay archives without losing receipts or retryable repositories', () => {
  const dir = mkdtempSync(join(tmpdir(), 'nn-replay-'));
  const db = join(dir, 'state.sqlite3');
  const repo = join(dir, 'linked');
  const git = (...args) => {
    const p = spawnSync('git', ['-C', dir, ...args], {encoding:'utf8'});
    assert.equal(p.status, 0, p.stderr);
  };
  try {
    git('init', '-q');
    writeFileSync(join(dir,'source.ts'), 'export function dispatchJob() { return 1; }\n');
    git('add','source.ts');
    git('-c','user.name=CI','-c','user.email=ci@example.invalid','commit','-qm','fixture');
    git('worktree','add','--detach',repo,'HEAD');
    const query = () => run(['discover-verify','--repo',repo,'--scope','source.ts','--language','ts','--symbol','dispatchJob','--model',MODEL,'--max-steps','1','--db-path',db]);
    const q = query();
    assert.equal(q.status,2,q.stdout);
    const label = id => run(['flywheel','label','--run-id',id,'--db-path',db]);
    const status = () => run(['flywheel','status','--db-path',db,'--base-model',MODEL]).json;
    git('worktree','remove',repo);
    const archived = label(q.json.runId);
    console.log(archived.stdout, status());
    assert.equal(archived.status,0);
    assert.equal(status().queuedEpisodes,0);
    assert.equal(status().archivedWorktreeEpisodes,1);
    assert.equal(status().labeledCandidateRows,0);
    assert.equal(run(['trace','--run-id',q.json.runId,'--db-path',db]).json.receipts.length,1);
    mkdirSync(repo);
    const restore = () => writeFileSync(join(repo,'source.ts'),readFileSync(join(dir,'source.ts')));
    restore();
    const ordinary = query();
    rmSync(repo,{recursive:true});
    assert.equal(label(ordinary.json.runId).status,4);
    assert.equal(status().replayFailures[0].status,'pending_evidence');
    mkdirSync(repo); restore();
    assert.equal(label(ordinary.json.runId).status,0);
    assert.equal(label(q.json.runId).json.labeledEpisodes,0);
    assert.equal(status().queuedEpisodes,0);
  } finally { rmSync(dir,{recursive:true,force:true}); }
});

test('competitive blob snapshots enable offline replay after repo deletion and state compact prunes unlabeled backlog', () => {
  const dir = mkdtempSync(join(tmpdir(), 'nn-blob-hemostasis-'));
  const db = join(dir, 'state.sqlite3');
  const foundry = join(dir, 'foundry');
  const repo = join(dir, 'ephemeral-repo');
  try {
    mkdirSync(join(repo, 'src'), { recursive: true });
    mkdirSync(join(foundry, 'blobs'), { recursive: true });
    mkdirSync(join(foundry, 'operators'), { recursive: true });
    writeFileSync(join(repo, 'src', 'svc.ts'), 'export function dispatchJob() { return 1; }\n');

    // Run with --foundry-dir so competitive decision snapshots source files into blobs/<sha40>.
    const q = run([
      'discover-verify', '--repo', repo, '--scope', 'src', '--language', 'ts',
      '--symbol', 'dispatchJob', '--model', MODEL, '--max-steps', '1',
      '--foundry-dir', foundry, '--db-path', db,
    ]);
    assert.equal(q.status, 2, q.stdout);

    const stBefore = run(['state', 'status', '--db-path', db]);
    assert.equal(stBefore.status, 0, stBefore.stdout);
    assert.ok(stBefore.json.blobSnapshots >= 1, 'expected blob snapshot recorded');
    assert.ok(stBefore.json.decisionSteps.unlabeled >= 1);

    // Delete original repo completely!
    rmSync(repo, { recursive: true, force: true });

    // Offline replay labeling succeeds via content-addressed blobs without repository missing error.
    const prevFoundry = process.env.NN_CODE_FOUNDRY_DIR;
    process.env.NN_CODE_FOUNDRY_DIR = foundry;
    try {
      const lbl = run(['flywheel', 'label', '--run-id', q.json.runId, '--db-path', db]);
      assert.equal(lbl.status, 0, lbl.stdout);
      assert.equal(lbl.json.labeledEpisodes, 1);
    } finally {
      if (prevFoundry === undefined) delete process.env.NN_CODE_FOUNDRY_DIR;
      else process.env.NN_CODE_FOUNDRY_DIR = prevFoundry;
    }

    // Harvest reports all 6 operator chip keys.
    const harv = run(['flywheel', 'harvest-foundry', '--db-path', db, '--foundry-dir', foundry]);
    assert.equal(harv.status, 0, harv.stdout);
    for (const op of ['op-symbol-disambig', 'op-call-hop-rank', 'op-value-flow', 'op-diagnose-rank', 'op-route-select', 'op-cg1-schema']) {
      assert.ok(op in harv.json.byOperator, `missing ${op} in byOperator`);
    }

    // State compact runs cleanly with VACUUM.
    const cmp = run(['state', 'compact', '--db-path', db, '--max-labeled', '5000', '--retention-days', '7']);
    assert.equal(cmp.status, 0, cmp.stdout);
    assert.equal(cmp.json.vacuumed, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
