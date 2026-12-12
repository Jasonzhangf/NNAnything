import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { runAutoRetrainPipeline } from "../scripts/auto-retrain-from-nn-node.mjs";
import { CORPUS_ROOT, STANDARD_TARGET_LOSS } from "../scripts/train-nn-code-models.mjs";

test("auto-retrain promotes non-regressing ~/.nn-node samples into corpus & model, and escalates on regression", async () => {
  const root = await mkdtemp(join(tmpdir(), "nn-code-auto-retrain-"));
  try {
    const fakeHome = join(root, "nn-node");
    const corpusDir = join(root, "corpus");
    const modelsDir = join(root, "models");
    const stagingDir = join(root, "staging");
    const reportPath = join(root, "report.json");

    await mkdir(join(fakeHome, "samples"), { recursive: true });
    await cp(CORPUS_ROOT, corpusDir, { recursive: true });
    await cp(join(process.cwd(), "training/weights/nn-code-models"), modelsDir, { recursive: true });

    const devLines = (await readFile(join(corpusDir, "tsjs-r-dev.jsonl"), "utf8")).trim().split("\n");
    const sampleGroup = JSON.parse(devLines[0]);
    const goldLabel = sampleGroup.allowedCandidateRefs[0];

    // Case 1: Consistent labeled failure/replay sample -> retrains, passes loss <= 0.005, 0 regression, promotes
    const candRows = sampleGroup.candidates.map((c) => ({
      schema: "nnanything.nn-code.replay-candidate.v1",
      runId: "run-promote-1",
      language: "typescript",
      candidateRef: c.candidateRef,
      x: c.input,
      trainingEligible: true,
      goldLabel,
    }));
    await writeFile(join(fakeHome, "samples/candidates.jsonl"), `${candRows.map((r) => JSON.stringify(r)).join("\n")}\n`);

    const promoteRes = await runAutoRetrainPipeline({
      nnNodeHome: fakeHome,
      corpusRoot: corpusDir,
      modelsDir,
      stagingDir,
      reportOutPath: reportPath,
      targetLoss: STANDARD_TARGET_LOSS,
    });
    assert.equal(promoteRes.status, "PROMOTED_NO_REGRESSION");
    assert.equal(promoteRes.promoted, true);
    assert.equal(promoteRes.newGroupCount, 1);
    assert.ok(promoteRes.finalLoss <= STANDARD_TARGET_LOSS);
    assert.equal(promoteRes.regressed.length, 0);

    // Case 2: Conflicting gold label on same input -> loss cannot converge <= 0.005 -> REGRESSION_ESCALATED, not promoted
    const conflictLabel = goldLabel === "c:judge:true" ? "c:judge:false" : "c:judge:true";
    const badRows = sampleGroup.candidates.map((c) => ({
      schema: "nnanything.nn-code.replay-candidate.v1",
      runId: "run-conflict-2",
      language: "typescript",
      candidateRef: c.candidateRef,
      x: c.input,
      trainingEligible: true,
      goldLabel: conflictLabel,
    }));
    await writeFile(join(fakeHome, "samples/candidates.jsonl"), `${badRows.map((r) => JSON.stringify(r)).join("\n")}\n`);

    const escalateRes = await runAutoRetrainPipeline({
      nnNodeHome: fakeHome,
      corpusRoot: corpusDir,
      modelsDir,
      stagingDir,
      reportOutPath: reportPath,
      targetLoss: STANDARD_TARGET_LOSS,
      notifyCollab: false,
    });
    assert.equal(escalateRes.status, "REGRESSION_ESCALATED");
    assert.equal(escalateRes.promoted, false);
    assert.ok(escalateRes.lossError !== null || escalateRes.regressed.length > 0 || escalateRes.newSampleFailures.length > 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
