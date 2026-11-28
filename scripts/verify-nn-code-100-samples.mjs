#!/usr/bin/env node
import { execFile } from "node:child_process";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

import { startNativeInferHttpServer } from "../application/cli-runner/client.mjs";

const execFileAsync = promisify(execFile);
const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..");
const NN_CODE_BIN = process.env.NN_CODE_BIN || "/Users/fanzhang/.local/bin/nn-code";
const MODELS_DIR = join(REPO_ROOT, "training/weights/nn-code-models");

async function walkFiles(rootDir, subDir, extRe, limit) {
  const results = [];
  async function walk(dir) {
    if (results.length >= limit) return;
    let entries = [];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (results.length >= limit) return;
      if (ent.name === "node_modules" || ent.name === ".git" || ent.name === "dist" || ent.name === "target" || ent.name === "__pycache__") continue;
      const full = join(dir, ent.name);
      if (ent.isDirectory()) await walk(full);
      else if (ent.isFile() && extRe.test(ent.name)) results.push(relative(rootDir, full));
    }
  }
  await walk(join(rootDir, subDir));
  return results;
}

async function runNnCode(args) {
  const started = Date.now();
  try {
    const { stdout, stderr } = await execFileAsync(NN_CODE_BIN, args, {
      maxBuffer: 20 * 1024 * 1024,
      timeout: 30000,
    });
    return { exitCode: 0, stdout: JSON.parse(stdout.trim()), stderr, durationMs: Date.now() - started };
  } catch (err) {
    let parsed = null;
    try {
      parsed = JSON.parse((err.stdout || "").trim());
    } catch {
      parsed = null;
    }
    return {
      exitCode: err.code ?? 1,
      stdout: parsed,
      rawStdout: err.stdout || "",
      stderr: err.stderr || err.message,
      durationMs: Date.now() - started,
    };
  }
}

async function discoverRealSamples() {
  const nnRepo = REPO_ROOT;
  const rcRepo = "/Users/fanzhang/Documents/github/routecodex";
  const appsdkRepo = "/Users/fanzhang/Documents/github/appsdk";
  const xzRepo = "/Users/fanzhang/Documents/github/xiaozhi-esp32-2.2.4";
  const gaRepo = "/Volumes/extension/code/GroundAnything";

  const nnTs = await walkFiles(nnRepo, "lib", /\.ts$/, 25);
  const nnRs = await walkFiles(nnRepo, "scripts/native", /\.rs$/, 3);
  const appRs = await walkFiles(appsdkRepo, ".", /\.rs$/, 7);
  const gaPy = await walkFiles(gaRepo, ".", /\.py$/, 10);
  const xzCpp = await walkFiles(xzRepo, "main", /\.(cc|cpp)$/, 10);

  return {
    nnRepo, rcRepo, appsdkRepo, xzRepo, gaRepo,
    nnTs, nnRs, appRs, gaPy, xzCpp,
  };
}

async function main() {
  const d = await discoverRealSamples();
  const server = await startNativeInferHttpServer(MODELS_DIR);
  const results = [];

  try {
    // 1. 55 symbols samples across TS, Rust, Python, C++
    const symbolSpecs = [
      ...d.nnTs.slice(0, 25).map((f, i) => ({ repo: d.nnRepo, language: "ts", scope: f, neg: i === 24 })),
      ...d.nnRs.map((f) => ({ repo: d.nnRepo, language: "rust", scope: f, neg: false })),
      ...d.appRs.slice(0, 7).map((f, i) => ({ repo: d.appsdkRepo, language: "rust", scope: f, neg: i === 6 })),
      ...d.gaPy.slice(0, 10).map((f, i) => ({ repo: d.gaRepo, language: "python", scope: f, neg: i === 9 })),
      ...d.xzCpp.slice(0, 10).map((f, i) => ({ repo: d.xzRepo, language: "cpp", scope: f, neg: i === 9 })),
    ];

    for (let i = 0; i < symbolSpecs.length; i += 1) {
      const spec = symbolSpecs[i];
      const args = [
        "symbols",
        "--repo", spec.repo,
        "--language", spec.language,
        "--scope", spec.scope,
        "--model-server", server.baseUrl,
        "--model", "tsjs-symbols",
        ...(spec.neg ? ["--symbol", "__nonexistent_symbol_xyz__"] : []),
        "--compact",
      ];
      const r = await runNnCode(args);
      const out = r.stdout;
      const ok = r.exitCode === 0
        && out?.status === "ok"
        && out?.debug === true
        && out?.modelDecision !== null
        && (spec.neg ? out.symbolCount === 0 : out.symbolCount >= 0)
        && typeof out.replayLogDir === "string";

      results.push({
        index: results.length + 1,
        direction: "symbols",
        language: spec.language,
        repo: spec.repo.split("/").pop(),
        scope: spec.scope,
        negativeFilter: spec.neg,
        passed: ok,
        symbolCount: out?.symbolCount ?? null,
        importsObserved: out?.importsObserved ?? null,
        importCount: out?.importCount ?? null,
        callSitesCount: out?.unifiedFacts?.callSites?.length ?? null,
        chosen: out?.modelDecision?.chosen?.candidateRef ?? null,
        durationMs: r.durationMs,
        error: ok ? null : (r.stderr || r.rawStdout || "assertion_failed"),
      });

      // If non-neg and we found a real symbol, we can also verify exact --symbol filter on first few
    }

    // 2. 15 calls samples on real TS functions
    const callTargets = [
      [d.nnRepo, "lib/cli-symbols.ts", "runCliSymbols", 0],
      [d.nnRepo, "lib/cli-symbols.ts", "runCliSymbols", 1],
      [d.nnRepo, "lib/cli-call-depth.ts", "runCliCalleeCallGraphGoal", 1],
      [d.nnRepo, "lib/cli-value-flow.ts", "runCliValueFlowGoal", 1],
      [d.nnRepo, "lib/adapters/tsjs-unified-adapter.ts", "mapTsJsSymbolTableToUnifiedFacts", 1],
      [d.nnRepo, "lib/adapters/rust-unified-adapter.ts", "mapRustSymbolTableToUnifiedFacts", 1],
      [d.nnRepo, "lib/adapters/syntax-unified-adapter.ts", "mapSyntaxSymbolTableToUnifiedFacts", 1],
      [d.nnRepo, "lib/adapters/cli/python-symbol-table-adapter.ts", "runPythonSymbolTable", 1],
      [d.nnRepo, "lib/adapters/cli/cpp-symbol-table-adapter.ts", "runCppSymbolTable", 1],
      [d.nnRepo, "lib/training/unified-forward.ts", "forwardUnifiedScore", 1],
      [d.nnRepo, "lib/training/group-loss.ts", "fullBatchEpochStep", 1],
      [d.nnRepo, "lib/training/unified-model-package.ts", "loadUnifiedModelPackageFromFile", 1],
      [d.nnRepo, "lib/training/cli-unified-training-entry.ts", "trainCliUnifiedCommandPolicy", 1],
      [d.nnRepo, "lib/filters/syntax-symbol-table-policy.ts", "projectSyntaxSymbolTableResult", 1],
      [d.nnRepo, "lib/workflow/recursive-goal/module.ts", "runRecursiveGoal", 1],
    ];

    for (const [repo, entryFile, entrySymbol, maxDepth] of callTargets) {
      const scopePrefix = entryFile.split("/").slice(0, 2).join("/");
      const r = await runNnCode([
        "calls",
        "--repo", repo,
        "--entry-file", entryFile,
        "--entry-symbol", entrySymbol,
        "--max-depth", String(maxDepth),
        "--scope", scopePrefix,
        "--model-server", server.baseUrl,
        "--model", "cli-calls",
      ]);
      const out = r.stdout;
      const ok = out !== null && out.modelDecision !== null && Array.isArray(out.modelDecision?.candidates) && out.modelDecision.candidates.length === 4;
      results.push({
        index: results.length + 1,
        direction: "calls",
        language: "ts",
        repo: repo.split("/").pop(),
        scope: `${entryFile}#${entrySymbol}@d${maxDepth}`,
        passed: ok,
        status: out?.status ?? null,
        chosen: out?.modelDecision?.chosen?.candidateRef ?? null,
        durationMs: r.durationMs,
        error: ok ? null : (r.stderr || r.rawStdout || "calls_failed"),
      });
    }

    // 3. 15 value-flow samples on real TS anchors
    const vfTargets = [
      [d.nnRepo, "lib/adapters/syntax-unified-adapter.ts", "table", "mapSyntaxSymbolTableToUnifiedFacts", "origin"],
      [d.nnRepo, "lib/adapters/syntax-unified-adapter.ts", "callSites", "mapSyntaxSymbolTableToUnifiedFacts", "sink"],
      [d.nnRepo, "lib/adapters/rust-unified-adapter.ts", "table", "mapRustSymbolTableToUnifiedFacts", "origin"],
      [d.nnRepo, "lib/adapters/tsjs-unified-adapter.ts", "table", "mapTsJsSymbolTableToUnifiedFacts", "origin"],
      [d.nnRepo, "lib/adapters/cli/python-symbol-table-adapter.ts", "rawRequest", "runPythonSymbolTable", "origin"],
      [d.nnRepo, "lib/adapters/cli/cpp-symbol-table-adapter.ts", "rawRequest", "runCppSymbolTable", "origin"],
      [d.nnRepo, "lib/training/unified-forward.ts", "input", "forwardUnifiedScore", "origin"],
      [d.nnRepo, "lib/training/unified-forward.ts", "tensors", "forwardUnifiedScore", "origin"],
      [d.nnRepo, "lib/training/group-loss.ts", "tensors", "fullBatchEpochStep", "origin"],
      [d.nnRepo, "lib/training/group-loss.ts", "groups", "fullBatchEpochStep", "origin"],
      [d.nnRepo, "lib/filters/syntax-symbol-table-policy.ts", "raw", "validateSyntaxSymbolRequest", "origin"],
      [d.nnRepo, "lib/cli-symbols.ts", "argv", "runCliSymbols", "origin"],
      [d.nnRepo, "lib/cli-call-depth.ts", "request", "runCliCalleeCallGraphGoal", "origin"],
      [d.nnRepo, "lib/cli-value-flow.ts", "request", "runCliValueFlowGoal", "origin"],
      [d.nnRepo, "lib/cli-content-search.ts", "request", "runCliContentSearchGoal", "origin"],
    ];

    for (const [repo, anchorFile, anchorSym, lexPath, dir] of vfTargets) {
      const scopePrefix = anchorFile.split("/").slice(0, 2).join("/");
      const r = await runNnCode([
        "value-flow",
        "--repo", repo,
        "--anchor-file", anchorFile,
        "--anchor-symbol", anchorSym,
        "--anchor-lexical-path", lexPath,
        "--scope", scopePrefix,
        "--direction", dir,
        "--model-server", server.baseUrl,
        "--model", "cli-value-flow",
      ]);
      const out = r.stdout;
      const ok = out !== null && out.modelDecision !== null && Array.isArray(out.modelDecision?.candidates) && out.modelDecision.candidates.length === 4;
      results.push({
        index: results.length + 1,
        direction: "value-flow",
        language: "ts",
        repo: repo.split("/").pop(),
        scope: `${anchorFile}#${lexPath}:${anchorSym}(${dir})`,
        passed: ok,
        status: out?.status ?? null,
        chosen: out?.modelDecision?.chosen?.candidateRef ?? null,
        durationMs: r.durationMs,
        error: ok ? null : (r.stderr || r.rawStdout || "vf_failed"),
      });
    }

    // 4. 15 search (cli/A) samples covering all 13 trained heads + 2 variants
    const searchSpecs = [
      ["sessionCwd", "observe", "none", [], "pwd"],
      ["directoryEntries", "observe", "none", [], "ls"],
      ["directoryEntries", "observe", "none", ["--unresolved"], "DEFER"],
      ["pathAbsolute", "observe", "none", [], "path.resolve"],
      ["pathRelative", "observe", "none", [], "path.relative"],
      ["pathParts", "observe", "none", [], "path.parts"],
      ["entryInspect", "observe", "none", [], "entry.inspect"],
      ["unregistered", "unregistered", "none", [], "unsupported"],
      ["directoryEntries", "observe", "find", [], "find"],
      ["directoryEntries", "observe", "rg", [], "rg"],
      ["directoryEntries", "observe", "grep", [], "grep"],
      ["directoryEntries", "observe", "rg", ["--follow-up-read"], "rg"],
      ["directoryEntries", "observe", "find", ["--follow-up-read"], "find"],
      ["directoryEntries", "observe", "grep", ["--follow-up-read"], "grep"],
      ["entryInspect", "observe", "none", ["--follow-up-read"], "entry.inspect"],
    ];

    for (const [pg, pred, tool, extra, expectedHead] of searchSpecs) {
      const r = await runNnCode([
        "search",
        "--property-group", pg,
        "--predicate", pred,
        "--tool", tool,
        ...extra,
        "--model-server", server.baseUrl,
        "--model", "cli-raw",
        "--compact",
      ]);
      const out = r.stdout;
      const chosenHead = out?.modelDecision?.chosen?.head ?? null;
      const ok = r.exitCode === 0 && out?.status === "ok" && chosenHead === expectedHead;
      results.push({
        index: results.length + 1,
        direction: "search",
        language: "cli",
        repo: "cli-raw",
        scope: `${pg}/${pred}/${tool}${extra.join("")}`,
        passed: ok,
        expectedHead,
        chosen: chosenHead,
        durationMs: r.durationMs,
        error: ok ? null : (r.stderr || `expected=${expectedHead} got=${chosenHead}`),
      });
    }

    const total = results.length;
    const passed = results.filter((r) => r.passed).length;
    const failed = results.filter((r) => !r.passed);
    const byDirection = {};
    for (const r of results) {
      if (!byDirection[r.direction]) byDirection[r.direction] = { total: 0, passed: 0, failed: 0 };
      byDirection[r.direction].total += 1;
      if (r.passed) byDirection[r.direction].passed += 1;
      else byDirection[r.direction].failed += 1;
    }

    const report = {
      schema: "nnanything.nn-code.100-sample-verification.v1",
      timestamp: new Date().toISOString(),
      total,
      passed,
      failedCount: failed.length,
      byDirection,
      failures: failed.slice(0, 20),
      results,
    };
    const reportPath = join(REPO_ROOT, "training/results/nn-code-100-samples-report.json");
    await mkdir(dirname(reportPath), { recursive: true });
    await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    process.stdout.write(`${JSON.stringify({ total, passed, failedCount: failed.length, byDirection, reportPath, firstFailures: failed.slice(0, 5) }, null, 2)}\n`);
    if (failed.length > 0) process.exitCode = 1;
  } finally {
    server.close();
  }
}

main().catch((err) => {
  process.stderr.write(`${err instanceof Error ? err.stack || err.message : String(err)}\n`);
  process.exitCode = 1;
});
