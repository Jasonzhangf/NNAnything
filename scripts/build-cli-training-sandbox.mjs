#!/usr/bin/env node
import { mkdir, readdir, writeFile } from "node:fs/promises";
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
  const declIdentity = sym && isPositive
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
      conflicts: isNegative ? [`shadow_mismatch:${id}`] : [],
      evidence: sym && !mode.startsWith("unk")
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
    const ctx = buildSymbolStepContext(`${prefix}-${src.rel}-${mode}`, src.facts, mode);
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

function buildCallsCorpus() {
  const train = [];
  const dev = [];
  const specs = [
    ["direct", (i) => ({ hasDirectEdge: true, hasIndirectEdge: false, depthTruncated: false, hasUnresolved: false, edgeCount: 1 + (i % 10) }), "c:call:direct"],
    ["indirect", (i) => ({ hasDirectEdge: i % 2 === 0, hasIndirectEdge: true, depthTruncated: false, hasUnresolved: false, edgeCount: 2 + (i % 9) }), "c:call:indirect"],
    ["depth_limit", (i) => ({ hasDirectEdge: i % 2 === 0, hasIndirectEdge: false, depthTruncated: true, hasUnresolved: false, edgeCount: i % 10 }), "c:call:depth_limit"],
    ["unresolved", (i) => ({ hasDirectEdge: false, hasIndirectEdge: false, depthTruncated: false, hasUnresolved: true, edgeCount: i % 3 }), "c:call:unresolved"],
  ];
  const encode = (groupRef, obs, expectedRef) => ({
    groupRef,
    candidates: CALLS_CANDIDATES.map((candidateRef) => ({
      candidateRef,
      input: encodeCallsCandidateVector(obs, candidateRef),
      optionSemantics: candidateRef,
      candidateKind: "action",
    })),
    allowedCandidateRefs: [expectedRef],
  });
  for (const [label, mkObs, expected] of specs) {
    for (let i = 0; i < 30; i += 1) train.push(encode(`calls-tr-${label}-${i}`, mkObs(i), expected));
    for (let i = 0; i < 6; i += 1) dev.push(encode(`calls-dv-${label}-${i}`, mkObs(i + 100), expected));
  }
  return { train, dev };
}

function buildValueFlowCorpus() {
  const train = [];
  const dev = [];
  const specs = [
    ["origin", (i) => ({ direction: "origin", hasClosureUnknown: false, outOfScope: false, nodeCount: 1 + (i % 10) }), "c:flow:origin"],
    ["sink", (i) => ({ direction: "sink", hasClosureUnknown: false, outOfScope: false, nodeCount: 1 + (i % 10) }), "c:flow:sink"],
    ["closure_unknown", (i) => ({ direction: i % 2 === 0 ? "origin" : "sink", hasClosureUnknown: true, outOfScope: false, nodeCount: i % 6 }), "c:flow:closure_unknown"],
    ["out_of_scope", (i) => ({ direction: i % 2 === 0 ? "origin" : "sink", hasClosureUnknown: false, outOfScope: true, nodeCount: i % 3 }), "c:flow:out_of_scope"],
  ];
  const encode = (groupRef, obs, expectedRef) => ({
    groupRef,
    candidates: VALUE_FLOW_CANDIDATES.map((candidateRef) => ({
      candidateRef,
      input: encodeValueFlowCandidateVector(obs, candidateRef),
      optionSemantics: candidateRef,
      candidateKind: "action",
    })),
    allowedCandidateRefs: [expectedRef],
  });
  for (const [label, mkObs, expected] of specs) {
    for (let i = 0; i < 30; i += 1) train.push(encode(`vf-tr-${label}-${i}`, mkObs(i), expected));
    for (let i = 0; i < 6; i += 1) dev.push(encode(`vf-dv-${label}-${i}`, mkObs(i + 100), expected));
  }
  return { train, dev };
}

async function extractTsCompilerOracleGroups(partName, dirPath) {
  await mkdir(dirPath, { recursive: true });
  const leafPath = join(dirPath, "leaf.ts");
  const barrelPath = join(dirPath, "barrel.ts");
  const callerPath = join(dirPath, "caller.ts");
  const shadowPath = join(dirPath, "shadow.ts");

  await writeFile(leafPath, [
    "export function oracleTarget(x: number): number { return x + 1; }",
    "function oraclePrivate(x: number): number { return x - 1; }",
    "",
  ].join("\n"), "utf8");
  await writeFile(barrelPath, [
    'export { oracleTarget, oracleTarget as aliasedTarget } from "./leaf.js";',
    "",
  ].join("\n"), "utf8");
  await writeFile(callerPath, [
    'import { oracleTarget, aliasedTarget } from "./barrel.js";',
    'import * as ns from "./leaf.js";',
    "export function runDirect(v: number): number { return oracleTarget(v); }",
    "export function runAlias(v: number): number { return aliasedTarget(v); }",
    "export function runNs(v: number): number { return ns.oracleTarget(v); }",
    "export function runDynamic(obj: Record<string, (n: number) => number>, k: string): number { return obj[k](1); }",
    "",
  ].join("\n"), "utf8");
  await writeFile(shadowPath, [
    "export function withLocalConst(): number { const oracleTarget = 10; return oracleTarget + 1; }",
    "export function withParam(oracleTarget: number): number { return oracleTarget * 2; }",
    "export function withPrivateCall(): number { return (globalThis as any).oraclePrivate(1); }",
    "",
  ].join("\n"), "utf8");

  const files = [leafPath, barrelPath, callerPath, shadowPath];
  const program = ts.createProgram(files, {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    strict: false,
    noEmit: true,
  });
  const checker = program.getTypeChecker();
  const leafSf = program.getSourceFile(leafPath);
  let targetSym = null;
  ts.forEachChild(leafSf, (node) => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === "oracleTarget") {
      targetSym = checker.getSymbolAtLocation(node.name);
    }
  });

  const groups = [];
  let idx = 0;
  for (const sf of [callerPath, shadowPath, barrelPath].map((p) => program.getSourceFile(p))) {
    const fileImports = [];
    ts.forEachChild(sf, (n) => {
      if (ts.isImportDeclaration(n) && ts.isStringLiteral(n.moduleSpecifier)) {
        fileImports.push(n.moduleSpecifier.text);
      }
    });
    const visit = (node) => {
      if (ts.isIdentifier(node) && (node.text === "oracleTarget" || node.text === "aliasedTarget" || node.text === "oraclePrivate")) {
        // Skip import specifier declarations themselves
        if (!ts.isImportSpecifier(node.parent) && !ts.isExportSpecifier(node.parent) && !ts.isVariableDeclaration(node.parent) && !ts.isParameter(node.parent)) {
          let sym = checker.getSymbolAtLocation(node);
          if (sym && (sym.flags & ts.SymbolFlags.Alias)) {
            sym = checker.getAliasedSymbol(sym);
          }
          const isDynamic = ts.isElementAccessExpression(node.parent) || (ts.isPropertyAccessExpression(node.parent) && node.parent.expression.getText(sf).includes("as any"));
          const isNs = ts.isPropertyAccessExpression(node.parent) && node.parent.expression.getText(sf) === "ns";
          const isShadow = sf.fileName === shadowPath && node.text === "oracleTarget";
          const hasImp = sf.fileName === callerPath && fileImports.length > 0 && !isDynamic;
          const expectedRef = isDynamic
            ? "c:judge:unknown"
            : sym === targetSym
              ? "c:judge:true"
              : "c:judge:false";
          const obs = {
            exactNameMatch: true,
            sameFile: false,
            importPathMatch: hasImp && !isShadow,
            importAliasMatch: node.text === "aliasedTarget",
            ownerTypeMatch: false,
            targetPublic: node.text !== "oraclePrivate",
            candidateCount: 1,
            isAmbiguous: false,
            isDynamicAccess: isDynamic,
            hasUnknownQualifier: false,
            isWriteOrDecl: false,
            isReadOrCall: true,
            sameScope: false,
            isLocalShadow: isShadow,
            isNamespaceImport: isNs,
          };
          groups.push({
            groupRef: `ts-oracle-${partName}-${idx++}`,
            candidates: EDGE_JUDGE_CANDIDATES.map((candidateRef) => ({
              candidateRef,
              input: encodeEdgeRelationVector(obs, candidateRef),
              optionSemantics: candidateRef,
              candidateKind: "action",
            })),
            allowedCandidateRefs: [expectedRef],
          });
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return groups;
}

async function buildEdgeRelationCorpus() {
  const train = [];
  const dev = [];
  const verification = await extractTsCompilerOracleGroups("ver", join(SANDBOX_ROOT, "src/oracle-edge/verification"));
  const oracleTrain = await extractTsCompilerOracleGroups("tr", join(SANDBOX_ROOT, "src/oracle-edge/train"));
  const oracleDev = await extractTsCompilerOracleGroups("dv", join(SANDBOX_ROOT, "src/oracle-edge/dev"));
  train.push(...oracleTrain);
  dev.push(...oracleDev);
  // Leak-free structural observation scenarios -> true / false / unknown
  const specs = [
    // True positives: same-file unique, same-file owner match, cross-file direct/aliased/namespace import + exported
    ["same_file_unique", (i) => ({ exactNameMatch: true, sameFile: true, importPathMatch: false, importAliasMatch: false, ownerTypeMatch: i % 2 === 0, targetPublic: i % 3 !== 0, candidateCount: 1, isAmbiguous: false, isDynamicAccess: false, hasUnknownQualifier: false, isWriteOrDecl: i % 4 === 0, isReadOrCall: i % 4 !== 0, sameScope: true, isLocalShadow: false, isNamespaceImport: false }), "c:judge:true"],
    ["same_file_owner", (i) => ({ exactNameMatch: true, sameFile: true, importPathMatch: false, importAliasMatch: false, ownerTypeMatch: true, targetPublic: true, candidateCount: 2 + (i % 2), isAmbiguous: false, isDynamicAccess: false, hasUnknownQualifier: false, isWriteOrDecl: false, isReadOrCall: true, sameScope: true, isLocalShadow: false, isNamespaceImport: false }), "c:judge:true"],
    ["cross_import_direct", (i) => ({ exactNameMatch: true, sameFile: false, importPathMatch: true, importAliasMatch: false, ownerTypeMatch: false, targetPublic: true, candidateCount: 1 + (i % 3), isAmbiguous: false, isDynamicAccess: false, hasUnknownQualifier: false, isWriteOrDecl: false, isReadOrCall: true, sameScope: false, isLocalShadow: false, isNamespaceImport: false }), "c:judge:true"],
    ["cross_import_alias", (i) => ({ exactNameMatch: true, sameFile: false, importPathMatch: true, importAliasMatch: true, ownerTypeMatch: false, targetPublic: true, candidateCount: 1 + (i % 2), isAmbiguous: false, isDynamicAccess: false, hasUnknownQualifier: false, isWriteOrDecl: false, isReadOrCall: true, sameScope: false, isLocalShadow: false, isNamespaceImport: false }), "c:judge:true"],
    ["cross_import_namespace", (i) => ({ exactNameMatch: true, sameFile: false, importPathMatch: true, importAliasMatch: false, ownerTypeMatch: false, targetPublic: true, candidateCount: 1 + (i % 2), isAmbiguous: false, isDynamicAccess: false, hasUnknownQualifier: false, isWriteOrDecl: false, isReadOrCall: true, sameScope: false, isLocalShadow: false, isNamespaceImport: true }), "c:judge:true"],
    // True negatives: unrelated cross-file (even candidateCount=1!), local shadowing, private unexported, name mismatch
    ["cross_unrelated_no_import", (i) => ({ exactNameMatch: true, sameFile: false, importPathMatch: false, importAliasMatch: false, ownerTypeMatch: false, targetPublic: true, candidateCount: 1 + (i % 3), isAmbiguous: false, isDynamicAccess: false, hasUnknownQualifier: false, isWriteOrDecl: false, isReadOrCall: true, sameScope: false, isLocalShadow: false, isNamespaceImport: false }), "c:judge:false"],
    ["local_shadow_unrelated", (i) => ({ exactNameMatch: true, sameFile: i % 2 === 0, importPathMatch: false, importAliasMatch: false, ownerTypeMatch: false, targetPublic: true, candidateCount: 1 + (i % 2), isAmbiguous: false, isDynamicAccess: false, hasUnknownQualifier: false, isWriteOrDecl: i % 2 === 0, isReadOrCall: i % 2 === 1, sameScope: false, isLocalShadow: true, isNamespaceImport: false }), "c:judge:false"],
    ["cross_private_unexported", (i) => ({ exactNameMatch: true, sameFile: false, importPathMatch: i % 2 === 0, importAliasMatch: false, ownerTypeMatch: false, targetPublic: false, candidateCount: 1 + (i % 2), isAmbiguous: false, isDynamicAccess: false, hasUnknownQualifier: false, isWriteOrDecl: false, isReadOrCall: true, sameScope: false, isLocalShadow: false, isNamespaceImport: false }), "c:judge:false"],
    ["name_mismatch", (i) => ({ exactNameMatch: false, sameFile: i % 2 === 0, importPathMatch: false, importAliasMatch: false, ownerTypeMatch: false, targetPublic: true, candidateCount: 1 + (i % 3), isAmbiguous: false, isDynamicAccess: false, hasUnknownQualifier: false, isWriteOrDecl: false, isReadOrCall: true, sameScope: i % 2 === 0, isLocalShadow: false, isNamespaceImport: false }), "c:judge:false"],
    // Unknowns: dynamic bracket access, unknown receiver qualifier, unresolved multi-module ambiguity
    ["dynamic_bracket", (i) => ({ exactNameMatch: true, sameFile: i % 2 === 0, importPathMatch: false, importAliasMatch: false, ownerTypeMatch: false, targetPublic: true, candidateCount: 1 + (i % 3), isAmbiguous: false, isDynamicAccess: true, hasUnknownQualifier: false, isWriteOrDecl: false, isReadOrCall: true, sameScope: i % 2 === 0, isLocalShadow: false, isNamespaceImport: false }), "c:judge:unknown"],
    ["unknown_qualifier", (i) => ({ exactNameMatch: true, sameFile: i % 2 === 0, importPathMatch: false, importAliasMatch: false, ownerTypeMatch: false, targetPublic: true, candidateCount: 1 + (i % 2), isAmbiguous: false, isDynamicAccess: false, hasUnknownQualifier: true, isWriteOrCall: false, isReadOrCall: true, sameScope: i % 2 === 0, isLocalShadow: false, isNamespaceImport: false }), "c:judge:unknown"],
    ["ambiguous_multi_def", (i) => ({ exactNameMatch: true, sameFile: i % 3 === 0, importPathMatch: false, importAliasMatch: false, ownerTypeMatch: false, targetPublic: true, candidateCount: 2 + (i % 3), isAmbiguous: true, isDynamicAccess: false, hasUnknownQualifier: false, isWriteOrDecl: false, isReadOrCall: true, sameScope: false, isLocalShadow: false, isNamespaceImport: false }), "c:judge:unknown"],
  ];
  const encode = (groupRef, obs, expectedRef) => ({
    groupRef,
    candidates: EDGE_JUDGE_CANDIDATES.map((candidateRef) => ({
      candidateRef,
      input: encodeEdgeRelationVector(obs, candidateRef),
      optionSemantics: candidateRef,
      candidateKind: "action",
    })),
    allowedCandidateRefs: [expectedRef],
  });
  for (const [label, mkObs, expected] of specs) {
    for (let i = 0; i < 14; i += 1) train.push(encode(`edge-tr-${label}-${i}`, mkObs(i), expected));
    for (let i = 0; i < 3; i += 1) dev.push(encode(`edge-dv-${label}-${i}`, mkObs(i + 100), expected));
  }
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
  const calls = buildCallsCorpus();
  const vf = buildValueFlowCorpus();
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
