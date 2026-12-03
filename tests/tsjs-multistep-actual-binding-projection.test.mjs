import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  createTsJsFileBackedStepExecutor,
  runTsJsUnifiedMultiStepDecision,
} from "../dist/adapters/tsjs-unified-recursive.js";
import {
  generateOldDevStepwise,
} from "../playground/training/carol-r2-stepwise-corpus/generate-fixed-stepwise.mjs";
import {
  loadStepwiseEpisodeFamily,
} from "../dist/training/unified-student-converter.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const FAMILY_ROOT = join(HERE, "../training/samples/neural-cli/tsjs/dev-closure-shadow-b");
const CANDIDATE_PACKAGE =
  "/Volumes/Intel/playground/nnanything-runs/nncode-training-full-audit-20261109/training-delivery-20261113/tsjs-post-projection-training-r1-20261113/candidate-package.json";
const MISMATCH_ID = "c-dev-negative-same-name-other";
const POSITIVE_ID = "c-dev-positive-factory-call";
const ALIAS_STAGED_ROOT =
  "/Volumes/Intel/playground/nnanything-runs/p1-1-typed-dynamic-recursive-20261107/staged/train-module-export-alias-a";
const ALIAS_SOURCE_ROOT = join(
  HERE,
  "../training/samples/neural-cli/tsjs/train-module-export-alias-a",
);

async function buildFamily() {
  const root = await mkdtemp(join(tmpdir(), "tsjs-multistep-actual-binding-"));
  const familyRoot = join(root, "dev-closure-shadow-b");
  const derivedDir = join(root, "derived");
  await cp(FAMILY_ROOT, familyRoot, { recursive: true });
  await mkdir(derivedDir, { recursive: true });
  await generateOldDevStepwise({
    familyRoot,
    outDir: derivedDir,
    receiptPath: join(derivedDir, "control-receipts.json"),
    derivedSourceGroup: "tsjs-multistep-actual-binding-red",
  });
  return { root, familyRoot, episodes: await loadStepwiseEpisodeFamily(derivedDir) };
}

function sample(episodes, sampleId) {
  const selected = episodes.filter(episode => episode.sampleId === sampleId);
  assert.ok(selected.length > 0, `missing sample ${sampleId}`);
  return selected;
}

test("the file-backed executor keeps module variants in the authorized file set", async t => {
  const root = await mkdtemp(join(tmpdir(), "tsjs-relation-read-set-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "another"));
  await writeFile(join(root, "entry.ts"), 'import { main } from "./allowed";\n');
  await writeFile(join(root, "allowed.ts"), "export function main() {}\n");
  await writeFile(join(root, "another", "index.ts"), "export function other() {}\n");
  const executor = createTsJsFileBackedStepExecutor({ sourceRoot: root, files: ["entry.ts", "allowed.ts"] });
  const input = {
    requestId: "read-set", stepId: "current", action: "advance",
    candidateRef: "advance-candidate", targetRef: null, edgeRef: null, pendingRelationRef: "pending",
    fromFile: "entry.ts", fromStepId: null, moduleRef: null,
  };
  const observed = await executor.read({ ...input, specifier: "./allowed" });
  assert.equal(observed.outcome, "success");
  assert.deepEqual(observed.coverage.modules, ["allowed.ts", "entry.ts"]);
  await writeFile(join(root, "entry.ts"),
    'import { main } from "./allowed.js";\nimport { other } from "./another";\nimport { main as outside } from "../allowed.js";\n');
  const typed = await executor.read({
    ...input, specifier: "./allowed.js", moduleRef: "module:allowed.ts", fromFile: "module:entry.ts",
  });
  assert.equal(typed.outcome, "success", JSON.stringify(typed.failure));
  assert.deepEqual(typed.coverage.modules, observed.coverage.modules);
  const observedImports = typed.moduleFacts.filter(fact => fact.kind === "import");
  assert.deepEqual(observedImports.map(fact => [fact.moduleSpecifierRaw, fact.resolvedModuleRef]),
    [["./allowed.js", "allowed.ts"], ["./another", null], ["../allowed.js", null]]);
  await writeFile(join(root, "allowed.js"), "export function main() {}\n");
  const ambiguousExecutor = createTsJsFileBackedStepExecutor({ sourceRoot: root, files: ["entry.ts", "allowed.ts", "allowed.js"] });
  const ambiguous = await ambiguousExecutor.read({
    ...input, specifier: "./allowed.js", moduleRef: "module:allowed.ts", fromFile: "module:entry.ts",
  });
  assert.equal(ambiguous.outcome, "success");
  assert.equal(ambiguous.moduleFacts.find(fact => fact.moduleSpecifierRaw === "./allowed.js").resolvedModuleRef, null);
  const unlisted = await executor.read({ ...input, specifier: "./another" });
  assert.equal(unlisted.outcome, "failed");
  assert.equal(unlisted.failure.code, "MODULE_NOT_IN_READ_SET");
  assert.deepEqual(unlisted.evidenceRefs, []);
  await symlink("another/index.ts", join(root, "alias.ts"));
  await writeFile(join(root, "entry.ts"), 'import { main } from "./allowed.js";\nimport { other } from "./alias.js";\n');
  const aliasExecutor = createTsJsFileBackedStepExecutor({ sourceRoot: root, files: ["entry.ts", "allowed.ts", "alias.ts"] });
  const alongsideAlias = await aliasExecutor.read({
    ...input, specifier: "./allowed.js", moduleRef: "module:allowed.ts", fromFile: "module:entry.ts",
  });
  assert.equal(alongsideAlias.outcome, "success");
  assert.deepEqual(alongsideAlias.coverage.modules, ["allowed.ts", "entry.ts"]);
  assert.deepEqual(alongsideAlias.moduleFacts.filter(fact => fact.kind === "import").map(fact => fact.resolvedModuleRef),
    ["allowed.ts", null]);
  const alias = await aliasExecutor.read({ ...input, specifier: "./alias" });
  assert.equal(alias.failure.code, "MODULE_NOT_IN_READ_SET");
  assert.deepEqual(alias.evidenceRefs, []);
});

function bindingOf(episode) {
  const value = episode.currentRelation?.binding;
  assert.ok(value, "missing current relation binding");
  if (value.state !== "known") return null;
  return value.value;
}

function judgeCandidates(capture) {
  return capture.candidates.filter(candidate => candidate.optionSemantics.startsWith("judge="));
}

function judgeRelationsOf(capture) {
  const requested = capture.context.goal.requestedDeclaration?.declarationRef ?? null;
  return capture.context.candidateGroup.candidates
    .filter(candidate => candidate.optionSemantics.startsWith("judge="))
    .map(candidate => ({
      candidateRef: candidate.candidateRef,
      actualDeclarationRef:
        candidate.bindingProjection?.resolution.status === "resolved"
          ? candidate.bindingProjection.resolution.declarationRef
          : null,
      requestedDeclarationRef: requested,
    }));
}

function comparisonSlots(capture) {
  return judgeCandidates(capture).map(candidate => [candidate.vector[61], candidate.vector[62]]);
}

async function run(sourceRoot, episodes, requestId) {
  const captures = [];
  const result = await runTsJsUnifiedMultiStepDecision({
    requestId,
    packagePath: CANDIDATE_PACKAGE,
    episodes,
    grantedEffects: ["read_only"],
    executor: createTsJsFileBackedStepExecutor({ sourceRoot }),
    onStepSelection(capture) {
      captures.push(structuredClone(capture));
    },
  });
  return { result, captures };
}

test("mismatch preserves actual factory declaration separately from requested alternate", async () => {
  const built = await buildFamily();
  try {
    const episodes = sample(built.episodes, MISMATCH_ID);
    const { result, captures } = await run(built.familyRoot, episodes, "actual-binding-mismatch");
    assert.ok(captures.length >= 2, JSON.stringify(captures.map(capture => capture.stepId)));
    const judge = captures.at(-1);
    assert.ok(judge, "missing judge selection capture");
    assert.equal(judgeCandidates(judge).length, 3);
    assert.deepEqual(judgeRelationsOf(judge), [
      {
        candidateRef: "c:judge:true",
        actualDeclarationRef: "decl:sources/src/factory.ts#top:createStepper",
        requestedDeclarationRef: "decl:sources/src/alternate.ts#top:createStepper",
      },
      {
        candidateRef: "c:judge:false",
        actualDeclarationRef: "decl:sources/src/factory.ts#top:createStepper",
        requestedDeclarationRef: "decl:sources/src/alternate.ts#top:createStepper",
      },
      {
        candidateRef: "c:judge:unknown",
        actualDeclarationRef: "decl:sources/src/factory.ts#top:createStepper",
        requestedDeclarationRef: "decl:sources/src/alternate.ts#top:createStepper",
      },
    ]);
    assert.deepEqual(comparisonSlots(judge), Array(3).fill([0, 0]));
    assert.equal(
      judge.context.goal.requestedDeclaration.declarationRef,
      "decl:sources/src/alternate.ts#top:createStepper",
    );
    assert.equal(
      judge.context.currentRelation.binding.value.resolution.declarationRef,
      "decl:sources/src/factory.ts#top:createStepper",
    );
    const terminalState = result.recursiveGoal.report.states.at(-1)?.value;
    assert.ok(terminalState);
    const factoryDeclarations = terminalState.realModuleFacts.filter(fact =>
      fact.kind === "declaration"
      && fact.moduleRef === "sources/src/factory.ts"
      && fact.name === "createStepper");
    assert.equal(factoryDeclarations.length, 1);
    assert.ok(terminalState.readObservations.some(observation =>
      observation.stepId === "step-0"
      && observation.moduleRefs.includes("sources/src/factory.ts")
      && observation.moduleFacts.some(fact =>
        fact.kind === "declaration"
        && fact.moduleRef === "sources/src/factory.ts"
        && fact.name === "createStepper")));
    assert.equal(
      judge.context.goal.requestedDeclaration.declarationRef,
      "decl:sources/src/alternate.ts#top:createStepper",
    );
    assert.ok(["true", "false", "unknown"].includes(result.rootCompletion.predictedJudgement));
    assert.equal(result.rootCompletion.positiveRootSatisfied, false);
    assert.equal(result.rootCompletion.queryCompletion, "incomplete");
    assert.ok(result.rootCompletion.evidenceRefs.includes("ev:step-0:sources/src/factory.ts:read"));
    if (process.env.TSJS_CAPTURE_RESULT === "1") {
      console.log(JSON.stringify({
        case: MISMATCH_ID,
        modelChoice: result.sampleReceipt?.steps.at(-1)?.optionSemantics ?? null,
        predictedJudgement: result.rootCompletion.predictedJudgement,
        positiveRootSatisfied: result.rootCompletion.positiveRootSatisfied,
        queryCompletion: result.rootCompletion.queryCompletion,
        actualDeclarationRefs: judgeRelationsOf(judge).map(item => item.actualDeclarationRef),
        requestedDeclarationRef: judge.context.goal.requestedDeclaration.declarationRef,
        comparisonSlots: comparisonSlots(judge),
      }));
    }
  } finally {
    await rm(built.root, { recursive: true, force: true });
  }
});

test("positive multi-step control keeps the requested declaration comparison", async () => {
  const built = await buildFamily();
  try {
    const episodes = sample(built.episodes, POSITIVE_ID);
    const { result, captures } = await run(built.familyRoot, episodes, "actual-binding-positive");
    assert.ok(captures.length >= 2);
    const judge = captures.at(-1);
    assert.ok(judge);
    assert.equal(judgeCandidates(judge).length, 3);
    assert.deepEqual(
      judgeRelationsOf(judge).map(item => item.actualDeclarationRef),
      Array(3).fill("decl:sources/src/factory.ts#top:createStepper"),
    );
    assert.deepEqual(comparisonSlots(judge), Array(3).fill([1, 1]));
    assert.equal(result.rootCompletion.positiveRootSatisfied, true);
    assert.equal(result.rootCompletion.queryCompletion, "complete_true");
  } finally {
    await rm(built.root, { recursive: true, force: true });
  }
});

test("re-export transition preserves the existing supported relation projection", async () => {
  const work = await mkdtemp(join(tmpdir(), "tsjs-multistep-reexport-control-"));
  try {
    const episodes = (await loadStepwiseEpisodeFamily(ALIAS_STAGED_ROOT))
      .filter(episode => episode.sampleId === "a-module-positive-alias");
    const captures = [];
    const result = await runTsJsUnifiedMultiStepDecision({
      requestId: "actual-binding-reexport-control",
      packagePath: CANDIDATE_PACKAGE,
      episodes,
      grantedEffects: ["read_only"],
      executor: createTsJsFileBackedStepExecutor({ sourceRoot: ALIAS_SOURCE_ROOT }),
      onStepSelection(capture) {
        captures.push(structuredClone(capture));
      },
    });
    assert.deepEqual(captures.map(capture => capture.stepId), ["step-0", "step-1", "step-2"]);
    const judge = captures[2];
    assert.equal(
      judge.context.currentRelation.binding.value.resolution.declarationRef,
      "decl:sources/src/impl.ts#top:helper",
    );
    assert.deepEqual(judgeRelationsOf(judge), [
      {
        candidateRef: "c:judge:true",
        actualDeclarationRef: "decl:sources/src/impl.ts#top:helper",
        requestedDeclarationRef: "decl:sources/src/impl.ts#top:helper",
      },
      {
        candidateRef: "c:judge:false",
        actualDeclarationRef: "decl:sources/src/impl.ts#top:helper",
        requestedDeclarationRef: "decl:sources/src/impl.ts#top:helper",
      },
      {
        candidateRef: "c:judge:unknown",
        actualDeclarationRef: "decl:sources/src/impl.ts#top:helper",
        requestedDeclarationRef: "decl:sources/src/impl.ts#top:helper",
      },
    ]);
    assert.deepEqual(comparisonSlots(judge), Array(3).fill([1, 1]));
    assert.equal(result.rootCompletion.positiveRootSatisfied, true);
    assert.equal(result.rootCompletion.queryCompletion, "complete_true");
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test("actual multi-step reads cannot confirm a value call through type-only bindings", async t => {
  const episodes = sample(await loadStepwiseEpisodeFamily(ALIAS_STAGED_ROOT), "a-module-positive-alias");
  const entry = 'import { forwarded as helper } from "./util";\nexport const result = helper(1);\n';
  for (const [label, file, content] of [
    ["import clause", "entry-pos.ts", entry.replace("import {", "import type {")],
    ["import specifier", "entry-pos.ts", entry.replace("{ forwarded", "{ type forwarded")],
    ["re-export clause", "util.ts", 'export type { helper as forwarded } from "./impl";\n'],
    ["re-export specifier", "util.ts", 'export { type helper as forwarded } from "./impl";\n'],
    ["type declaration", "impl.ts", 'export type helper = (n: number) => number;\n'],
    ["local export of a type", "impl.ts", 'type helper = (n: number) => number;\nexport { helper };\n'],
    ["ambient declaration", "impl.ts", 'export declare function helper(n: number): number;\n'],
  ]) {
    await t.test(label, async tc => {
      const work = await mkdtemp(join(tmpdir(), "tsjs-multistep-type-only-"));
      tc.after(() => rm(work, { recursive: true, force: true }));
      await cp(join(ALIAS_SOURCE_ROOT, "sources"), join(work, "sources"), { recursive: true });
      await writeFile(join(work, "sources/src", file), content);
      const { result, captures } = await run(work, episodes, `type-only-${label}`);
      const actual = result.recursiveGoal.report.states.at(-1).value;
      tc.diagnostic(JSON.stringify({ decisions: captures.map(capture => capture.chosen),
        receipts: result.steps.map(step => step.executionReceipt), verifications: actual.bindingVerifications }));
      assert.equal(captures[0]?.chosen.candidateRef.startsWith("c:advance:"), true);
      assert.equal(result.rootCompletion.queryCompletion, "incomplete");
      assert.ok(actual.bindingVerifications.some(verification => !verification.verified));
      assert.equal(actual.terminalJudgement.startsWith("judge="), false);
    });
  }
});

test("actual multi-step reads require the declaring module at the end of a re-export path", async t => {
  const episodes = sample(await loadStepwiseEpisodeFamily(ALIAS_STAGED_ROOT), "a-module-positive-alias");
  for (const [label, body, expected] of [
    ["local hoisted value", "if (true) { var helper = (n: number) => n; } export { helper };", "complete_true"],
    ["local hoisted destructured value", "if (true) { var { fns: [, helper] } = { fns: [0, (n: number) => n] }; } export { helper };", "complete_true"],
    ["direct forwarding", 'export { helper } from "./actual-owner";', "incomplete"],
    ["imported value forwarding", 'import { helper } from "./actual-owner"; export { helper };', "incomplete"],
    ["implicitly type-only import", 'import { helper } from "./types"; export { helper };', "incomplete"],
    ["only a default export", "export default function helper(n: number) { return n; }", "incomplete"],
    ["default and explicit named export", "export default function helper(n: number) { return n; } export { helper };", "complete_true"],
    ["block-scoped binding", "if (true) { let helper = (n: number) => n; } export { helper };", "incomplete"],
    ["function-scoped binding", "function inner() { var helper = (n: number) => n; } export { helper };", "incomplete"],
  ]) {
    await t.test(label, async tc => {
      const work = await mkdtemp(join(tmpdir(), "tsjs-multistep-terminal-owner-"));
      tc.after(() => rm(work, { recursive: true, force: true }));
      await cp(join(ALIAS_SOURCE_ROOT, "sources"), join(work, "sources"), { recursive: true });
      const src = join(work, "sources/src");
      await writeFile(join(src, "impl.ts"), `${body}\n`);
      await writeFile(join(src, "actual-owner.ts"), "export function helper(n: number) { return n; }\n");
      await writeFile(join(src, "types.ts"), "export type helper = (n: number) => number;\n");
      const { result, captures } = await run(work, episodes, `terminal-owner-${label}`);
      const actual = result.recursiveGoal.report.states.at(-1).value;
      tc.diagnostic(JSON.stringify({ completion: result.rootCompletion.queryCompletion,
        decisions: captures.map(capture => capture.chosen), receipts: result.steps.map(step => step.executionReceipt),
        terminalFacts: actual.realModuleFacts.filter(fact => fact.moduleRef === "sources/src/impl.ts") }));
      assert.equal(captures.filter(capture => capture.chosen.candidateRef.startsWith("c:advance:")).length, 2);
      assert.equal(result.rootCompletion.queryCompletion, expected);
    });
  }
});

test("unrelated previous execution cannot enter the next judge projection", async () => {
  const built = await buildFamily();
  try {
    const positive = sample(built.episodes, POSITIVE_ID);
    const step0 = positive.find(episode => episode.stepId === "step-0");
    const step1 = positive.find(episode => episode.stepId === "step-1");
    assert.ok(step0);
    assert.ok(step1);
    const unrelated = {
      ...step1,
      previousExecution: {
        state: "known",
        value: {
          ...step1.previousExecution.value,
          fromStepId: "step-unrelated",
        },
        evidenceRefs: step1.previousExecution.evidenceRefs,
      },
    };
    const { result, captures } = await run(
      built.familyRoot,
      [step0, unrelated],
      "actual-binding-unrelated-step",
    );
    assert.deepEqual(captures.map(capture => capture.stepId), ["step-0"]);
    assert.equal(result.rootCompletion.positiveRootSatisfied, false);
    assert.equal(result.rootCompletion.queryCompletion, "incomplete");
  } finally {
    await rm(built.root, { recursive: true, force: true });
  }
});

test("exact import tuple mismatch keeps the projection unavailable", async () => {
  const built = await buildFamily();
  try {
    await writeFile(
      join(built.familyRoot, "sources/src/entry-known.ts"),
      'import { createStepper } from "./alternate";\n\nexport const result = createStepper(2)(5);\n',
      "utf8",
    );
    const episodes = sample(built.episodes, MISMATCH_ID);
    const { result, captures } = await run(
      built.familyRoot,
      episodes,
      "actual-binding-tuple-mismatch",
    );
    assert.deepEqual(captures.map(capture => capture.stepId), ["step-0"]);
    const terminalState = result.recursiveGoal.report.states.at(-1)?.value;
    assert.ok(terminalState);
    const failedImport = terminalState.bindingVerifications.find(verification =>
      verification.edgeKind === "import"
      && verification.phase === "executed"
      && verification.verified === false);
    assert.ok(failedImport);
    assert.equal(result.rootCompletion.positiveRootSatisfied, false);
    assert.equal(result.rootCompletion.queryCompletion, "incomplete");
  } finally {
    await rm(built.root, { recursive: true, force: true });
  }
});

test("contradictory observed declarations stay an explicit projection gap", async () => {
  const built = await buildFamily();
  try {
    await writeFile(
      join(built.familyRoot, "sources/src/factory.ts"),
      [
        "export type Stepper = (value: number) => number;",
        "export function createStepper(delta: number): Stepper { return (value) => value + delta; }",
        "export function createStepper(delta: number): Stepper { return (value) => value - delta; }",
        "",
      ].join("\n"),
      "utf8",
    );
    const episodes = sample(built.episodes, MISMATCH_ID).map(episode => {
      if (episode.stepId !== "step-1") return episode;
      const declaration = episode.observedDeclarations?.[0];
      assert.ok(declaration);
      return {
        ...episode,
        // The current parser does not preserve duplicate physical declaration
        // cardinality. Conflicting observed declaration evidence is an existing
        // public input, so this checks the projection join without adding a
        // parser capability outside the R2 slice.
        observedDeclarations: [
          declaration,
          { ...declaration, kind: "interface" },
        ],
      };
    });
    const { result, captures } = await run(
      built.familyRoot,
      episodes,
      "actual-binding-multiple-declarations",
    );
    const judge = captures.at(-1);
    assert.ok(judge);
    assert.equal(judge.stepId, "step-1");
    const terminalState = result.recursiveGoal.report.states.at(-1)?.value;
    assert.ok(terminalState);
    assert.equal(terminalState.realModuleFacts.filter(fact =>
      fact.kind === "declaration"
      && fact.moduleRef === "sources/src/factory.ts"
      && fact.name === "createStepper").length, 1);
    assert.equal(judge.context.currentRelation.binding.state, "not_observed");
    assert.deepEqual(
      judgeRelationsOf(judge).map(item => item.actualDeclarationRef),
      [null, null, null],
    );
    assert.deepEqual(comparisonSlots(judge), Array(3).fill([-1, -1]));
    assert.equal(result.rootCompletion.positiveRootSatisfied, false);
    assert.equal(result.rootCompletion.queryCompletion, "incomplete");
  } finally {
    await rm(built.root, { recursive: true, force: true });
  }
});

test("missing source read keeps the projection unavailable", async () => {
  const built = await buildFamily();
  try {
    await rm(join(built.familyRoot, "sources/src/factory.ts"));
    const episodes = sample(built.episodes, MISMATCH_ID);
    const { result, captures } = await run(built.familyRoot, episodes, "actual-binding-missing-source");
    assert.deepEqual(captures.map(capture => capture.stepId), ["step-0"]);
    assert.equal(captures[0].context.currentRelation.binding.value.resolution.status, "unresolved");
    assert.equal(result.rootCompletion.positiveRootSatisfied, false);
    assert.equal(result.rootCompletion.queryCompletion, "incomplete");
    assert.equal(result.sampleReceipt?.steps[0]?.outcome, "failed");
  } finally {
    await rm(built.root, { recursive: true, force: true });
  }
});

test("focused fixture and saved candidate inputs are present", async () => {
  const manifest = JSON.parse(await readFile(join(FAMILY_ROOT, "manifest.json"), "utf8"));
  assert.equal(typeof manifest.sourceGroup, "string");
  await readFile(CANDIDATE_PACKAGE, "utf8");
});
