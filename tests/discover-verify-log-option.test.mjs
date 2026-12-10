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
    assert.equal(groups.length, archived.modelSelections.length);
    for (const group of groups) {
      const index = Number(group.responsePointer.split("/")[2]);
      assert.equal(group.runId, firstId);
      assert.equal(group.trainingEligible, false);
      assert.equal(group.candidateCount, archived.modelSelections[index].vectors.length);
    }

    const bundleBytes = async directory => {
      const files = (await readdir(directory)).sort();
      assert.deepEqual(files, ["candidates.jsonl", "request.json", "response.json"]);
      const sizes = await Promise.all(files.map(async file => (await stat(join(directory, file))).size));
      return sizes.reduce((sum, size) => sum + size, 0);
    };
    const firstBytes = await bundleBytes(join(logs, firstId));
    const limit = firstBytes * 2 + 3_000;
    for (let index = 0; index < 4; index++) {
      const overridden = await invoke(limit, [...query, "--log-dir", override]);
      const native = await invoke(limit, ["unsupported", "x".repeat(700)]);
      assert.equal(overridden.exit, 0);
      assert.equal(native.exit, 4);
      assert.equal(overridden.stderr, "");
      assert.equal(native.stderr, "");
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
