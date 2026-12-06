import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

test("archive imports raw runs, deduplicates samples with lineage, and retains malformed samples for review", async t => {
  const temp = await mkdtemp(join(tmpdir(), "nn-code-sample-archive-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const logHome = join(temp, "node-home");
  const logs = join(logHome, "logs");
  const extra = join(temp, "custom-logs");
  const archive = join(temp, "archive");
  const request = { argv: ["symbols", "--repo", temp, "--symbol", "find"], cwd: temp };
  const model = { modelId: "test-model", version: "1", encoderVersion: "1", packageRef: "/sample/model.json" };
  async function writeRun(root, number, vector, includeRejected = false) {
    const id = `nn-code-1-${number}`;
    const dir = join(root, id);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "request.json"), JSON.stringify({ ...request, runId: id }));
    await writeFile(join(dir, "response.json"), JSON.stringify({
      model, groups: [{ candidates: [{ candidateRef: id, action: { kind: "read", file: "input.ts" }, vector, missingMode: [] }] }],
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

  await rm(logs, { recursive: true });
  await rm(extra, { recursive: true });
  await rm(pool);
  const fromArchive = run("--verify");
  assert.deepEqual(fromArchive.inventory, first.inventory);
  assert.equal(fromArchive.verifiedRuns, 3);
  assert.equal((await readdir(join(archive, "runs"))).length, 3);
});
