import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const native = process.env.NN_CODE_TEST_BINARY ??
  fileURLToPath(new URL("../dist/bin/nn-code", import.meta.url));

test("archive imports raw runs, deduplicates samples with lineage, and retains malformed samples for review", async t => {
  const temp = await mkdtemp(join(tmpdir(), "nn-code-sample-archive-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const logHome = join(temp, "node-home");
  const logs = join(logHome, "logs");
  const extra = join(temp, "custom-logs");
  const archive = join(temp, "archive");
  const request = { schema: "nnanything.nn-code.request-log.v1", exitCode: 0,
    argv: ["symbols", "--repo", temp, "--symbol", "find"], cwd: temp };
  const model = { modelId: "test-model", version: "1", encoderVersion: "1", packageRef: "/sample/model.json" };
  async function writeRun(root, number, vector, includeRejected = false) {
    const id = `nn-code-1-${number}`;
    const dir = join(root, id);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "request.json"), JSON.stringify({ ...request, runId: id }));
    await writeFile(join(dir, "response.json"), JSON.stringify({
      model, status: "achieved",
      groups: [{ candidates: [{ candidateRef: id, action: { kind: "read", file: "input.ts" }, vector, missingMode: [] }] }],
    }));
    const row = { schema: "nnanything.nn-code.replay-group.v1", runId: id,
      responsePointer: "/groups/0/candidates", candidateCount: 1, trainingEligible: false, goldLabel: null };
    const rows = includeRejected ? [row, { ...row, responsePointer: "/groups/1/candidates" }] : [row];
    await writeFile(join(dir, "candidates.jsonl"), rows.map(value => JSON.stringify(value)).join("\n") + "\n");
  }
  await writeRun(logs, 1, [1, 0]);
  await writeRun(extra, 2, [1, 0]);
  await writeRun(extra, 3, [0, 1], true);
  const pool = join(temp, "aggregate.jsonl");
  const orphan = JSON.stringify({ runId: "nn-code-1-4", responsePointer: "/trace/steps/1/candidateInputs" });
  await writeFile(pool, [orphan, orphan, JSON.stringify({ runId: "nn-code-1-1" })].join("\n") + "\n");
  await writeFile(join(logHome, ".nn-code-log-locations.jsonl"),
    JSON.stringify({ directory: extra, samplePool: pool }) + "\n");
  const run = (...args) => {
    const result = spawnSync("npm", ["run", "--silent", "archive:nn-code-samples", "--", "--archive-dir", archive, ...args],
      { encoding: "utf8", timeout: 15000, env: { ...process.env, NN_CODE_HOME: logHome, NN_CODE_LOG_DIR: "" } });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    return JSON.parse(result.stdout);
  };

  const first = run();
  assert.equal(first.archivedRuns, 3);
  assert.deepEqual(first.inventory, { runs: 3, samples: 2, occurrences: 3, screened: 1, pendingContext: 1 });
  const second = run("--log-dir", logs, "--log-dir", extra);
  assert.equal(second.archivedRuns, 0);
  assert.equal(second.indexedRuns, 0);
  assert.deepEqual(second.inventory, first.inventory);

  // A historical backfill rebuilt only the pointers using the response already on disk.
  const recovered = join(logs, "nn-code-1-1");
  await writeFile(join(recovered, "candidates.jsonl"), "");
  const afterRecovery = run("--log-dir", logs);
  assert.equal(afterRecovery.archivedRuns, 0);
  assert.deepEqual(afterRecovery.inventory, first.inventory);
  const responsePath = join(recovered, "response.json");
  const response = JSON.parse(await readFile(responsePath, "utf8"));
  await writeFile(responsePath, JSON.stringify({ ...response, status: "incomplete" }));
  const collision = spawnSync("python3", ["scripts/archive-nn-code-samples.py", "--archive-dir", archive, "--log-dir", logs],
    { encoding: "utf8", timeout: 15000 });
  assert.ifError(collision.error);
  assert.equal(collision.status, 1);
  assert.deepEqual(JSON.parse(collision.stdout).errors, {
    [recovered]: "run_id_collides_with_different_archive",
  });

  await rm(logs, { recursive: true });
  await rm(extra, { recursive: true });
  await rm(pool);
  const fromArchive = run("--verify");
  assert.deepEqual(fromArchive.inventory, first.inventory);
  assert.equal(fromArchive.verifiedRuns, 3);
  assert.equal((await readdir(join(archive, "runs"))).length, 3);
});

test("table receipts use the native log bundle and archive with zero candidates", async t => {
  const temp = await mkdtemp(join(tmpdir(), "nn-code-table-archive-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const home = join(temp, "home");
  const logs = join(temp, "approved-logs");
  const archive = join(temp, "archive");
  const runId = "nn-code-1234-9876";
  const request = {
    schema: "nnanything.nn-code.request-log.v1", runId, timestampMs: 1234, cwd: temp,
    argv: ["table", "query", "--repo", temp, "--file", "emoji😀.ts"],
    exitCode: 4, durationMs: 2.5, transport: "cli",
  };
  const response = { runId, status: "denied", code: "TABLE_SOCKET_ACCESS_DENIED" };
  const env = { ...process.env, NN_CODE_HOME: home, NN_CODE_LOG_DIR: logs, NN_CODE_LOG_MAX_BYTES: "50000" };
  const invoke = input => spawnSync(native, ["__store-table-log"],
    { input: JSON.stringify(input), encoding: "utf8", timeout: 15000, env });
  const saved = invoke({ request, response });
  assert.ifError(saved.error);
  assert.equal(saved.status, 0, saved.stderr || saved.stdout);
  assert.equal(saved.stdout, "");
  const savedRun = join(logs, runId);
  assert.equal(await readFile(join(savedRun, "request.json"), "utf8"), JSON.stringify(request) + "\n");
  assert.equal(await readFile(join(savedRun, "response.json"), "utf8"), JSON.stringify(response) + "\n");
  assert.equal(await readFile(join(savedRun, "candidates.jsonl"), "utf8"), "");
  const invalid = invoke({ request: { ...request, runId: "../outside" }, response });
  assert.ifError(invalid.error);
  assert.equal(invalid.status, 4, invalid.stdout);
  assert.match(invalid.stderr, /table.*run ID/i);
  const collision = invoke({ request, response: { ...response, status: "ready" } });
  assert.equal(collision.status, 4, collision.stdout);
  assert.equal(await readFile(join(savedRun, "response.json"), "utf8"), JSON.stringify(response) + "\n");

  const runArchive = (...args) => {
    const child = spawnSync("python3", ["scripts/archive-nn-code-samples.py", "--archive-dir", archive, ...args],
      { encoding: "utf8", timeout: 15000, env });
    assert.ifError(child.error);
    assert.equal(child.status, 0, child.stderr || child.stdout);
    return JSON.parse(child.stdout);
  };
  const result = runArchive();
  assert.equal(result.archivedRuns, 1);
  assert.equal(result.indexedRuns, 1);
  assert.deepEqual(result.inventory, { runs: 1, samples: 0, occurrences: 0, screened: 0, pendingContext: 0 });
  assert.equal(runArchive().archivedRuns, 0);
  await rm(logs, { recursive: true });
  assert.equal(runArchive("--verify").verifiedRuns, 1);
});

test("archive retains the real CLI rejection with zero candidates and reports damaged receipts", async t => {
  const temp = await mkdtemp(join(tmpdir(), "nn-code-empty-candidates-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const home = join(temp, "home");
  const logs = join(home, "logs");
  const archive = join(temp, "archive");
  const env = { ...process.env, NN_CODE_HOME: home, NN_CODE_LOG_DIR: logs, NN_CODE_LOG_MAX_BYTES: "50000" };
  const rejected = spawnSync(native, ["--version"], { encoding: "utf8", timeout: 15000, env });
  assert.ifError(rejected.error);
  assert.equal(rejected.status, 4, rejected.stderr || rejected.stdout);
  const [runId] = (await readdir(logs)).filter(name => name.startsWith("nn-code-"));
  const dir = join(logs, runId);
  const receipt = JSON.parse(await readFile(join(dir, "request.json"), "utf8"));
  assert.deepEqual(receipt.argv, ["--version"]);
  assert.equal(await readFile(join(dir, "candidates.jsonl"), "utf8"), "");

  const missing = "nn-code-1235-1";
  const mismatched = "nn-code-1235-2";
  const invalid = "nn-code-1235-3";
  for (const [id, response] of [[missing, null], [mismatched, '{"status":"rejected","runId":"other"}'], [invalid, '{}']]) {
    const path = join(logs, id);
    await mkdir(path);
    await writeFile(join(path, "request.json"), JSON.stringify({ ...receipt, runId: id }));
    await writeFile(join(path, "candidates.jsonl"), "");
    if (response !== null) await writeFile(join(path, "response.json"), response);
  }
  const runArchive = (...args) => {
    const child = spawnSync("python3", ["scripts/archive-nn-code-samples.py", "--archive-dir", archive, ...args],
      { encoding: "utf8", timeout: 15000, env });
    assert.ifError(child.error);
    return [child.status, JSON.parse(child.stdout)];
  };
  const [exit, first] = runArchive();
  assert.equal(first.archivedRuns, 1);
  assert.equal(first.indexedRuns, 1);
  assert.equal(exit, 1);
  const resolvedLogs = await realpath(logs);
  assert.deepEqual(first.errors, {
    [join(resolvedLogs, missing)]: "incomplete_request_receipt",
    [join(resolvedLogs, mismatched)]: "response_run_id_mismatch",
    [join(resolvedLogs, invalid)]: "invalid_response_receipt",
  });
  assert.deepEqual(first.inventory, { runs: 1, samples: 0, occurrences: 0, screened: 0, pendingContext: 0 });
  const [, second] = runArchive();
  assert.equal(second.archivedRuns, 0);
  assert.equal(second.indexedRuns, 0);
  await rm(logs, { recursive: true });
  const [verifyExit, verified] = runArchive("--verify");
  assert.equal(verifyExit, 0);
  assert.equal(verified.verifiedRuns, 1);
  assert.deepEqual(verified.inventory, first.inventory);
});
