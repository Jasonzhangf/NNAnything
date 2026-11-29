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

async function extractTsFamilyOracleGroups(familyId, dirPath, symBase, altBase, classBase) {
  await mkdir(dirPath, { recursive: true });
  const leafPath = join(dirPath, `${familyId}_core.ts`);
  const dupPath = join(dirPath, `${familyId}_alt.ts`);
  const barrelPath = join(dirPath, `${familyId}_hub.ts`);
  const callerPath = join(dirPath, `${familyId}_client.ts`);
  const shadowPath = join(dirPath, `${familyId}_shadow.ts`);
  const sameFilePath = join(dirPath, `${familyId}_local.ts`);

  const fnName = `${symBase}Exec`;
  const privName = `${symBase}Priv`;
  const aliasName = `${altBase}Alias`;
  const ambigName = `${symBase}Shared`;

  await writeFile(leafPath, [
    `export function ${fnName}(v: number): number { return v + 1; }`,
    `export function ${ambigName}(v: number): number { return v * 2; }`,
    `function ${privName}(v: number): number { return v - 1; }`,
    "",
  ].join("\n"), "utf8");

  await writeFile(dupPath, [
    `export function ${ambigName}(v: number): number { return v + 10; }`,
    "",
  ].join("\n"), "utf8");

  await writeFile(barrelPath, [
    `export { ${fnName}, ${fnName} as ${aliasName} } from "./${familyId}_core.js";`,
    "",
  ].join("\n"), "utf8");

  await writeFile(callerPath, [
    `import { ${fnName}, ${aliasName} } from "./${familyId}_hub.js";`,
    `import * as ${familyId}Ns from "./${familyId}_core.js";`,
    `export function callHub_${familyId}(n: number): number { return ${fnName}(n); }`,
    `export function callAlias_${familyId}(n: number): number { return ${aliasName}(n); }`,
    `export function callNs_${familyId}(n: number): number { return ${familyId}Ns.${fnName}(n); }`,
    `export function callDyn_${familyId}(tbl: Record<string, (x: number) => number>, k: string): number { return tbl["${fnName}"](1) + tbl[k](2); }`,
    `export function callAny_${familyId}(unk: any): number { return unk.${fnName}(3); }`,
    `export function callAmbig_${familyId}(): number { return (globalThis as any).${ambigName}(4); }`,
    "",
  ].join("\n"), "utf8");

  await writeFile(shadowPath, [
    `export function shadConst_${familyId}(): number { const ${fnName} = 10; return ${fnName} + 1; }`,
    `export function shadParam_${familyId}(${fnName}: number): number { return ${fnName} * 2; }`,
    `export function shadCb_${familyId}(items: Array<{ id: number }>): number[] { return items.map((${fnName}) => ${fnName}.id + 1); }`,
    `export function callPriv_${familyId}(): number { return (globalThis as any).${privName}(1); }`,
    "",
  ].join("\n"), "utf8");

  await writeFile(sameFilePath, [
    `export function ${fnName}Local(x: number): number { return x + 5; }`,
    `export class ${classBase}Svc {`,
    `  run(v: number): number { return this.step(v) + ${fnName}Local(v); }`,
    `  private step(z: number): number { return z + 1; }`,
    `}`,
    "",
  ].join("\n"), "utf8");

  const files = [leafPath, dupPath, barrelPath, callerPath, shadowPath, sameFilePath];
  const program = ts.createProgram(files, {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    strict: false,
    noEmit: true,
  });
  const checker = program.getTypeChecker();

  const declSymbols = new Map();
  for (const sf of [leafPath, sameFilePath].map((p) => program.getSourceFile(p))) {
    const walkDecl = (node) => {
      if ((ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) && node.name && ts.isIdentifier(node.name)) {
        const s = checker.getSymbolAtLocation(node.name);
        if (s) declSymbols.set(node.name.text, { sym: s, file: sf.fileName });
      }
      ts.forEachChild(node, walkDecl);
    };
    walkDecl(sf);
  }

  const groups = [];
  let idx = 0;
  for (const sf of [callerPath, shadowPath, sameFilePath].map((p) => program.getSourceFile(p))) {
    const fileImports = [];
    ts.forEachChild(sf, (n) => {
      if (ts.isImportDeclaration(n) && ts.isStringLiteral(n.moduleSpecifier)) {
        fileImports.push(n.moduleSpecifier.text);
      }
    });
    const visit = (node) => {
      if (ts.isIdentifier(node) && [fnName, aliasName, privName, ambigName, `${fnName}Local`, "step"].includes(node.text)) {
        const p = node.parent;
        if (!ts.isImportSpecifier(p) && !ts.isExportSpecifier(p) && !ts.isVariableDeclaration(p) && !ts.isParameter(p) && !ts.isFunctionDeclaration(p) && !ts.isMethodDeclaration(p)) {
          let sym = checker.getSymbolAtLocation(node);
          if (sym && (sym.flags & ts.SymbolFlags.Alias)) {
            sym = checker.getAliasedSymbol(sym);
          }
          const isDyn = ts.isElementAccessExpression(p);
          const isAnyQual = ts.isPropertyAccessExpression(p) && (p.expression.getText(sf).includes("unk") || p.expression.getText(sf).includes("as any"));
          const isNs = ts.isPropertyAccessExpression(p) && p.expression.getText(sf) === `${familyId}Ns`;
          const isThisOwner = ts.isPropertyAccessExpression(p) && p.expression.kind === ts.SyntaxKind.ThisKeyword;
          const isShadow = sf.fileName === shadowPath && node.text === fnName;
          const isAmbig = node.text === ambigName;
          const isSameFile = sf.fileName === sameFilePath && (node.text === `${fnName}Local` || node.text === "step");
          const hasImp = sf.fileName === callerPath && fileImports.length > 0 && !isDyn && !isAnyQual && !isAmbig;

          const targetEntry = declSymbols.get(node.text === aliasName ? fnName : node.text);
          const expectedRef = (isDyn || isAnyQual || isAmbig)
            ? "c:judge:unknown"
            : (targetEntry && sym === targetEntry.sym)
              ? "c:judge:true"
              : "c:judge:false";

          const obs = {
            exactNameMatch: true,
            sameFile: isSameFile,
            importPathMatch: hasImp && !isShadow,
            importAliasMatch: node.text === aliasName,
            ownerTypeMatch: isThisOwner,
            targetPublic: node.text !== privName,
            candidateCount: isAmbig ? 2 : 1,
            isAmbiguous: isAmbig,
            isDynamicAccess: isDyn,
            hasUnknownQualifier: isAnyQual,
            isWriteOrDecl: false,
            isReadOrCall: true,
            sameScope: isSameFile,
            isLocalShadow: isShadow,
            isNamespaceImport: isNs,
          };
          groups.push({
            groupRef: `ts-oracle-${familyId}-${idx++}`,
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
  const verification = [];

  for (let i = 0; i < 12; i += 1) {
    const fam = `tr_fam_${i}`;
    train.push(...await extractTsFamilyOracleGroups(fam, join(SANDBOX_ROOT, "src/oracle-edge/train", fam), `trSym${i}`, `trAlt${i}`, `TrCls${i}`));
  }
  for (let i = 0; i < 4; i += 1) {
    const fam = `dv_fam_${i}`;
    dev.push(...await extractTsFamilyOracleGroups(fam, join(SANDBOX_ROOT, "src/oracle-edge/dev", fam), `dvSym${i}`, `dvAlt${i}`, `DvCls${i}`));
  }
  for (let i = 0; i < 4; i += 1) {
    const fam = `ver_fam_${i}`;
    verification.push(...await extractTsFamilyOracleGroups(fam, join(SANDBOX_ROOT, "src/oracle-edge/verification", fam), `verSym${i}`, `verAlt${i}`, `VerCls${i}`));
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
