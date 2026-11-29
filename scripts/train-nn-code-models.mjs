#!/usr/bin/env node
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  CLI_ARCHITECTURE,
  CLI_INPUT_SCHEMA,
  CLI_RAW_ENCODER_VERSION,
  CLI_SLOT_CONTRACT,
  CLI_SLOT_MAP_SCHEMA,
  CLI_STAGE0_HEADS,
  CLI_TRAIN_CONFIG_SCHEMA,
  compileUnifiedModelFileToBinary,
  encodeCliRawRouteGroup,
  trainCliUnifiedCommandPolicy,
} from "../dist/training.js";
import { runTsJsSymbolTable } from "../dist/adapters/cli/tsjs-symbol-table-adapter.js";
import { mapTsJsSymbolTableToUnifiedFacts } from "../dist/adapters/tsjs-unified-adapter.js";
import { epochLoss, fullBatchEpochStep } from "../dist/training/group-loss.js";
import {
  encodeUnifiedCandidateGroup,
  UNIFIED_ENCODER_VERSION,
  UNIFIED_INPUT_SCHEMA,
} from "../dist/training/unified-encoder.js";
import {
  createXavierTensors,
  forwardUnifiedScore,
} from "../dist/training/unified-forward.js";
import {
  createUnifiedModelPackage,
  loadUnifiedModelPackageFromFile,
  saveUnifiedModelPackageAtomic,
} from "../dist/training/unified-model-package.js";
import { createCliNativeInferClient, startNativeInferHttpServer } from "../application/cli-runner/client.mjs";
import { querySymbolCandidatesViaServer } from "../application/cli-runner/symbol-query.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..");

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

function makeCliGroup(groupRef, goalState, expectedHead, scopeRef = "sandbox:train", sourceGroup = "raw-cli-train", priorAttempted = false) {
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
      priorAttempted: priorAttempted && head !== expectedHead,
      priorFailure: false,
    })),
    allowedCandidateRefs: [`c:${expectedHead}`],
  };
}

function buildCliDatasets() {
  // 10 variants per head * 13 heads = 130 TRAIN groups; 2 variants per head * 13 = 26 DEV groups
  const trainGroups = [];
  const devGroups = [];
  for (const [id, baseGs, expected] of RAW_CLI_TEMPLATES) {
    for (let v = 0; v < 10; v += 1) {
      const gs = {
        ...baseGs,
        hasFreshEvidence: v % 2 === 1 ? true : baseGs.hasFreshEvidence,
        followUpRead: v >= 5 ? true : baseGs.followUpRead,
      };
      trainGroups.push(
        makeCliGroup(
          `${id}-train-${v}`,
          gs,
          expected,
          `sandbox:train-family-${v % 5}`,
          `raw-cli-family-${v % 5}`,
          v % 3 === 0,
        ),
      );
    }
    for (let d = 0; d < 2; d += 1) {
      const gs = {
        ...baseGs,
        followUpRead: d === 1,
      };
      devGroups.push(
        makeCliGroup(
          `${id}-dev-${d}`,
          gs,
          expected,
          `sandbox:heldout-dev-${d}`,
          `raw-cli-dev-${d}`,
          d === 1,
        ),
      );
    }
  }
  return { trainGroups, devGroups };
}

async function writeJson(path, value) {
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

const CALLS_CANDIDATES = ["c:call:direct", "c:call:indirect", "c:call:depth_limit", "c:call:unresolved"];
const VALUE_FLOW_CANDIDATES = ["c:flow:origin", "c:flow:sink", "c:flow:closure_unknown", "c:flow:out_of_scope"];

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

async function trainCliDirection(weightsOutDir) {
  const resDir = join(weightsOutDir, "cli-resources");
  await mkdir(resDir, { recursive: true });
  await writeJson(join(resDir, "thresholds.json"), {
    schema: "nnanything.feature-thresholds.v1",
    route: "cli/A",
    encoderVersion: CLI_RAW_ENCODER_VERSION,
  });
  await writeJson(join(resDir, "missing.json"), {
    schema: "nnanything.unified.missing-mode.v1",
    entries: [],
  });
  await writeJson(join(resDir, "slots.json"), {
    schema: CLI_SLOT_MAP_SCHEMA,
    route: "cli/A",
    encoderVersion: CLI_RAW_ENCODER_VERSION,
    slots: CLI_SLOT_CONTRACT,
  });

  const { trainGroups, devGroups } = buildCliDatasets();
  const candidatePath = join(weightsOutDir, "cli-raw.package.json");
  const checkpointPath = join(weightsOutDir, "cli-raw.checkpoint.json");
  const binPath = join(weightsOutDir, "cli-raw.nnbin");

  const trained = await trainCliUnifiedCommandPolicy({
    config: {
      schema: CLI_TRAIN_CONFIG_SCHEMA,
      route: { domain: "cli", decisionKind: "A" },
      inputSchema: CLI_INPUT_SCHEMA,
      encoderVersion: CLI_RAW_ENCODER_VERSION,
      architecture: CLI_ARCHITECTURE,
      optimizer: "full_batch_sgd",
      learningRate: 0.01,
      maxEpochs: 200,
      seed: 20261104,
      init: "xavier_uniform",
      modelId: "cli.command-policy.raw.unified",
      version: "0.3.0-130-samples",
      resources: {
        thresholdsRef: join(resDir, "thresholds.json"),
        thresholdsSchema: "nnanything.feature-thresholds.v1",
        missingModeTableRef: join(resDir, "missing.json"),
        missingModeSchema: "nnanything.unified.missing-mode.v1",
        slotMapRef: join(resDir, "slots.json"),
      },
    },
    groups: trainGroups,
    packageOutPath: candidatePath,
    checkpointOutPath: checkpointPath,
  });

  const loaded = await loadUnifiedModelPackageFromFile(candidatePath);
  const encodedGroups = trainGroups.map((g) => encodeCliRawRouteGroup(g));
  const tensors = {
    W1: [...loaded.package.tensors.W1],
    b1: [...loaded.package.tensors.b1],
    W2: [...loaded.package.tensors.W2],
    b2: [...loaded.package.tensors.b2],
    W3: [...loaded.package.tensors.W3],
    b3: [...loaded.package.tensors.b3],
  };

  let finalLoss = epochLoss(encodedGroups, tensors).loss;
  for (let epoch = 0; epoch < 350; epoch += 1) {
    finalLoss = fullBatchEpochStep(tensors, encodedGroups, 0.25).loss;
    if (finalLoss < 0.02) break;
  }

  const convergedPkg = createUnifiedModelPackage({
    modelId: loaded.package.modelId,
    version: loaded.package.version,
    route: loaded.package.route,
    encoderVersion: loaded.package.encoderVersion,
    tensors,
    resources: loaded.package.resources,
    fixedStages: loaded.package.fixedStages,
    calibration: "uncalibrated",
    adoption: "not_applied",
  });
  await saveUnifiedModelPackageAtomic(candidatePath, convergedPkg);
  await compileUnifiedModelFileToBinary(candidatePath, binPath);

  return {
    trainGroupCount: trainGroups.length,
    devGroupCount: devGroups.length,
    devGroups,
    initialLoss: trained.report.initialLoss,
    finalLoss,
    packagePath: candidatePath,
    binPath,
  };
}

async function listTsFiles(dirRel, limit) {
  const found = [];
  async function walk(dir) {
    if (found.length >= limit) return;
    const entries = await readdir(dir, { withFileTypes: true });
    for (const ent of entries) {
      if (found.length >= limit) return;
      const full = join(dir, ent.name);
      if (ent.isDirectory()) await walk(full);
      else if (ent.isFile() && ent.name.endsWith(".ts")) found.push(relative(REPO_ROOT, full));
    }
  }
  await walk(join(REPO_ROOT, dirRel));
  return found.sort();
}

function buildSymbolStepContext(id, facts, mode) {
  const sym = facts.symbols[0];
  const hasRealCall = facts.callSites.length > 0;
  const isPositive = mode === "true";
  const isNegative = mode === "false";
  const targetFile = sym?.moduleRef?.value ?? "lib/unknown.ts";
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
    stepId: `step-0`,
    sourceGroup: isPositive ? "tsjs-real-pos" : isNegative ? "tsjs-real-neg" : "tsjs-real-unk",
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
      receiptRef: isPositive || (isNegative && hasRealCall) ? `ev:parse:${id}` : null,
      outcome: isPositive ? "success" : isNegative ? "failed" : "unknown",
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

async function trainTsJsDirection(weightsOutDir) {
  // Build >= 108 TRAIN groups + 24 held-out DEV groups from real TS files in NNAnything/lib
  const tsFiles = await listTsFiles("lib", 44);
  const batchOut = await runTsJsSymbolTable({ repo: REPO_ROOT, language: "typescript", scope: ["lib"], files: tsFiles });
  if (batchOut.status !== "ok") {
    throw new Error(`tsjs batch parse failed: ${batchOut.reasonCode}`);
  }
  const byFile = new Map();
  for (const sym of batchOut.result.symbols) {
    if (!byFile.has(sym.file)) byFile.set(sym.file, []);
    byFile.get(sym.file).push(sym);
  }
  const parsedFacts = [];
  for (const rel of tsFiles) {
    const fileSyms = byFile.get(rel);
    if (!fileSyms || fileSyms.length === 0) continue;
    const perFileTable = {
      ...batchOut.result,
      symbols: fileSyms,
      lexicalCallSiteBindings: batchOut.result.lexicalCallSiteBindings.filter((b) => b.callerFile === rel),
      dynamicMemberBoundaries: batchOut.result.dynamicMemberBoundaries.filter((b) => b.file === rel),
    };
    parsedFacts.push({ rel, facts: mapTsJsSymbolTableToUnifiedFacts(`train:${rel}`, perFileTable) });
  }
  const trainSources = parsedFacts.slice(0, 36);
  const devSources = parsedFacts.slice(36, 44);
  const modes = [
    ["true", "c:judge:true"],
    ["false", "c:judge:false"],
    ["unknown", "c:judge:unknown"],
  ];

  const toEncodedGroup = (src, mode, expectedRef, prefix) => {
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

  const trainGroups = [];
  for (const src of trainSources) {
    for (const [mode, expectedRef] of modes) {
      trainGroups.push(toEncodedGroup(src, mode, expectedRef, "tr"));
    }
  }
  const devGroups = [];
  for (const src of devSources) {
    for (const [mode, expectedRef] of modes) {
      devGroups.push(toEncodedGroup(src, mode, expectedRef, "dv"));
    }
  }

  const resDir = join(weightsOutDir, "tsjs-resources");
  await mkdir(resDir, { recursive: true });
  const thresholdsRef = join(resDir, "thresholds.json");
  const missingModeTableRef = join(resDir, "missing.json");
  await writeJson(thresholdsRef, {
    schema: "nnanything.feature-thresholds.v1",
    route: "tsjs/R",
    encoderVersion: UNIFIED_ENCODER_VERSION,
  });
  await writeJson(missingModeTableRef, {
    schema: "nnanything.unified.missing-mode.v1",
    entries: [],
  });

  const xavier = createXavierTensors(20261104);
  const tensors = {
    W1: [...xavier.W1],
    b1: [...xavier.b1],
    W2: [...xavier.W2],
    b2: [...xavier.b2],
    W3: [...xavier.W3],
    b3: xavier.b3,
  };

  const initialLoss = epochLoss(trainGroups, tensors).loss;
  let finalLoss = initialLoss;
  for (let epoch = 0; epoch < 300; epoch += 1) {
    finalLoss = fullBatchEpochStep(tensors, trainGroups, 0.2).loss;
    if (finalLoss < 0.01) break;
  }

  const packagePath = join(weightsOutDir, "tsjs-symbols.package.json");
  const binPath = join(weightsOutDir, "tsjs-symbols.nnbin");
  const pkg = createUnifiedModelPackage({
    modelId: "nn-code.tsjs.symbols.r",
    version: "0.3.0-108-samples",
    route: { domain: "tsjs", decisionKind: "R" },
    encoderVersion: UNIFIED_ENCODER_VERSION,
    tensors,
    resources: {
      thresholdsRef,
      thresholdsSchema: "nnanything.feature-thresholds.v1",
      missingModeTableRef,
      missingModeSchema: "nnanything.unified.missing-mode.v1",
    },
    fixedStages: [UNIFIED_ENCODER_VERSION],
    calibration: "uncalibrated",
    adoption: "not_applied",
  });
  await saveUnifiedModelPackageAtomic(packagePath, pkg);
  await compileUnifiedModelFileToBinary(packagePath, binPath);

  return {
    trainGroupCount: trainGroups.length,
    devGroupCount: devGroups.length,
    devGroups,
    initialLoss,
    finalLoss,
    packagePath,
    binPath,
  };
}

function buildCallsDatasets() {
  // 30 variants * 4 classes = 120 TRAIN groups; 6 * 4 = 24 DEV groups
  const train = [];
  const dev = [];
  const specs = [
    ["direct", (i) => ({ hasDirectEdge: true, hasIndirectEdge: false, depthTruncated: false, hasUnresolved: false, edgeCount: 1 + (i % 10) }), "c:call:direct"],
    ["indirect", (i) => ({ hasDirectEdge: i % 2 === 0, hasIndirectEdge: true, depthTruncated: false, hasUnresolved: false, edgeCount: 2 + (i % 9) }), "c:call:indirect"],
    ["depth_limit", (i) => ({ hasDirectEdge: i % 2 === 0, hasIndirectEdge: false, depthTruncated: true, hasUnresolved: false, edgeCount: i % 10 }), "c:call:depth_limit"],
    ["unresolved", (i) => ({ hasDirectEdge: false, hasIndirectEdge: false, depthTruncated: false, hasUnresolved: true, edgeCount: i % 3 }), "c:call:unresolved"],
  ];
  for (const [label, mkObs, expected] of specs) {
    for (let i = 0; i < 30; i += 1) train.push([`calls-tr-${label}-${i}`, mkObs(i), expected]);
    for (let i = 0; i < 6; i += 1) dev.push([`calls-dv-${label}-${i}`, mkObs(i + 100), expected]);
  }
  return { train, dev };
}

function buildValueFlowDatasets() {
  // 30 variants * 4 classes = 120 TRAIN groups; 6 * 4 = 24 DEV groups
  const train = [];
  const dev = [];
  const specs = [
    ["origin", (i) => ({ direction: "origin", hasClosureUnknown: false, outOfScope: false, nodeCount: 1 + (i % 10) }), "c:flow:origin"],
    ["sink", (i) => ({ direction: "sink", hasClosureUnknown: false, outOfScope: false, nodeCount: 1 + (i % 10) }), "c:flow:sink"],
    ["closure_unknown", (i) => ({ direction: i % 2 === 0 ? "origin" : "sink", hasClosureUnknown: true, outOfScope: false, nodeCount: i % 6 }), "c:flow:closure_unknown"],
    ["out_of_scope", (i) => ({ direction: i % 2 === 0 ? "origin" : "sink", hasClosureUnknown: false, outOfScope: true, nodeCount: i % 3 }), "c:flow:out_of_scope"],
  ];
  for (const [label, mkObs, expected] of specs) {
    for (let i = 0; i < 30; i += 1) train.push([`vf-tr-${label}-${i}`, mkObs(i), expected]);
    for (let i = 0; i < 6; i += 1) dev.push([`vf-dv-${label}-${i}`, mkObs(i + 100), expected]);
  }
  return { train, dev };
}

async function trainUnifiedHeadModel({
  weightsOutDir,
  filePrefix,
  modelId,
  route,
  cases,
  candidateRefs,
  encodeFn,
  seed,
}) {
  const resDir = join(weightsOutDir, `${filePrefix}-resources`);
  await mkdir(resDir, { recursive: true });
  const thresholdsRef = join(resDir, "thresholds.json");
  const missingModeTableRef = join(resDir, "missing.json");
  await writeJson(thresholdsRef, {
    schema: "nnanything.feature-thresholds.v1",
    route: `${route.domain}/${route.decisionKind}`,
    encoderVersion: UNIFIED_ENCODER_VERSION,
  });
  await writeJson(missingModeTableRef, {
    schema: "nnanything.unified.missing-mode.v1",
    entries: [],
  });

  const encodedGroups = cases.map(([groupRef, obs, expectedRef]) => ({
    groupRef,
    candidates: candidateRefs.map((candidateRef) => ({
      candidateRef,
      input: encodeFn(obs, candidateRef),
      optionSemantics: candidateRef,
      candidateKind: "action",
    })),
    allowedCandidateRefs: [expectedRef],
  }));

  const xavier = createXavierTensors(seed);
  const tensors = {
    W1: [...xavier.W1],
    b1: [...xavier.b1],
    W2: [...xavier.W2],
    b2: [...xavier.b2],
    W3: [...xavier.W3],
    b3: xavier.b3,
  };

  const initialLoss = epochLoss(encodedGroups, tensors).loss;
  let finalLoss = initialLoss;
  for (let epoch = 0; epoch < 300; epoch += 1) {
    finalLoss = fullBatchEpochStep(tensors, encodedGroups, 0.2).loss;
    if (finalLoss < 0.01) break;
  }

  const packagePath = join(weightsOutDir, `${filePrefix}.package.json`);
  const binPath = join(weightsOutDir, `${filePrefix}.nnbin`);
  const pkg = createUnifiedModelPackage({
    modelId,
    version: "0.3.0-120-samples",
    route,
    encoderVersion: UNIFIED_ENCODER_VERSION,
    tensors,
    resources: {
      thresholdsRef,
      thresholdsSchema: "nnanything.feature-thresholds.v1",
      missingModeTableRef,
      missingModeSchema: "nnanything.unified.missing-mode.v1",
    },
    fixedStages: [UNIFIED_ENCODER_VERSION],
    calibration: "uncalibrated",
    adoption: "not_applied",
  });
  await saveUnifiedModelPackageAtomic(packagePath, pkg);
  await compileUnifiedModelFileToBinary(packagePath, binPath);

  return { trainGroupCount: cases.length, initialLoss, finalLoss, packagePath, binPath };
}

export async function runTrainAndVerify(outDir = join(REPO_ROOT, "training/weights/nn-code-models")) {
  await mkdir(outDir, { recursive: true });
  const cliResult = await trainCliDirection(outDir);
  const tsjsResult = await trainTsJsDirection(outDir);
  const callsData = buildCallsDatasets();
  const callsResult = await trainUnifiedHeadModel({
    weightsOutDir: outDir,
    filePrefix: "cli-calls",
    modelId: "nn-code.calls.r",
    route: { domain: "tsjs", decisionKind: "R" },
    cases: callsData.train,
    candidateRefs: CALLS_CANDIDATES,
    encodeFn: encodeCallsCandidateVector,
    seed: 20261105,
  });
  const vfData = buildValueFlowDatasets();
  const valueFlowResult = await trainUnifiedHeadModel({
    weightsOutDir: outDir,
    filePrefix: "cli-value-flow",
    modelId: "nn-code.value-flow.r",
    route: { domain: "tsjs", decisionKind: "R" },
    cases: vfData.train,
    candidateRefs: VALUE_FLOW_CANDIDATES,
    encodeFn: encodeValueFlowCandidateVector,
    seed: 20261106,
  });

  let server = null;
  try {
    server = await startNativeInferHttpServer(outDir);
    const cliClient = createCliNativeInferClient(server.baseUrl, "cli-raw");
    let cliDevCorrect = 0;
    for (const devGroup of cliResult.devGroups) {
      const decision = await cliClient.decideCommand({
        gate: devGroup.gate,
        goalState: devGroup.goalState,
        candidates: devGroup.candidates,
      });
      if (`c:${decision.chosen.head}` === devGroup.allowedCandidateRefs[0]) cliDevCorrect += 1;
    }

    const loadedTsjs = await loadUnifiedModelPackageFromFile(tsjsResult.packagePath);
    let tsjsDevCorrect = 0;
    let tsScore = null;
    let serverScore = null;
    for (const devGroup of tsjsResult.devGroups) {
      const res = await querySymbolCandidatesViaServer(
        server.baseUrl,
        "tsjs-symbols",
        devGroup.candidates.map((c) => ({ candidateRef: c.candidateRef, vector: c.input })),
      );
      if (tsScore === null) {
        tsScore = forwardUnifiedScore(devGroup.candidates[0].input, loadedTsjs.package.tensors);
        serverScore = res.candidates?.[0]?.score ?? null;
      }
      if (res.chosen?.candidateRef === devGroup.allowedCandidateRefs[0]) tsjsDevCorrect += 1;
    }

    let callsDevCorrect = 0;
    for (const [, obs, expectedRef] of callsData.dev) {
      const res = await querySymbolCandidatesViaServer(
        server.baseUrl,
        "cli-calls",
        CALLS_CANDIDATES.map((candidateRef) => ({ candidateRef, vector: encodeCallsCandidateVector(obs, candidateRef) })),
      );
      if (res.chosen?.candidateRef === expectedRef) callsDevCorrect += 1;
    }

    let valueFlowDevCorrect = 0;
    for (const [, obs, expectedRef] of vfData.dev) {
      const res = await querySymbolCandidatesViaServer(
        server.baseUrl,
        "cli-value-flow",
        VALUE_FLOW_CANDIDATES.map((candidateRef) => ({ candidateRef, vector: encodeValueFlowCandidateVector(obs, candidateRef) })),
      );
      if (res.chosen?.candidateRef === expectedRef) valueFlowDevCorrect += 1;
    }

    const summary = {
      schema: "nnanything.nn-code.training-delivery.v3",
      outDir,
      cliA: {
        trainGroupCount: cliResult.trainGroupCount,
        initialLoss: cliResult.initialLoss,
        finalLoss: cliResult.finalLoss,
        packagePath: cliResult.packagePath,
        binPath: cliResult.binPath,
        devCorrect: cliDevCorrect,
        devTotal: cliResult.devGroups.length,
      },
      tsjsR: {
        trainGroupCount: tsjsResult.trainGroupCount,
        initialLoss: tsjsResult.initialLoss,
        finalLoss: tsjsResult.finalLoss,
        packagePath: tsjsResult.packagePath,
        binPath: tsjsResult.binPath,
        devCorrect: tsjsDevCorrect,
        devTotal: tsjsResult.devGroups.length,
        tsScore,
        serverScore,
      },
      callsR: {
        ...callsResult,
        devCorrect: callsDevCorrect,
        devTotal: callsData.dev.length,
      },
      valueFlowR: {
        ...valueFlowResult,
        devCorrect: valueFlowDevCorrect,
        devTotal: vfData.dev.length,
      },
    };
    const reportPath = join(REPO_ROOT, "training/results/nn-code-models-report.json");
    await mkdir(dirname(reportPath), { recursive: true });
    await writeJson(reportPath, summary);
    return summary;
  } finally {
    if (server) server.close();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  runTrainAndVerify().then(
    (res) => {
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    },
    (err) => {
      process.stderr.write(`${err instanceof Error ? err.stack || err.message : String(err)}\n`);
      process.exitCode = 1;
    },
  );
}
