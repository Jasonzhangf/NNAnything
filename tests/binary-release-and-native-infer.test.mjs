import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildL2CountSatisfactionGroup,
  compileUnifiedModelFileToBinary,
  encodeL2CountSatisfactionVector,
  L2_COUNT_SATISFACTION_ENCODER_VERSION,
  trainL2SemanticGroupUnit,
} from "nnanything/training";
import { forwardUnified } from "../dist/training/unified-forward.js";
import {
  inspectBinaryModel,
  startNativeInferHttpServer,
} from "../application/native-infer-client.mjs";

test("binary release model (.nnbin) + standalone native engine (nn-infer) match TS forwardUnified", async () => {
  const dir = await mkdtemp(join(tmpdir(), "nnbin-native-"));
  try {
    await writeFile(join(dir, "thresholds.json"), JSON.stringify({ minProb: 0.5 }));
    await writeFile(join(dir, "missing.json"), JSON.stringify({ schema: "nnanything.unified.missing-mode.v1" }));
    const pkgPath = join(dir, "count-sat.package.json");
    const binPath = join(dir, "count-sat.nnbin");

    const trained = await trainL2SemanticGroupUnit({
      trainGroups: [
        buildL2CountSatisfactionGroup("e-sat", { collectedRatio: 1, countMeetsOrExceedsTarget: true, validResultScoreMean: 0.9, bottomSemanticSignal: 0.8, nextControlSignal: 0.9, noNewUniqueItems: false, obstacleDetected: false }, "satisfied"),
        buildL2CountSatisfactionGroup("e-cont", { collectedRatio: 0.4, countMeetsOrExceedsTarget: false, validResultScoreMean: 0.85, bottomSemanticSignal: 0.5, nextControlSignal: 0.9, noNewUniqueItems: false, obstacleDetected: false }, "continue_collecting"),
      ],
      packageOutPath: pkgPath,
      resources: {
        thresholdsRef: "thresholds.json",
        thresholdsSchema: "nnanything.feature-thresholds.v1",
        missingModeTableRef: "missing.json",
        missingModeSchema: "nnanything.unified.missing-mode.v1",
      },
      route: { domain: "browser", decisionKind: "E" },
      encoderVersion: L2_COUNT_SATISFACTION_ENCODER_VERSION,
      modelId: "binary-parity-test",
      maxEpochs: 80,
    });

    const compiled = await compileUnifiedModelFileToBinary(pkgPath, binPath);
    assert.equal(compiled.metadata.modelId, "binary-parity-test");
    assert.equal(compiled.metadata.calibrated, false);
    assert.equal(compiled.metadata.candidateAdoption, "not_applied");

    const info = inspectBinaryModel(binPath);
    assert.equal(info.inputDim, 64);
    assert.equal(info.hiddenDim, 64);
    assert.equal(info.outputDim, 1);
    assert.equal(info.metadata.modelId, "binary-parity-test");

    const vec1 = encodeL2CountSatisfactionVector(
      { collectedRatio: 1, countMeetsOrExceedsTarget: true, validResultScoreMean: 0.9, bottomSemanticSignal: 0.8, nextControlSignal: 0.9, noNewUniqueItems: false, obstacleDetected: false },
      "satisfied",
    );
    const vec2 = encodeL2CountSatisfactionVector(
      { collectedRatio: 0.4, countMeetsOrExceedsTarget: false, validResultScoreMean: 0.85, bottomSemanticSignal: 0.5, nextControlSignal: 0.9, noNewUniqueItems: false, obstacleDetected: false },
      "continue_collecting",
    );

    const ts1 = forwardUnified(vec1, trained.package.tensors).score;
    const ts2 = forwardUnified(vec2, trained.package.tensors).score;

    const server = await startNativeInferHttpServer(dir);
    try {
      const health = await server.health();
      assert.equal(health.status, "ok");
      assert.ok(health.models.includes("count-sat"));
      const modelsList = await server.listModels();
      assert.equal(modelsList.models[0].name, "count-sat");

      const n1 = await server.scoreOne("count-sat", vec1);
      const batch = await server.scoreBatch("count-sat", [vec1, vec2]);
      assert.ok(Math.abs(n1 - ts1) < 1e-12, `native=${n1} vs ts=${ts1}`);
      assert.ok(Math.abs(batch[0] - ts1) < 1e-12);
      assert.ok(Math.abs(batch[1] - ts2) < 1e-12);

      // Adaptive Rust preprocessing (/decide) directly from raw structured state
      const dec1 = await server.decide("count-sat", {
        state: { collectedRatio: 1, countMeetsOrExceedsTarget: true, validResultScoreMean: 0.9, bottomSemanticSignal: 0.8, nextControlSignal: 0.9, noNewUniqueItems: false, obstacleDetected: false },
      });
      assert.equal(dec1.state, "satisfied");
      const dec2 = await server.decide("count-sat", {
        state: { collectedRatio: 0.4, countMeetsOrExceedsTarget: false, validResultScoreMean: 0.85, bottomSemanticSignal: 0.5, nextControlSignal: 0.9, noNewUniqueItems: false, obstacleDetected: false },
      });
      assert.equal(dec2.state, "continue_collecting");
    } finally {
      server.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
