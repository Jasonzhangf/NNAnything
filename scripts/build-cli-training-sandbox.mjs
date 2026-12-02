#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

import {
  CLI_INPUT_SCHEMA,
  CLI_STAGE0_HEADS,
  encodeCliRawRouteGroup,
} from "../dist/training.js";
import { runTsJsSymbolTable } from "../dist/adapters/cli/tsjs-symbol-table-adapter.js";
import { mapTsJsSymbolTableToUnifiedFacts } from "../dist/adapters/tsjs-unified-adapter.js";
import {
  encodeUnifiedCandidateGroup,
  UNIFIED_INPUT_SCHEMA,
} from "../dist/training/unified-encoder.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..");
export const SANDBOX_ROOT = join(REPO_ROOT, "training/samples/neural-cli/cli-sandbox");
export const CORPUS_ROOT = join(REPO_ROOT, "training/samples/neural-cli/nn-code-corpus");

const ALL_CLI_HEADS = [...CLI_STAGE0_HEADS, "find", "rg", "grep"];
const RAW_CLI_TEMPLATES = [
  ["pwd-observe", { propertyGroup: "sessionCwd", predicateKind: "observe", hasFreshEvidence: false, requiredConditionHolds: false, hasUnresolvedBinding: false, hasDestinationRef: false, nativeSearchTool: "none", followUpRead: false, goalStateObservationComplete: true }, "pwd"],
  ["cd-equals-unmet", { propertyGroup: "sessionCwd", predicateKind: "equals", hasFreshEvidence: true, requiredConditionHolds: false, hasUnresolvedBinding: false, hasDestinationRef: true, nativeSearchTool: "none", followUpRead: false, goalStateObservationComplete: true }, "cd"],
  ["noop-equals-met", { propertyGroup: "sessionCwd", predicateKind: "equals", hasFreshEvidence: true, requiredConditionHolds: true, hasUnresolvedBinding: false, hasDestinationRef: true, nativeSearchTool: "none", followUpRead: false, goalStateObservationComplete: true }, "NOOP"],
  ["ls-entries", { propertyGroup: "directoryEntries", predicateKind: "observe", hasFreshEvidence: false, requiredConditionHolds: false, hasUnresolvedBinding: false, hasDestinationRef: false, nativeSearchTool: "none", followUpRead: false, goalStateObservationComplete: true }, "ls"],
  ["defer-unresolved", { propertyGroup: "directoryEntries", predicateKind: "observe", hasFreshEvidence: false, requiredConditionHolds: false, hasUnresolvedBinding: true, hasDestinationRef: false, nativeSearchTool: "none", followUpRead: false, goalStateObservationComplete: true }, "DEFER"],
  ["path-resolve", { propertyGroup: "pathAbsolute", predicateKind: "observe", hasFreshEvidence: false, requiredConditionHolds: false, hasUnresolvedBinding: false, hasDestinationRef: false, nativeSearchTool: "none", followUpRead: false, goalStateObservationComplete: true }, "path.resolve"],
  ["path-relative", { propertyGroup: "pathRelative", predicateKind: "observe", hasFreshEvidence: false, requiredConditionHolds: false, hasUnresolvedBinding: false, hasDestinationRef: false, nativeSearchTool: "none", followUpRead: false, goalStateObservationComplete: true }, "path.relative"],
  ["path-parts", { propertyGroup: "pathParts", predicateKind: "observe", hasFreshEvidence: false, requiredConditionHolds: false, hasUnresolvedBinding: false, hasDestinationRef: false, nativeSearchTool: "none", followUpRead: false, goalStateObservationComplete: true }, "path.parts"],
  ["entry-inspect", { propertyGroup: "entryInspect", predicateKind: "observe", hasFreshEvidence: false, requiredConditionHolds: false, hasUnresolvedBinding: false, hasDestinationRef: false, nativeSearchTool: "none", followUpRead: false, goalStateObservationComplete: true }, "entry.inspect"],
  ["unsupported-prop", { propertyGroup: "unregistered", predicateKind: "unregistered", hasFreshEvidence: false, requiredConditionHolds: false, hasUnresolvedBinding: false, hasDestinationRef: false, nativeSearchTool: "none", followUpRead: false, goalStateObservationComplete: true }, "unsupported"],
  ["native-find", { propertyGroup: "directoryEntries", predicateKind: "observe", hasFreshEvidence: false, requiredConditionHolds: false, hasUnresolvedBinding: false, hasDestinationRef: false, nativeSearchTool: "find", followUpRead: false, goalStateObservationComplete: true }, "find"],
  ["native-rg", { propertyGroup: "directoryEntries", predicateKind: "observe", hasFreshEvidence: false, requiredConditionHolds: false, hasUnresolvedBinding: false, hasDestinationRef: false, nativeSearchTool: "rg", followUpRead: false, goalStateObservationComplete: true }, "rg"],
  ["native-grep", { propertyGroup: "directoryEntries", predicateKind: "observe", hasFreshEvidence: false, requiredConditionHolds: false, hasUnresolvedBinding: false, hasDestinationRef: false, nativeSearchTool: "grep", followUpRead: false, goalStateObservationComplete: true }, "grep"],
];

const CALLS_CANDIDATES = ["c:call:direct", "c:call:indirect", "c:call:depth_limit", "c:call:unresolved"];
const VALUE_FLOW_CANDIDATES = ["c:flow:origin", "c:flow:sink", "c:flow:closure_unknown", "c:flow:out_of_scope"];
const EDGE_JUDGE_CANDIDATES = ["c:judge:true", "c:judge:false", "c:judge:unknown"];

export function encodeEdgeRelationVector(obs, candidateRef) {
  const v = new Array(64).fill(0);
  v[0] = obs.exactNameMatch ? 1 : 0;
  v[1] = obs.sameFile ? 1 : 0;
  v[2] = obs.importPathMatch ? 1 : 0;
  v[3] = obs.importAliasMatch ? 1 : 0;
  v[4] = obs.ownerTypeMatch ? 1 : 0;
  v[5] = obs.targetPublic ? 1 : 0;
  v[6] = 1 / Math.max(1, obs.candidateCount ?? 1);
  v[7] = obs.isAmbiguous ? 1 : 0;
  v[8] = obs.isDynamicAccess ? 1 : 0;
  v[9] = obs.hasUnknownQualifier ? 1 : 0;
  v[10] = obs.isWriteOrDecl ? 1 : 0;
  v[11] = obs.isReadOrCall ? 1 : 0;
  v[12] = obs.sameScope ? 1 : 0;
  v[13] = obs.isLocalShadow ? 1 : 0;
  v[14] = obs.isNamespaceImport ? 1 : 0;
  const idx = EDGE_JUDGE_CANDIDATES.indexOf(candidateRef);
  if (idx >= 0) v[40 + idx] = 1;
  return v;
}

export function encodeCallsCandidateVector(obs, candidateRef) {
  const v = new Array(64).fill(0);
  v[0] = obs.hasDirectEdge ? 1 : 0;
  v[1] = obs.hasIndirectEdge ? 1 : 0;
  v[2] = obs.depthTruncated ? 1 : 0;
  v[3] = obs.hasUnresolved ? 1 : 0;
  v[4] = Math.min(1, (obs.edgeCount ?? 0) / 10);
  const idx = CALLS_CANDIDATES.indexOf(candidateRef);
  if (idx >= 0) v[40 + idx] = 1;
  return v;
}

export function encodeValueFlowCandidateVector(obs, candidateRef) {
  const v = new Array(64).fill(0);
  v[0] = obs.direction === "origin" ? 1 : 0;
  v[1] = obs.direction === "sink" ? 1 : 0;
  v[2] = obs.hasClosureUnknown ? 1 : 0;
  v[3] = obs.outOfScope ? 1 : 0;
  v[4] = Math.min(1, (obs.nodeCount ?? 0) / 10);
  const idx = VALUE_FLOW_CANDIDATES.indexOf(candidateRef);
  if (idx >= 0) v[40 + idx] = 1;
  return v;
}

async function createSandboxRepoFixtures() {
  await mkdir(join(SANDBOX_ROOT, "src/modules"), { recursive: true });
  await mkdir(join(SANDBOX_ROOT, "src/python"), { recursive: true });
  await mkdir(join(SANDBOX_ROOT, "src/cpp"), { recursive: true });
  await mkdir(join(SANDBOX_ROOT, "src/rust"), { recursive: true });

  // Generate 44 distinct sandbox TS files with real exports, imports, and call sites
  for (let i = 0; i < 44; i += 1) {
    const modName = `mod_${String(i).padStart(2, "0")}`;
    await writeFile(
      join(SANDBOX_ROOT, "src/modules", `${modName}.ts`),
      [
        `export function compute_${modName}(x: number): number {`,
        `  return x + ${i + 1};`,
        `}`,
        `export function invoke_${modName}(y: number): number {`,
        `  return compute_${modName}(y);`,
        `}`,
        "",
      ].join("\n"),
      "utf8",
    );
  }
  await writeFile(
    join(SANDBOX_ROOT, "src/python/sample.py"),
    "def py_helper(x):\n    return x + 1\n",
    "utf8",
  );
  await writeFile(
    join(SANDBOX_ROOT, "src/cpp/sample.cpp"),
    "namespace nn_sandbox {\nint cpp_helper(int x) { return x + 1; }\n}\n",
    "utf8",
  );
  await writeFile(
    join(SANDBOX_ROOT, "src/rust/sample.rs"),
    "pub fn rust_helper(x: i32) -> i32 { x + 1 }\n",
    "utf8",
  );
}

function makeCliGroup(groupRef, goalState, expectedHead, scopeRef, sourceGroup, priorAttempted) {
  return {
    groupRef,
    sampleId: groupRef,
    sourceGroup,
    partition: "TRAIN",
    family: "model-semantic",
    gate: {
      requestSchema: CLI_INPUT_SCHEMA,
      allowedSandboxScopeRef: scopeRef,
      candidateGroupEnumerationComplete: true,
      unassessedScopeCount: 0,
    },
    goalState,
    candidates: ALL_CLI_HEADS.map((head) => ({
      candidateRef: `c:${head}`,
      candidateKind: "action",
      optionSemantics: "select",
      scopeRef,
      head,
      parameterSlotsComplete: true,
      priorAttempted: false,
      priorFailure: false,
    })),
    allowedCandidateRefs: [`c:${expectedHead}`],
  };
}

function buildCliCorpus() {
  const train = [];
  const dev = [];
  for (const [id, baseGs, expected] of RAW_CLI_TEMPLATES) {
    for (let v = 0; v < 10; v += 1) {
      const gs = {
        ...baseGs,
        hasFreshEvidence: v % 2 === 1 ? true : baseGs.hasFreshEvidence,
        followUpRead: v >= 5 ? true : baseGs.followUpRead,
      };
      const raw = makeCliGroup(`${id}-train-${v}`, gs, expected, `sandbox:train-family-${v % 5}`, `raw-cli-family-${v % 5}`, v % 3 === 0);
      train.push({ rawGroup: raw, encoded: encodeCliRawRouteGroup(raw) });
    }
    for (let d = 0; d < 2; d += 1) {
      const gs = { ...baseGs, followUpRead: d === 1 };
      const raw = makeCliGroup(`${id}-dev-${d}`, gs, expected, `sandbox:heldout-dev-${d}`, `raw-cli-dev-${d}`, d === 1);
      dev.push({ rawGroup: raw, encoded: encodeCliRawRouteGroup(raw) });
    }
  }
  return { train, dev };
}

function buildSymbolStepContext(id, facts, mode) {
  const sym = facts.symbols[0];
  const hasRealCall = facts.callSites.length > 0;
  const isPositive = mode === "true";
  const isNegative = mode === "false";
  const targetFile = sym?.moduleRef?.value ?? "src/unknown.ts";
  const targetName = sym?.name?.value ?? "unknown";
  const declIdentity = sym
    ? {
        declarationRef: sym.symbolRef,
        moduleRef: targetFile,
        name: targetName,
        role: "export",
        kind: sym.kind?.value ?? "function",
        evidenceRefs: [`ev:decl:${id}`],
      }
    : null;

  return {
    inputSchema: UNIFIED_INPUT_SCHEMA,
    episodeRef: `ep:${id}`,
    stepRef: `step:${id}`,
    requestId: `req:${id}`,
    sampleId: `sample:${id}`,
    stepId: "step-0",
    sourceGroup: isPositive ? "sandbox-tsjs-pos" : isNegative ? "sandbox-tsjs-neg" : "sandbox-tsjs-unk",
    partition: "TRAIN",
    route: { domain: "tsjs", decisionKind: "R" },
    goal: {
      kind: "verify",
      targetRef: sym ? sym.symbolRef : `missing:${id}`,
      satisfactionThreshold: { state: "known", value: 100, evidenceRefs: [`ev:goal:${id}`] },
      constraints: [],
      requestedDeclaration: declIdentity ?? {
        declarationRef: `decl:${targetFile}#${targetName}`,
        moduleRef: targetFile,
        name: targetName,
        role: "export",
        kind: "function",
        evidenceRefs: [`ev:goal:${id}`],
      },
    },
    state: {
      facts: [],
      conflicts: !sym && (facts.dynamicMemberBoundaries?.length ?? 0) === 0 ? [`missing_decl:${id}`] : [],
      evidence: sym
        ? [{ evidenceRef: sym.symbolRef, typeStep: "receipt", scopeRef: targetFile, observedRevision: 1, resultRef: null }]
        : [],
      objectRefs: sym ? [targetFile] : [],
    },
    action: {
      previousActionRef: null,
      receiptRef: sym ? `ev:parse:${id}` : null,
      outcome: sym ? "success" : "unknown",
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
      candidateGroupRef: `cg:${id}`,
      enumeration: "complete",
      candidates: [
        {
          candidateRef: "c:judge:true",
          candidateKind: "action",
          optionSemantics: "judge=true",
          skillRef: "skill:relation.judge",
          arguments: [],
          parameterProjection: [],
          evidenceRefs: sym && isPositive ? [sym.symbolRef] : [],
          ...(declIdentity
            ? {
                bindingProjection: {
                  symbolRef: sym.symbolRef,
                  callSiteRef: facts.callSites[0]?.callSiteRef ?? null,
                  role: "local",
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
          evidenceRefs: sym && isNegative ? [sym.symbolRef] : [],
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

async function buildTsJsCorpusFromSandbox() {
  const modDir = join(SANDBOX_ROOT, "src/modules");
  const files = (await readdir(modDir))
    .filter((f) => f.endsWith(".ts"))
    .sort()
    .map((f) => relative(SANDBOX_ROOT, join(modDir, f)));

  const batchOut = await runTsJsSymbolTable({ repo: SANDBOX_ROOT, language: "typescript", scope: ["src/modules"], files });
  if (batchOut.status !== "ok") {
    throw new Error(`sandbox tsjs parse failed: ${batchOut.reasonCode}`);
  }
  const byFile = new Map();
  for (const sym of batchOut.result.symbols) {
    if (!byFile.has(sym.file)) byFile.set(sym.file, []);
    byFile.get(sym.file).push(sym);
  }
  const parsedFacts = [];
  for (const rel of files) {
    const fileSyms = byFile.get(rel);
    if (!fileSyms || fileSyms.length === 0) continue;
    const perFileTable = {
      ...batchOut.result,
      symbols: fileSyms,
      lexicalCallSiteBindings: batchOut.result.lexicalCallSiteBindings.filter((b) => b.callerFile === rel),
      dynamicMemberBoundaries: batchOut.result.dynamicMemberBoundaries.filter((b) => b.file === rel),
    };
    parsedFacts.push({ rel, facts: mapTsJsSymbolTableToUnifiedFacts(`sandbox:${rel}`, perFileTable) });
  }

  const modes = [
    ["true", "c:judge:true"],
    ["false", "c:judge:false"],
    ["unknown", "c:judge:unknown"],
  ];
  const encodeSrc = (src, mode, expectedRef, prefix) => {
    const modeFacts = mode === "true"
      ? src.facts
      : mode === "false"
        ? { ...src.facts, symbols: [], callSites: [] }
        : { ...src.facts, symbols: [], dynamicMemberBoundaries: [{ boundaryRef: `dyn:${src.rel}` }] };
    const ctx = buildSymbolStepContext(`${prefix}-${src.rel}-${mode}`, modeFacts, mode);
    const encoded = encodeUnifiedCandidateGroup(ctx);
    return {
      groupRef: ctx.candidateGroup.candidateGroupRef,
      candidates: encoded.map((c) => ({
        candidateRef: c.candidateRef,
        input: c.vector,
        optionSemantics: c.candidateRef,
        candidateKind: "action",
      })),
      allowedCandidateRefs: [expectedRef],
    };
  };

  const train = [];
  for (const src of parsedFacts.slice(0, 36)) {
    for (const [mode, expectedRef] of modes) train.push(encodeSrc(src, mode, expectedRef, "tr"));
  }
  const dev = [];
  for (const src of parsedFacts.slice(36, 44)) {
    for (const [mode, expectedRef] of modes) dev.push(encodeSrc(src, mode, expectedRef, "dv"));
  }
  return { train, dev };
}

async function collectTsFiles(rootDir, scopeDirs) {
  const out = [];
  const walk = async (dir) => {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const ent of entries) {
      if (ent.name === "node_modules" || ent.name === "dist" || ent.name === ".git") continue;
      const full = join(dir, ent.name);
      if (ent.isDirectory()) {
        await walk(full);
      } else if (ent.isFile() && /\.(?:ts|tsx|js|jsx|mjs)$/.test(ent.name) && !ent.name.endsWith(".d.ts")) {
        out.push(full);
      }
    }
  };
  for (const s of scopeDirs) {
    const abs = join(rootDir, s);
    await walk(abs);
  }
  return out.sort();
}

function findIdentifierAtPos(sourceFile, targetLine1, targetCol1) {
  const lineStarts = sourceFile.getLineStarts();
  if (targetLine1 < 1 || targetLine1 > lineStarts.length) return null;
  const pos = lineStarts[targetLine1 - 1] + Math.max(0, targetCol1 - 1);
  let found = null;
  function visit(node) {
    if (node.getStart(sourceFile) <= pos && pos < node.getEnd()) {
      if (ts.isIdentifier(node)) {
        found = node;
        return;
      }
      ts.forEachChild(node, visit);
    }
  }
  ts.forEachChild(sourceFile, visit);
  return found;
}

function judgeEdgeWithTscOracle(program, checker, repoArg, row, declRangesBySymbol) {
  const absSource = resolve(repoArg, row.sourceFile);
  const sf = program.getSourceFile(absSource);
  if (!sf) {
    return null;
  }
  const identNode = findIdentifierAtPos(sf, row.sourceLine, row.sourceCol);
  if (!identNode) {
    return null;
  }

  // 1. Non-shorthand object-literal property key `{ key: value }` is never a lexical reference
  if (ts.isPropertyAssignment(identNode.parent) && identNode.parent.name === identNode) {
    return "c:judge:false";
  }
  // 2. Dynamic element access `obj[k]`
  if (ts.isElementAccessExpression(identNode.parent) && identNode.parent.argumentExpression === identNode) {
    return "c:judge:unknown";
  }

  let sym = checker.getSymbolAtLocation(identNode);
  if (sym && (sym.flags & ts.SymbolFlags.Alias) !== 0) {
    sym = checker.getAliasedSymbol(sym);
  }

  // 3. Unresolved property access on `any` / `Record<string, any>` -> bounded unknown
  if (!sym) {
    if (ts.isPropertyAccessExpression(identNode.parent) && identNode.parent.name === identNode) {
      return "c:judge:unknown";
    }
    return "c:judge:false";
  }

  const decls = sym.getDeclarations() ?? [];
  const targetRanges = declRangesBySymbol.get(row.targetSymbol) ?? [];
  const targetFiles = row.targetDeclFiles ?? [];
  for (const d of decls) {
    const dSf = d.getSourceFile();
    const relDecl = relative(repoArg, dSf.fileName).replace(/\\/g, "/");
    const dLine = dSf.getLineAndCharacterOfPosition(d.getStart(dSf)).line + 1;
    if (targetRanges.length > 0) {
      if (
        targetRanges.some(
          (tr) => tr.file === relDecl && dLine >= Math.max(1, tr.line - 1) && dLine <= Math.max(tr.line, tr.endLine),
        )
      ) {
        return "c:judge:true";
      }
    } else if (targetFiles.includes(relDecl) && sym.getName() === row.targetSymbol) {
      return "c:judge:true";
    }
  }

  return "c:judge:false";
}

async function buildRealCallsCorpus() {
  const rustBin = join(REPO_ROOT, process.platform === "win32" ? "dist/bin/nn-code.exe" : "dist/bin/nn-code");
  const tmpRoot = await mkdtemp(join(tmpdir(), "nn-calls-real-"));
  try {
    const logDir = join(tmpRoot, "logs");
    await mkdir(logDir, { recursive: true });
    const env = { ...process.env, NN_CODE_HOME: tmpRoot, NN_CODE_LOG_DIR: logDir };

    const specs = [
      // Real NNAnything functions across core, workflow, nodes, filters
      ["lib/core", "createGoalState", [0, 1, 2, 4]],
      ["lib/core", "evaluateGoal", [0, 1, 2, 4]],
      ["lib/core", "selectCandidate", [0, 1, 2, 4]],
      ["lib/workflow", "runRecursiveGoal", [0, 1, 2, 4]],
      ["lib/workflow", "compileFlowedGraph", [0, 1, 2]],
      ["lib/filters", "normalizeRepoRelative", [0, 1, 2]],
      ["lib/filters", "isSafeRepoRelative", [0, 1, 2]],
      ["lib/filters", "readDeclaredReferences", [0, 1, 2]],
      ["lib/filters", "filterKotlinSymbols", [0, 1, 2]],
      ["lib/filters", "projectSwiftSymbolTableResult", [0, 1, 2]],
      ["lib/training", "epochLoss", [0, 1, 2]],
      ["lib/training", "fullBatchEpochStep", [0, 1, 2]],
      ["lib/training", "forwardUnifiedScore", [0, 1, 2]],
      ["lib/training", "loadUnifiedModelPackageFromFile", [0, 1, 2]],
      ["lib/training", "compileUnifiedModelFileToBinary", [0, 1, 2]],
      ["lib/adapters", "runTsJsSymbolTable", [0, 1, 2]],
      ["lib/adapters", "runPythonSymbolTable", [0, 1, 2]],
      ["lib/adapters", "runCppSymbolTable", [0, 1, 2]],
      // Unresolved / missing entry symbols
      ["lib/core", "nonExistentEntrySymbolXYZ", [1, 2]],
      ["lib/filters", "missingFilterSymbolABC", [1, 2]],
    ];

    // Also add 44 sandbox module functions across depths [0, 1, 2]
    for (let i = 0; i < 44; i += 1) {
      const modName = `mod_${String(i).padStart(2, "0")}`;
      specs.push([`__sandbox__:src/modules`, `invoke_${modName}`, [0, 1, 2]]);
    }

    const allGroups = [];
    for (const [scopeRaw, sym, depths] of specs) {
      const isSandbox = scopeRaw.startsWith("__sandbox__:");
      const repoArg = isSandbox ? SANDBOX_ROOT : REPO_ROOT;
      const scopeArg = isSandbox ? scopeRaw.slice("__sandbox__:".length) : scopeRaw;
      for (const depth of depths) {
        let outRaw = "";
        try {
          outRaw = execFileSync(
            rustBin,
            ["calls", "--repo", repoArg, "--language", "ts", "--scope", scopeArg, "--entry-symbol", sym, "--max-depth", String(depth), "--log-dir", logDir, "--compact"],
            { env, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
          );
        } catch (err) {
          outRaw = err.stdout ? String(err.stdout) : "";
        }
        if (!outRaw.trim()) continue;
        const parsed = JSON.parse(outRaw.trim());
        const candRaw = await readFile(join(parsed.replayLogDir, "candidates.jsonl"), "utf8");
        const cands = candRaw.trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
        if (cands.length !== 4) continue;
        let expected = "c:call:direct";
        if (parsed.status === "rejected" || parsed.status === "bounded_unknown" || (parsed.edges && parsed.edges.some((e) => e.judgment === "unknown"))) {
          expected = "c:call:unresolved";
        } else if (parsed.truncated || depth === 0) {
          expected = "c:call:depth_limit";
        } else if (parsed.edges && parsed.edges.some((e) => e.depth > 1)) {
          expected = "c:call:indirect";
        }
        allGroups.push({
          groupRef: `real-calls-${sym}-d${depth}-${allGroups.length}`,
          candidates: cands.map((c) => ({
            candidateRef: c.candidateRef,
            input: c.x,
            optionSemantics: c.candidateRef,
            candidateKind: "action",
          })),
          allowedCandidateRefs: [expected],
        });
      }
    }

    const train = allGroups.filter((_, i) => i % 5 !== 0);
    const dev = allGroups.filter((_, i) => i % 5 === 0);
    return { train, dev };
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
}

async function buildRealValueFlowCorpus() {
  const rustBin = join(REPO_ROOT, process.platform === "win32" ? "dist/bin/nn-code.exe" : "dist/bin/nn-code");
  const tmpRoot = await mkdtemp(join(tmpdir(), "nn-vf-real-"));
  try {
    const logDir = join(tmpRoot, "logs");
    await mkdir(logDir, { recursive: true });
    const env = { ...process.env, NN_CODE_HOME: tmpRoot, NN_CODE_LOG_DIR: logDir };

    const specs = [
      ["lib/core", "goal", ["origin", "sink"]],
      ["lib/core", "state", ["origin", "sink"]],
      ["lib/core", "candidates", ["origin", "sink"]],
      ["lib/workflow", "request", ["origin", "sink"]],
      ["lib/workflow", "result", ["origin", "sink"]],
      ["lib/filters", "rawPath", ["origin", "sink"]],
      ["lib/filters", "repoRoot", ["origin", "sink"]],
      ["lib/training", "tensors", ["origin", "sink"]],
      ["lib/training", "groups", ["origin", "sink"]],
      ["lib/training", "learningRate", ["origin", "sink"]],
      ["lib/training", "loss", ["origin", "sink"]],
      ["lib/core", "nonExistentFlowVarXYZ", ["origin", "sink"]],
      ["lib/filters", "missingFlowVarABC", ["origin", "sink"]],
    ];
    for (let i = 0; i < 44; i += 1) {
      const modName = `mod_${String(i).padStart(2, "0")}`;
      specs.push([`__sandbox__:src/modules`, `compute_${modName}`, ["origin", "sink"]]);
      if (i < 16) {
        specs.push([`__sandbox__:src/modules`, `missing_vf_${modName}`, ["origin", "sink"]]);
      }
    }

    const allGroups = [];
    for (const [scopeRaw, sym, dirs] of specs) {
      const isSandbox = scopeRaw.startsWith("__sandbox__:");
      const repoArg = isSandbox ? SANDBOX_ROOT : REPO_ROOT;
      const scopeArg = isSandbox ? scopeRaw.slice("__sandbox__:".length) : scopeRaw;
      for (const dir of dirs) {
        const outRaw = execFileSync(
          rustBin,
          ["value-flow", "--repo", repoArg, "--language", "ts", "--scope", scopeArg, "--anchor-symbol", sym, "--direction", dir, "--log-dir", logDir, "--compact"],
          { env, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
        );
        const parsed = JSON.parse(outRaw.trim());
        const candRaw = await readFile(join(parsed.replayLogDir, "candidates.jsonl"), "utf8");
        const cands = candRaw.trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
        if (cands.length !== 4) continue;
        let expected = dir === "origin" ? "c:flow:origin" : "c:flow:sink";
        if (parsed.status === "unknown" || (parsed.nodes && parsed.nodes.length === 0)) {
          expected = "c:flow:out_of_scope";
        } else if (parsed.status === "bounded_unknown") {
          expected = "c:flow:closure_unknown";
        }
        allGroups.push({
          groupRef: `real-vf-${sym}-${dir}-${allGroups.length}`,
          candidates: cands.map((c) => ({
            candidateRef: c.candidateRef,
            input: c.x,
            optionSemantics: c.candidateRef,
            candidateKind: "action",
          })),
          allowedCandidateRefs: [expected],
        });
      }
    }

    const train = allGroups.filter((_, i) => i % 5 !== 0);
    const dev = allGroups.filter((_, i) => i % 5 === 0);
    return { train, dev };
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
}

async function extractRealRepoEdgeGroups(partName, scopeDirs, targetSymbols, extraUnimportedDir = null) {
  const rustBin = join(REPO_ROOT, process.platform === "win32" ? "dist/bin/nn-code.exe" : "dist/bin/nn-code");
  const tmpRoot = await mkdtemp(join(tmpdir(), `nn-edge-oracle-${partName}-`));
  try {
    const logDir = join(tmpRoot, "logs");
    const sampleDir = join(tmpRoot, "samples");
    await mkdir(logDir, { recursive: true });
    await mkdir(sampleDir, { recursive: true });
    const env = { ...process.env, NN_CODE_HOME: tmpRoot, NN_CODE_LOG_DIR: logDir, NN_CODE_SAMPLE_DIR: sampleDir };

    // 1. Run Rust nn-code query on real NNAnything source directories to get EXACT serving 64-dim candidate vectors
    const repoArg = extraUnimportedDir ? extraUnimportedDir.repo : REPO_ROOT;
    const scopeArg = extraUnimportedDir ? extraUnimportedDir.scope : scopeDirs.join(",");
    const effectiveScopes = extraUnimportedDir ? [extraUnimportedDir.scope] : scopeDirs;
    const outRaw = execFileSync(
      rustBin,
      ["query", "--repo", repoArg, "--scope", scopeArg, "--symbol", targetSymbols.join(","), "--max-depth", "4", "--log-dir", logDir, "--compact"],
      { env, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 },
    );
    const qOut = JSON.parse(outRaw.trim());
    const candRaw = await readFile(join(qOut.replayLogDir, "candidates.jsonl"), "utf8");
    const candRows = candRaw.trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));

    // Build declaration range lookup from query results (used ONLY to match tsc's resolved declaration against target symbol)
    const declRangesBySymbol = new Map();
    for (const res of qOut.results ?? []) {
      declRangesBySymbol.set(res.symbol, res.declarations ?? []);
    }

    // 2. Instantiate real TypeScript compiler Program + TypeChecker as the independent Oracle!
    const rootTsFiles = await collectTsFiles(repoArg, effectiveScopes);
    const program = ts.createProgram(rootTsFiles, {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
      allowJs: true,
      skipLibCheck: true,
      noEmit: true,
    });
    const checker = program.getTypeChecker();

    // Group rows by groupId (exact 3 candidates per edge!)
    const byGroup = new Map();
    for (const row of candRows) {
      if (!byGroup.has(row.groupId)) byGroup.set(row.groupId, []);
      byGroup.get(row.groupId).push(row);
    }

    // 3. Label each Rust-extracted 64-dim candidate group SOLELY via independent tsc TypeChecker Oracle (ZERO x0 self-labeling!)
    const groups = [];
    let gIdx = 0;
    for (const [gid, cands] of byGroup.entries()) {
      if (cands.length !== 3) continue;
      const meta = cands[0];
      if (!meta.sourceFile || !meta.sourceLine || !meta.targetSymbol) continue;
      const expectedRef = judgeEdgeWithTscOracle(program, checker, repoArg, meta, declRangesBySymbol);
      if (!expectedRef) continue;

      groups.push({
        groupRef: `real-${partName}-${gIdx++}-${gid}`,
        oracleSource: "typescript.createProgram.TypeChecker",
        candidates: cands.map((c) => ({
          candidateRef: c.candidateRef,
          input: c.x,
          optionSemantics: c.candidateRef,
          candidateKind: "action",
        })),
        allowedCandidateRefs: [expectedRef],
      });
    }
    return groups;
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
}

async function buildEdgeRelationCorpus() {
  // Physically disjoint real NNAnything source directories:
  // TRAIN: lib/core, lib/workflow, lib/nodes + explicit unimported/dynamic/shadow negatives
  // DEV:   lib/filters (completely disjoint from train!)
  // VERIFICATION: lib/adapters (completely disjoint from train & dev!)
  const trainReal = await extractRealRepoEdgeGroups("tr", ["lib/core", "lib/workflow", "lib/nodes", "lib/training"], [
    "createEventEnvelope", "expectRecord", "expectString", "expectNonEmptyString",
    "compileWorkflow", "contractError", "loadWorkflow", "projectRecursiveGoalCompletion",
    "runRecursiveGoal", "forwardUnifiedScore", "epochLoss", "fullBatchEpochStep",
    "loadUnifiedModelPackageFromFile", "compileUnifiedModelFileToBinary",
  ]);

  // Real Rust-extracted negative/unknown cases (unimported cross-file call, local shadow, private, dynamic)
  const negDir = join(SANDBOX_ROOT, "src/edge-negatives");
  await mkdir(negDir, { recursive: true });
  await writeFile(join(negDir, "target_pub.ts"), [
    "export function negTargetFn(x: number): number { return x + 1; }",
    "function negPrivFn(x: number): number { return x - 1; }",
    "",
  ].join("\n"), "utf8");
  await writeFile(join(negDir, "unimported_caller.ts"), [
    "export function callerNoImp(a: number): number { return negTargetFn(a); }",
    "export function callerPrivNoImp(a: number): number { return negPrivFn(a); }",
    "export function callerShadow(items: Array<{ id: number }>): number[] {",
    "  const negTargetFn = 42;",
    "  return items.map((negTargetFn) => negTargetFn.id + negTargetFn);",
    "}",
    "export function callerDyn(obj: Record<string, any>, k: string): any {",
    "  return obj[k](1) + obj.negTargetFn(2);",
    "}",
    "",
  ].join("\n"), "utf8");
  const trainNegs = await extractRealRepoEdgeGroups(
    "trneg",
    [],
    ["negTargetFn", "negPrivFn"],
    { repo: SANDBOX_ROOT, scope: "src/edge-negatives" },
  );
  // Balance real repo groups: cap identical (x[0..15], label) patterns at 25 so training converges in seconds without changing held-out dev/verification
  const patternCounts = new Map();
  const train = [];
  for (const g of trainReal) {
    const pKey = `${JSON.stringify(g.candidates[0].input.slice(0, 16))}:${g.allowedCandidateRefs[0]}`;
    const c = patternCounts.get(pKey) ?? 0;
    if (c < 25) {
      patternCounts.set(pKey, c + 1);
      train.push(g);
    }
  }
  for (let r = 0; r < 4; r += 1) {
    train.push(...trainNegs.map((g, gi) => ({ ...g, groupRef: `${g.groupRef}-r${r}-${gi}` })));
  }

  const dev = await extractRealRepoEdgeGroups("dv", ["lib/filters"], [
    "normalizeRepoRelative", "isSafeRepoRelative", "isSafeScopePath",
    "decodeUtf8", "detectSignature", "observeContentFormat",
    "readDeclaredReferences", "filterKotlinSymbols", "projectSwiftSymbolTableResult",
  ]);
  const verification = await extractRealRepoEdgeGroups("ver", ["lib/adapters"], [
    "runTsJsSymbolTable", "mapTsJsSymbolTableToUnifiedFacts", "runPythonSymbolTable", "runCppSymbolTable",
  ]);
  return { train, dev, verification };
}

async function writeJsonl(path, rows) {
  await writeFile(path, `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");
}

async function main() {
  await createSandboxRepoFixtures();
  await mkdir(CORPUS_ROOT, { recursive: true });

  const cli = buildCliCorpus();
  const tsjs = await buildTsJsCorpusFromSandbox();
  const calls = await buildRealCallsCorpus();
  const vf = await buildRealValueFlowCorpus();
  const edge = await buildEdgeRelationCorpus();

  await writeJsonl(join(CORPUS_ROOT, "cli-a-train.jsonl"), cli.train);
  await writeJsonl(join(CORPUS_ROOT, "cli-a-dev.jsonl"), cli.dev);
  await writeJsonl(join(CORPUS_ROOT, "tsjs-r-train.jsonl"), tsjs.train);
  await writeJsonl(join(CORPUS_ROOT, "tsjs-r-dev.jsonl"), tsjs.dev);
  await writeJsonl(join(CORPUS_ROOT, "calls-r-train.jsonl"), calls.train);
  await writeJsonl(join(CORPUS_ROOT, "calls-r-dev.jsonl"), calls.dev);
  await writeJsonl(join(CORPUS_ROOT, "value-flow-r-train.jsonl"), vf.train);
  await writeJsonl(join(CORPUS_ROOT, "value-flow-r-dev.jsonl"), vf.dev);
  await writeJsonl(join(CORPUS_ROOT, "edge-r-train.jsonl"), edge.train);
  await writeJsonl(join(CORPUS_ROOT, "edge-r-dev.jsonl"), edge.dev);
  await writeJsonl(join(CORPUS_ROOT, "edge-r-verification.jsonl"), edge.verification);

  const manifest = {
    schema: "nnanything.nn-code.sandbox-corpus-manifest.v1",
    sandboxRoot: relative(REPO_ROOT, SANDBOX_ROOT),
    corpusRoot: relative(REPO_ROOT, CORPUS_ROOT),
    standardTargetLoss: 0.005,
    directions: {
      cliA: { train: cli.train.length, dev: cli.dev.length },
      tsjsR: { train: tsjs.train.length, dev: tsjs.dev.length },
      callsR: { train: calls.train.length, dev: calls.dev.length },
      valueFlowR: { train: vf.train.length, dev: vf.dev.length },
      edgeR: { train: edge.train.length, dev: edge.dev.length, verification: edge.verification.length },
    },
  };
  await writeFile(join(CORPUS_ROOT, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  process.stdout.write(`${JSON.stringify(manifest, null, 2)}\n`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    process.stderr.write(`${err instanceof Error ? err.stack || err.message : String(err)}\n`);
    process.exitCode = 1;
  });
}
