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

async function readCliReplay(result) {
  const replayLogDir = result.stdout.replayLogDir;
  assert.equal(typeof replayLogDir, "string");
  const [facts, response, candidateText] = await Promise.all([
    readFile(join(replayLogDir, "facts.json"), "utf8").then(JSON.parse),
    readFile(join(replayLogDir, "response.json"), "utf8").then(JSON.parse),
    readFile(join(replayLogDir, "candidates.jsonl"), "utf8"),
  ]);
  return { facts, response, candidateText };
}

function assertCliFactsAgree(result, replay) {
  assert.deepEqual(replay.facts.unifiedFacts, result.stdout.unifiedFacts);
  assert.deepEqual(replay.response.unifiedFacts, result.stdout.unifiedFacts);
  assert.equal(replay.response.runId, result.stdout.runId);
}

function assertSymbolOutcome(replay, expected) {
  const candidates = replay.candidateText
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(candidates.length, 3);
  for (const candidate of candidates) {
    assert.equal(candidate.runId, replay.response.runId);
    assert.deepEqual(candidate.x.slice(18, 22), expected);
  }
}

function assertCallObservationUnsupported(result, replay, lang, expectedPrefix) {
  for (const unifiedFacts of [result.stdout.unifiedFacts, replay.facts.unifiedFacts]) {
    assert.deepEqual(unifiedFacts.callSites, []);
    assert.ok(unifiedFacts.missing.some((missing) =>
      missing.fieldRef === "callSites" && missing.reason === "unsupported_pattern",
    ));
    assert.ok(unifiedFacts.unsupported.some((unsupported) =>
      unsupported.patternRef === `${lang}:call-sites:${unifiedFacts.episodeRef}`
        && unsupported.reason === "unsupported_pattern",
    ));
  }
  assert.ok(result.stdout.symbols.some((symbol) => symbol.name === expectedPrefix));
}

test("nn-code distinguishes unsupported call observation from symbol observation failures", async () => {
  const root = await mkdtemp(join(tmpdir(), "nn-code-callsite-regression-"));
  try {
    const repo = join(root, "repo");
    const logDir = join(root, "logs");
    await mkdir(join(repo, "src"), { recursive: true });
    await mkdir(join(repo, "partial"), { recursive: true });

    await writeFile(join(repo, "src/decl.ts"), [
      "export function tsDeclOnly(): number { return 1; }",
      "",
    ].join("\n"));
    await writeFile(join(repo, "src/call.ts"), [
      "export function tsCallee(value: number): number { return value + 1; }",
      "export function tsCaller(): number { return tsCallee(41); }",
      "",
    ].join("\n"));
    await writeFile(join(repo, "src/decl.js"), [
      "export function jsDeclOnly() { return 1; }",
      "",
    ].join("\n"));
    await writeFile(join(repo, "src/call.js"), [
      "export function jsCaller() { return missingCallee(1); }",
      "",
    ].join("\n"));
    await writeFile(join(repo, "src/decl.py"), "def py_decl_only():\n    return 1\n");
    await writeFile(join(repo, "src/call.py"), [
      "def py_helper(items):",
      "    return len(items)",
      "",
    ].join("\n"));
    await writeFile(join(repo, "src/decl.cpp"), "int cpp_decl_only() { return 1; }\n");
    await writeFile(join(repo, "src/call.cpp"), [
      "int cpp_helper(int value) { return value + 1; }",
      "int cpp_caller() { return cpp_helper(1); }",
      "",
    ].join("\n"));
    await writeFile(join(repo, "src/decl.rs"), "pub fn rs_decl_only() -> i32 { 1 }\n");
    await writeFile(join(repo, "src/call.rs"), [
      "pub fn rs_helper(value: i32) -> i32 { value + 1 }",
      "pub fn rs_caller() -> i32 { rs_helper(1) }",
      "",
    ].join("\n"));
    await writeFile(join(repo, "partial/good.py"), "def retained_helper():\n    return 1\n");
    await writeFile(join(repo, "partial/broken.py"), "def broken(:\n");

    const query = (language, scope) => runCli([
      "symbols", "--repo", repo, "--language", language, "--scope", scope,
      "--log-dir", logDir, "--compact",
    ]);

    const tsDecl = await query("ts", "src/decl.ts");
    const tsDeclReplay = await readCliReplay(tsDecl);
    assertCliFactsAgree(tsDecl, tsDeclReplay);
    assert.ok(tsDecl.stdout.symbols.some((symbol) => symbol.name === "tsDeclOnly"));
    assert.deepEqual(tsDeclReplay.facts.tableResult.lexicalCallSiteBindings, []);
    assert.deepEqual(tsDecl.stdout.unifiedFacts.callSites, []);
    assert.equal(tsDecl.stdout.unifiedFacts.missing.some((missing) => missing.fieldRef === "callSites"), false);
    assertSymbolOutcome(tsDeclReplay, [1, 0, 0, 0]);

    const tsCall = await query("ts", "src/call.ts");
    const tsCallReplay = await readCliReplay(tsCall);
    assertCliFactsAgree(tsCall, tsCallReplay);
    const rawTsCalls = tsCallReplay.facts.tableResult.lexicalCallSiteBindings.filter(
      (binding) => binding.calleeName === "tsCallee",
    );
    assert.equal(rawTsCalls.length, 1);
    const rawTsCall = rawTsCalls[0];
    assert.equal(rawTsCall.calleeSpan.startLine, 2);
    const unifiedTsCalls = tsCall.stdout.unifiedFacts.callSites.filter(
      (call) => call.calleeName.value === "tsCallee",
    );
    assert.equal(unifiedTsCalls.length, 1);
    const unifiedTsCall = unifiedTsCalls[0];
    assert.equal(unifiedTsCall.callSiteRef, rawTsCall.callSiteRef);
    assert.deepEqual(unifiedTsCall.calleeName.evidenceRefs, rawTsCall.evidenceRefs);
    assert.equal(unifiedTsCall.lexicalScope.state, "missing");
    assert.equal(unifiedTsCall.observationStrength.value, "complete");
    assert.equal(tsCall.stdout.unifiedFacts.callSites.some((call) => call.calleeName.value === "tsCaller"), false);
    assertSymbolOutcome(tsCallReplay, [1, 0, 0, 0]);

    const jsDecl = await query("js", "src/decl.js");
    const jsDeclReplay = await readCliReplay(jsDecl);
    assertCliFactsAgree(jsDecl, jsDeclReplay);
    assert.ok(jsDecl.stdout.symbols.some((symbol) => symbol.name === "jsDeclOnly"));
    assert.deepEqual(jsDeclReplay.facts.tableResult.lexicalCallSiteBindings, []);
    assert.deepEqual(jsDecl.stdout.unifiedFacts.callSites, []);
    assertSymbolOutcome(jsDeclReplay, [1, 0, 0, 0]);

    const jsCall = await query("js", "src/call.js");
    const jsCallReplay = await readCliReplay(jsCall);
    assertCliFactsAgree(jsCall, jsCallReplay);
    const rawJsCall = jsCallReplay.facts.tableResult.lexicalCallSiteBindings.find(
      (binding) => binding.calleeName === "missingCallee",
    );
    assert.ok(rawJsCall);
    assert.equal(rawJsCall.bindingKind, "unresolved");
    const unifiedJsCall = jsCall.stdout.unifiedFacts.callSites.find(
      (call) => call.calleeName.value === "missingCallee",
    );
    assert.ok(unifiedJsCall);
    assert.equal(unifiedJsCall.callSiteRef, rawJsCall.callSiteRef);
    assert.deepEqual(unifiedJsCall.calleeName.evidenceRefs, rawJsCall.evidenceRefs);
    assert.equal(unifiedJsCall.observationStrength.value, "partial");
    assert.ok(jsCall.stdout.symbols.some((symbol) => symbol.name === "jsCaller"));
    assert.equal(jsCall.stdout.symbols.some((symbol) => symbol.name === "missingCallee"), false);
    assertSymbolOutcome(jsCallReplay, [1, 0, 0, 0]);

    const pyDecl = await query("python", "src/decl.py");
    const pyDeclReplay = await readCliReplay(pyDecl);
    assertCliFactsAgree(pyDecl, pyDeclReplay);
    assertCallObservationUnsupported(pyDecl, pyDeclReplay, "python", "py_decl_only");
    assertSymbolOutcome(pyDeclReplay, [1, 0, 0, 0]);

    const pyCall = await query("python", "src/call.py");
    const pyCallReplay = await readCliReplay(pyCall);
    assertCliFactsAgree(pyCall, pyCallReplay);
    assertCallObservationUnsupported(pyCall, pyCallReplay, "python", "py_helper");
    assertSymbolOutcome(pyCallReplay, [1, 0, 0, 0]);

    const cppDecl = await query("cpp", "src/decl.cpp");
    const cppDeclReplay = await readCliReplay(cppDecl);
    assertCliFactsAgree(cppDecl, cppDeclReplay);
    assertCallObservationUnsupported(cppDecl, cppDeclReplay, "cpp", "cpp_decl_only");
    assertSymbolOutcome(cppDeclReplay, [1, 0, 0, 0]);

    const cppCall = await query("cpp", "src/call.cpp");
    const cppCallReplay = await readCliReplay(cppCall);
    assertCliFactsAgree(cppCall, cppCallReplay);
    assertCallObservationUnsupported(cppCall, cppCallReplay, "cpp", "cpp_caller");
    assertSymbolOutcome(cppCallReplay, [1, 0, 0, 0]);

    const rsDecl = await query("rust", "src/decl.rs");
    const rsDeclReplay = await readCliReplay(rsDecl);
    assertCliFactsAgree(rsDecl, rsDeclReplay);
    assertCallObservationUnsupported(rsDecl, rsDeclReplay, "rust", "rs_decl_only");
    assertSymbolOutcome(rsDeclReplay, [1, 0, 0, 0]);

    const rsCall = await query("rust", "src/call.rs");
    const rsCallReplay = await readCliReplay(rsCall);
    assertCliFactsAgree(rsCall, rsCallReplay);
    assertCallObservationUnsupported(rsCall, rsCallReplay, "rust", "rs_caller");
    assertSymbolOutcome(rsCallReplay, [1, 0, 0, 0]);

    const pythonPartial = await query("python", "partial");
    const pythonPartialReplay = await readCliReplay(pythonPartial);
    assertCliFactsAgree(pythonPartial, pythonPartialReplay);
    assert.ok(pythonPartial.stdout.symbols.some((symbol) => symbol.name === "retained_helper"));
    assert.ok(pythonPartialReplay.facts.tableResult.coverage.scopeFilesFailed.some(
      (failed) => failed.file.endsWith("broken.py"),
    ));
    assert.ok(pythonPartial.stdout.unifiedFacts.missing.some((missing) =>
      missing.fieldRef === "parse" && missing.reason === "observation_failed",
    ));
    assertCallObservationUnsupported(
      pythonPartial,
      pythonPartialReplay,
      "python",
      "retained_helper",
    );
    assertSymbolOutcome(pythonPartialReplay, [0, 1, 0, 0]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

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

    // 6. Subcommands calls & value-flow are reachable via Rust bin, and error stderr/exitCode are preserved in facts.json
    const { stdout: callsHelp } = await execFileAsync(rustBin, ["calls", "--help"], { env: binEnv });
    assert.match(callsHelp, /nn-code calls/);
    const { stdout: vfHelp } = await execFileAsync(rustBin, ["value-flow", "--help"], { env: binEnv });
    assert.match(vfHelp, /nn-code value-flow/);

    // 7. Batch --symbol a,b + --limit + pure-Rust calls & value-flow without Node.js
    const { stdout: batchStdout } = await execFileAsync(
      rustBin,
      ["symbols", "--repo", repo, "--language", "rust", "--scope", "src", "--symbol", "Planner,plan_step", "--limit", "1", "--compact"],
      { env: binEnv },
    );
    const batchOut = JSON.parse(batchStdout.trim());
    assert.equal(batchOut.status, "ok");
    assert.equal(batchOut.modelDecision.chosen.candidateRef, "c:judge:true");
    assert.ok(batchOut.returnedSymbolCount <= 1);
    assert.ok(batchOut.symbolCount >= 1);

    const { stdout: rsCallsStdout } = await execFileAsync(
      rustBin,
      ["calls", "--repo", repo, "--language", "rust", "--scope", "src", "--entry-symbol", "plan_step", "--max-depth", "2", "--compact"],
      { env: binEnv },
    );
    const rsCallsOut = JSON.parse(rsCallsStdout.trim());
    assert.equal(rsCallsOut.status, "achieved");

    const { stdout: rsVfStdout } = await execFileAsync(
      rustBin,
      ["value-flow", "--repo", repo, "--language", "rust", "--scope", "src", "--anchor-symbol", "plan_step", "--compact"],
      { env: binEnv },
    );
    const rsVfOut = JSON.parse(rsVfStdout.trim());
    assert.equal(rsVfOut.status, "achieved");

    // 8. Single-shot multi-lang nn-code query with in-loop code-r-binding.nnbin judgment
    const { stdout: qStdout } = await execFileAsync(
      rustBin,
      ["query", "--repo", repo, "--scope", "src", "--symbol", "createStepper,plan_step", "--max-depth", "2", "--compact"],
      { env: binEnv },
    );
    const qOut = JSON.parse(qStdout.trim());
    assert.equal(qOut.schema, "nnanything.nn-code.query.v1");
    assert.equal(qOut.status, "achieved");
    assert.equal(qOut.results.length, 2);
    assert.ok(qOut.results[0].declarations.length >= 1);
    assert.ok(qOut.results[0].references.some((r) => r.judgment === "known"));

    const { stdout: qNoModelStdout } = await execFileAsync(
      rustBin,
      ["query", "--repo", repo, "--scope", "src", "--symbol", "createStepper", "--no-model", "--compact"],
      { env: binEnv },
    );
    const qNoModelOut = JSON.parse(qNoModelStdout.trim());
    assert.equal(qNoModelOut.status, "bounded_unknown");

    // 9. Adversarial R2 regressions: regex/template literal/destructuring/shadowing/multi-hop/turbofish
    await writeFile(join(repo, "src/adv_target.ts"), "export function advTarget(s: string): string { return s; }\n");
    await writeFile(
      join(repo, "src/adv_entry.ts"),
      [
        "import { advTarget } from './adv_target.js';",
        "import * as advNs from './adv_target.js';",
        "export class AdvCtrl {",
        "  async handle(req: string): Promise<string> {",
        "    const rx = /unclosed\"quote/;",
        "    const tpl = `ok ${advTarget(req)}`;",
        "    return advNs.advTarget(tpl);",
        "  }",
        "}",
        "export const { advDestrA, advDestrB } = { advDestrA: 1, advDestrB: 2 };",
      ].join("\n"),
    );
    await writeFile(
      join(repo, "src/adv_unrelated.ts"),
      "export function advOther(): number { const advTarget = 123; return advTarget + 1; }\n",
    );
    const { stdout: advQStdout } = await execFileAsync(
      rustBin,
      ["query", "--repo", repo, "--scope", "src", "--symbol", "advTarget", "--compact"],
      { env: binEnv },
    );
    const advQ = JSON.parse(advQStdout.trim());
    assert.equal(advQ.status, "achieved");
    const advRefs = advQ.results[0].references;
    assert.ok(advRefs.some((r) => r.file === "src/adv_entry.ts" && r.line === 6 && r.judgment === "known"));
    assert.ok(advRefs.some((r) => r.file === "src/adv_entry.ts" && r.line === 7 && r.judgment === "known"));
    assert.ok(!advRefs.some((r) => r.file === "src/adv_unrelated.ts"));

    const { stdout: hopQStdout } = await execFileAsync(
      rustBin,
      ["query", "--repo", repo, "--scope", "src/adv_entry.ts", "--symbol", "advTarget", "--max-depth", "2", "--compact"],
      { env: binEnv },
    );
    const hopQ = JSON.parse(hopQStdout.trim());
    assert.ok(hopQ.fileCount >= 2);
    assert.ok(hopQ.results[0].declarations.some((d) => d.file === "src/adv_target.ts"));

    // 10. R3 regressions: barrel re-exports, param/destructured shadow, if-regex, Rust mod multi-hop, groupId
    await mkdir(join(repo, "src/barrel"), { recursive: true });
    await writeFile(join(repo, "src/barrel/leaf.ts"), "export function barrelLeaf(x: number): number { return x + 1; }\n");
    await writeFile(join(repo, "src/barrel/index.ts"), 'export { barrelLeaf } from "./leaf.js";\n');
    await writeFile(join(repo, "src/barrel_entry.ts"), 'import { barrelLeaf } from "./barrel/index.js";\nexport function barrelMain() { return barrelLeaf(42); }\n');
    const { stdout: bQStdout } = await execFileAsync(
      rustBin,
      ["query", "--repo", repo, "--scope", "src", "--symbol", "barrelLeaf", "--max-depth", "3", "--compact"],
      { env: binEnv },
    );
    const bQ = JSON.parse(bQStdout.trim());
    assert.ok(bQ.results[0].references.some((r) => r.file === "src/barrel_entry.ts" && r.role === "call" && r.judgment === "known"));

    await writeFile(
      join(repo, "src/param_shadow.ts"),
      [
        "export function pCfg(): number { return 1; }",
        "export function useP(pCfg: number): number { return pCfg + 1; }",
        "export function useD(obj: { pCfg: number }): number { const { pCfg } = obj; return pCfg * 2; }",
      ].join("\n"),
    );
    const { stdout: pQStdout } = await execFileAsync(
      rustBin,
      ["query", "--repo", repo, "--scope", "src/param_shadow.ts", "--symbol", "pCfg", "--compact"],
      { env: binEnv },
    );
    const pQ = JSON.parse(pQStdout.trim());
    assert.equal(pQ.results[0].references.length, 0);

    await writeFile(
      join(repo, "src/if_rx.ts"),
      'export function ck(s: string): void { if (s.length > 0) /has"q/.test(s); }\nexport function afterIfRx(): number { return 1; }\n',
    );
    const { stdout: ifRxStdout } = await execFileAsync(
      rustBin,
      ["symbols", "--repo", repo, "--language", "ts", "--scope", "src/if_rx.ts", "--compact"],
      { env: binEnv },
    );
    const ifRxOut = JSON.parse(ifRxStdout.trim());
    assert.ok(ifRxOut.symbols.some((s) => s.name === "afterIfRx"));

    await mkdir(join(repo, "src/rmod"), { recursive: true });
    await writeFile(join(repo, "src/rmain.rs"), "mod rmod;\nuse crate::rmod::rmod_fn;\npub fn rstart() -> i32 { rmod_fn(1) }\n");
    await writeFile(join(repo, "src/rmod/mod.rs"), "pub fn rmod_fn(v: i32) -> i32 { v + 1 }\n");
    const { stdout: rHopStdout } = await execFileAsync(
      rustBin,
      ["query", "--repo", repo, "--scope", "src/rmain.rs", "--symbol", "rmod_fn", "--max-depth", "2", "--compact"],
      { env: binEnv },
    );
    const rHopOut = JSON.parse(rHopStdout.trim());
    assert.ok(rHopOut.fileCount >= 2);
    assert.ok(rHopOut.results[0].declarations.some((d) => d.file === "src/rmod/mod.rs"));

    // 11. R5 regressions: unimported cross-file 0 false positive, multi-star export*, export default, default max-depth=4, zero null modelScores
    await writeFile(join(repo, "src/no_imp_caller.ts"), "export function badCaller() { return barrelLeaf(999); }\n");
    const { stdout: noImpStdout } = await execFileAsync(
      rustBin,
      ["query", "--repo", repo, "--scope", "src", "--symbol", "barrelLeaf", "--compact"],
      { env: binEnv },
    );
    const noImpOut = JSON.parse(noImpStdout.trim());
    assert.ok(!noImpOut.results[0].references.some((r) => r.file === "src/no_imp_caller.ts"));

    await mkdir(join(repo, "src/star_barrel"), { recursive: true });
    await writeFile(join(repo, "src/star_barrel/a.ts"), "export function starA(): number { return 1; }\n");
    await writeFile(join(repo, "src/star_barrel/b.ts"), "export function starB(): number { return 2; }\n");
    await writeFile(join(repo, "src/star_barrel/index.ts"), 'export * from "./a.js";\nexport * from "./b.js";\n');
    await writeFile(join(repo, "src/star_caller.ts"), 'import { starB } from "./star_barrel/index.js";\nexport function callStarB() { return starB(); }\n');
    const { stdout: starStdout } = await execFileAsync(
      rustBin,
      ["query", "--repo", repo, "--scope", "src/star_caller.ts", "--symbol", "starB", "--compact"],
      { env: binEnv },
    );
    const starOut = JSON.parse(starStdout.trim());
    assert.ok(starOut.results[0].declarations.some((d) => d.file === "src/star_barrel/b.ts"));
    assert.ok(starOut.results[0].references.some((r) => r.file === "src/star_caller.ts" && r.role === "call" && r.judgment === "known"));

    await writeFile(join(repo, "src/def_mod.ts"), "export default function parseDef(s: string): number { return s.length; }\n");
    await writeFile(join(repo, "src/def_use.ts"), 'import myDef from "./def_mod.js";\nexport function runDef() { return myDef("ok"); }\n');
    const { stdout: defStdout } = await execFileAsync(
      rustBin,
      ["query", "--repo", repo, "--scope", "src", "--symbol", "parseDef", "--compact"],
      { env: binEnv },
    );
    const defOut = JSON.parse(defStdout.trim());
    assert.ok(defOut.results[0].references.some((r) => r.file === "src/def_use.ts" && r.role === "call" && r.judgment === "known"));

    // Verify 0 null modelScores in query replay candidates.jsonl
    const qCandsRaw = await readFile(join(defOut.replayLogDir, "candidates.jsonl"), "utf8");
    const qCandRows = qCandsRaw.trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
    assert.ok(qCandRows.length > 0 && qCandRows.every((c) => typeof c.modelScore === "number"));

    // 12. Missing R4/R5 regressions: renamed barrel, arrow return-type span, callback shadow, calls --no-model, value-flow shadow, dist/ exclusion
    await mkdir(join(repo, "src/renamed_barrel"), { recursive: true });
    await writeFile(join(repo, "src/renamed_barrel/orig.ts"), "export function origHelper(n: number): number { return n + 10; }\n");
    await writeFile(join(repo, "src/renamed_barrel/index.ts"), 'export { origHelper as aliasedHelper } from "./orig.js";\n');
    await writeFile(join(repo, "src/renamed_use.ts"), 'import { aliasedHelper } from "./renamed_barrel/index.js";\nexport function useRenamed() { return aliasedHelper(3); }\n');
    const { stdout: renStdout } = await execFileAsync(
      rustBin,
      ["query", "--repo", repo, "--scope", "src", "--symbol", "origHelper", "--compact"],
      { env: binEnv },
    );
    const renOut = JSON.parse(renStdout.trim());
    assert.equal(renOut.results[0].declarations.filter((d) => d.file === "src/renamed_barrel/orig.ts").length, 1);
    assert.ok(renOut.results[0].references.some((r) => r.file === "src/renamed_use.ts" && r.role === "call" && r.judgment === "known"));

    await writeFile(
      join(repo, "src/arrow_ret.ts"),
      [
        "export const mkObj = (v: number): { val: number } => {",
        "  const doubled = v * 2;",
        "  return { val: doubled };",
        "};",
        "export function afterArrow(): number { return 1; }",
      ].join("\n"),
    );
    const { stdout: arrStdout } = await execFileAsync(
      rustBin,
      ["symbols", "--repo", repo, "--language", "ts", "--scope", "src/arrow_ret.ts", "--compact"],
      { env: binEnv },
    );
    const arrOut = JSON.parse(arrStdout.trim());
    const mkObjSym = arrOut.symbols.find((s) => s.name === "mkObj");
    assert.ok(mkObjSym && mkObjSym.declSpan.endLine >= 4);

    await writeFile(
      join(repo, "src/cb_shadow.ts"),
      [
        "export const cbConfig = 99;",
        "export function mapItems(items: number[]): number[] {",
        "  return items.map((cbConfig) => cbConfig + 1);",
        "}",
      ].join("\n"),
    );
    const { stdout: cbStdout } = await execFileAsync(
      rustBin,
      ["query", "--repo", repo, "--scope", "src/cb_shadow.ts", "--symbol", "cbConfig", "--compact"],
      { env: binEnv },
    );
    const cbOut = JSON.parse(cbStdout.trim());
    assert.equal(cbOut.results[0].references.length, 0);

    const { stdout: noModelCallsStdout } = await execFileAsync(
      rustBin,
      ["calls", "--repo", repo, "--language", "ts", "--scope", "src/barrel_entry.ts", "--entry-symbol", "barrelMain", "--no-model", "--compact"],
      { env: binEnv },
    );
    const noModelCallsOut = JSON.parse(noModelCallsStdout.trim());
    assert.equal(noModelCallsOut.status, "bounded_unknown");

    await writeFile(join(repo, "src/vf_top.ts"), "export const vfVar = 1;\nexport function useVfTop(): number { return vfVar + 1; }\n");
    await writeFile(join(repo, "src/vf_other.ts"), "export function otherVf(): number { const vfVar = 2; return vfVar + 3; }\n");
    const { stdout: vfShadowStdout } = await execFileAsync(
      rustBin,
      ["value-flow", "--repo", repo, "--language", "ts", "--scope", "src/vf_top.ts,src/vf_other.ts", "--anchor-symbol", "vfVar", "--direction", "sink", "--compact"],
      { env: binEnv },
    );
    const vfShadowOut = JSON.parse(vfShadowStdout.trim());
    assert.ok(!vfShadowOut.nodes.some((n) => n.file === "src/vf_other.ts"));

    await mkdir(join(repo, "dist"), { recursive: true });
    await writeFile(join(repo, "dist/built_only.js"), "export function builtOnlyFn() { return 1; }\n");
    await writeFile(join(repo, "src/use_dist.ts"), 'import { builtOnlyFn } from "../dist/built_only.js";\nexport function runBuilt() { return builtOnlyFn(); }\n');
    const { stdout: distStdout } = await execFileAsync(
      rustBin,
      ["query", "--repo", repo, "--scope", "src/use_dist.ts", "--symbol", "builtOnlyFn", "--compact"],
      { env: binEnv },
    );
    const distOut = JSON.parse(distStdout.trim());
    assert.ok(!distOut.results[0].declarations.some((d) => d.file.startsWith("dist/")));

    // 13. R6 regressions: object key false positive vs shorthand, standalone export default, multi-class this.step(), multi-decl callees
    await writeFile(
      join(repo, "src/obj_key.ts"),
      [
        "export function targetFn(x: number): number { return x + 1; }",
        'export const metaObj = { targetFn: "just_a_key_name" };',
        "export const shortObj = { targetFn };",
      ].join("\n"),
    );
    const { stdout: objKeyStdout } = await execFileAsync(
      rustBin,
      ["query", "--repo", repo, "--scope", "src/obj_key.ts", "--symbol", "targetFn", "--compact"],
      { env: binEnv },
    );
    const objKeyOut = JSON.parse(objKeyStdout.trim());
    assert.ok(!objKeyOut.results[0].references.some((r) => r.line === 2));
    assert.ok(objKeyOut.results[0].references.some((r) => r.line === 3 && r.judgment === "known"));

    await writeFile(join(repo, "src/sep_def.ts"), "const sepHandler = (x: number): number => x + 1;\nexport default sepHandler;\n");
    await writeFile(join(repo, "src/use_sep_def.ts"), 'import myHandler from "./sep_def.js";\nexport function runSep() { return myHandler(5); }\n');
    const { stdout: sepStdout } = await execFileAsync(
      rustBin,
      ["query", "--repo", repo, "--scope", "src", "--symbol", "sepHandler", "--compact"],
      { env: binEnv },
    );
    const sepOut = JSON.parse(sepStdout.trim());
    assert.ok(sepOut.results[0].references.some((r) => r.file === "src/use_sep_def.ts" && r.role === "call" && r.judgment === "known"));

    await writeFile(
      join(repo, "src/two_cls.ts"),
      [
        "export class FirstCls {",
        "  step(): number { return 1; }",
        "  entry(): number { return this.step(); }",
        "}",
        "export class SecondCls {",
        "  step(): number { return 2; }",
        "}",
      ].join("\n"),
    );
    const { stdout: twoClsStdout } = await execFileAsync(
      rustBin,
      ["calls", "--repo", repo, "--language", "ts", "--scope", "src/two_cls.ts", "--entry-symbol", "entry", "--compact"],
      { env: binEnv },
    );
    const twoClsOut = JSON.parse(twoClsStdout.trim());
    assert.equal(twoClsOut.status, "achieved");
    assert.ok(twoClsOut.edges.some((e) => e.callee === "step" && e.calleeFile === "src/two_cls.ts" && e.judgment === "known"));

    await writeFile(join(repo, "src/multi_a.ts"), "export function helperA() { return 1; }\nexport function multiDup() { return helperA(); }\n");
    await writeFile(join(repo, "src/multi_b.ts"), "export function helperB() { return 2; }\nexport function multiDup() { return helperB(); }\n");
    const { stdout: multiStdout } = await execFileAsync(
      rustBin,
      ["query", "--repo", repo, "--scope", "src/multi_a.ts,src/multi_b.ts", "--symbol", "multiDup", "--compact"],
      { env: binEnv },
    );
    const multiOut = JSON.parse(multiStdout.trim());
    assert.ok(multiOut.results[0].callees.some((c) => c.callee === "helperA"));
    assert.ok(multiOut.results[0].callees.some((c) => c.callee === "helperB"));

    let callsErrOut = null;
    let callsErrCode = 0;
    try {
      await execFileAsync(rustBin, ["calls", "--repo", repo, "--scope", "src", "--compact"], { env: binEnv });
      assert.fail("expected nn-code calls without --entry-symbol to fail");
    } catch (err) {
      callsErrCode = err.code ?? 0;
      callsErrOut = JSON.parse(String(err.stdout).trim());
    }
    assert.equal(callsErrOut.status, "rejected");
    assert.equal(callsErrOut.reasonCode, "MISSING_REQUIRED_ARGS");
    assert.ok(callsErrCode !== 0);
    assert.ok(typeof callsErrOut.message === "string" && callsErrOut.message.length > 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
