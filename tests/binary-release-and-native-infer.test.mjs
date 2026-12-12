import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CLI_ENCODER_VERSION,
  compileUnifiedModelFileToBinary,
} from "nnanything/training";
import {
  createUnifiedModelPackage,
  saveUnifiedModelPackageAtomic,
} from "../dist/training/unified-model-package.js";
import { forwardUnified, zeroTensors } from "../dist/training/unified-forward.js";
import {
  inspectBinaryModel,
  startNativeInferHttpServer,
} from "../application/native-infer-client.mjs";

test("binary release model (.nnbin) + standalone native engine (nn-infer) match TS forwardUnified", async () => {
  const dir = await mkdtemp(join(tmpdir(), "nnbin-native-"));
  try {
    await writeFile(join(dir, "thresholds.json"), JSON.stringify({ minProb: 0.5 }));
    await writeFile(join(dir, "missing.json"), JSON.stringify({ schema: "nnanything.unified.missing-mode.v1" }));
    const pkgPath = join(dir, "cli-policy.package.json");
    const binPath = join(dir, "cli-policy.nnbin");

    const tensors = zeroTensors();
    tensors.W1[45] = 1.5; // slot 45 -> stage0 head "pwd" (index 3 -> 42+3=45)
    tensors.W1[47] = -0.8; // slot 47 -> stage0 head "ls" (index 5 -> 42+5=47)
    tensors.b1[0] = 0.25;
    tensors.W2[0] = 1.2;
    tensors.W3[0] = 2.0;
    tensors.b3[0] = -0.1;

    const pkg = createUnifiedModelPackage({
      modelId: "binary-parity-test",
      version: "1.0.0-parity",
      route: { domain: "cli", decisionKind: "A" },
      encoderVersion: CLI_ENCODER_VERSION,
      tensors,
      resources: {
        thresholdsRef: "thresholds.json",
        thresholdsSchema: "nnanything.feature-thresholds.v1",
        missingModeTableRef: "missing.json",
        missingModeSchema: "nnanything.unified.missing-mode.v1",
      },
      calibration: "uncalibrated",
      adoption: "not_applied",
    });
    await saveUnifiedModelPackageAtomic(pkgPath, pkg);

    const compiled = await compileUnifiedModelFileToBinary(pkgPath, binPath);
    assert.equal(compiled.metadata.modelId, "binary-parity-test");
    assert.equal(compiled.metadata.calibrated, false);
    assert.equal(compiled.metadata.candidateAdoption, "not_applied");

    const info = inspectBinaryModel(binPath);
    assert.equal(info.inputDim, 64);
    assert.equal(info.hiddenDim, 64);
    assert.equal(info.outputDim, 1);
    assert.equal(info.metadata.modelId, "binary-parity-test");

    const vec1 = new Array(64).fill(0);
    vec1[45] = 1;
    const vec2 = new Array(64).fill(0);
    vec2[47] = 1;

    const ts1 = forwardUnified(vec1, tensors).score;
    const ts2 = forwardUnified(vec2, tensors).score;

    const server = await startNativeInferHttpServer(dir);
    try {
      const health = await server.health();
      assert.equal(health.status, "ok");
      assert.ok(health.models.includes("cli-policy"));
      const modelsList = await server.listModels();
      assert.equal(modelsList.models[0].name, "cli-policy");

      const n1 = await server.scoreOne("cli-policy", vec1);
      const batch = await server.scoreBatch("cli-policy", [vec1, vec2]);
      assert.ok(Math.abs(n1 - ts1) < 1e-12, `native=${n1} vs ts=${ts1}`);
      assert.ok(Math.abs(batch[0] - ts1) < 1e-12);
      assert.ok(Math.abs(batch[1] - ts2) < 1e-12);

      const dec = await server.decide("cli-policy", {
        gate: {
          requestSchema: "nnanything.unified-step.v1",
          candidateGroupEnumerationComplete: true,
          unassessedScopeCount: 0,
          allowedSandboxScopeRef: "scope:repo",
        },
        goalState: {
          goalStateObservationComplete: true,
          requestedHead: "pwd",
          nativeSearchTool: "none",
          followUpRead: false,
        },
        candidates: [
          {
            candidateRef: "cand-pwd",
            candidateKind: "action",
            optionSemantics: "select",
            scopeRef: "scope:repo",
            head: "pwd",
            parameterSlotsComplete: true,
            priorAttempted: false,
            priorFailure: false,
          },
          {
            candidateRef: "cand-ls",
            candidateKind: "action",
            optionSemantics: "select",
            scopeRef: "scope:repo",
            head: "ls",
            parameterSlotsComplete: true,
            priorAttempted: false,
            priorFailure: false,
          },
        ],
      });
      assert.equal(dec.chosen.candidateRef, "cand-pwd");
      assert.equal(dec.chosen.head, "pwd");
    } finally {
      server.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
