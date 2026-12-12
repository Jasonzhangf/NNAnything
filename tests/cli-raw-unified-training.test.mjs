import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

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
import { forwardUnifiedScore } from "../dist/training/unified-forward.js";
import { loadUnifiedModelPackageFromFile } from "../dist/training/unified-model-package.js";
import { createCliNativeInferClient, startNativeInferHttpServer } from "../application/cli-runner/client.mjs";

const ALL_HEADS = [...CLI_STAGE0_HEADS, "find", "rg", "grep"];

function makeGroup(groupRef, goalState, expectedHead, scopeRef = "sandbox:train") {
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
    candidates: ALL_HEADS.map((head) => ({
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

const RAW_CASES = [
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

test("raw file.property Goal/State 64-slot model trains without requestedHead hints and matches shared nn-infer server", async () => {
  const root = await mkdtemp(join(tmpdir(), "cli-raw-unified-"));
  let server = null;
  try {
    const resDir = join(root, "res");
    await mkdir(resDir, { recursive: true });
    await writeFile(join(resDir, "thresholds.json"), JSON.stringify({
      schema: "nnanything.feature-thresholds.v1",
      route: "cli/A",
      encoderVersion: CLI_RAW_ENCODER_VERSION,
    }));
    await writeFile(join(resDir, "missing.json"), JSON.stringify({
      schema: "nnanything.unified.missing-mode.v1",
      entries: [],
    }));
    await writeFile(join(resDir, "slots.json"), JSON.stringify({
      schema: CLI_SLOT_MAP_SCHEMA,
      route: "cli/A",
      encoderVersion: CLI_RAW_ENCODER_VERSION,
      slots: CLI_SLOT_CONTRACT,
    }));

    const groups = RAW_CASES.map(([id, gs, expected]) => makeGroup(id, gs, expected));
    const candidatePath = join(root, "cli-raw.package.json");
    const checkpointPath = join(root, "cli-raw.checkpoint.json");
    const binDir = join(root, "models");
    await mkdir(binDir, { recursive: true });
    const binPath = join(binDir, "cli-raw.nnbin");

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
        version: "0.1.0-raw-test",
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

    assert.ok(trained.report.finalLoss < trained.report.initialLoss);
    await compileUnifiedModelFileToBinary(candidatePath, binPath);
    const loaded = await loadUnifiedModelPackageFromFile(candidatePath);

    server = await startNativeInferHttpServer(binDir);
    const cli = createCliNativeInferClient(server.baseUrl, "cli-raw");

    let devCorrect = 0;
    for (const [id, gs, expected] of RAW_CASES) {
      const devGroup = makeGroup(`dev-${id}`, gs, expected, "sandbox:heldout-dev");
      const encoded = encodeCliRawRouteGroup(devGroup);
      const tsScores = encoded.candidates.map((c) => ({
        candidateRef: c.candidateRef,
        head: c.head,
        score: forwardUnifiedScore(c.input, loaded.package.tensors),
      }));
      const tsBest = tsScores.reduce((a, b) => (b.score > a.score ? b : a));
      const decision = await cli.decideCommand({
        gate: devGroup.gate,
        goalState: devGroup.goalState,
        candidates: devGroup.candidates,
      });
      assert.equal(decision.chosen.candidateRef, tsBest.candidateRef);
      for (let i = 0; i < tsScores.length; i += 1) {
        assert.ok(Math.abs(decision.candidates[i].score - tsScores[i].score) < 1e-12);
      }
      if (decision.chosen.head === expected) devCorrect += 1;
    }
    console.log(JSON.stringify({
      initialLoss: trained.report.initialLoss,
      finalLoss: trained.report.finalLoss,
      devCorrect,
      devTotal: RAW_CASES.length,
    }));
  } finally {
    if (server) server.close();
    await rm(root, { recursive: true, force: true });
  }
});
