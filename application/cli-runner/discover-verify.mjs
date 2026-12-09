import { mkdir, realpath, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadLiteralSearchPackage } from "../../dist/training/literal-search-package.js";
import { runUnifiedDiscoverVerify } from "../../dist/adapters/cli/unified-discover-verify.js";
import { createRealNnCodeOperators } from "../../dist/adapters/cli/nn-code-discover-verify-operators.js";

const VALID_LANGUAGES = new Set(["js", "ts", "rust", "python", "cpp", "swift"]);
const startedMs = Date.now();
const runId = `nn-code-${startedMs}-${process.pid}`;
const rawArgv = process.argv.slice(2);

let logEnabled = true;
let logDirOverride = null;

async function persistLogBundle(exitCode, responsePayload, modelSelections) {
  if (!logEnabled) return null;
  try {
    const baseHome = process.env.NN_CODE_HOME || join(homedir(), ".nn-node");
    const targetDir = logDirOverride ? resolve(logDirOverride, runId) : join(baseHome, "logs", runId);
    await mkdir(targetDir, { recursive: true });
    const requestRecord = {
      schema: "nnanything.nn-code.request-log.v1",
      runId,
      timestampMs: startedMs,
      cwd: process.cwd(),
      argv: ["discover-verify", ...rawArgv],
      exitCode,
      durationMs: Math.max(0, Date.now() - startedMs),
    };
    const fullResponse = {
      ...responsePayload,
      runId,
      ...(modelSelections ? { modelSelections } : {}),
    };
    const candidateLines = (modelSelections ?? []).map((sel, index) => JSON.stringify({
      schema: "nnanything.nn-code.replay-group.v1",
      runId,
      responsePointer: `/modelSelections/${index}/vectors`,
      candidateCount: sel.vectors.length,
      trainingEligible: false,
      goldLabel: null,
    }));
    await writeFile(join(targetDir, "request.json"), JSON.stringify(requestRecord) + "\n");
    await writeFile(join(targetDir, "response.json"), JSON.stringify(fullResponse) + "\n");
    await writeFile(
      join(targetDir, "candidates.jsonl"),
      candidateLines.length > 0 ? candidateLines.join("\n") + "\n" : "",
    );
    return targetDir;
  } catch (error) {
    process.stderr.write(`nn-code: LOG_WRITE_FAILED ${runId}: ${error instanceof Error ? error.message : String(error)}\n`);
    return null;
  }
}

/** Single finalize funnel: persists log/sample bundle, flushes stdout completely, and sets exitCode. */
async function finalize(exitCode, payload, modelSelections, includeSelectionsOnStdout = false) {
  await persistLogBundle(exitCode, payload, modelSelections);
  const stdoutPayload = includeSelectionsOnStdout ? { ...payload, modelSelections } : payload;
  const text = JSON.stringify(stdoutPayload) + "\n";
  await new Promise((resolveWrite, rejectWrite) => {
    process.stdout.write(text, error => (error ? rejectWrite(error) : resolveWrite(undefined)));
  });
  process.exitCode = exitCode;
}

function normalizeLanguage(raw) {
  const value = String(raw ?? "").trim().toLowerCase();
  if (value === "javascript") return "js";
  if (value === "typescript") return "ts";
  if (value === "py") return "python";
  if (value === "c++") return "cpp";
  if (value === "rs") return "rust";
  return VALID_LANGUAGES.has(value) ? value : null;
}

function splitMulti(raw) {
  return String(raw).split(",").map(s => s.trim()).filter(Boolean);
}

async function main() {
  if (rawArgv.includes("--help") || rawArgv.includes("-h")) {
    const help = [
      "Usage: nn-code discover-verify --repo <dir> --scope <dir-or-file>[,...] --language <js|ts|rust|python|cpp|swift> --symbol <name>[,...] [options]",
      "",
      "Options:",
      "  --scope <path>                     Repeatable or comma-separated authorized directories/files",
      "  --symbol <name>                    Repeatable or comma-separated symbols (executed concurrently when >1)",
      "  --kind <symbols|calls|value-flow>  Query kind (default: symbols)",
      "  --max-depth <n>                    Call/value-flow depth (default: 2 for calls, 1 for value-flow)",
      "  --direction <origin|sink>          Value-flow direction (default: origin)",
      "  --anchor-line <n>                  Optional 1-based anchor line for calls/value-flow",
      "  --anchor-column <n>                Optional 1-based anchor column for calls/value-flow",
      "  --result-mode <all|one>            Closure requirement (default: all)",
      "  --include-references               Include symbol references in Stage-2 verify (default: true for js/ts/cpp/swift)",
      "  --declarations-only                Verify declarations only (sets includeReferences=false)",
      "  --anchor-file <rel-path>           Known-anchor fast path (repeatable)",
      "  --config-file <rel-path>           Pre-supplied config file (repeatable)",
      "  --model-package <path>             Override front-stage discover-verify A-head model package",
      "  --max-steps <n>                    Maximum bridge dispatches per symbol (default: 8)",
      "  --full                             Include per-step candidate scores in stdout",
      "  --log-dir <dir>                    Write run log bundle under a custom directory",
      "  --no-log                           Disable ~/.nn-node/logs persistence for this run",
    ].join("\n") + "\n";
    await new Promise((res, rej) => process.stdout.write(help, err => (err ? rej(err) : res(undefined))));
    process.exitCode = 0;
    return;
  }

  let repo = null;
  const scopes = [];
  let language = null;
  const symbols = [];
  let queryKind = "symbols";
  let maxDepth = undefined;
  let direction = "origin";
  let anchorLine = undefined;
  let anchorColumn = undefined;
  let resultMode = "all";
  let includeReferences = undefined;
  let modelPackage = null;
  let maxSteps = 8;
  let full = false;
  const anchorFiles = [];
  const configFiles = [];

  const rejectArg = (code, message) => finalize(4, {
    schema: "nnanything.nn-code.discover-verify.v1",
    runId,
    status: "rejected",
    reasonCode: code,
    message,
  }, []);

  for (let i = 0; i < rawArgv.length; i += 1) {
    const flag = rawArgv[i];
    const readVal = () => {
      if (i + 1 >= rawArgv.length) return null;
      i += 1;
      return rawArgv[i];
    };
    switch (flag) {
      case "--repo": repo = readVal(); if (repo === null) return rejectArg("ARGUMENTS_INVALID", "missing value for --repo"); break;
      case "--scope": { const v = readVal(); if (v === null) return rejectArg("ARGUMENTS_INVALID", "missing value for --scope"); scopes.push(...splitMulti(v)); break; }
      case "--language": { const v = readVal(); if (v === null) return rejectArg("ARGUMENTS_INVALID", "missing value for --language"); language = normalizeLanguage(v); break; }
      case "--symbol": { const v = readVal(); if (v === null) return rejectArg("ARGUMENTS_INVALID", "missing value for --symbol"); symbols.push(...splitMulti(v)); break; }
      case "--kind": {
        const v = readVal();
        if (v !== "symbols" && v !== "calls" && v !== "value-flow") return rejectArg("ARGUMENTS_INVALID", `invalid --kind: ${v}`);
        queryKind = v;
        break;
      }
      case "--max-depth": {
        const parsed = Number.parseInt(readVal() ?? "", 10);
        if (!Number.isSafeInteger(parsed) || parsed < 1) return rejectArg("ARGUMENTS_INVALID", "invalid --max-depth");
        maxDepth = parsed;
        break;
      }
      case "--direction": {
        const v = readVal();
        if (v !== "origin" && v !== "sink") return rejectArg("ARGUMENTS_INVALID", `invalid --direction: ${v}`);
        direction = v;
        break;
      }
      case "--anchor-line": {
        const parsed = Number.parseInt(readVal() ?? "", 10);
        if (!Number.isSafeInteger(parsed) || parsed < 1) return rejectArg("ARGUMENTS_INVALID", "invalid --anchor-line");
        anchorLine = parsed;
        break;
      }
      case "--anchor-column": {
        const parsed = Number.parseInt(readVal() ?? "", 10);
        if (!Number.isSafeInteger(parsed) || parsed < 1) return rejectArg("ARGUMENTS_INVALID", "invalid --anchor-column");
        anchorColumn = parsed;
        break;
      }
      case "--result-mode": {
        const v = readVal();
        if (v !== "all" && v !== "one") return rejectArg("ARGUMENTS_INVALID", `invalid --result-mode: ${v}`);
        resultMode = v;
        break;
      }
      case "--include-references": includeReferences = true; break;
      case "--declarations-only": includeReferences = false; break;
      case "--anchor-file": { const v = readVal(); if (v === null) return rejectArg("ARGUMENTS_INVALID", "missing value for --anchor-file"); anchorFiles.push(...splitMulti(v)); break; }
      case "--config-file": { const v = readVal(); if (v === null) return rejectArg("ARGUMENTS_INVALID", "missing value for --config-file"); configFiles.push(...splitMulti(v)); break; }
      case "--model-package": modelPackage = readVal(); if (modelPackage === null) return rejectArg("ARGUMENTS_INVALID", "missing value for --model-package"); break;
      case "--max-steps": {
        const parsed = Number.parseInt(readVal() ?? "", 10);
        if (!Number.isSafeInteger(parsed) || parsed < 1) return rejectArg("ARGUMENTS_INVALID", "invalid --max-steps");
        maxSteps = parsed;
        break;
      }
      case "--log-dir": logDirOverride = readVal(); if (logDirOverride === null) return rejectArg("ARGUMENTS_INVALID", "missing value for --log-dir"); break;
      case "--no-log": logEnabled = false; break;
      case "--full": full = true; break;
      default:
        return rejectArg("ARGUMENTS_INVALID", `unknown option: ${flag}`);
    }
  }

  const uniqueScopes = [...new Set(scopes)];
  const uniqueSymbols = [...new Set(symbols)];
  if (!repo || uniqueScopes.length === 0 || !language || uniqueSymbols.length === 0) {
    return rejectArg("ARGUMENTS_INVALID", "discover-verify requires --repo, --scope, --language, and --symbol");
  }

  const scriptDir = dirname(fileURLToPath(import.meta.url));
  const releaseDir = resolve(scriptDir, "../..");
  const defaultModelsDir = join(releaseDir, "models");
  const nnCodeBin = process.env.NN_CODE_BIN || join(releaseDir, "dist/bin/nn-code");
  const resolvedModelPackage = modelPackage ?? join(defaultModelsDir, "discover-verify/candidate.json");
  const effectiveIncludeReferences = includeReferences ?? (language !== "rust" && language !== "python");

  try {
    const repoRoot = await realpath(repo);
    const scopeStats = await Promise.all(uniqueScopes.map(s => stat(resolve(repoRoot, s))));
    const scopeIsDirectory = scopeStats.some(st => st.isDirectory()) || uniqueScopes.length > 1;
    const loaded = await loadLiteralSearchPackage(resolvedModelPackage);
    const operators = await createRealNnCodeOperators({
      repoRoot,
      nnCodeBin,
      modelsDir: defaultModelsDir,
      language,
      queryKind,
      includeReferences: effectiveIncludeReferences,
      maxDepth,
      direction,
      anchorLine,
      anchorColumn,
      authorizedScopes: uniqueScopes,
    });

    const modelBinding = {
      packageRef: resolvedModelPackage,
      modelId: loaded.modelId,
      version: loaded.version,
      encoderVersion: loaded.encoderVersion,
      tensors: loaded.tensors,
    };
    const modelMeta = {
      modelId: loaded.modelId,
      version: loaded.version,
      encoderVersion: loaded.encoderVersion,
      packagePath: resolvedModelPackage,
    };
    const hasAnchor = anchorFiles.length > 0;
    const primaryScope = uniqueScopes[0];

    const runForSymbol = async sym => {
      const result = await runUnifiedDiscoverVerify({
        model: modelBinding,
        operators,
        authorizedScope: primaryScope,
        symbol: sym,
        semanticVerify: true,
        resultMode,
        initialAnchorKnown: hasAnchor,
        initialObservedFiles: anchorFiles,
        initialConfigFiles: configFiles,
        initialScopeReadyForVerify: hasAnchor,
        scopeIsDirectory,
        maxBridgeSteps: maxSteps,
      });
      const selections = result.steps.map(step => ({
        symbol: sym,
        stepIndex: step.stepIndex,
        selectedAction: step.selectedAction,
        selectionReason: step.selectionReason,
        receiptRef: step.receiptRef,
        observation: step.observation,
        scores: step.scores,
        vectors: step.vectors,
      }));
      const item = {
        requestId: result.requestId,
        status: result.status,
        discoveryCoverage: result.discoveryCoverage,
        terminalAction: result.terminalAction,
        actionChain: result.steps.map(step => step.selectedAction),
        symbol: sym,
        observedFiles: result.observedFiles,
        configFiles: result.configFiles,
        verifiedEntities: result.verifiedEntities,
        gaps: result.gaps,
        unverifiedCandidates: result.unverifiedCandidates,
        remainingCandidateFiles: result.remainingCandidateFiles,
        reasons: result.reasons,
      };
      return { item, selections };
    };

    if (uniqueSymbols.length === 1) {
      const { item, selections } = await runForSymbol(uniqueSymbols[0]);
      const exitCode = item.status === "achieved" || item.status === "matches" ? 0 : item.status === "not_found" ? 1 : 2;
      return finalize(exitCode, {
        schema: "nnanything.nn-code.discover-verify.v1",
        runId,
        ...item,
        language,
        queryKind,
        scope: uniqueScopes.length === 1 ? primaryScope : uniqueScopes,
        resultMode,
        model: modelMeta,
      }, selections, full);
    }

    const batch = await Promise.all(uniqueSymbols.map(runForSymbol));
    const results = batch.map(entry => entry.item);
    const allSelections = batch.flatMap(entry => entry.selections);
    const summary = {
      total: results.length,
      achieved: results.filter(r => r.status === "achieved" || r.status === "matches").length,
      not_found: results.filter(r => r.status === "not_found").length,
      incomplete: results.filter(r => r.status === "incomplete").length,
    };
    const batchStatus = summary.incomplete > 0 ? "incomplete" : summary.achieved > 0 ? "achieved" : "not_found";
    const exitCode = batchStatus === "achieved" ? 0 : batchStatus === "not_found" ? 1 : 2;
    return finalize(exitCode, {
      schema: "nnanything.nn-code.discover-verify-batch.v1",
      runId,
      status: batchStatus,
      language,
      queryKind,
      scopes: uniqueScopes,
      symbols: uniqueSymbols,
      resultMode,
      model: modelMeta,
      summary,
      results,
    }, allSelections, full);
  } catch (error) {
    return rejectArg("DISCOVER_VERIFY_RUNTIME_ERROR", error instanceof Error ? error.message : String(error));
  }
}

await main();
