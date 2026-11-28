import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFile, mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { zeroTensors } from "../dist/training/unified-forward.js";
import {
  createUnifiedModelPackage,
  saveUnifiedModelPackageAtomic,
} from "../dist/training/unified-model-package.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const HARNESS_PATH = join(HERE, "../scripts/accept-tsjs-computed-a1-observe.mjs");
const HARNESS_ENTRY = HARNESS_PATH;
const CANDIDATE_PACKAGE =
  "/Volumes/Intel/playground/nnanything-runs/nncode-training-full-audit-20261109/training-delivery-20261113/tsjs-post-projection-training-r1-20261113/candidate-package.json";
const A1_CANDIDATE_PACKAGE =
  process.env.NN_TSJS_A1_CANDIDATE_PACKAGE
  ?? "/Volumes/Intel/playground/nnanything-runs/tsjs-computed-a1-training-preparation-20261115/fit/candidate/tsjs-computed-a1-observe-r1/candidate-package.json";

async function writeCase(root, value) {
  const casePath = join(root, "case.json");
  await writeFile(casePath, JSON.stringify(value), "utf8");
  return casePath;
}

function known01CaseFixture(repoRoot, partition = "DEV") {
  const callerSource = [
    'import { createStepper } from "./factory";',
    "",
    'const table: Record<string, typeof createStepper> = { createStepper };',
    'const computedName = "create" + "Stepper";',
    "",
    "export const result = table[computedName](1)(2);",
    "",
  ].join("\n");
  const factorySource = [
    "export function createStepper(delta: number) {",
    "  return (value: number) => value + delta;",
    "}",
    "",
    "export function createShadowedStepper(delta: number) {",
    "  return (value: number) => value - delta;",
    "}",
    "",
  ].join("\n");
  return {
    schema: "nnanything.tsjs.computed-a1-acceptance-case.v1",
    caseId: "tsjs-computed-a1-known-01",
    expectation: "positive_observe",
    requestId: "request:tsjs-computed-a1-known-01",
    sourceRoot: repoRoot,
    packagePath: CANDIDATE_PACKAGE,
    observe: {
      kind: "constant_computed_property_v1",
      readSet: {
        repoRoot,
        callerFile: "entry.ts",
        language: "typescript",
        files: ["entry.ts", "factory.ts"],
        grantedEffects: ["read_only"],
      },
    },
    episodes: [
      {
        schema: "nnanything.tsjs.stepwise-episode.v1",
        sampleId: "tsjs-computed-a1-known-01",
        stepId: "step-observe",
        requestId: "request:tsjs-computed-a1-known-01",
        sourceGroup: "tsjs-computed-a1-known-01",
        language: "typescript",
        semanticStratum: "module_export",
        partition,
        entryFile: "entry.ts",
        targetRef: "pending:computed-observe-a1",
        observedFacts: [],
        pendingRelationRef: "pending:computed-observe-a1",
        callSiteRef: "call:entry.ts@6:23-6:48",
        calleeName: "createStepper",
        requestedDeclaration: {
          declarationRef: "decl:factory.ts#top:createStepper",
          moduleRef: "module:factory.ts",
          name: "createStepper",
          role: "export",
          kind: "function",
          evidenceRefs: [],
        },
        observedBindings: [],
        observedDeclarations: [],
        evidenceRefs: [],
        failureMode: null,
        derivationFamily: "tsjs-computed-a1-known-01",
        adapterRef: "adapter:tsjs",
        remainingObligations: [{
          kind: "observe",
          ref: "obligation:observe:computed",
          pendingRelationRef: "pending:computed-observe-a1",
          arguments: [{
            name: "target",
            type: "call_site",
            valueRef: "call:entry.ts@6:23-6:48",
          }],
          informationGain: 1,
        }],
        localCandidateCursor: {
          pendingRelationRef: "pending:computed-observe-a1",
          state: "closed",
          evidenceRefs: [],
        },
      },
      {
        schema: "nnanything.tsjs.stepwise-episode.v1",
        sampleId: "tsjs-computed-a1-known-01",
        stepId: "step-judge",
        requestId: "request:tsjs-computed-a1-known-01",
        sourceGroup: "tsjs-computed-a1-known-01",
        language: "typescript",
        semanticStratum: "module_export",
        partition,
        entryFile: "entry.ts",
        targetRef: "decl:factory.ts#top:createStepper",
        observedFacts: [],
        pendingRelationRef: "pending:computed-observe-a1",
        callSiteRef: "call:entry.ts@6:23-6:48",
        calleeName: "createStepper",
        requestedDeclaration: {
          declarationRef: "decl:factory.ts#top:createStepper",
          moduleRef: "module:factory.ts",
          name: "createStepper",
          role: "export",
          kind: "function",
          evidenceRefs: [],
        },
        observedBindings: [{
          edgeRef: "edge:tsjs-computed-a1-known-01:next",
          callSiteRef: "call:entry.ts@6:23-6:48",
          fromNodeRef: "module:entry.ts",
          edgeKind: "import",
          sourceName: "createStepper",
          sourceModule: {
            state: "known",
            value: "module:factory.ts",
            reason: null,
            evidenceRefs: [],
          },
          targetName: "createStepper",
          targetModule: {
            state: "known",
            value: "module:entry.ts",
            reason: null,
            evidenceRefs: [],
          },
          moduleSpecifierRaw: "./factory",
          sourceContent: {
            state: "not_requested",
            resultRefs: [],
            reason: null,
            evidenceRefs: [],
          },
          visibility: {
            state: "known",
            value: "reachable",
            reason: null,
            evidenceRefs: [],
          },
          hopDepth: 0,
          evidenceRefs: [],
        }],
        observedDeclarations: [],
        evidenceRefs: [],
        failureMode: null,
        derivationFamily: "tsjs-computed-a1-known-01",
        adapterRef: "adapter:tsjs",
        remainingObligations: [],
        localCandidateCursor: {
          pendingRelationRef: "pending:computed-observe-a1",
          state: "closed",
          evidenceRefs: [],
        },
      },
    ],
    _callerSource: callerSource,
    _factorySource: factorySource,
  };
}

async function writeKnown01Fixture(root) {
  const sourceRoot = join(root, "source");
  await mkdir(sourceRoot, { recursive: true });
  const fixture = known01CaseFixture(sourceRoot);
  const callerPath = join(sourceRoot, "entry.ts");
  const factoryPath = join(sourceRoot, "factory.ts");
  await writeFile(callerPath, fixture._callerSource, "utf8");
  await writeFile(factoryPath, fixture._factorySource, "utf8");
  const { _callerSource, _factorySource, ...caseValue } = fixture;
  const casePath = await writeCase(root, caseValue);
  return { casePath, caseValue, sourceRoot };
}

async function writeNoObserveControlFixture(root) {
  const { caseValue, sourceRoot } = await writeKnown01Fixture(root);
  const controlEpisode = structuredClone(caseValue.episodes[0]);
  controlEpisode.stepId = "step-control";
  controlEpisode.partition = "VERIFICATION";
  controlEpisode.targetRef = "pending:computed-control";
  controlEpisode.pendingRelationRef = "pending:computed-control";
  controlEpisode.remainingObligations = [];
  controlEpisode.localCandidateCursor = {
    pendingRelationRef: "pending:computed-control",
    state: "closed",
    evidenceRefs: [],
  };
  const controlCase = {
    ...caseValue,
    caseId: "tsjs-computed-a1-verification-no-observe-control",
    expectation: "no_observe_control",
    requestId: "request:tsjs-computed-a1-verification-no-observe-control",
    packagePath: A1_CANDIDATE_PACKAGE,
    episodes: [{
      ...controlEpisode,
      requestId: "request:tsjs-computed-a1-verification-no-observe-control",
      sampleId: "tsjs-computed-a1-verification-no-observe-control",
      sourceGroup: "tsjs-computed-a1-verification-no-observe-control",
      derivationFamily: "tsjs-computed-a1-verification-no-observe-control",
    }],
  };
  delete controlCase.observe;
  return {
    casePath: await writeCase(root, controlCase),
    caseValue: controlCase,
    sourceRoot,
  };
}

async function writeMissingObserveCandidateFixture(root) {
  const { caseValue } = await writeKnown01Fixture(root);
  const missingCandidateEpisode = structuredClone(caseValue.episodes[0]);
  missingCandidateEpisode.stepId = "step-missing-observe-candidate";
  missingCandidateEpisode.partition = "VERIFICATION";
  missingCandidateEpisode.targetRef = "pending:computed-missing-observe-candidate";
  missingCandidateEpisode.pendingRelationRef = "pending:computed-missing-observe-candidate";
  missingCandidateEpisode.remainingObligations = [];
  missingCandidateEpisode.localCandidateCursor = {
    pendingRelationRef: "pending:computed-missing-observe-candidate",
    state: "closed",
    evidenceRefs: [],
  };
  const missingCandidateCase = {
    ...caseValue,
    caseId: "tsjs-computed-a1-verification-missing-observe-candidate",
    expectation: "positive_observe",
    requestId: "request:tsjs-computed-a1-verification-missing-observe-candidate",
    packagePath: A1_CANDIDATE_PACKAGE,
    episodes: [{
      ...missingCandidateEpisode,
      requestId: "request:tsjs-computed-a1-verification-missing-observe-candidate",
      sampleId: "tsjs-computed-a1-verification-missing-observe-candidate",
      sourceGroup: "tsjs-computed-a1-verification-missing-observe-candidate",
      derivationFamily: "tsjs-computed-a1-verification-missing-observe-candidate",
    }],
  };
  return { casePath: await writeCase(root, missingCandidateCase) };
}

function findCapture(captures, candidateRef) {
  return captures.find(capture =>
    capture.candidates.some(candidate => candidate.candidateRef === candidateRef));
}

function chosenSemantics(capture) {
  const candidate = capture.candidates.find(
    item => item.candidateRef === capture.chosen.candidateRef);
  assert.ok(candidate, "chosen candidate is missing from its own capture");
  return candidate.optionSemantics;
}

function realCaptureFields(capture) {
  return {
    schema: capture.schema,
    stepId: capture.stepId,
    candidateCount: capture.candidates.length,
    candidateRefs: capture.candidates.map(candidate => candidate.candidateRef),
    chosen: capture.chosen,
    candidateVectorLengths: capture.candidates.map(candidate => candidate.vector.length),
    missingModeCount: capture.candidates.filter(candidate =>
      Object.hasOwn(candidate, "missingMode")).length,
  };
}

// Engineering fixture only: selects observe when available, then judge=unknown.
// It does not change or measure any trained candidate.
async function writeSyntheticPackage(root) {
  const tensors = zeroTensors();
  tensors.W1[24] = 2;
  tensors.W1[38] = 1;
  tensors.W2[0] = 1;
  tensors.W3[0] = 1;
  const thresholds = {
    schema: "nnanything.feature-thresholds.v1",
    route: "r",
    encoderVersion: "nnanything.unified-step.encoder.v2",
    buckets: {
      constraints: [0, 1, 2, 4], knownFacts: [1, 2, 4, 8],
      missingFacts: [0, 1, 2, 4], objectRefs: [1, 2, 4, 8],
      requiredArgsRatio: [0, 0.25, 0.5, 1], requiredMissing: [0, 1, 2, 4],
    },
  };
  const missingMode = { schema: "nnanything.unified.missing-mode.v1", entries: [] };
  await writeFile(join(root, "thresholds.json"), JSON.stringify(thresholds));
  await writeFile(join(root, "missing-mode.json"), JSON.stringify(missingMode));
  return saveUnifiedModelPackageAtomic(join(root, "synthetic-package.json"),
    createUnifiedModelPackage({
      modelId: "synthetic-wrapper-only", version: "1",
      route: { domain: "tsjs", decisionKind: "R" }, tensors,
      fixedStages: ["nnanything.unified-step.encoder.v2"],
      resources: {
        thresholdsRef: "thresholds.json", thresholdsSchema: thresholds.schema,
        missingModeTableRef: "missing-mode.json", missingModeSchema: missingMode.schema,
      },
    }));
}

for (const partition of ["DEV", "VERIFICATION"]) {
  test(`synthetic ${partition} individual cases use the CLI package from another cwd`, async () => {
    const root = await mkdtemp(join(tmpdir(), "tsjs-a1-wrapper-synthetic-"));
    try {
      const packagePath = await writeSyntheticPackage(root);
      const { caseValue } = await writeKnown01Fixture(root);
      delete caseValue.packagePath;
      caseValue.episodes = caseValue.episodes.map((episode, index) => ({
        ...episode, partition,
        ...(index === 1 ? {
          observedBindings: [], observedDeclarations: [],
          continuation: {
            fromStepId: "step-observe", optionSemantics: "observe",
            pendingRelationRef: "pending:computed-observe-a1",
            callSiteRef: "call:entry.ts@6:23-6:48",
          },
        } : {}),
      }));
      for (const expectation of ["positive_observe", "no_observe_control"]) {
        const value = structuredClone(caseValue);
        value.expectation = expectation;
        if (expectation === "no_observe_control") {
          delete value.observe;
          value.episodes = [value.episodes[0]];
          value.episodes[0].remainingObligations = [];
        }
        const casePath = await writeCase(root, value);
        const out = join(root, expectation);
        const run = spawnSync(process.execPath, [HARNESS_ENTRY,
          "--case", casePath, "--package", packagePath, "--out", out,
        ], { encoding: "utf8", cwd: root });
        assert.equal(run.status, 0, run.stderr);
        const receipt = JSON.parse(await readFile(join(out, "result.json"), "utf8"));
        assert.equal(receipt.status, "CAPTURED");
        assert.equal(receipt.partition, partition);
        assert.equal(receipt.caseAcceptance, "PASS");
        assert.equal(receipt.acceptanceKind, expectation);
        assert.equal(receipt.modelBinding.packagePath, packagePath);
        assert.equal(receipt.dispatchCounts.readDispatches, 0);
        assert.equal(receipt.rootCompletion.positiveRootSatisfied, false);
        assert.equal(receipt.rootCompletion.queryCompletion, "incomplete");
        assert.equal(receipt.executionError, null);
        if (expectation === "positive_observe") {
          assert.equal(receipt.dispatchCounts.observeDispatches, 1);
          assert.equal(receipt.selectedObserveAcceptance, "PASS");
          assert.equal(receipt.noObserveControlAcceptance, "NOT_APPLICABLE");
          assert.equal(receipt.nextJudge[0].capture.stepId, "step-judge");
          assert.equal(receipt.observe.admittedObservationRecords.length, 4);
        } else {
          assert.equal(receipt.dispatchCounts.observeDispatches, 0);
          assert.equal(receipt.selectedObserveAcceptance, "NOT_APPLICABLE");
          assert.equal(receipt.noObserveControlAcceptance, "PASS");
          assert.equal(receipt.selectionCaptures[0].chosen.candidateRef, "c:judge:unknown");
          assert.equal(receipt.observe, undefined);
          assert.deepEqual(receipt.nextJudge, []);
        }
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
}

test("synthetic VERIFICATION rejects a missing continuation and unexpected observe control", async () => {
  const root = await mkdtemp(join(tmpdir(), "tsjs-a1-wrapper-rejections-"));
  try {
    const packagePath = await writeSyntheticPackage(root);
    const { caseValue } = await writeKnown01Fixture(root);
    delete caseValue.packagePath;
    for (const episode of caseValue.episodes) episode.partition = "VERIFICATION";
    for (const expectation of ["positive_observe", "no_observe_control"]) {
      const out = join(root, expectation);
      const casePath = await writeCase(root, { ...caseValue, expectation });
      const run = spawnSync(process.execPath, [HARNESS_ENTRY,
        "--case", casePath, "--package", packagePath, "--out", out,
      ], { encoding: "utf8", cwd: root });
      assert.equal(run.status, 1, run.stderr);
      const receipt = JSON.parse(await readFile(join(out, "result.json"), "utf8"));
      assert.equal(receipt.status, "CAPTURED");
      assert.equal(receipt.caseAcceptance, "FAIL");
      assert.equal(receipt.partition, "VERIFICATION");
      assert.equal(receipt.dispatchCounts.observeDispatches, 1);
      assert.equal(receipt.rootCompletion.queryCompletion, "incomplete");
      if (expectation === "positive_observe") {
        assert.equal(receipt.selectedObserveAcceptance, "FAIL");
        assert.ok(receipt.runtimeErrors.some(error =>
          error.source?.nativeCode === "NEXT_EPISODE_MISSING"));
        assert.deepEqual(receipt.nextJudge, []);
      } else {
        assert.equal(receipt.noObserveControlAcceptance, "FAIL");
        assert.ok(receipt.noObserveControlFailure.candidateRefs.some(ref =>
          ref.startsWith("c:observe:")));
      }
    }
    for (const [name, value, expectedError] of [
      ["collection", { cases: [caseValue] }, /case schema/],
      ["mixed-partition", {
        ...caseValue,
        episodes: [caseValue.episodes[0], { ...caseValue.episodes[1], partition: "DEV" }],
      }, /preserve one partition/],
      ["package-mismatch", { ...caseValue, packagePath: join(root, "other.json") }, /does not match/],
    ]) {
      const casePath = await writeCase(root, value);
      const out = join(root, name);
      const run = spawnSync(process.execPath, [HARNESS_ENTRY,
        "--case", casePath, "--package", packagePath, "--out", out,
      ], { encoding: "utf8", cwd: root });
      assert.equal(run.status, 2, run.stderr);
      const receipt = JSON.parse(await readFile(join(out, "result.json"), "utf8"));
      assert.equal(receipt.status, "INVALID");
      assert.match(receipt.error.message, expectedError);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("unavailable A1 diagnostics identify this wrapper's dist, not a historical worktree", async () => {
  const root = await mkdtemp(join(tmpdir(), "tsjs-a1-wrapper-unavailable-"));
  try {
    const packagePath = await writeSyntheticPackage(root);
    const { caseValue } = await writeKnown01Fixture(root);
    delete caseValue.packagePath;
    for (const episode of caseValue.episodes) episode.partition = "VERIFICATION";
    const casePath = await writeCase(root, caseValue);
    await mkdir(join(root, "scripts"));
    await mkdir(join(root, "dist", "adapters"), { recursive: true });
    await copyFile(HARNESS_ENTRY, join(root, "scripts", "accept.mjs"));
    await symlink(join(HERE, "../node_modules"), join(root, "node_modules"));
    await symlink(join(HERE, "../dist/training"), join(root, "dist", "training"));
    await symlink(join(HERE, "../dist/adapters/tsjs-unified-recursive.js"),
      join(root, "dist", "adapters", "tsjs-unified-recursive.js"));
    await writeFile(join(root, "dist", "adapters", "tsjs-unified-recursive.d.ts"), "export {};\n");
    const out = join(root, "out");
    const scriptPath = await realpath(join(root, "scripts", "accept.mjs"));
    const run = spawnSync(process.execPath, [scriptPath,
      "--case", casePath, "--package", packagePath, "--out", out,
    ], { encoding: "utf8", cwd: root });
    assert.equal(run.status, 2, run.stderr);
    const receipt = JSON.parse(await readFile(join(out, "result.json"), "utf8"));
    assert.equal(receipt.status, "UNAVAILABLE");
    assert.equal(receipt.partition, "VERIFICATION");
    assert.equal(receipt.dependencySource,
      join(await realpath(root), "dist", "adapters", "tsjs-unified-recursive.js"));
    assert.equal(receipt.dependencyStatus, "current_worktree_public_surface_missing");
    assert.equal(receipt.receipt[0].status, "not_executed");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("harness rejects unknown or duplicate CLI arguments before reading files", async () => {
  const cases = [
    ["--case", "one", "--package", "two", "--out", "three", "--extra", "four"],
    ["--case", "one", "--case", "two", "--package", "three", "--out", "four"],
    ["--case", "one", "--package", "three"],
  ];
  for (const args of cases) {
    const result = spawnSync(process.execPath, [HARNESS_ENTRY, ...args], {
      encoding: "utf8",
    });
    assert.notEqual(result.status, 0);
    const error = JSON.parse(result.stderr.trim());
    assert.equal(error.status, "INVALID");
    assert.match(error.error.message, /invalid harness arguments/);
  }
});

test("harness rejects structurally invalid case input without calling the runtime", async () => {
  const root = await mkdtemp(join(tmpdir(), "tsjs-a1-acceptance-invalid-"));
  try {
    const casePath = await writeCase(root, {
      schema: "nnanything.tsjs.computed-a1-acceptance-case.v1",
      caseId: "invalid-case",
      expectation: "positive_observe",
      requestId: "request:invalid-case",
      sourceRoot: root,
      packagePath: CANDIDATE_PACKAGE,
      observe: {
        kind: "unsupported_kind",
        readSet: {
          repoRoot: root,
          callerFile: "entry.ts",
          language: "typescript",
          files: ["entry.ts"],
          grantedEffects: ["read_only"],
        },
      },
      episodes: [],
    });
    const out = join(root, "result");
    const run = spawnSync(process.execPath, [
      HARNESS_ENTRY, "--case", casePath, "--package", CANDIDATE_PACKAGE, "--out", out,
    ], { encoding: "utf8" });
    assert.notEqual(run.status, 0);
    const receipt = JSON.parse(await readFile(join(out, "result.json"), "utf8"));
    assert.equal(receipt.status, "INVALID");
    assert.match(receipt.error.message, /case episodes|case schema/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("harness captures the integrated A1 runtime without fabricating progress", async () => {
  const root = await mkdtemp(join(tmpdir(), "tsjs-a1-acceptance-integrated-"));
  try {
    const { casePath } = await writeKnown01Fixture(root);
    const out = join(root, "result");
    const run = spawnSync(process.execPath, [
      HARNESS_ENTRY, "--case", casePath, "--package", CANDIDATE_PACKAGE, "--out", out,
    ], { encoding: "utf8" });
    assert.equal(run.status, 1);
    const receipt = JSON.parse(await readFile(join(out, "result.json"), "utf8"));
    assert.equal(receipt.status, "CAPTURED");
    assert.equal(receipt.caseAcceptance, "FAIL");
    assert.equal(receipt.dependency, undefined);
    assert.equal(receipt.missingField, undefined);
    assert.deepEqual(receipt.stepIds, ["step-observe", "step-judge"]);
    assert.ok(Array.isArray(receipt.selectionCaptures));
    assert.ok(receipt.selectionCaptures.length > 0);
    assert.ok((await readFile(join(out, "run-result.json"), "utf8")).length > 0);
    assert.ok((await readFile(join(out, "selection-captures.json"), "utf8")).length > 0);
    assert.ok((await readFile(join(out, "candidate-scores.json"), "utf8")).length > 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("post-integration KNOWN-01 keeps the saved judge=unknown failure and rejects fabricated progress", async () => {
  const root = await mkdtemp(join(tmpdir(), "tsjs-a1-acceptance-known01-"));
  try {
    const { casePath } = await writeKnown01Fixture(root);
    const out = join(root, "result");
    const run = spawnSync(process.execPath, [
      HARNESS_ENTRY, "--case", casePath, "--package", CANDIDATE_PACKAGE, "--out", out,
    ], { encoding: "utf8" });
    const runtimeText = await readFile(
      new URL("../dist/adapters/tsjs-unified-recursive.js", `file://${HERE}/`),
      "utf8");
    if (!runtimeText.includes("constant_computed_property_v1")) {
      assert.notEqual(run.status, 0);
      const receipt = JSON.parse(await readFile(join(out, "result.json"), "utf8"));
      assert.equal(receipt.status, "UNAVAILABLE");
      return;
    }
    assert.equal(run.status, 1);
    const receipt = JSON.parse(await readFile(join(out, "result.json"), "utf8"));
    assert.equal(receipt.status, "CAPTURED");
    assert.equal(receipt.selectedObserveAcceptance, "FAIL");
    assert.equal(receipt.caseId, "tsjs-computed-a1-known-01");
    assert.equal(receipt.modelBinding.packagePath, CANDIDATE_PACKAGE);
    assert.equal(receipt.dispatchCounts.observeDispatches, 0);
    assert.equal(receipt.dispatchCounts.readDispatches, 0);
    assert.equal(receipt.observe, undefined);
    assert.deepEqual(receipt.nextJudge, []);
    const captures = JSON.parse(
      await readFile(join(out, "selection-captures.json"), "utf8"));
    assert.equal(receipt.rootCompletion.queryCompletion, "incomplete");
    assert.equal(receipt.rootCompletion.positiveRootSatisfied, false);
    assert.deepEqual(receipt.selectedObserveFailure.chosen, [{
      stepId: "step-observe",
      candidateRef: "c:judge:unknown",
      score: captures[0].chosen.score,
    }]);
    assert.ok(Array.isArray(receipt.rootCompletion.positiveRootGaps));
    assert.ok(receipt.rootCompletion.positiveRootGaps.some(
      gap => gap.code === "A2_COMPLETION_WITNESS_NOT_IMPLEMENTED",
    ));
    assert.equal(captures.length, 1);
    assert.deepEqual(realCaptureFields(captures[0]), {
      schema: "nnanything.tsjs.step-selection-capture.v1",
      stepId: "step-observe",
      candidateCount: 5,
      candidateRefs: [
        "c:judge:true",
        "c:judge:false",
        "c:judge:unknown",
        "c:observe:obligation:observe:computed",
        "c:defer",
      ],
      chosen: {
        candidateRef: "c:judge:unknown",
        skillRef: "skill:relation.judge",
        score: captures[0].chosen.score,
      },
      candidateVectorLengths: [64, 64, 64, 64, 64],
      missingModeCount: 5,
    });
    for (const candidate of captures[0].candidates) {
      assert.ok(Array.isArray(candidate.missingMode));
    }
    const scores = JSON.parse(
      await readFile(join(out, "candidate-scores.json"), "utf8"));
    assert.equal(scores.length, 1);
    assert.equal(scores[0].stepId, "step-observe");
    assert.deepEqual(
      scores[0].candidateScores.map(candidate => candidate.candidateRef),
      [
        "c:judge:true",
        "c:judge:false",
        "c:judge:unknown",
        "c:observe:obligation:observe:computed",
        "c:defer",
      ],
    );
    for (const candidate of scores[0].candidateScores) {
      assert.ok(Number.isFinite(candidate.score));
    }
    const chosenScore = scores[0].candidateScores.find(candidate =>
      candidate.candidateRef === "c:judge:unknown");
    assert.ok(chosenScore);
    assert.ok(
      Math.abs(chosenScore.score - captures[0].chosen.score) <= 1e-12,
      "recomputed chosen score must match the runtime capture",
    );
    const unknownCapture = findCapture(captures, "c:judge:unknown");
    assert.ok(unknownCapture);
    assert.equal(chosenSemantics(unknownCapture), "judge=unknown");
    assert.ok(findCapture(captures, "c:observe:obligation:observe:computed"));
    assert.deepEqual(
      captures.map(capture => capture.chosen.candidateRef),
      ["c:judge:unknown"],
    );
    const runResult = JSON.parse(await readFile(join(out, "run-result.json"), "utf8"));
    assert.equal(runResult.status, "CAPTURED");
    assert.equal(runResult.dispatchCounts.observeDispatches, 0);
    assert.equal(runResult.dispatchCounts.readDispatches, 0);
    const runtimeFacts = JSON.stringify({
      result: runResult.result,
      dispatches: runResult.dispatches,
    });
    assert.ok(!runtimeFacts.includes("producerRequest"));
    assert.ok(!runtimeFacts.includes("producerResult"));
    const runtimeStates = runResult.result.recursiveGoal.report.states;
    assert.ok(Array.isArray(runtimeStates));
    assert.ok(runtimeStates.length > 0);
    assert.ok(runtimeStates.every(state =>
      Array.isArray(state.value.observeAdmissions)
      && state.value.observeAdmissions.length === 0));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("post-integration positive expectation fails when the runtime omits observe candidates", async () => {
  const root = await mkdtemp(join(tmpdir(), "tsjs-a1-acceptance-missing-observe-"));
  try {
    const { casePath } = await writeMissingObserveCandidateFixture(root);
    const out = join(root, "result");
    const run = spawnSync(process.execPath, [
      HARNESS_ENTRY, "--case", casePath, "--package", A1_CANDIDATE_PACKAGE, "--out", out,
    ], { encoding: "utf8" });
    const runtimeText = await readFile(
      new URL("../dist/adapters/tsjs-unified-recursive.js", `file://${HERE}/`),
      "utf8");
    if (!runtimeText.includes("constant_computed_property_v1")) {
      assert.notEqual(run.status, 0);
      const receipt = JSON.parse(await readFile(join(out, "result.json"), "utf8"));
      assert.equal(receipt.status, "UNAVAILABLE");
      return;
    }
    assert.equal(run.status, 1, run.stderr);
    const receipt = JSON.parse(await readFile(join(out, "result.json"), "utf8"));
    assert.equal(receipt.status, "CAPTURED");
    assert.equal(receipt.acceptanceKind, "positive_observe");
    assert.equal(receipt.caseAcceptance, "FAIL");
    assert.equal(receipt.selectedObserveAcceptance, "FAIL");
    assert.equal(receipt.noObserveControlAcceptance, "NOT_APPLICABLE");
    assert.equal(receipt.dispatchCounts.observeDispatches, 0);
    assert.equal(receipt.dispatchCounts.readDispatches, 0);
    assert.ok(receipt.selectedObserveFailure);
    const captures = JSON.parse(
      await readFile(join(out, "selection-captures.json"), "utf8"));
    assert.ok(captures[0].candidates.every(candidate =>
      !candidate.candidateRef.startsWith("c:observe:")));
    const runResult = JSON.parse(await readFile(join(out, "run-result.json"), "utf8"));
    assert.ok(!JSON.stringify({ captures, runResult }).includes("positive_observe"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("post-integration no-observe control fails when observe candidates appear", async () => {
  const root = await mkdtemp(join(tmpdir(), "tsjs-a1-acceptance-unexpected-observe-"));
  try {
    const { caseValue } = await writeKnown01Fixture(root);
    const casePath = await writeCase(root, {
      ...caseValue,
      caseId: "tsjs-computed-a1-verification-unexpected-observe",
      expectation: "no_observe_control",
      requestId: "request:tsjs-computed-a1-verification-unexpected-observe",
      packagePath: A1_CANDIDATE_PACKAGE,
      episodes: caseValue.episodes.map(episode => ({
        ...episode,
        requestId: "request:tsjs-computed-a1-verification-unexpected-observe",
        sampleId: "tsjs-computed-a1-verification-unexpected-observe",
        sourceGroup: "tsjs-computed-a1-verification-unexpected-observe",
        derivationFamily: "tsjs-computed-a1-verification-unexpected-observe",
        partition: "VERIFICATION",
      })),
    });
    const out = join(root, "result");
    const run = spawnSync(process.execPath, [
      HARNESS_ENTRY, "--case", casePath, "--package", A1_CANDIDATE_PACKAGE, "--out", out,
    ], { encoding: "utf8" });
    const runtimeText = await readFile(
      new URL("../dist/adapters/tsjs-unified-recursive.js", `file://${HERE}/`),
      "utf8");
    if (!runtimeText.includes("constant_computed_property_v1")) {
      assert.notEqual(run.status, 0);
      const receipt = JSON.parse(await readFile(join(out, "result.json"), "utf8"));
      assert.equal(receipt.status, "UNAVAILABLE");
      return;
    }
    assert.equal(run.status, 1, run.stderr);
    const receipt = JSON.parse(await readFile(join(out, "result.json"), "utf8"));
    assert.equal(receipt.status, "CAPTURED");
    assert.equal(receipt.acceptanceKind, "no_observe_control");
    assert.equal(receipt.caseAcceptance, "FAIL");
    assert.equal(receipt.selectedObserveAcceptance, "NOT_APPLICABLE");
    assert.equal(receipt.noObserveControlAcceptance, "FAIL");
    assert.ok(receipt.noObserveControlFailure.candidateRefs.some(candidateRef =>
      candidateRef.startsWith("c:observe:")));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("post-integration VERIFICATION positive preserves selected observe and the known next-episode gap", async () => {
  const root = await mkdtemp(join(tmpdir(), "tsjs-a1-acceptance-verification-positive-"));
  try {
    const { caseValue, sourceRoot } = await writeKnown01Fixture(root);
    const verificationCase = {
      ...caseValue,
      caseId: "tsjs-computed-a1-verification-positive",
      requestId: "request:tsjs-computed-a1-verification-positive",
      packagePath: A1_CANDIDATE_PACKAGE,
      observe: {
        ...caseValue.observe,
        readSet: {
          ...caseValue.observe.readSet,
          repoRoot: sourceRoot,
        },
      },
      episodes: caseValue.episodes.map(episode => ({
        ...episode,
        requestId: "request:tsjs-computed-a1-verification-positive",
        sampleId: "tsjs-computed-a1-verification-positive",
        sourceGroup: "tsjs-computed-a1-verification-positive",
        derivationFamily: "tsjs-computed-a1-verification-positive",
        partition: "VERIFICATION",
      })),
    };
    const casePath = await writeCase(root, verificationCase);
    const out = join(root, "result");
    const run = spawnSync(process.execPath, [
      HARNESS_ENTRY, "--case", casePath, "--package", A1_CANDIDATE_PACKAGE, "--out", out,
    ], { encoding: "utf8" });
    const runtimeText = await readFile(
      new URL("../dist/adapters/tsjs-unified-recursive.js", `file://${HERE}/`),
      "utf8");
    if (!runtimeText.includes("constant_computed_property_v1")) {
      assert.notEqual(run.status, 0);
      const receipt = JSON.parse(await readFile(join(out, "result.json"), "utf8"));
      assert.equal(receipt.status, "UNAVAILABLE");
      return;
    }
    const receipt = JSON.parse(await readFile(join(out, "result.json"), "utf8"));
    assert.equal(run.status, 1, run.stderr);
    assert.equal(receipt.status, "CAPTURED");
    assert.equal(receipt.partition, "VERIFICATION");
    assert.deepEqual(receipt.partitions, ["VERIFICATION", "VERIFICATION"]);
    assert.equal(receipt.acceptanceKind, "positive_observe");
    assert.equal(receipt.caseAcceptance, "FAIL");
    assert.equal(receipt.selectedObserveAcceptance, "FAIL");
    assert.equal(receipt.noObserveControlAcceptance, "NOT_APPLICABLE");
    assert.equal(receipt.dispatchCounts.observeDispatches, 1);
    assert.equal(receipt.dispatchCounts.readDispatches, 0);
    assert.ok(receipt.runtimeErrors.some(error =>
      error.source?.nativeCode === "NEXT_EPISODE_MISSING"));
    assert.equal(receipt.executionError, null);
    assert.ok(receipt.selectedObserveFailure);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("post-integration VERIFICATION control accepts exact unknown without observe dispatch", async () => {
  const root = await mkdtemp(join(tmpdir(), "tsjs-a1-acceptance-verification-control-"));
  try {
    const { casePath } = await writeNoObserveControlFixture(root);
    const out = join(root, "result");
    const run = spawnSync(process.execPath, [
      HARNESS_ENTRY, "--case", casePath, "--package", A1_CANDIDATE_PACKAGE, "--out", out,
    ], { encoding: "utf8" });
    const runtimeText = await readFile(
      new URL("../dist/adapters/tsjs-unified-recursive.js", `file://${HERE}/`),
      "utf8");
    if (!runtimeText.includes("constant_computed_property_v1")) {
      assert.notEqual(run.status, 0);
      const receipt = JSON.parse(await readFile(join(out, "result.json"), "utf8"));
      assert.equal(receipt.status, "UNAVAILABLE");
      return;
    }
    assert.equal(run.status, 0);
    const receipt = JSON.parse(await readFile(join(out, "result.json"), "utf8"));
    assert.equal(receipt.status, "CAPTURED");
    assert.equal(receipt.partition, "VERIFICATION");
    assert.deepEqual(receipt.partitions, ["VERIFICATION"]);
    assert.equal(receipt.acceptanceKind, "no_observe_control");
    assert.equal(receipt.caseAcceptance, "PASS");
    assert.equal(receipt.selectedObserveAcceptance, "NOT_APPLICABLE");
    assert.equal(receipt.noObserveControlAcceptance, "PASS");
    assert.equal(receipt.dispatchCounts.observeDispatches, 0);
    assert.equal(receipt.dispatchCounts.readDispatches, 0);
    const captures = JSON.parse(
      await readFile(join(out, "selection-captures.json"), "utf8"));
    assert.deepEqual(captures.map(capture => capture.chosen.candidateRef), [
      "c:judge:unknown",
    ]);
    assert.ok(captures[0].candidates.every(candidate =>
      !candidate.candidateRef.startsWith("c:observe:")));
    const runResult = JSON.parse(await readFile(join(out, "run-result.json"), "utf8"));
    assert.equal(runResult.result.steps.length, 1);
    assert.equal(runResult.result.steps[0].executionReceipt.action, "submit_terminal_judgement");
    assert.equal(runResult.result.steps[0].executionReceipt.terminalJudgement, "judge=unknown");
    assert.ok(!JSON.stringify(runResult).includes("observeProjection"));
    assert.ok(!JSON.stringify(runResult).includes("observeEvidence"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("A1 safe continuation: public receipt requires the next observe-linked judge capture", async () => {
  const root = await mkdtemp(join(tmpdir(), "tsjs-a1-continuation-public-"));
  try {
    const { caseValue, sourceRoot } = await writeKnown01Fixture(root);
    const positive = structuredClone(caseValue);
    positive.caseId = "synthetic-a1-safe-continuation-positive";
    positive.requestId = "request:synthetic-a1-safe-continuation-positive";
    positive.packagePath = A1_CANDIDATE_PACKAGE;
    positive.observe.readSet.repoRoot = sourceRoot;
    positive.episodes = positive.episodes.map((episode, index) => ({
      ...episode,
      requestId: positive.requestId,
      sampleId: "synthetic-a1-safe-continuation",
      sourceGroup: "synthetic-a1-safe-continuation",
      derivationFamily: "synthetic-a1-safe-continuation",
      partition: "DEV",
      ...(index === 1
        ? {
            observedBindings: [],
            observedDeclarations: [],
            currentRelation: null,
            sourceContent: null,
            receipts: [],
            continuation: {
              fromStepId: "step-observe",
              optionSemantics: "observe",
              pendingRelationRef: "pending:computed-observe-a1",
              callSiteRef: "call:entry.ts@6:23-6:48",
            },
          }
        : {}),
    }));
    const positiveCase = await writeCase(root, positive);
    const positiveOut = join(root, "result-positive");
    const positiveRun = spawnSync(process.execPath, [
      HARNESS_ENTRY,
      "--case", positiveCase,
      "--package", A1_CANDIDATE_PACKAGE,
      "--out", positiveOut,
    ], { encoding: "utf8" });
    const positiveReceipt = JSON.parse(
      await readFile(join(positiveOut, "result.json"), "utf8"));
    if (positiveReceipt.status === "UNAVAILABLE") {
      assert.notEqual(positiveRun.status, 0);
      return;
    }
    assert.equal(positiveRun.status, 0, positiveRun.stderr);
    assert.equal(positiveReceipt.status, "CAPTURED");
    assert.equal(positiveReceipt.caseAcceptance, "PASS");
    assert.equal(positiveReceipt.acceptanceKind, "positive_observe");
    assert.equal(positiveReceipt.dispatchCounts.observeDispatches, 1);
    assert.equal(positiveReceipt.dispatchCounts.readDispatches, 0);
    assert.equal(positiveReceipt.executionError, null);
    assert.equal(positiveReceipt.rootCompletion.queryCompletion, "incomplete");
    assert.equal(positiveReceipt.rootCompletion.positiveRootSatisfied, false);
    assert.equal(positiveReceipt.nextJudge.length, 1);
    assert.equal(positiveReceipt.nextJudge[0].nextStepId, "step-judge");
    assert.equal(positiveReceipt.nextJudge[0].capture.stepId, "step-judge");
    assert.equal(
      positiveReceipt.nextJudge[0].capture.context.previousExecution.value.targetRef,
      "call:entry.ts@6:23-6:48",
    );
    assert.equal(
      positiveReceipt.finalRuntimeState.context.previousExecution.value.targetRef,
      "call:entry.ts@6:23-6:48",
    );
    assert.ok(!JSON.stringify(positiveReceipt.finalRuntimeState).includes("bridge"));
    assert.ok(!JSON.stringify(positiveReceipt.finalRuntimeState).includes("producerRequest"));
    assert.ok(!JSON.stringify(positiveReceipt.finalRuntimeState).includes("producerResult"));
    structuredClone(positiveReceipt);
    JSON.parse(await readFile(join(positiveOut, "result.json"), "utf8"));

    const missing = structuredClone(positive);
    missing.caseId = "synthetic-a1-safe-continuation-missing";
    missing.requestId = "request:synthetic-a1-safe-continuation-missing";
    missing.episodes = missing.episodes.map(episode => ({
      ...episode,
      requestId: missing.requestId,
      ...(episode.stepId === "step-judge" ? { continuation: undefined } : {}),
    }));
    const missingCase = await writeCase(root, missing);
    const missingOut = join(root, "result-missing");
    const missingRun = spawnSync(process.execPath, [
      HARNESS_ENTRY,
      "--case", missingCase,
      "--package", A1_CANDIDATE_PACKAGE,
      "--out", missingOut,
    ], { encoding: "utf8" });
    const missingReceipt = JSON.parse(
      await readFile(join(missingOut, "result.json"), "utf8"));
    assert.equal(missingRun.status, 1, missingRun.stderr);
    assert.equal(missingReceipt.status, "CAPTURED");
    assert.equal(missingReceipt.caseAcceptance, "FAIL");
    assert.equal(missingReceipt.dispatchCounts.observeDispatches, 1);
    assert.equal(missingReceipt.dispatchCounts.readDispatches, 0);
    assert.ok(missingReceipt.runtimeErrors.some(error =>
      error.source?.nativeCode === "NEXT_EPISODE_MISSING"));
    assert.deepEqual(missingReceipt.nextJudge, []);
    assert.equal(missingReceipt.rootCompletion.queryCompletion, "incomplete");
    assert.equal(missingReceipt.executionError, null);
    structuredClone(missingReceipt);
    JSON.parse(await readFile(join(missingOut, "result.json"), "utf8"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
