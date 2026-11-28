import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  CLI_ARCHITECTURE,
  CLI_ENCODER_VERSION,
  CLI_INPUT_SCHEMA,
  CLI_SLOT_CONTRACT,
  CLI_SLOT_MAP_SCHEMA,
  CLI_TRAIN_CONFIG_SCHEMA,
  compileUnifiedModelFileToBinary,
  encodeCliRouteGroup,
  trainCliUnifiedCommandPolicy,
} from "../dist/training.js";
import { forwardUnifiedScore } from "../dist/training/unified-forward.js";
import { loadUnifiedModelPackageFromFile } from "../dist/training/unified-model-package.js";
import { createCliNativeInferClient, startNativeInferHttpServer } from "../application/cli-runner/client.mjs";

test("shared nn-infer HTTP server preprocesses and decides cli/A models identically to TS encoder", async () => {
  const root = await mkdtemp(join(tmpdir(), "cli-native-infer-"));
  let server = null;
  try {
    const resDir = join(root, "res");
    await mkdir(resDir, { recursive: true });
    await writeFile(join(resDir, "thresholds.json"), JSON.stringify({
      schema: "nnanything.feature-thresholds.v1",
      route: "cli/A",
      encoderVersion: CLI_ENCODER_VERSION,
    }));
    await writeFile(join(resDir, "missing.json"), JSON.stringify({
      schema: "nnanything.unified.missing-mode.v1",
      entries: [],
    }));
    await writeFile(join(resDir, "slots.json"), JSON.stringify({
      schema: CLI_SLOT_MAP_SCHEMA,
      route: "cli/A",
      encoderVersion: CLI_ENCODER_VERSION,
      slots: CLI_SLOT_CONTRACT,
    }));

    const candidatePath = join(root, "cli-command.package.json");
    const checkpointPath = join(root, "cli-command.checkpoint.json");
    const binDir = join(root, "models");
    await mkdir(binDir, { recursive: true });
    const binPath = join(binDir, "cli-command.nnbin");

    const groupInput = {
      groupRef: "cli-shared-server-test",
      sampleId: "cli-shared-server-test",
      sourceGroup: "engineering-sandbox",
      partition: "TRAIN",
      family: "model-semantic",
      gate: {
        requestSchema: CLI_INPUT_SCHEMA,
        allowedSandboxScopeRef: "sandbox:test",
        candidateGroupEnumerationComplete: true,
        unassessedScopeCount: 0,
      },
      goalState: {
        goalStateObservationComplete: true,
        requestedHead: "pwd",
        nativeSearchTool: "none",
        followUpRead: false,
      },
      candidates: [
        {
          candidateRef: "c:pwd",
          candidateKind: "action",
          optionSemantics: "select",
          head: "pwd",
          scopeRef: "sandbox:test",
          parameterSlotsComplete: true,
          priorAttempted: false,
          priorFailure: false,
        },
        {
          candidateRef: "c:ls",
          candidateKind: "action",
          optionSemantics: "select",
          head: "ls",
          scopeRef: "sandbox:test",
          parameterSlotsComplete: true,
          priorAttempted: false,
          priorFailure: false,
        },
        {
          candidateRef: "c:NOOP",
          candidateKind: "action",
          optionSemantics: "select",
          head: "NOOP",
          scopeRef: "sandbox:test",
          parameterSlotsComplete: true,
          priorAttempted: false,
          priorFailure: false,
        },
      ],
      allowedCandidateRefs: ["c:pwd"],
    };

    await trainCliUnifiedCommandPolicy({
      config: {
        schema: CLI_TRAIN_CONFIG_SCHEMA,
        route: { domain: "cli", decisionKind: "A" },
        inputSchema: CLI_INPUT_SCHEMA,
        encoderVersion: CLI_ENCODER_VERSION,
        architecture: CLI_ARCHITECTURE,
        optimizer: "full_batch_sgd",
        learningRate: 0.01,
        maxEpochs: 200,
        seed: 20261104,
        init: "xavier_uniform",
        modelId: "cli.command-policy.unified",
        version: "0.1.0-test",
        resources: {
          thresholdsRef: join(resDir, "thresholds.json"),
          thresholdsSchema: "nnanything.feature-thresholds.v1",
          missingModeTableRef: join(resDir, "missing.json"),
          missingModeSchema: "nnanything.unified.missing-mode.v1",
          slotMapRef: join(resDir, "slots.json"),
        },
      },
      groups: [groupInput],
      packageOutPath: candidatePath,
      checkpointOutPath: checkpointPath,
    });

    await compileUnifiedModelFileToBinary(candidatePath, binPath);
    const loaded = await loadUnifiedModelPackageFromFile(candidatePath);
    const encoded = encodeCliRouteGroup(groupInput);
    const tsScores = encoded.candidates.map((cand) => ({
      candidateRef: cand.candidateRef,
      head: cand.head,
      score: forwardUnifiedScore(cand.input, loaded.package.tensors),
    }));

    server = await startNativeInferHttpServer(binDir);
    const cli = createCliNativeInferClient(server.baseUrl, "cli-command");

    const health = await cli.health();
    assert.equal(health.status, "ok");
    const models = await cli.listModels();
    assert.equal(models.models[0].metadata.encoderVersion, CLI_ENCODER_VERSION);

    const decision = await cli.decideCommand({
      gate: groupInput.gate,
      goalState: groupInput.goalState,
      candidates: groupInput.candidates,
    });

    assert.equal(decision.candidates.length, tsScores.length);
    for (let i = 0; i < tsScores.length; i += 1) {
      assert.equal(decision.candidates[i].candidateRef, tsScores[i].candidateRef);
      assert.equal(decision.candidates[i].head, tsScores[i].head);
      assert.ok(Math.abs(decision.candidates[i].score - tsScores[i].score) < 1e-12);
    }
    const tsBest = tsScores.reduce((a, b) => (b.score > a.score ? b : a));
    assert.equal(decision.chosen.candidateRef, tsBest.candidateRef);

    // P1-3 acceptance: explicit null missing observations match TS encoder
    const missingGroup = {
      ...groupInput,
      goalState: {
        goalStateObservationComplete: false,
        requestedHead: null,
        nativeSearchTool: null,
        followUpRead: null,
      },
    };
    const tsMissing = encodeCliRouteGroup(missingGroup).candidates.map((cand) =>
      forwardUnifiedScore(cand.input, loaded.package.tensors),
    );
    const rustMissing = await cli.decideCommand({
      gate: missingGroup.gate,
      goalState: missingGroup.goalState,
      candidates: missingGroup.candidates,
    });
    for (let i = 0; i < tsMissing.length; i += 1) {
      assert.ok(Math.abs(rustMissing.candidates[i].score - tsMissing[i]) < 1e-12);
    }

    // P1-1/2/3 rejections: both TS and Rust reject fractional counts, bad candidate contract, and malformed types
    const invalidPayloads = [
      { ...groupInput, gate: { ...groupInput.gate, unassessedScopeCount: 0.5 } },
      { ...groupInput, gate: { ...groupInput.gate, unassessedScopeCount: -0.5 } },
      {
        ...groupInput,
        candidates: [
          { ...groupInput.candidates[0], candidateRef: "" },
          ...groupInput.candidates.slice(1),
        ],
      },
      {
        ...groupInput,
        candidates: [
          groupInput.candidates[0],
          { ...groupInput.candidates[1], candidateRef: groupInput.candidates[0].candidateRef },
        ],
      },
      {
        ...groupInput,
        candidates: [
          { ...groupInput.candidates[0], candidateKind: "judge" },
          ...groupInput.candidates.slice(1),
        ],
      },
      {
        ...groupInput,
        goalState: {
          goalStateObservationComplete: false,
          requestedHead: false,
          nativeSearchTool: null,
          followUpRead: null,
        },
      },
      {
        ...groupInput,
        goalState: {
          goalStateObservationComplete: false,
          requestedHead: null,
          nativeSearchTool: 0,
          followUpRead: null,
        },
      },
      {
        ...groupInput,
        goalState: {
          goalStateObservationComplete: false,
          requestedHead: null,
          nativeSearchTool: null,
          followUpRead: "false",
        },
      },
    ];
    for (const bad of invalidPayloads) {
      assert.throws(() => encodeCliRouteGroup(bad));
      await assert.rejects(
        cli.decideCommand({
          gate: bad.gate,
          goalState: bad.goalState,
          candidates: bad.candidates,
        }),
      );
    }
  } finally {
    if (server) server.close();
    await rm(root, { recursive: true, force: true });
  }
});
