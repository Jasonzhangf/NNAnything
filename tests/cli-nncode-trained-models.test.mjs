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

    assert.ok(summary.cliA.trainGroupCount >= 100);
    assert.ok(summary.cliA.finalLoss < summary.cliA.initialLoss);
    assert.equal(summary.cliA.devCorrect, summary.cliA.devTotal);
    assert.ok(summary.tsjsR.trainGroupCount >= 100);
    assert.ok(summary.tsjsR.finalLoss < summary.tsjsR.initialLoss);
    assert.equal(summary.tsjsR.devCorrect, summary.tsjsR.devTotal);
    assert.ok(summary.callsR.trainGroupCount >= 100);
    assert.ok(summary.callsR.finalLoss < summary.callsR.initialLoss);
    assert.equal(summary.callsR.devCorrect, summary.callsR.devTotal);
    assert.ok(summary.valueFlowR.trainGroupCount >= 100);
    assert.ok(summary.valueFlowR.finalLoss < summary.valueFlowR.initialLoss);
    assert.equal(summary.valueFlowR.devCorrect, summary.valueFlowR.devTotal);
    assert.ok(Math.abs(summary.tsjsR.tsScore - summary.tsjsR.serverScore) < 1e-12);

    const repo = join(root, "repo");
    const fakeHome = join(root, "home");
    await mkdir(join(repo, "src"), { recursive: true });
    await mkdir(fakeHome, { recursive: true });
    await writeFile(join(repo, "src/sample.py"), "def greet():\n    return 1\n");
    await writeFile(
      join(repo, "src/sample.ts"),
      "export function leaf(x: number): number { return x + 1; }\nexport function greet(y: number): number { return leaf(y); }\n",
    );

    const rustBin = join(process.cwd(), process.platform === "win32" ? "dist/bin/nn-code.exe" : "dist/bin/nn-code");
    const env = { ...process.env, HOME: fakeHome };
    delete env.NN_CODE_HOME;
    delete env.NN_CODE_LOG_DIR;
    delete env.NN_CODE_SAMPLE_DIR;

    // 1. symbols (tsjs-symbols.nnbin)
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

    // 2. search (cli-raw.nnbin)
    const { stdout: searchOutRaw } = await execFileAsync(
      rustBin,
      ["search", "--property-group", "directoryEntries", "--predicate", "observe", "--tool", "rg", "--models-dir", modelsDir, "--model", "cli-raw", "--compact"],
      { env, maxBuffer: 10 * 1024 * 1024 },
    );
    const searchOut = JSON.parse(searchOutRaw.trim());
    assert.equal(searchOut.status, "ok");
    assert.equal(searchOut.modelDecision.chosen.head, "rg");

    // 3. calls (cli-calls.nnbin)
    const { stdout: callsOutRaw } = await execFileAsync(
      rustBin,
      ["calls", "--repo", repo, "--entry-file", "src/sample.ts", "--entry-symbol", "greet", "--max-depth", "1", "--scope", "src", "--models-dir", modelsDir, "--model", "cli-calls"],
      { env, maxBuffer: 10 * 1024 * 1024 },
    );
    const callsOut = JSON.parse(callsOutRaw.trim());
    assert.ok(callsOut.modelDecision !== null);
    assert.equal(callsOut.modelDecision.candidates.length, 4);

    // 4. value-flow (cli-value-flow.nnbin)
    const { stdout: vfOutRaw } = await execFileAsync(
      rustBin,
      ["value-flow", "--repo", repo, "--anchor-file", "src/sample.ts", "--anchor-symbol", "y", "--anchor-lexical-path", "greet", "--scope", "src", "--direction", "origin", "--models-dir", modelsDir, "--model", "cli-value-flow"],
      { env, maxBuffer: 10 * 1024 * 1024 },
    );
    const vfOut = JSON.parse(vfOutRaw.trim());
    assert.ok(vfOut.modelDecision !== null);
    assert.equal(vfOut.modelDecision.candidates.length, 4);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
