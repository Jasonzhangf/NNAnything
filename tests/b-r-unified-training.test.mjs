import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BR_ENCODER_VERSION,
  BR_LABELS,
  buildBREncodedGroup,
  classifyBRUnified,
  encodeBRCandidateVector,
  trainBRUnifiedRetention,
} from "../dist/training.js";

test("encodeBRCandidateVector preserves explicitTabIndex slots 27..31 and missingness mask", () => {
  const withNegativeTabIndex = encodeBRCandidateVector(
    {
      tag: "div",
      role: null,
      explicitTabIndexKind: "negative",
      tabIndexFocus: true,
      activeElementFocus: false,
      childElementCount: 1,
    },
    "container",
  );
  assert.equal(withNegativeTabIndex.length, 64);
  assert.equal(withNegativeTabIndex[BR_LABELS.indexOf("container")], 1);
  assert.equal(withNegativeTabIndex[27], 1);
  assert.equal(withNegativeTabIndex[28], 0);
  assert.equal(withNegativeTabIndex[29], 0);
  assert.equal(withNegativeTabIndex[30], 0);
  assert.equal(withNegativeTabIndex[31], 1);
  assert.equal(withNegativeTabIndex[44], 0);

  const withMissingTabIndex = encodeBRCandidateVector(
    {
      tag: "div",
      role: null,
      explicitTabIndexKind: null,
      tabIndexFocus: null,
    },
    "ignore",
  );
  assert.equal(withMissingTabIndex[27], 0);
  assert.equal(withMissingTabIndex[29], 0);
  assert.equal(withMissingTabIndex[44], 1);
  assert.equal(withMissingTabIndex[45], 1);
});

test("trainBRUnifiedRetention fits, saves, reloads, and separates negative-tabindex container from ignore", async () => {
  const dir = await mkdtemp(join(tmpdir(), "br-unified-test-"));
  try {
    await writeFile(join(dir, "thresholds.json"), JSON.stringify({ minProb: 0.5, minMargin: 0.1 }));
    await writeFile(join(dir, "missing.json"), JSON.stringify({ schema: "nnanything.unified.missing-mode.v1" }));

    const focusContainerProps = {
      tag: "div",
      role: null,
      explicitTabIndexKind: "negative",
      tabIndexFocus: true,
      activeElementFocus: false,
      childElementCount: 1,
      singleChildSameRect: true,
    };
    const redundantIgnoreProps = {
      tag: "div",
      role: null,
      explicitTabIndexKind: "absent",
      tabIndexFocus: false,
      activeElementFocus: false,
      childElementCount: 1,
      singleChildSameRect: true,
    };

    const groups = [
      buildBREncodedGroup("focus-container", focusContainerProps, "container"),
      buildBREncodedGroup("redundant-ignore", redundantIgnoreProps, "ignore"),
    ];

    const result = await trainBRUnifiedRetention({
      trainGroups: groups,
      packageOutPath: join(dir, "br-candidate.package.json"),
      resources: {
        thresholdsRef: "thresholds.json",
        thresholdsSchema: "nnanything.feature-thresholds.v1",
        missingModeTableRef: "missing.json",
        missingModeSchema: "nnanything.unified.missing-mode.v1",
      },
      maxEpochs: 150,
      learningRate: 0.05,
    });

    assert.equal(result.reloadVerified, true);
    assert.equal(result.calibrated, false);
    assert.equal(result.candidateAdoption, "not_applied");
    assert.equal(result.package.encoderVersion, BR_ENCODER_VERSION);
    assert.ok(result.finalLoss < result.initialLoss);

    const focusPred = classifyBRUnified(focusContainerProps, result.package.tensors);
    const ignorePred = classifyBRUnified(redundantIgnoreProps, result.package.tensors);
    assert.equal(focusPred.status, "judged");
    assert.equal(focusPred.label, "container");
    assert.equal(ignorePred.status, "judged");
    assert.equal(ignorePred.label, "ignore");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
