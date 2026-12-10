import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const binary = process.env.NN_CODE_TEST_BINARY ?? fileURLToPath(new URL("../dist/bin/nn-code", import.meta.url));
const model = existsSync(binary) ? join(dirname(realpathSync(binary)), "../../models/discover-verify/candidate.json") : null;

test("discover-verify handles --no-log in rejected and successful requests", {
  skip: !model || !existsSync(model),
}, async () => {
  const temp = await mkdtemp(join(tmpdir(), "nn-optout-"));
  try {
    await writeFile(join(temp, "source.ts"), "export function target() { return 1; }\n");
    const cases = [
      { label: "unknown flag before opt out", options: ["--compact", "--no-log"], message: "unknown option: --compact", writes: 0 },
      { label: "opt out before unknown flag", options: ["--no-log", "--compact"], message: "unknown option: --compact", writes: 0 },
      { label: "invalid value before opt out", options: ["--result-mode", "wrong", "--no-log"], message: "invalid --result-mode: wrong", writes: 0 },
      { label: "literal option value", options: ["--compact", "--scope", "--no-log"], message: "unknown option: --compact", writes: 1 },
      { label: "default rejection logs", options: ["--compact"], message: "unknown option: --compact", writes: 1 },
      { label: "successful opt out", options: ["--no-log"], message: null, writes: 0 },
    ];
    const common = [
      "discover-verify", "--repo", temp, "--scope", "source.ts", "--language", "ts", "--symbol", "target",
      "--declarations-only", "--anchor-file", "source.ts", "--model-package", model,
    ];
    for (const [index, scenario] of cases.entries()) {
      const home = join(temp, "home-" + index);
      const outcome = await exec(binary, [...common, ...scenario.options], {
        env: { ...process.env, NN_CODE_HOME: home, NN_CODE_LOG_DIR: join(home, "logs") }, timeout: 12000,
      }).then(({ stdout }) => ({ code: 0, body: JSON.parse(stdout) }), error => ({
        code: error.code, body: JSON.parse(error.stdout),
      }));
      if (scenario.message === null) {
        assert.equal(outcome.code, 0, scenario.label);
        assert.equal(outcome.body.status, "achieved");
      } else {
        assert.equal(outcome.code, 4, scenario.label);
        assert.equal(outcome.body.message, scenario.message);
      }
      const entries = await readdir(join(home, "logs")).catch(error => {
        if (error.code === "ENOENT") return [];
        throw error;
      });
      assert.equal(entries.length, scenario.writes, scenario.label);
    }
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test("discover-verify shares native log retention and retains actual model candidates", {
  skip: !model || !existsSync(model),
}, async t => {
  const temp = await mkdtemp(join(tmpdir(), "nn-discover-log-cap-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const home = join(temp, "home");
  const logs = join(temp, "configured");
  const override = join(temp, "override");
  await writeFile(join(temp, "source.ts"), "export function target() { return 1; }\n");

  const query = ["discover-verify", "--repo", temp, "--scope", "source.ts", "--language", "ts",
    "--symbol", "target", "--declarations-only", "--anchor-file", "source.ts", "--model-package", model];
  const invoke = async (limit, args) => {
    const result = await exec(binary, args, {
      env: { ...process.env, NN_CODE_HOME: home, NN_CODE_LOG_DIR: logs,
        NN_CODE_SAMPLE_DIR: join(home, "samples"), NN_CODE_LOG_MAX_BYTES: String(limit) },
      cwd: temp, timeout: 20000,
    }).catch(error => {
      if (typeof error.code !== "number") throw error;
      return error;
    });
    return { exit: result.code ?? 0, body: JSON.parse(result.stdout), stderr: result.stderr };
  };

  await t.test("oversized bundle leaves the query result intact", async () => {
    const result = await invoke(4_096, [...query, "--full"]);
    assert.equal(result.exit, 0);
    assert.equal(result.body.status, "achieved");
    assert.match(result.stderr, /LOG_WRITE_FAILED.*one request exceeds the log byte limit/);
    assert.deepEqual(await readdir(logs), []);
  });

  await t.test("configured and explicit directories rotate with native requests", async () => {
    const result = await invoke(100_000, query);
    assert.equal(result.exit, 0);
    assert.equal(result.stderr, "");
    const firstId = result.body.runId;
    const archived = JSON.parse(await readFile(join(logs, firstId, "response.json"), "utf8"));
    const groups = (await readFile(join(logs, firstId, "candidates.jsonl"), "utf8")).trim().split("\n").map(JSON.parse);
    assert.equal(result.body.verificationReceipts, undefined);
    assert.equal(archived.verificationReceipts.length, 1);
    const [verified] = archived.verificationReceipts;
    assert.equal(verified.symbol, "target");
    const dispatch = archived.modelSelections.find(step => step.stepIndex === verified.stepIndex);
    assert.equal(dispatch.selectedAction, "DISPATCH_VERIFY");
    assert.equal(dispatch.receiptRef, verified.receiptRef);
    const [invocation] = verified.invocations;
    assert.equal(invocation.argv[0], "symbols");
    assert.equal(invocation.exitCode, 0);
    assert.equal(invocation.response.status, "achieved");
    assert.ok(invocation.response.model.modelId);
    assert.ok(invocation.response.trace.modelSelections.length > 0);
    assert.ok(invocation.response.trace.verifications.length > 0);

    const direct = await invoke(100_000, invocation.argv);
    assert.equal(direct.exit, invocation.exitCode);
    assert.deepEqual(direct.body.model, invocation.response.model);
    assert.deepEqual(direct.body.groups.map(group => group.candidates.map(c => c.vector)),
      invocation.response.groups.map(group => group.candidates.map(c => c.vector)));

    assert.equal(groups.filter(group => group.responsePointer.startsWith("/modelSelections/")).length,
      archived.modelSelections.length);
    const downstream = groups.filter(group => group.responsePointer.startsWith("/verificationReceipts/"));
    assert.equal(downstream.length, invocation.response.groups.length);
    assert.equal(new Set(groups.map(group => group.responsePointer)).size, groups.length);
    for (const group of groups) {
      const candidates = group.responsePointer.split("/").slice(1).reduce((object, key) => object[key], archived);
      assert.equal(group.runId, firstId);
      assert.equal(group.trainingEligible, false);
      assert.equal(group.goldLabel, null);
      assert.equal(group.candidateCount, candidates.length);
      assert.ok(candidates.every(candidate => candidate.vector.length === 64));
    }

    const archive = join(temp, "archive");
    const archiver = fileURLToPath(new URL("../scripts/archive-nn-code-samples.py", import.meta.url));
    const archiveArgs = [archiver, "--archive-dir", archive];
    const { stdout: imported } = await exec("python3", [...archiveArgs, "--log-dir", logs]);
    assert.equal(JSON.parse(imported).inventory.occurrences, groups.length);
    const { stdout: verifiedArchive } = await exec("python3", [...archiveArgs, "--verify"]);
    assert.equal(JSON.parse(verifiedArchive).verifiedRuns, 1);
    const { stdout: childBindings } = await exec("python3", ["-c", `
import json, sqlite3, sys
with sqlite3.connect(sys.argv[1]) as db:
    print(json.dumps([json.loads(key)[2][0][0] for (key,) in db.execute("""
        SELECT input_key FROM samples JOIN occurrences USING(sample_id)
        WHERE response_pointer LIKE '/verificationReceipts/%'
    """)]))
`, join(archive, "samples.sqlite3")]);
    assert.deepEqual(JSON.parse(childBindings), downstream.map(() => invocation.response.model.modelId));
    const repeated = await invoke(100_000, query);
    assert.equal(repeated.exit, 0);
    const { stdout: repeatedArchive } = await exec("python3", [...archiveArgs, "--log-dir", logs]);
    const repeatedInventory = JSON.parse(repeatedArchive).inventory;
    assert.equal(repeatedInventory.runs, 2);
    assert.equal(repeatedInventory.occurrences, groups.length * 2);
    assert.equal(repeatedInventory.samples, groups.length);

    const bundleBytes = async directory => {
      const files = (await readdir(directory)).sort();
      assert.deepEqual(files, ["candidates.jsonl", "request.json", "response.json"]);
      const sizes = await Promise.all(files.map(async file => (await stat(join(directory, file))).size));
      return sizes.reduce((sum, size) => sum + size, 0);
    };
    const firstBytes = await bundleBytes(join(logs, firstId));
    const limit = firstBytes * 2 + 3_000;
    for (let index = 0; index < 4; index++) {
      const overridden = await invoke(limit, [...query, "--log-dir", override, "--full"]);
      const native = await invoke(limit, ["unsupported", "x".repeat(700)]);
      assert.equal(overridden.exit, 0);
      assert.equal(native.exit, 4);
      assert.equal(overridden.stderr, "");
      assert.equal(native.stderr, "");
      assert.ok(overridden.body.verificationReceipts[0].invocations[0].response.trace.modelSelections.length > 0);
    }

    const bundles = await Promise.all([logs, override].map(async dir =>
      (await readdir(dir)).filter(name => name.startsWith("nn-code-")).map(name => join(dir, name))));
    assert.ok(bundles[0].length > 0 && bundles[1].length > 0);
    const bytes = (await Promise.all(bundles.flat().map(bundleBytes))).reduce((sum, size) => sum + size, 0);
    assert.ok(bytes <= limit, `retained ${bytes} bytes across both directories`);
    await assert.rejects(stat(join(logs, firstId)), { code: "ENOENT" });
    assert.ok(!existsSync(join(home, "logs", firstId)));
  });
});
