import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";

import { compileUnifiedModelFileToBinary } from "../dist/training.js";
import { UNIFIED_ENCODER_VERSION } from "../dist/training/unified-encoder.js";
import { createXavierTensors } from "../dist/training/unified-forward.js";
import {
  createUnifiedModelPackage,
  saveUnifiedModelPackageAtomic,
} from "../dist/training/unified-model-package.js";

const execFileAsync = promisify(execFile);
const CLI_PATH = join(process.cwd(), "application/cli-runner/nn-code.mjs");

async function runCli(args) {
  const { stdout, stderr } = await execFileAsync("node", [CLI_PATH, ...args], {
    maxBuffer: 10 * 1024 * 1024,
  });
  return { stdout: JSON.parse(stdout), stderr };
}

test("nn-code CLI extracts Python, C++, Rust, and TS/JS symbols with shared nn-infer scoring and replay/retrain logs", async () => {
  const root = await mkdtemp(join(tmpdir(), "nn-code-multilang-"));
  try {
    const repo = join(root, "repo");
    const logDir = join(root, "logs");
    const modelsDir = join(root, "models");
    const resDir = join(root, "res");
    await mkdir(join(repo, "src"), { recursive: true });
    await mkdir(modelsDir, { recursive: true });
    await mkdir(resDir, { recursive: true });

    await writeFile(join(repo, "src/app.py"), [
      "import os",
      "from typing import List",
      "",
      "class Greeter:",
      "    def greet(self, name: str) -> str:",
      "        return name",
      "",
      "def helper(items: List[str]) -> int:",
      "    return len(items)",
      "",
    ].join("\n"));

    await writeFile(join(repo, "src/engine.cpp"), [
      "#include <string>",
      "namespace nn {",
      "class Engine {",
      "public:",
      "  int step(int x) { return x + 1; }",
      "};",
      "int top_helper(int v) { return v; }",
      "}",
      "",
    ].join("\n"));

    await writeFile(join(repo, "src/lib.rs"), [
      "pub struct Planner {",
      "    pub depth: usize,",
      "}",
      "pub fn plan_step(x: i32) -> i32 { x + 1 }",
      "",
    ].join("\n"));

    await writeFile(join(repo, "src/util.ts"), "export function createStepper(): number { return 1; }\n");
    await writeFile(join(repo, "src/entry.ts"), "import { createStepper } from './util.js';\nexport const v = createStepper();\n");

    // Prepare a valid .nnbin model for shared nn-infer --http
    await writeFile(join(resDir, "thresholds.json"), JSON.stringify({
      schema: "nnanything.feature-thresholds.v1",
      buckets: {},
    }));
    await writeFile(join(resDir, "missing.json"), JSON.stringify({
      schema: "nnanything.unified.missing-mode.v1",
      entries: [],
    }));
    const pkgPath = join(root, "tsjs-symbols.package.json");
    await saveUnifiedModelPackageAtomic(
      pkgPath,
      createUnifiedModelPackage({
        modelId: "nn-code.tsjs.symbols.r",
        version: "0.1.0-test",
        route: { domain: "tsjs", decisionKind: "R" },
        encoderVersion: UNIFIED_ENCODER_VERSION,
        tensors: createXavierTensors(20261104),
        resources: {
          thresholdsRef: join(resDir, "thresholds.json"),
          thresholdsSchema: "nnanything.feature-thresholds.v1",
          missingModeTableRef: join(resDir, "missing.json"),
          missingModeSchema: "nnanything.unified.missing-mode.v1",
        },
        fixedStages: [UNIFIED_ENCODER_VERSION],
        calibration: "uncalibrated",
        adoption: "not_applied",
      }),
    );
    await compileUnifiedModelFileToBinary(pkgPath, join(modelsDir, "tsjs-symbols.nnbin"));

    // 1. Python
    const pyRes = await runCli(["symbols", "--repo", repo, "--language", "python", "--scope", "src", "--log-dir", logDir, "--compact"]);
    assert.equal(pyRes.stdout.status, "ok");
    assert.equal(pyRes.stdout.language, "python");
    assert.ok(pyRes.stdout.symbols.some((s) => s.name === "Greeter" && s.kind === "class"));
    assert.ok(pyRes.stdout.symbols.some((s) => s.name === "greet" && s.kind === "method" && s.ownerType === "Greeter"));
    assert.ok(pyRes.stdout.symbols.some((s) => s.name === "helper" && s.kind === "function"));
    assert.equal(pyRes.stdout.importCount, 2);
    assert.equal(pyRes.stdout.unifiedFacts.languageAgnostic, true);
    assert.deepEqual(pyRes.stdout.unifiedFacts.callSites, []);
    assert.ok(pyRes.stdout.unifiedFacts.missing.some((m) => m.fieldRef === "callSites" && m.reason === "unsupported_pattern"));

    // 2. C++
    const cppRes = await runCli(["symbols", "--repo", repo, "--language", "cpp", "--scope", "src", "--log-dir", logDir, "--compact"]);
    assert.equal(cppRes.stdout.status, "ok");
    assert.equal(cppRes.stdout.language, "cpp");
    assert.ok(cppRes.stdout.symbols.some((s) => s.name === "nn" && s.kind === "namespace"));
    assert.ok(cppRes.stdout.symbols.some((s) => s.name === "Engine" && s.kind === "class"));
    assert.ok(cppRes.stdout.symbols.some((s) => s.name === "step" && s.kind === "method"));
    assert.ok(cppRes.stdout.symbols.some((s) => s.name === "top_helper" && s.kind === "function"));
    assert.equal(cppRes.stdout.importCount, 1);
    assert.deepEqual(cppRes.stdout.unifiedFacts.callSites, []);

    // 3. Rust
    const rsRes = await runCli(["symbols", "--repo", repo, "--language", "rust", "--scope", "src", "--log-dir", logDir, "--compact"]);
    assert.equal(rsRes.stdout.status, "ok");
    assert.equal(rsRes.stdout.language, "rust");
    assert.equal(rsRes.stdout.importsObserved, false);
    assert.equal(rsRes.stdout.importCount, null);
    assert.deepEqual(rsRes.stdout.unifiedFacts.callSites, []);
    assert.ok(rsRes.stdout.symbols.some((s) => s.name === "Planner" && s.kind === "struct"));
    assert.ok(rsRes.stdout.symbols.some((s) => s.name === "plan_step" && s.kind === "function"));

    // 4. TS + shared nn-infer --http model scoring + replay/retrain log verification
    const tsRes = await runCli([
      "symbols", "--repo", repo, "--language", "ts", "--scope", "src",
      "--symbol", "createStepper", "--models-dir", modelsDir, "--model", "tsjs-symbols",
      "--log-dir", logDir, "--compact",
    ]);
    assert.equal(tsRes.stdout.status, "ok");
    assert.equal(tsRes.stdout.language, "typescript");
    assert.equal(tsRes.stdout.importsObserved, false);
    assert.equal(tsRes.stdout.importCount, null);
    assert.equal(tsRes.stdout.imports, null);
    assert.ok(tsRes.stdout.symbols.some((s) => s.name === "createStepper"));
    assert.ok(tsRes.stdout.unifiedFacts.callSites.some((c) => c.callSiteRef.startsWith("call:") && c.calleeName.value === "createStepper"));
    assert.ok(tsRes.stdout.modelDecision !== null);
    assert.equal(tsRes.stdout.modelDecision.candidates.length, 3);

    // 4b. TS declaration-only file emits empty callSites (never fabricates declaration callSites)
    await writeFile(
      join(repo, "src/declOnly.ts"),
      "export function declOnlyFn(n: number): number { return n + 1; }\n",
    );
    const tsDeclRes = await runCli([
      "symbols", "--repo", repo, "--language", "ts", "--scope", "src/declOnly.ts",
      "--log-dir", logDir, "--compact",
    ]);
    assert.equal(tsDeclRes.stdout.status, "ok");
    assert.deepEqual(tsDeclRes.stdout.unifiedFacts.callSites, []);

    // 4c. TS real call expression emits callee callSites (not caller declaration)
    await writeFile(
      join(repo, "src/caller.ts"),
      "export function calleeFn(n: number): number { return n + 1; }\nexport function callerFn(): number { return calleeFn(41); }\n",
    );
    const tsCallRes = await runCli([
      "symbols", "--repo", repo, "--language", "ts", "--scope", "src/caller.ts",
      "--log-dir", logDir, "--compact",
    ]);
    assert.equal(tsCallRes.stdout.status, "ok");
    assert.ok(tsCallRes.stdout.unifiedFacts.callSites.some((c) => c.calleeName.value === "calleeFn"));
    assert.equal(tsCallRes.stdout.unifiedFacts.callSites.some((c) => c.calleeName.value === "callerFn"), false);

    const logDirPath = tsRes.stdout.replayLogDir;
    for (const f of ["request.json", "facts.json", "candidates.jsonl", "response.json"]) {
      await access(join(logDirPath, f));
    }
    const candLines = (await readFile(join(logDirPath, "candidates.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.equal(candLines.length, 3);
    for (const row of candLines) {
      assert.equal(row.schema, "nnanything.nn-code.replay-candidate.v1");
      assert.equal(row.x.length, 64);
      assert.equal(typeof row.modelScore, "number");
      assert.equal(row.trainingEligible, false);
      assert.equal(row.goldLabel, null);
    }

    // 5. Compiled Rust CLI bin (dist/bin/nn-code) defaults to debug=true and ~/.nn-node logging/sample collection
    const rustBin = join(process.cwd(), process.platform === "win32" ? "dist/bin/nn-code.exe" : "dist/bin/nn-code");
    const fakeHome = join(root, "fake-home");
    await mkdir(fakeHome, { recursive: true });
    const binEnv = { ...process.env, HOME: fakeHome };
    delete binEnv.NN_CODE_HOME;
    delete binEnv.NN_CODE_LOG_DIR;
    delete binEnv.NN_CODE_SAMPLE_DIR;
    delete binEnv.NN_CODE_DEBUG;
    const { stdout: binStdoutRaw } = await execFileAsync(
      rustBin,
      ["symbols", "--repo", repo, "--language", "python", "--scope", "src", "--compact"],
      { env: binEnv },
    );
    const binOut = JSON.parse(binStdoutRaw.trim());
    assert.equal(binOut.status, "ok");
    assert.equal(binOut.debug, true);
    const nnNodeDir = join(fakeHome, ".nn-node");
    assert.ok(binOut.replayLogDir.startsWith(join(nnNodeDir, "logs")));
    assert.equal(binOut.samplePoolPath, join(nnNodeDir, "samples", "candidates.jsonl"));
    for (const f of ["request.json", "facts.json", "candidates.jsonl", "response.json", "debug.json"]) {
      await access(join(binOut.replayLogDir, f));
    }
    await access(join(nnNodeDir, "debug.jsonl"));
    await access(join(nnNodeDir, "samples", "candidates.jsonl"));

    // 6. Subcommands calls & value-flow are reachable via Rust bin
    const { stdout: callsHelp } = await execFileAsync(rustBin, ["calls", "--help"], { env: binEnv });
    assert.match(callsHelp, /nn-code calls/);
    const { stdout: vfHelp } = await execFileAsync(rustBin, ["value-flow", "--help"], { env: binEnv });
    assert.match(vfHelp, /cli-value-flow/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
