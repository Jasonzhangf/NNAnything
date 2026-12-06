import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createXavierTensors } from "../dist/training/unified-forward.js";
import { defaultThresholds } from "../dist/training/unified-encoder.js";
import { createUnifiedModelPackage } from "../dist/training/unified-model-package.js";
import { VALUE_FLOW_LOCAL_PARAMETER_WIDE_ENCODER_VERSION, VALUE_FLOW_LOCAL_PARAMETER_WIDE_EXPERIMENT_ID }
  from "../dist/training/value-flow-branch-encoder.js";

const execute = promisify(execFile);
const binary = process.env.NN_CODE_TEST_BINARY ??
  fileURLToPath(new URL("../dist/bin/nn-code", import.meta.url));

async function fixture(t, limit) {
  const root = await mkdtemp(join(tmpdir(), "nn-code-request-logging-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "nn-node");
  const logs = join(home, "logs");
  await writeFile(join(root, "entry.ts"), "export function demo() { return 1; }\n");
  await mkdir(logs, { recursive: true });
  const env = {
    ...process.env,
    NN_CODE_HOME: home,
    NN_CODE_LOG_DIR: logs,
    NN_CODE_SAMPLE_DIR: join(home, "samples"),
    NN_CODE_LOG_MAX_BYTES: String(limit),
  };
  async function invoke(...args) {
    const result = await execute(binary, args, { env, cwd: root }).catch(error => {
      if (typeof error.code !== "number") throw error;
      return error;
    });
    return { code: result.code ?? 0, result: JSON.parse(result.stdout), stdout: result.stdout, stderr: result.stderr };
  }
  return { root, home, logs, invoke };
}

async function logBytes(directory) {
  let bytes = 0;
  for (const item of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, item.name);
    bytes += item.isDirectory() ? await logBytes(path) : (await stat(path)).size;
  }
  return bytes;
}

test("native and backend errors log exactly once, and --no-log leaves no request", async t => {
  const { root, logs, invoke } = await fixture(t, 20_000);
  const custom = join(dirname(logs), "custom-logs");
  const failure = await invoke("symbols", "--language", "swift", "--repo", root,
    "--scope", "unit.swift", "--symbol", "demo", "--result-mode", "all", "--log-dir", custom);
  assert.equal(failure.code, 2);
  assert.equal(failure.result.reasonCode, "MODEL_PACKAGE_REQUIRED");
  const [run] = await readdir(custom);
  const request = JSON.parse(await readFile(join(custom, run, "request.json"), "utf8"));
  assert.equal(request.exitCode, failure.code);
  assert.equal(request.runId, run);
  assert.equal(request.argv.at(-1), custom);
  assert.equal(await readFile(join(custom, run, "response.json"), "utf8"), failure.stdout);
  assert.equal(await readFile(join(custom, run, "candidates.jsonl"), "utf8"), "");

  const quiet = await invoke("unsupported", "--no-log");
  assert.equal(quiet.code, 4);
  assert.deepEqual(await readdir(logs), []);

  const native = await invoke("unsupported");
  assert.equal(native.code, 4);
  const [nativeRun] = await readdir(logs);
  assert.deepEqual(JSON.parse(await readFile(join(logs, nativeRun, "response.json"), "utf8")), native.result);
});

test("concurrent calls rotate complete old bundles within one byte limit", async t => {
  const limit = 5_000;
  const { home, logs, invoke } = await fixture(t, limit);
  const sentinel = join(logs, "unmanaged.jsonl");
  await writeFile(sentinel, "unrelated file\n");
  const old = join(logs, "nn-code-1-1");
  await mkdir(old);
  await writeFile(join(old, "request.json"), '{"runId":"nn-code-1-1","timestampMs":1,"argv":[]}\n');
  await writeFile(join(old, "response.json"), " ".repeat(2_500));
  await utimes(old, new Date(1_000), new Date(1_000));
  const requests = Array.from({ length: 12 }, (_, index) =>
    invoke("unsupported", String(index), "r".repeat(450)));
  for (const outcome of await Promise.all(requests)) {
    assert.equal(outcome.code, 4);
    assert.equal(outcome.stderr, "");
  }
  assert.ok(await logBytes(home) <= limit);
  assert.equal(await readFile(sentinel, "utf8"), "unrelated file\n");
  const remaining = (await readdir(logs)).filter(name => name !== "unmanaged.jsonl");
  assert.ok(remaining.length > 0 && remaining.length < requests.length);
  assert.ok(!remaining.includes("nn-code-1-1"));
  for (const id of remaining) {
    assert.deepEqual((await readdir(join(logs, id))).sort(), [
      "candidates.jsonl", "request.json", "response.json",
    ]);
    const request = JSON.parse(await readFile(join(logs, id, "request.json"), "utf8"));
    assert.equal(request.runId, id);
  }
});

test("diagnostic stdout is archived byte-for-byte, including a zero-candidate request", async t => {
  const { root, logs, invoke } = await fixture(t, 200_000);
  const search = await invoke("search", "--candidate-view", "--no-model", "--no-debug");
  assert.equal(search.code, 0);
  assert.equal(await readFile(join(search.result.replayLogDir, "response.json"), "utf8"), search.stdout);
  const query = await invoke("query", "--repo", root, "--scope", "entry.ts", "--language", "ts",
    "--symbol", "absentName", "--candidate-view", "--no-model", "--no-debug");
  assert.equal(query.code, 0);
  assert.equal(query.result.status, "not_found");
  assert.equal(await readFile(join(query.result.replayLogDir, "response.json"), "utf8"), query.stdout);
  assert.equal(await readFile(join(query.result.replayLogDir, "candidates.jsonl"), "utf8"), "");
  assert.equal((await readdir(logs)).length, 2);
});

test("default TS/JS calls and value flow archive actual model samples with compact stdout", async t => {
  const { root, logs, invoke } = await fixture(t, 1_000_000);
  const files = new URL("fixtures/unified-64-slot/", import.meta.url);
  const thresholdsRef = "feature-thresholds-r-unified-step-encoder-v2.json";
  const missingModeTableRef = "missing-mode-table.json";
  for (const file of [thresholdsRef, missingModeTableRef]) {
    await writeFile(join(root, file), await readFile(new URL(file, files)));
  }
  await writeFile(join(root, "value-thresholds.json"), JSON.stringify({ ...defaultThresholds(), route: "tsjs/R" }));
  const writeModel = async (modelId, encoderVersion, thresholds = thresholdsRef) => {
    const path = join(root, modelId + ".json");
    await writeFile(path, JSON.stringify(createUnifiedModelPackage({
      modelId, encoderVersion, version: "1", route: { domain: "tsjs", decisionKind: "R" },
      tensors: createXavierTensors(11), calibration: "uncalibrated", adoption: "not_applied", resources: {
        thresholdsRef: thresholds, thresholdsSchema: "nnanything.feature-thresholds.v1",
        missingModeTableRef, missingModeSchema: "nnanything.unified.missing-mode.v1",
      },
    })));
    return path;
  };
  const calls = await writeModel("engineering-only.calls");
  const values = await writeModel(VALUE_FLOW_LOCAL_PARAMETER_WIDE_EXPERIMENT_ID,
    VALUE_FLOW_LOCAL_PARAMETER_WIDE_ENCODER_VERSION, "value-thresholds.json");
  const file = "entry.mjs";
  await writeFile(join(root, file), "export function leaf() {\n  const value = 7;\n  return value;\n}\n"
    + "export function entry() { return leaf(); }\n");
  const common = ["--repo", root, "--language", "js", "--scope", file, "--max-depth", "1"];
  for (const [command, ...args] of [
    ["calls", "--entry-file", file, "--entry-symbol", "entry", "--model-package", calls],
    ["value-flow", "--anchor-file", file, "--anchor-symbol", "value", "--anchor-line", "3",
      "--anchor-column", "10", "--direction", "origin", "--model-package", values],
  ]) {
    await t.test(command, async () => {
      const before = new Set(await readdir(logs));
      const compact = await invoke(command, ...common, ...args);
      assert.ok(compact.result.trace.selections?.length || compact.result.trace.decisions?.length,
        `${command}: ${compact.result.reasonCode ?? compact.result.reasons ?? ""} ${compact.result.message ?? ""}`);
      assert.doesNotMatch(compact.stdout, /"candidateInputs"/);
      const [run] = (await readdir(logs)).filter(id => !before.has(id));
      const archived = JSON.parse(await readFile(join(logs, run, "response.json"), "utf8"));
      const index = (await readFile(join(logs, run, "candidates.jsonl"), "utf8"))
        .trim().split("\n").filter(Boolean).map(JSON.parse);
      assert.ok(index.length > 0, `${command} scored candidates should be indexed without --full`);
      for (const group of index) {
        assert.equal(group.runId, run);
        assert.equal(group.trainingEligible, false);
        const vectors = group.responsePointer.slice(1).split("/").reduce((value, key) => value[key], archived);
        assert.equal(vectors.length, group.candidateCount);
        assert.ok(vectors.every(candidate => candidate.vector.length === 64));
      }
      const full = await invoke(command, ...common, ...args, "--full", "--no-log");
      assert.equal(full.code, compact.code);
      assert.match(full.stdout, /"candidateInputs"/);
      assert.equal((await readdir(logs)).length, before.size + 1);
      assert.deepEqual(archived.edges, compact.result.edges);
    });
  }
});

test("directory overrides share one quota and protect live, mixed or unrelated locations", async t => {
  const limit = 12_000;
  const { home, logs, invoke } = await fixture(t, limit);
  const custom = join(home, "other-logs");
  await mkdir(custom);
  const oldV1 = join(logs, "legacy.json");
  const prefix = '{"startedAt":"old","schema":"nnanything.nn-code.run-log.v1","data":"';
  const pad = "v".repeat((4_095 - prefix.length) % 3);
  const v1Text = prefix + pad + "旧".repeat(2_400) + '"}';
  assert.equal(Buffer.from(v1Text)[4_095], Buffer.from("旧")[0]);
  await writeFile(oldV1, v1Text);
  await utimes(oldV1, new Date(1_000), new Date(1_000));
  const unrelated = join(logs, "unrelated.json");
  const unrelatedText = JSON.stringify({ metadata: { schema: "nnanything.nn-code.run-log.v1" }, value: "keep" });
  await writeFile(unrelated, unrelatedText);
  await utimes(unrelated, new Date(0), new Date(0));
  const prefixBoundary = join(logs, "prefix-boundary.json");
  const prefixHead = '{"padding":"';
  const prefixText = prefixHead + "p".repeat(4_094 - prefixHead.length) + '","unrelated":true}';
  assert.equal(Buffer.from(prefixText)[4_095], ",".charCodeAt(0));
  await writeFile(prefixBoundary, prefixText);
  await utimes(prefixBoundary, new Date(0), new Date(0));
  const pending = join(logs, ".pending-nn-code-1-1");
  const mixed = join(logs, "nn-code-2-2");
  await mkdir(pending);
  await mkdir(mixed);
  await writeFile(join(pending, "personal.txt"), "keep pending");
  await writeFile(join(mixed, "request.json"), '{"runId":"nn-code-2-2","timestampMs":2,"argv":[]}');
  await writeFile(join(mixed, "personal.txt"), "keep mixed");
  const oldActive = join(logs, "active.jsonl");
  await writeFile(oldActive, JSON.stringify({ schema: "nnanything.nn-code.usage-log.v2", kind: "start" }) + "\n");
  await writeFile(join(logs, ".active-active"), "owned by an active writer");

  const requests = Array.from({ length: 14 }, (_, index) => invoke("unsupported", "y".repeat(1_000),
    ...(index % 2 ? ["--log-dir", custom] : [])));
  for (const result of await Promise.all(requests)) {
    assert.equal(result.code, 4);
    assert.equal(result.stderr, "");
  }
  assert.ok(await logBytes(home) <= limit);
  await assert.rejects(stat(oldV1), { code: "ENOENT" });
  assert.equal(await readFile(unrelated, "utf8"), unrelatedText);
  assert.equal(await readFile(prefixBoundary, "utf8"), prefixText);
  assert.equal(await readFile(join(pending, "personal.txt"), "utf8"), "keep pending");
  assert.equal(await readFile(join(mixed, "personal.txt"), "utf8"), "keep mixed");
  assert.ok(await stat(oldActive));
});

test("legacy diagnostic indexes preserve malformed mixed contents on append and under pressure", async t => {
  const malformed = {
    "trailing comma": row => row.slice(0, -1) + ",}",
    "non-JSON trailing whitespace": row => row + "\u00a0",
    "invalid Unicode escape": row => row.slice(0, -1) + ',"escape":"\\u+041"}',
  };
  for (const [name, damage] of Object.entries(malformed)) {
    await t.test(name, async child => {
      const { home, invoke } = await fixture(child, 18_000);
      await mkdir(join(home, "samples"));
      const pool = join(home, "samples", "candidates.jsonl");
      const debug = join(home, "debug.jsonl");
      const index = schema => JSON.stringify({ schema, runId: "old" }) + "\n"
        + damage(JSON.stringify({ schema, userData: "x".repeat(4_000) })) + "\n";
      const candidateIndex = index("nnanything.nn-code.replay-candidate.v1");
      const debugIndex = index("nnanything.nn-code.debug.v1");
      await writeFile(pool, candidateIndex);
      await writeFile(debug, debugIndex);
      await utimes(pool, new Date(1_000), new Date(1_000));
      await utimes(debug, new Date(1_000), new Date(1_000));

      const result = await invoke("search", "--candidate-view", "--no-model", "--debug");
      assert.equal(result.code, 0);
      assert.equal(result.result.samplePoolPath, null);
      assert.equal(await readFile(pool, "utf8"), candidateIndex);
      assert.equal(await readFile(debug, "utf8"), debugIndex);
      assert.ok((await readFile(join(result.result.replayLogDir, "candidates.jsonl"), "utf8")).length > 0);
      const pressure = await invoke("unsupported", "z".repeat(12_000));
      assert.match(pressure.stderr, /LOG_WRITE_FAILED.*non-rotatable/);
      assert.equal(await readFile(pool, "utf8"), candidateIndex);
      assert.equal(await readFile(debug, "utf8"), debugIndex);
    });
  }
});

test("retention shares the cap with the legacy sample index and preserves unrelated files", async t => {
  const limit = 4_000;
  const { home, logs, invoke } = await fixture(t, limit);
  const samples = join(home, "samples");
  await mkdir(samples);
  const legacyPool = join(samples, "candidates.jsonl");
  const legacyRow = JSON.stringify({
    schema: "nnanything.nn-code.replay-candidate.v1", padding: "a".repeat(2_500),
  });
  await writeFile(legacyPool, legacyRow + "\n");
  await utimes(legacyPool, new Date(1_000), new Date(1_000));
  const sentinel = join(logs, "keep.jsonl");
  await writeFile(sentinel, "keep me\n");
  const normal = await invoke("unsupported", "x".repeat(2_000));
  assert.equal(normal.code, 4);
  assert.equal(normal.stderr, "");
  await assert.rejects(stat(legacyPool), { code: "ENOENT" });
  assert.equal(await readFile(sentinel, "utf8"), "keep me\n");
  assert.ok(await logBytes(home) <= limit);

  // An oversized request must report the write failure without erasing retained runs.
  const before = await readdir(logs);
  const oversized = await invoke("unsupported", "x".repeat(limit));
  assert.equal(oversized.code, 4);
  assert.match(oversized.stderr, /LOG_WRITE_FAILED.*exceeds the log byte limit/);
  assert.deepEqual(await readdir(logs), before);
});
