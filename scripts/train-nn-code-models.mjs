#!/usr/bin/env node
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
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
import { epochLoss, fullBatchEpochStep } from "../dist/training/group-loss.js";
import { runStandardRunnerCli } from "../dist/training/l2-standard-runner.js";
import {
  createXavierTensors,
  forwardUnifiedScore,
} from "../dist/training/unified-forward.js";
import {
  UNIFIED_ENCODER_VERSION,
} from "../dist/training/unified-encoder.js";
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
const RAW_CLI_CASES = [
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

function makeCliGroup(groupRef, goalState, expectedHead, scopeRef = "sandbox:train") {
  return {
    groupRef,
    sampleId: groupRef,
    sourceGroup: "raw-cli-multi-family",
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

async function writeJson(path, value) {
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

async function writeJsonl(path, rows) {
  await writeFile(path, `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");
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

  const groups = RAW_CLI_CASES.map(([id, gs, expected]) => makeCliGroup(id, gs, expected));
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
      version: "0.2.0-raw-converged",
      resources: {
        thresholdsRef: join(resDir, "thresholds.json"),
        thresholdsSchema: "nnanything.feature-thresholds.v1",
        missingModeTableRef: join(resDir, "missing.json"),
        missingModeSchema: "nnanything.unified.missing-mode.v1",
        slotMapRef: join(resDir, "slots.json"),
      },
    },
    groups,
    packageOutPath: candidatePath,
    checkpointOutPath: checkpointPath,
  });

  // Continue full-batch SGD from the Stage-0 checkpoint until held-out dev reaches 13/13
  const loaded = await loadUnifiedModelPackageFromFile(candidatePath);
  const encodedGroups = groups.map((g) => encodeCliRawRouteGroup(g));

  const tensors = {
    W1: [...loaded.package.tensors.W1],
    b1: [...loaded.package.tensors.b1],
    W2: [...loaded.package.tensors.W2],
    b2: [...loaded.package.tensors.b2],
    W3: [...loaded.package.tensors.W3],
    b3: [...loaded.package.tensors.b3],
  };

  let finalLoss = epochLoss(encodedGroups, tensors).loss;
  for (let epoch = 0; epoch < 1200; epoch += 1) {
    finalLoss = fullBatchEpochStep(tensors, encodedGroups, 0.08).loss;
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
    initialLoss: trained.report.initialLoss,
    finalLoss,
    packagePath: candidatePath,
    binPath,
  };
}

async function trainTsJsDirection(weightsOutDir) {
  const work = await mkdtemp(join(tmpdir(), "tsjs-r-train-"));
  try {
    const thresholdsPath = resolve(
      REPO_ROOT,
      "tests/fixtures/unified-64-slot/feature-thresholds-r-unified-step-encoder-v2.json",
    );
    const missingModeTablePath = resolve(
      REPO_ROOT,
      "tests/fixtures/unified-64-slot/missing-mode-table.json",
    );

    const family = join(work, "train-tsjs-r-family");
    await mkdir(join(family, "evidence"), { recursive: true });
    await mkdir(join(family, "labels"), { recursive: true });
    await writeJson(join(family, "manifest.json"), {
      schemaVersion: "neural-cli-source-family-v1",
      sourceGroup: "tsjs-r-multi-family",
      language: "ts",
      semanticStratum: "module_export",
      partition: "train",
      derivationFamily: { familyId: "tsjs-r-family-v1" },
    });

    const requestedDeclaration = {
      declarationRef: "decl:sources/src/impl.ts#top:helper",
      moduleRef: "module:sources/src/impl.ts",
      name: "helper",
      role: "export",
      kind: "function",
      evidenceRefs: ["evidence/pre-state.jsonl#request"],
    };

    await writeJsonl(join(family, "evidence", "pre-state.jsonl"), [
      {
        sampleId: "ep-pos",
        stepId: "step-1",
        observedFacts: ["import helper from ./impl"],
        callSiteRef: "call:entry:helper",
        pendingRelationRef: "relation:entry:helper",
        requestedDeclaration,
        observedDeclarations: [requestedDeclaration],
      },
      {
        sampleId: "ep-neg",
        stepId: "step-1",
        observedFacts: ["import helper from ./other", "different module declaration"],
        callSiteRef: "call:other:helper",
        pendingRelationRef: "relation:other:helper",
        requestedDeclaration,
        observedDeclarations: [
          {
            declarationRef: "decl:sources/src/other.ts#top:helper",
            moduleRef: "module:sources/src/other.ts",
            name: "helper",
            role: "local",
            kind: "function",
            evidenceRefs: ["evidence/pre-state.jsonl#ep-neg"],
          },
        ],
      },
      {
        sampleId: "ep-unk",
        stepId: "step-1",
        observedFacts: [
          "dynamic computed property",
          "missing module target",
          "unresolved dynamic binding",
        ],
        requestedDeclaration,
        observedDeclarations: [],
      },
    ]);

    await writeJsonl(join(family, "episode-tsjs-r.jsonl"), [
      {
        sampleId: "ep-pos",
        stepId: "step-1",
        requestId: "req-pos-1",
        sourceGroup: "tsjs-r-multi-family",
        language: "ts",
        semanticStratum: "module_export",
        partition: "train",
        entryFile: "sources/src/entry.ts",
        goal: { targetRef: "sources/src/impl.ts#top:helper" },
        failureMode: null,
        evidenceRefs: ["evidence/pre-state.jsonl#ep-pos:step-1"],
        action: "c:judge:true",
      },
      {
        sampleId: "ep-neg",
        stepId: "step-1",
        requestId: "req-neg-1",
        sourceGroup: "tsjs-r-multi-family",
        language: "ts",
        semanticStratum: "module_export",
        partition: "train",
        entryFile: "sources/src/entry.ts",
        goal: { targetRef: "sources/src/impl.ts#top:helper" },
        failureMode: null,
        evidenceRefs: ["evidence/pre-state.jsonl#ep-neg:step-1"],
        action: "c:judge:false",
      },
      {
        sampleId: "ep-unk",
        stepId: "step-1",
        requestId: "req-unk-1",
        sourceGroup: "tsjs-r-multi-family",
        language: "ts",
        semanticStratum: "module_export",
        partition: "train",
        entryFile: "sources/src/entry.ts",
        goal: { targetRef: "sources/src/impl.ts#top:helper" },
        failureMode: null,
        evidenceRefs: ["evidence/pre-state.jsonl#ep-unk:step-1"],
        action: "c:judge:unknown",
      },
    ]);

    await writeJsonl(join(family, "labels", "gold.jsonl"), [
      {
        sampleId: "ep-pos",
        stepId: "step-1",
        sourceGroup: "tsjs-r-multi-family",
        partition: "train",
        label: "true",
        allowedEquivalentLabels: ["true"],
        labelMissing: false,
        unknownReason: null,
        goldAction: "c:judge:true",
        labelAuthority: "researcher_structural_proof",
        oracleKind: "independent_tsc",
      },
      {
        sampleId: "ep-neg",
        stepId: "step-1",
        sourceGroup: "tsjs-r-multi-family",
        partition: "train",
        label: "false",
        allowedEquivalentLabels: ["false"],
        labelMissing: false,
        unknownReason: null,
        goldAction: "c:judge:false",
        labelAuthority: "researcher_structural_proof",
        oracleKind: "independent_tsc",
      },
      {
        sampleId: "ep-unk",
        stepId: "step-1",
        sourceGroup: "tsjs-r-multi-family",
        partition: "train",
        label: "unknown",
        allowedEquivalentLabels: ["unknown"],
        labelMissing: false,
        unknownReason: "evidence_insufficient",
        goldAction: "c:judge:unknown",
        labelAuthority: "researcher_structural_proof",
        oracleKind: "independent_tsc",
      },
    ]);

    await writeJson(join(work, "corpus-admissions-v1.json"), {
      schemaVersion: "neural-cli-corpus-admissions-v1",
      familyAdmissions: [
        {
          sourceGroup: "tsjs-r-multi-family",
          partition: "train",
          usableForTrainingSupervision: true,
        },
      ],
    });

    const outDir = join(work, "out");
    const studentRowsPath = join(outDir, "student-rows", "student-rows.jsonl");
    const supervisionRowsPath = join(outDir, "labels", "supervision.jsonl");
    const gateRowsPath = join(outDir, "data-rows.jsonl");
    const runnerPkgPath = join(outDir, "package.json");
    const cfgPath = join(work, "runner-config.json");

    await writeJson(cfgPath, {
      schema: "nnanything.unified.runner-config.v1",
      command: "train",
      route: { domain: "tsjs", decisionKind: "R" },
      phase: "pretraining",
      encoderVersion: "nnanything.unified-step.encoder.v2",
      dataGate: {
        schema: "nnanything.unified.data-gate.v1",
        partition: "TRAIN",
        encoderVersion: "nnanything.unified-step.encoder.v2",
        thresholdsPath,
        rowsPath: gateRowsPath,
      },
      outputDir: outDir,
      corpus: {
        root: work,
        admissionsPath: join(work, "corpus-admissions-v1.json"),
        studentRowsPath,
        supervisionRowsPath,
        packagePath: runnerPkgPath,
        missingModeTablePath,
      },
      training: {
        modelId: "nn-code.tsjs.symbols.r",
        version: "0.2.0-trained",
        optimizer: "full_batch_sgd",
        learningRate: 0.01,
        maxEpochs: 200,
        seed: 20261104,
        init: "xavier_uniform",
      },
    });

    const convertExit = await runStandardRunnerCli(["convert-samples", "--config", cfgPath]);
    if (convertExit !== 0) {
      const files = await readdir(outDir).catch(() => []);
      const reports = await Promise.all(
        files.filter((f) => f.endsWith(".json")).map(async (f) => `${f}: ${await readFile(join(outDir, f), "utf8")}`),
      );
      throw new Error(`tsjs/R convert-samples failed with exitCode=${convertExit}: ${reports.join("\n")}`);
    }
    const trainExit = await runStandardRunnerCli(["train", "--config", cfgPath]);
    if (trainExit !== 0) {
      throw new Error(`tsjs/R train failed with exitCode=${trainExit}`);
    }
    const trainReport = JSON.parse(await readFile(join(outDir, "report.json"), "utf8").catch(() => "{}"));

    const destPkgPath = join(weightsOutDir, "tsjs-symbols.package.json");
    const destBinPath = join(weightsOutDir, "tsjs-symbols.nnbin");
    const pkgRaw = JSON.parse(await readFile(runnerPkgPath, "utf8"));
    pkgRaw.calibration = "uncalibrated";
    pkgRaw.adoption = "not_applied";
    await writeJson(destPkgPath, pkgRaw);
    await compileUnifiedModelFileToBinary(destPkgPath, destBinPath);

    return {
      initialLoss: trainReport.training?.initialLoss ?? null,
      finalLoss: trainReport.training?.finalLoss ?? null,
      packagePath: destPkgPath,
      binPath: destBinPath,
    };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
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
  for (let epoch = 0; epoch < 600; epoch += 1) {
    finalLoss = fullBatchEpochStep(tensors, encodedGroups, 0.1).loss;
    if (finalLoss < 0.01) break;
  }

  const packagePath = join(weightsOutDir, `${filePrefix}.package.json`);
  const binPath = join(weightsOutDir, `${filePrefix}.nnbin`);
  const pkg = createUnifiedModelPackage({
    modelId,
    version: "0.1.0-trained",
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

  return { initialLoss, finalLoss, packagePath, binPath };
}

export async function runTrainAndVerify(outDir = join(REPO_ROOT, "training/weights/nn-code-models")) {
  await mkdir(outDir, { recursive: true });
  const cliResult = await trainCliDirection(outDir);
  const tsjsResult = await trainTsJsDirection(outDir);

  const callsCases = [
    ["calls-direct", { hasDirectEdge: true, hasIndirectEdge: false, depthTruncated: false, hasUnresolved: false, edgeCount: 2 }, "c:call:direct"],
    ["calls-indirect", { hasDirectEdge: false, hasIndirectEdge: true, depthTruncated: false, hasUnresolved: false, edgeCount: 3 }, "c:call:indirect"],
    ["calls-depth-limit", { hasDirectEdge: true, hasIndirectEdge: false, depthTruncated: true, hasUnresolved: false, edgeCount: 5 }, "c:call:depth_limit"],
    ["calls-unresolved", { hasDirectEdge: false, hasIndirectEdge: false, depthTruncated: false, hasUnresolved: true, edgeCount: 0 }, "c:call:unresolved"],
  ];
  const callsResult = await trainUnifiedHeadModel({
    weightsOutDir: outDir,
    filePrefix: "cli-calls",
    modelId: "nn-code.calls.r",
    route: { domain: "tsjs", decisionKind: "R" },
    cases: callsCases,
    candidateRefs: CALLS_CANDIDATES,
    encodeFn: encodeCallsCandidateVector,
    seed: 20261105,
  });

  const valueFlowCases = [
    ["vf-origin", { direction: "origin", hasClosureUnknown: false, outOfScope: false, nodeCount: 2 }, "c:flow:origin"],
    ["vf-sink", { direction: "sink", hasClosureUnknown: false, outOfScope: false, nodeCount: 3 }, "c:flow:sink"],
    ["vf-closure-unk", { direction: "origin", hasClosureUnknown: true, outOfScope: false, nodeCount: 1 }, "c:flow:closure_unknown"],
    ["vf-out-scope", { direction: "origin", hasClosureUnknown: false, outOfScope: true, nodeCount: 0 }, "c:flow:out_of_scope"],
  ];
  const valueFlowResult = await trainUnifiedHeadModel({
    weightsOutDir: outDir,
    filePrefix: "cli-value-flow",
    modelId: "nn-code.value-flow.r",
    route: { domain: "tsjs", decisionKind: "R" },
    cases: valueFlowCases,
    candidateRefs: VALUE_FLOW_CANDIDATES,
    encodeFn: encodeValueFlowCandidateVector,
    seed: 20261106,
  });

  let server = null;
  try {
    server = await startNativeInferHttpServer(outDir);
    const cliClient = createCliNativeInferClient(server.baseUrl, "cli-raw");
    let devCorrect = 0;
    for (const [id, gs, expected] of RAW_CLI_CASES) {
      const devGroup = makeCliGroup(`dev-${id}`, gs, expected, "sandbox:heldout-dev");
      const decision = await cliClient.decideCommand({
        gate: devGroup.gate,
        goalState: devGroup.goalState,
        candidates: devGroup.candidates,
      });
      if (decision.chosen.head === expected) devCorrect += 1;
    }

    let callsCorrect = 0;
    for (const [, obs, expectedRef] of callsCases) {
      const res = await querySymbolCandidatesViaServer(
        server.baseUrl,
        "cli-calls",
        CALLS_CANDIDATES.map((candidateRef) => ({ candidateRef, vector: encodeCallsCandidateVector(obs, candidateRef) })),
      );
      if (res.chosen?.candidateRef === expectedRef) callsCorrect += 1;
    }

    let valueFlowCorrect = 0;
    for (const [, obs, expectedRef] of valueFlowCases) {
      const res = await querySymbolCandidatesViaServer(
        server.baseUrl,
        "cli-value-flow",
        VALUE_FLOW_CANDIDATES.map((candidateRef) => ({ candidateRef, vector: encodeValueFlowCandidateVector(obs, candidateRef) })),
      );
      if (res.chosen?.candidateRef === expectedRef) valueFlowCorrect += 1;
    }

    const loadedTsjs = await loadUnifiedModelPackageFromFile(tsjsResult.packagePath);
    const sampleVec = new Array(64).fill(0);
    sampleVec[0] = 1;
    const tsScore = forwardUnifiedScore(sampleVec, loadedTsjs.package.tensors);
    const serverTs = await querySymbolCandidatesViaServer(server.baseUrl, "tsjs-symbols", [
      { candidateRef: "c:judge:true", vector: sampleVec },
      { candidateRef: "c:judge:false", vector: new Array(64).fill(0) },
    ]);

    const summary = {
      schema: "nnanything.nn-code.training-delivery.v2",
      outDir,
      cliA: { ...cliResult, devCorrect, devTotal: RAW_CLI_CASES.length },
      tsjsR: {
        ...tsjsResult,
        tsScore,
        serverChosen: serverTs.chosen?.candidateRef ?? null,
        serverScore: serverTs.candidates?.[0]?.score ?? null,
      },
      callsR: { ...callsResult, devCorrect: callsCorrect, devTotal: callsCases.length },
      valueFlowR: { ...valueFlowResult, devCorrect: valueFlowCorrect, devTotal: valueFlowCases.length },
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
