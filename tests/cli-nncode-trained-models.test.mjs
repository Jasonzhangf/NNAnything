import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";

import { runTrainAndVerify } from "../scripts/train-nn-code-models.mjs";

const execFileAsync = promisify(execFile);

test("trained cli/A (13/13) and tsjs/R models compile to .nnbin and score live nn-code queries via nn-infer --http", async () => {
  const root = await mkdtemp(join(tmpdir(), "nn-code-trained-"));
  try {
    const modelsDir = join(root, "models");
    const summary = await runTrainAndVerify(modelsDir);

    assert.ok(summary.cliA.finalLoss < summary.cliA.initialLoss);
    assert.equal(summary.cliA.devCorrect, 13);
    assert.equal(summary.cliA.devTotal, 13);
    assert.ok(Math.abs(summary.tsjsR.tsScore - summary.tsjsR.serverScore) < 1e-12);

    const repo = join(root, "repo");
    const fakeHome = join(root, "home");
    await mkdir(join(repo, "src"), { recursive: true });
    await mkdir(fakeHome, { recursive: true });
    await writeFile(join(repo, "src/sample.py"), "def greet():\n    return 1\n");
    await writeFile(join(repo, "src/sample.ts"), "export function greet(): number { return 1; }\n");

    const rustBin = join(process.cwd(), process.platform === "win32" ? "dist/bin/nn-code.exe" : "dist/bin/nn-code");
    const env = { ...process.env, HOME: fakeHome };
    delete env.NN_CODE_HOME;
    delete env.NN_CODE_LOG_DIR;
    delete env.NN_CODE_SAMPLE_DIR;

    for (const [lang, scope] of [["python", "src/sample.py"], ["ts", "src/sample.ts"]]) {
      const { stdout } = await execFileAsync(
        rustBin,
        ["symbols", "--repo", repo, "--language", lang, "--scope", scope, "--models-dir", modelsDir, "--model", "tsjs-symbols", "--compact"],
        { env, maxBuffer: 10 * 1024 * 1024 },
      );
      const parsed = JSON.parse(stdout.trim());
      assert.equal(parsed.status, "ok");
      assert.ok(parsed.modelDecision !== null);
      assert.equal(parsed.modelDecision.candidates.length, 3);
      const candLines = (await readFile(join(parsed.replayLogDir, "candidates.jsonl"), "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      assert.equal(candLines.length, 3);
      assert.ok(candLines.every((c) => typeof c.modelScore === "number" && c.trainingEligible === false));
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
