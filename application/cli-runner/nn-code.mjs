#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFile, lstat, mkdir, readdir, realpath, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { runCppSymbolTable } from "../../dist/adapters/cli/cpp-symbol-table-adapter.js";
import { runPythonSymbolTable } from "../../dist/adapters/cli/python-symbol-table-adapter.js";
import { runRustSymbolTable } from "../../dist/adapters/cli/rust-symbol-table-adapter.js";
import { runTsJsSymbolTable } from "../../dist/adapters/cli/tsjs-symbol-table-adapter.js";
import { mapRustSymbolTableToUnifiedFacts } from "../../dist/adapters/rust-unified-adapter.js";
import { mapSyntaxSymbolTableToUnifiedFacts } from "../../dist/adapters/syntax-unified-adapter.js";
import { mapTsJsSymbolTableToUnifiedFacts } from "../../dist/adapters/tsjs-unified-adapter.js";
import { runCliSymbols } from "../../dist/cli-symbols.js";
import { runCliValueFlowCli } from "../../dist/cli-value-flow.js";
import {
  encodeUnifiedCandidateGroup,
  UNIFIED_INPUT_SCHEMA,
} from "../../dist/training/unified-encoder.js";
import {
  querySymbolCandidatesViaServer,
  startNativeInferHttpServer,
} from "./symbol-query.mjs";

const HELP_TEXT = [
  "nn-code - Unified multi-language symbol-table, call-depth & value-flow CLI (read-only)",
  "",
  "Usage:",
  "  nn-code symbols --repo <path> --language <ts|js|rust|python|cpp|kotlin|java|swift> --scope <prefix> [options]",
  "  nn-code calls [options]        (call-depth / callee call-graph query)",
  "  nn-code value-flow [options]   (intra/inter-file value-flow query)",
  "",
  "Options:",
  "  --symbol <name>         Exact symbol name filter",
  "  --file <path>           Exact repo-relative file filter",
  "  --model-server <url>    Running nn-infer --http server URL",
  "  --models-dir <dir>      Directory of .nnbin models to start ephemeral nn-infer --http",
  "  --model <name>          Model name in nn-infer (default: tsjs-symbols)",
  "  --log-dir <dir>         Directory for per-request replay & retraining logs (default: ~/.nn-node/logs)",
  "  --no-log                Disable per-request logging & sample collection",
  "  --debug                 Enable debug diagnostics and sample collection (default: on)",
  "  --no-debug              Disable debug diagnostics and sample pool append",
  "  --compact               Emit single-line JSON",
  "  --help, -h              Show help",
].join("\n");

function parseArgs(argv) {
  if (argv.length === 0 || argv[0] === "--help" || argv[0] === "-h") {
    return { kind: "help" };
  }
  const subcommand = argv[0];
  if (subcommand === "calls" || subcommand === "call-depth" || subcommand === "value-flow") {
    return { kind: "delegate", subcommand, args: argv.slice(1) };
  }
  if (subcommand !== "symbols") {
    return { kind: "error", reasonCode: "UNSUPPORTED_SUBCOMMAND", message: `unsupported subcommand: ${subcommand}` };
  }
  const nnNodeHome = process.env.NN_CODE_HOME || join(homedir(), ".nn-node");
  const opts = {
    repo: null,
    language: null,
    scope: [],
    symbol: null,
    file: null,
    modelServer: null,
    modelsDir: null,
    model: "tsjs-symbols",
    logDir: process.env.NN_CODE_LOG_DIR || join(nnNodeHome, "logs"),
    noLog: false,
    debug: process.env.NN_CODE_DEBUG !== "0",
    compact: false,
    passthrough: argv.slice(1),
  };
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") return { kind: "help" };
    if (arg === "--no-log") {
      opts.noLog = true;
      continue;
    }
    if (arg === "--debug") {
      opts.debug = true;
      continue;
    }
    if (arg === "--no-debug") {
      opts.debug = false;
      continue;
    }
    if (arg === "--compact") {
      opts.compact = true;
      continue;
    }
    const next = argv[i + 1];
    if (next === undefined) {
      return { kind: "error", reasonCode: "MISSING_VALUE", message: `missing value for ${arg}` };
    }
    if (arg === "--repo") opts.repo = next;
    else if (arg === "--language") opts.language = next.toLowerCase();
    else if (arg === "--scope") opts.scope.push(...next.split(",").filter(Boolean));
    else if (arg === "--symbol") opts.symbol = next;
    else if (arg === "--file") opts.file = next;
    else if (arg === "--model-server") opts.modelServer = next;
    else if (arg === "--models-dir") opts.modelsDir = next;
    else if (arg === "--model") opts.model = next;
    else if (arg === "--log-dir") opts.logDir = next;
    else continue;
    i += 1;
  }
  return { kind: "value", opts };
}

async function discoverFiles(repoAbs, scopes, extRe) {
  const repoReal = await realpath(repoAbs);
  const found = [];
  async function walk(dirAbs) {
    const entries = await readdir(dirAbs, { withFileTypes: true });
    for (const ent of entries) {
      const full = join(dirAbs, ent.name);
      const st = await lstat(full);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        if (ent.name === "node_modules" || ent.name === ".git" || ent.name === "dist") continue;
        await walk(full);
      } else if (st.isFile() && extRe.test(ent.name)) {
        found.push(relative(repoReal, full));
      }
    }
  }
  for (const s of scopes) {
    const target = resolve(repoReal, s);
    const st = await lstat(target);
    if (st.isDirectory()) await walk(target);
    else if (st.isFile() && extRe.test(target)) found.push(relative(repoReal, target));
  }
  return found.sort();
}

function buildSymbolStepContext(runId, opts, facts) {
  const firstSym = facts.symbols[0] ?? null;
  const targetName = opts.symbol ?? firstSym?.name?.value ?? "unknown";
  const targetFile = opts.file ?? firstSym?.moduleRef?.value ?? opts.scope[0] ?? "unknown";
  const hasObservedSymbol = facts.symbols.length > 0;
  const hasImport = facts.imports.length > 0;
  const hasMissing = facts.missing.some((m) =>
    m.fieldRef !== "semanticBinding"
    && !(
      m.reason === "unsupported_pattern"
      && (m.fieldRef === "callSites" || m.fieldRef === "importResolution")
    )
  );

  const declIdentity = firstSym
    ? {
        declarationRef: firstSym.symbolRef,
        moduleRef: firstSym.moduleRef.value ?? targetFile,
        name: firstSym.name.value ?? targetName,
        role: "export",
        kind: firstSym.kind.value ?? "function",
        evidenceRefs: firstSym.name.evidenceRefs,
      }
    : null;

  return {
    inputSchema: UNIFIED_INPUT_SCHEMA,
    route: { domain: "tsjs", decisionKind: "R" },
    requestId: runId,
    sampleId: runId,
    stepId: "step-0",
    goal: {
      kind: "verify",
      targetRef: declIdentity?.declarationRef ?? `decl:${targetFile}#${targetName}`,
      satisfactionThreshold: { state: "known", value: 100, evidenceRefs: [`ev:goal:${runId}`] },
      constraints: [],
      requestedDeclaration: declIdentity ?? {
        declarationRef: `decl:${targetFile}#${targetName}`,
        moduleRef: targetFile,
        name: targetName,
        role: "export",
        kind: "function",
        evidenceRefs: [`ev:goal:${runId}`],
      },
    },
    state: {
      facts: [],
      conflicts: [],
      evidence: facts.symbols.slice(0, 8).map((s) => ({
        evidenceRef: s.symbolRef,
        typeStep: "receipt",
        scopeRef: s.moduleRef.value ?? targetFile,
        observedRevision: 1,
        resultRef: null,
      })),
      objectRefs: [...new Set(facts.symbols.map((s) => s.moduleRef.value).filter(Boolean))],
    },
    action: {
      previousActionRef: null,
      receiptRef: hasObservedSymbol ? `ev:parse:${runId}` : null,
      outcome: hasMissing ? "partial" : hasObservedSymbol ? "success" : "unknown",
    },
    evaluation: { conditionStates: [] },
    skills: [
      {
        skillRef: "skill:relation.judge",
        skillKey: "relation.judge",
        contractVersion: "1",
        semanticClass: "verify",
        parameterSchema: { schemaVersion: "1", parameters: [] },
        capabilities: ["judge"],
        effects: ["read_only"],
        executorRef: "exec:judge",
        ordering: "unordered",
      },
    ],
    executionPolicy: { allowedEffects: ["read_only"] },
    candidateGroup: {
      candidateGroupRef: `cg:${runId}`,
      enumeration: "complete",
      candidates: [
        {
          candidateRef: "c:judge:true",
          candidateKind: "action",
          optionSemantics: "judge=true",
          skillRef: "skill:relation.judge",
          arguments: [],
          parameterProjection: [],
          evidenceRefs: hasObservedSymbol ? [firstSym.symbolRef] : [],
          ...(declIdentity
            ? {
                bindingProjection: {
                  symbolRef: firstSym.symbolRef,
                  callSiteRef: null,
                  role: hasImport ? "import" : "local",
                  bindingMode: "bound",
                  resolution: {
                    status: "resolved",
                    declarationRef: declIdentity.declarationRef,
                    moduleRef: declIdentity.moduleRef,
                    evidenceRefs: declIdentity.evidenceRefs,
                  },
                  declarationRefs: [declIdentity],
                  scopeRef: declIdentity.moduleRef,
                  evidenceRefs: declIdentity.evidenceRefs,
                },
              }
            : {}),
        },
        {
          candidateRef: "c:judge:false",
          candidateKind: "action",
          optionSemantics: "judge=false",
          skillRef: "skill:relation.judge",
          arguments: [],
          parameterProjection: [],
          evidenceRefs: hasObservedSymbol ? [firstSym.symbolRef] : [],
        },
        {
          candidateRef: "c:judge:unknown",
          candidateKind: "action",
          optionSemantics: "judge=unknown",
          skillRef: "skill:relation.judge",
          arguments: [],
          parameterProjection: [],
          evidenceRefs: [],
        },
      ],
    },
    bindingProjections: [],
  };
}

export async function runNnCodeCli(argv) {
  const startedMs = Date.now();
  const parsed = parseArgs(argv);
  if (parsed.kind === "help") {
    process.stdout.write(`${HELP_TEXT}\n`);
    return 0;
  }
  if (parsed.kind === "delegate") {
    const nnNodeHome = process.env.NN_CODE_HOME || join(homedir(), ".nn-node");
    const defaultLogDir = process.env.NN_CODE_LOG_DIR || join(nnNodeHome, "logs");
    const hasLogFlag = parsed.args.includes("--no-log") || parsed.args.includes("--log-dir");
    const hasHelpFlag = parsed.args.includes("--help") || parsed.args.includes("-h");
    const forwardArgs = !hasLogFlag && !hasHelpFlag ? [...parsed.args, "--log-dir", defaultLogDir] : parsed.args;
    if (parsed.subcommand === "value-flow") {
      return await runCliValueFlowCli(forwardArgs);
    }
    const callDepthBin = resolve(dirname(fileURLToPath(import.meta.url)), "../../dist/cli-call-depth-bin.js");
    const child = spawnSync(process.execPath, [callDepthBin, ...forwardArgs], { stdio: "inherit" });
    return child.status ?? 1;
  }
  if (parsed.kind === "error") {
    process.stdout.write(`${JSON.stringify({ status: "rejected", reasonCode: parsed.reasonCode, message: parsed.message })}\n`);
    return 4;
  }

  const { opts } = parsed;
  const runId = `nn-code-${Date.now()}-${randomUUID().slice(0, 8)}`;
  const logBundleDir = opts.noLog ? null : join(resolve(opts.logDir), runId);

  if (!opts.repo || !opts.language || opts.scope.length === 0) {
    const err = { status: "rejected", reasonCode: "MISSING_REQUIRED_ARGS", message: "--repo, --language, and --scope are required" };
    process.stdout.write(`${JSON.stringify(err)}\n`);
    return 4;
  }

  const repoAbs = resolve(process.cwd(), opts.repo);
  const lang = opts.language;

  let adapterOutcome = null;
  let tableResult = null;
  let unifiedFacts = null;
  let stepContext = null;
  let encodedCandidates = [];
  let modelDecision = null;
  let server = null;

  try {
    const filterArgs = {
      ...(opts.symbol === null ? {} : { symbol: opts.symbol }),
      ...(opts.file === null ? {} : { file: opts.file }),
    };
    if (lang === "python" || lang === "py") {
      const files = await discoverFiles(repoAbs, opts.scope, /\.py$/);
      adapterOutcome = await runPythonSymbolTable({ repo: repoAbs, language: "python", scope: opts.scope, files, ...filterArgs });
      if (adapterOutcome.status === "ok") {
        tableResult = adapterOutcome.result;
        unifiedFacts = mapSyntaxSymbolTableToUnifiedFacts(runId, tableResult);
      }
    } else if (lang === "cpp" || lang === "c++" || lang === "cc" || lang === "cxx" || lang === "hpp" || lang === "hh" || lang === "h") {
      const files = await discoverFiles(repoAbs, opts.scope, /\.(cpp|cc|cxx|hpp|hh|h|c\+\+)$/i);
      adapterOutcome = await runCppSymbolTable({ repo: repoAbs, language: "cpp", scope: opts.scope, files, ...filterArgs });
      if (adapterOutcome.status === "ok") {
        tableResult = adapterOutcome.result;
        unifiedFacts = mapSyntaxSymbolTableToUnifiedFacts(runId, tableResult);
      }
    } else if (lang === "rust" || lang === "rs") {
      const files = await discoverFiles(repoAbs, opts.scope, /\.rs$/);
      adapterOutcome = await runRustSymbolTable({ repo: repoAbs, language: "rust", scope: opts.scope, files, ...filterArgs });
      if (adapterOutcome.status === "ok") {
        tableResult = adapterOutcome.result;
        unifiedFacts = mapRustSymbolTableToUnifiedFacts(runId, tableResult);
      }
    } else if (lang === "typescript" || lang === "ts" || lang === "javascript" || lang === "js") {
      const normLang = lang === "js" || lang === "javascript" ? "javascript" : "typescript";
      const extRe = normLang === "javascript" ? /\.(js|mjs|cjs|jsx)$/ : /\.(ts|tsx|mts|cts)$/;
      const files = await discoverFiles(repoAbs, opts.scope, extRe);
      adapterOutcome = await runTsJsSymbolTable({ repo: repoAbs, language: normLang, scope: opts.scope, files, ...filterArgs });
      if (adapterOutcome.status === "ok") {
        tableResult = adapterOutcome.result;
        unifiedFacts = mapTsJsSymbolTableToUnifiedFacts(runId, tableResult);
      }
    } else {
      // Delegate Kotlin/Java/Swift to existing CLI symbols runner
      await runCliSymbols(["--repo", repoAbs, "--language", lang, ...opts.scope.flatMap((s) => ["--scope", s]), ...(opts.symbol ? ["--symbol", opts.symbol] : []), ...(opts.file ? ["--file", opts.file] : []), "--no-log", ...(opts.compact ? ["--compact"] : [])]);
      return process.exitCode ?? 0;
    }

    if (adapterOutcome?.status !== "ok" || !tableResult) {
      const exitCode = 4;
      if (logBundleDir) {
        await mkdir(logBundleDir, { recursive: true });
        await writeFile(join(logBundleDir, "request.json"), `${JSON.stringify({ runId, timestamp: new Date().toISOString(), opts }, null, 2)}\n`);
        await writeFile(join(logBundleDir, "response.json"), `${JSON.stringify({ exitCode, adapterOutcome }, null, 2)}\n`);
      }
      process.stdout.write(`${JSON.stringify(adapterOutcome)}\n`);
      return exitCode;
    }

    if (unifiedFacts) {
      stepContext = buildSymbolStepContext(runId, opts, unifiedFacts);
      encodedCandidates = encodeUnifiedCandidateGroup(stepContext);
    }

    let baseUrl = opts.modelServer;
    if (!baseUrl && opts.modelsDir) {
      server = await startNativeInferHttpServer(resolve(process.cwd(), opts.modelsDir));
      baseUrl = server.baseUrl;
    }
    if (baseUrl && encodedCandidates.length > 0) {
      modelDecision = await querySymbolCandidatesViaServer(
        baseUrl,
        opts.model,
        encodedCandidates.map((c) => ({ candidateRef: c.candidateRef, vector: c.vector })),
      );
    }

    const logRootDir = opts.noLog ? null : dirname(resolve(opts.logDir));
    const sampleDir = opts.noLog ? null : (process.env.NN_CODE_SAMPLE_DIR || join(logRootDir, "samples"));
    const samplePoolPath = sampleDir ? join(sampleDir, "candidates.jsonl") : null;
    const importsObserved = Array.isArray(tableResult.imports);
    const response = {
      schema: "nnanything.nn-code.result.v1",
      runId,
      status: "ok",
      debug: opts.debug,
      language: tableResult.language,
      repo: repoAbs,
      scope: opts.scope,
      symbol: opts.symbol,
      file: opts.file,
      symbolCount: tableResult.symbols.length,
      importsObserved,
      importCount: importsObserved ? tableResult.imports.length : null,
      symbols: tableResult.symbols,
      imports: importsObserved ? tableResult.imports : null,
      unifiedFacts,
      modelDecision,
      replayLogDir: logBundleDir,
      samplePoolPath: opts.debug ? samplePoolPath : null,
      durationMs: Date.now() - startedMs,
    };

    if (logBundleDir) {
      await mkdir(logBundleDir, { recursive: true });
      await writeFile(join(logBundleDir, "request.json"), `${JSON.stringify({ runId, timestamp: new Date().toISOString(), argv, opts }, null, 2)}\n`);
      await writeFile(join(logBundleDir, "facts.json"), `${JSON.stringify({ tableResult, unifiedFacts }, null, 2)}\n`);
      const candLines = encodedCandidates.map((c, idx) =>
        JSON.stringify({
          schema: "nnanything.nn-code.replay-candidate.v1",
          runId,
          language: tableResult.language,
          candidateRef: c.candidateRef,
          x: c.vector,
          missingMode: c.missingMode,
          modelScore: modelDecision?.candidates?.[idx]?.score ?? null,
          chosen: modelDecision?.chosen?.candidateRef === c.candidateRef,
          trainingEligible: false,
          goldLabel: null,
        }),
      );
      await writeFile(join(logBundleDir, "candidates.jsonl"), `${candLines.join("\n")}\n`);
      await writeFile(join(logBundleDir, "response.json"), `${JSON.stringify(response, null, 2)}\n`);

      if (opts.debug && sampleDir && logRootDir) {
        const debugRecord = {
          schema: "nnanything.nn-code.debug.v1",
          runId,
          timestamp: new Date().toISOString(),
          pid: process.pid,
          nodeVersion: process.version,
          platform: process.platform,
          language: tableResult.language,
          repo: repoAbs,
          scope: opts.scope,
          symbolCount: tableResult.symbols.length,
          importCount: (tableResult.imports ?? []).length,
          candidateCount: encodedCandidates.length,
          hasModelDecision: modelDecision !== null,
          replayLogDir: logBundleDir,
          samplePoolPath,
          durationMs: response.durationMs,
        };
        await writeFile(join(logBundleDir, "debug.json"), `${JSON.stringify(debugRecord, null, 2)}\n`);
        await mkdir(sampleDir, { recursive: true });
        if (candLines.length > 0) {
          await appendFile(samplePoolPath, `${candLines.join("\n")}\n`);
        }
        await appendFile(join(logRootDir, "debug.jsonl"), `${JSON.stringify(debugRecord)}\n`);
      }
    }

    process.stdout.write(`${JSON.stringify(response, null, opts.compact ? 0 : 2)}\n`);
    return 0;
  } finally {
    if (server) server.close();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  runNnCodeCli(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      process.stderr.write(`${error instanceof Error ? error.stack || error.message : String(error)}\n`);
      process.exitCode = 1;
    },
  );
}
