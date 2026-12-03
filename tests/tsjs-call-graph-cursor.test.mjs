import assert from "node:assert/strict";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import {
  callGraphCoverage,
  closeCallGraphExpansion,
  createCallGraphCursor,
  evaluateCallGraphCursor,
  nextCallGraphExpansion,
  nextCallGraphRelation,
  openCallGraphExpansion,
  openCallGraphRelation,
  previousCallGraphExpansion,
  recordCallGraphOutcome,
  recordCallGraphScope,
  recordCallGraphSites,
  reuseCallGraphExpansion,
  stopCallGraph,
} from "../dist/adapters/tsjs-call-graph-cursor.js";
import {
  createTsJsUnifiedMultiStepRunner,
  createTsJsFileBackedStepExecutor,
  runTsJsUnifiedMultiStepDecision,
} from "../dist/adapters/tsjs-unified-recursive.js";
import {
  observeTsJsStepwiseRequest,
  readStepwiseEpisodeRecords,
} from "../dist/training/unified-student-converter.js";
import { relationStepContext } from "../dist/training/unified-step-context-builder.js";

function witness(name) {
  return {
    stateRef: `state:${name}`, witnessPathRef: `witness:${name}`, evidenceRefs: [`source:${name}`],
  };
}

function start(maxDepth, outcome = "all", entryDeclarationRef = "A") {
  return createCallGraphCursor("request:graph", { entryDeclarationRef, scopeRefs: ["src"], maxDepth, outcome },
    witness(entryDeclarationRef));
}

function openNext(cursor) {
  const next = nextCallGraphExpansion(cursor);
  assert.ok(next);
  return openCallGraphExpansion(cursor, next.entryRef);
}

function exhausted(cursor) {
  return stopCallGraph(cursor, { reason: "frontier_exhausted", sourceRef: "frontier", receiptRef: null, errorRef: null });
}

function closeScope(cursor) {
  return recordCallGraphScope(cursor, "src", { status: "closed", nextRef: null, enumeratedRefs: ["src"] });
}

function site(caller, name, candidateNames = [name]) {
  return {
    callSiteRelationRef: `site:${caller}:${name}`,
    candidates: candidateNames.map(item => ({
      pendingRelationRef: `relation:${caller}:${item}`,
      bindingCandidateRef: `binding:${caller}:${item}`,
    })),
  };
}

function reported(cursor, caller, sites) {
  return recordCallGraphSites(cursor, { stateRef: `state:${caller}`, receiptRef: `read:${caller}`, sites });
}

function decision(name, kind) {
  return { pendingRelationRef: name, candidateGroupRef: `group:${name}`, decisionReceiptRef: `decision:${name}`,
    stateRef: `state:${name}`, evidenceRefs: [`evidence:${name}`], kind };
}

function confirmed(cursor, caller, callee, depth) {
  const relation = `relation:${caller}:${callee}`;
  const edge = { confirmedEdgeRef: `edge:${caller}:${callee}`, calleeDeclarationRef: callee,
    ...witness(`${caller}-${callee}-${depth}`) };
  const chosen = { ...decision(relation, "true"), stateRef: edge.stateRef, evidenceRefs: edge.evidenceRefs };
  cursor = openCallGraphRelation(cursor, relation, chosen.candidateGroupRef);
  return recordCallGraphOutcome(cursor, { ...chosen, edge: edgeWitness(cursor, edge, chosen.decisionReceiptRef) });
}

function edgeWitness(cursor, edge, receiptRef, callSiteRelationRef = cursor.active?.callSiteRelationRef) {
  const parent = cursor.frontier.find(entry => entry.status === "active");
  return {
    ...edge, receiptRef, callSiteRelationRef, parentWitnessPathRef: parent.witnessPathRef,
    reachedDepth: parent.reachedDepth + 1,
  };
}

test("observe keeps one candidate group pending and a late receipt cannot settle another relation", () => {
  let cursor = reported(openNext(start(1)), "A", [site("A", "B", ["B", "decoy"])]);
  const relation = "relation:A:B";
  const observe = decision(relation, "observe");
  cursor = openCallGraphRelation(cursor, relation, observe.candidateGroupRef);
  assert.throws(() => openCallGraphRelation(cursor, "relation:A:decoy", "group:decoy"), /next pending/);
  cursor = recordCallGraphOutcome(cursor, observe);
  assert.equal(cursor.active.pendingRelationRef, relation);
  assert.equal(cursor.ledgers.relations[0].status, "pending");
  assert.deepEqual(cursor.ledgers.callSites[0].terminalRelationRefs, []);
  assert.equal(cursor.ledgers.edgeOccurrences.length, 0);
  assert.throws(() => closeCallGraphExpansion(cursor), /pending/);
  assert.throws(() => recordCallGraphOutcome(cursor, decision("relation:A:decoy", "false")), /active candidate group/);
  cursor = recordCallGraphOutcome(cursor, decision(relation, "false"));
  assert.equal(nextCallGraphRelation(cursor).pendingRelationRef, "relation:A:decoy");
  const unresolved = decision("relation:A:decoy", "unknown");
  cursor = recordCallGraphOutcome(openCallGraphRelation(cursor, unresolved.pendingRelationRef, unresolved.candidateGroupRef),
    { ...unresolved, reason: "dynamic_undecidable" });
  cursor = exhausted(closeScope(closeCallGraphExpansion(cursor)));
  assert.equal(cursor.ledgers.callSites[0].status, "closed");
  assert.equal(cursor.coverage.status, "complete");
  assert.equal(evaluateCallGraphCursor(cursor), "unknown");
  assert.equal(cursor.gaps[0].kind, "dynamic_undecidable");
});

test("a cycle reuses a settled local judgement and materializes distinct per-depth witnesses", () => {
  let cursor = reported(openNext(start(3)), "A", [site("A", "B")]);
  cursor = closeCallGraphExpansion(confirmed(cursor, "A", "B", 1));
  cursor = reported(openNext(cursor), "B", [site("B", "A")]);
  cursor = closeCallGraphExpansion(confirmed(cursor, "B", "A", 2));
  cursor = openNext(cursor);
  assert.equal(previousCallGraphExpansion(cursor).reachedDepth, 0);
  assert.throws(() => reuseCallGraphExpansion(cursor, []), /every cached edge/);
  const cached = edgeWitness(cursor, {
    ...witness("A-B-1"), confirmedEdgeRef: "edge:A:B", calleeDeclarationRef: "B",
  }, "decision:relation:A:B", "site:A:B");
  assert.throws(() => reuseCallGraphExpansion(cursor, [cached]), /new depth-specific witness/);
  const nextWitness = { ...cached, witnessPathRef: "witness:A-B-3" };
  assert.throws(() => reuseCallGraphExpansion(cursor, [{ ...nextWitness, parentWitnessPathRef: "witness:unrelated" }]),
    /observed parent path/);
  assert.throws(() => reuseCallGraphExpansion(cursor, [{ ...nextWitness, evidenceRefs: ["ev:unrelated"] }]),
    /cached judgement evidence/);
  assert.throws(() => reuseCallGraphExpansion(cursor, [{ ...nextWitness, stateRef: "state:unrelated" }]),
    /cached judgement evidence and state/);
  cursor = reuseCallGraphExpansion(cursor, [nextWitness]);
  cursor = exhausted(closeScope(openNext(closeCallGraphExpansion(cursor))));
  assert.deepEqual(cursor.ledgers.edgeOccurrences.map(edge => [edge.confirmedEdgeRef, edge.reachedDepth]), [
    ["edge:A:B", 1], ["edge:B:A", 2], ["edge:A:B", 3],
  ]);
  assert.deepEqual(cursor.ledgers.edgeOccurrences.filter(edge => edge.confirmedEdgeRef === "edge:A:B")
    .map(edge => edge.witnessPathRef), ["witness:A-B-1", "witness:A-B-3"]);
  assert.deepEqual(cursor.ledgers.depthBoundaries.map(edge => [edge.declarationRef, edge.reachedDepth]), [["B", 3]]);
  assert.equal(cursor.ledgers.relations.length, 2);
  assert.equal(evaluateCallGraphCursor(cursor), "satisfied");
});

test("two sites into the same declaration require distinct paths and retain real boundary evidence", () => {
  let cursor = reported(openNext(start(1)), "A", [site("A", "B"), site("A", "B-again")]);
  cursor = confirmed(cursor, "A", "B", 1);
  const relation = "relation:A:B-again";
  const choice = decision(relation, "true");
  cursor = openCallGraphRelation(cursor, relation, choice.candidateGroupRef);
  const edge = edgeWitness(cursor, {
    confirmedEdgeRef: "edge:A:B-again", calleeDeclarationRef: "B", stateRef: choice.stateRef,
    evidenceRefs: choice.evidenceRefs, witnessPathRef: "witness:A-B-1",
  }, choice.decisionReceiptRef);
  assert.throws(() => recordCallGraphOutcome(cursor, { ...choice, edge }), /new depth-specific witness/);
  cursor = recordCallGraphOutcome(cursor, { ...choice, edge: { ...edge, witnessPathRef: "witness:A-B-again-1" } });
  cursor = closeCallGraphExpansion(cursor);
  cursor = openNext(cursor);
  assert.equal(cursor.ledgers.edgeOccurrences.length, 2);
  assert.equal(cursor.ledgers.depthBoundaries.length, 1);
  assert.deepEqual(cursor.ledgers.depthBoundaries[0].evidenceRefs, ["source:A-B-1"]);
});

test("revisiting a declaration keeps the original failed read attached to the new expansion", () => {
  let cursor = reported(openNext(start(3)), "A", [site("A", "B"), site("A", "X")]);
  cursor = confirmed(cursor, "A", "B", 1);
  const choice = decision("relation:A:X", "execution");
  cursor = recordCallGraphOutcome(openCallGraphRelation(cursor, choice.pendingRelationRef, choice.candidateGroupRef),
    { ...choice, errorRef: "error:read-X" });
  cursor = reported(openNext(closeCallGraphExpansion(cursor)), "B", [site("B", "A")]);
  cursor = openNext(closeCallGraphExpansion(confirmed(cursor, "B", "A", 2)));
  const active = cursor.frontier.find(entry => entry.status === "active");
  cursor = reuseCallGraphExpansion(cursor, [edgeWitness(cursor, {
    ...witness("A-B-1"), witnessPathRef: "witness:A-B-3", confirmedEdgeRef: "edge:A:B", calleeDeclarationRef: "B",
  }, "decision:relation:A:B", "site:A:B")]);
  cursor = exhausted(closeScope(openNext(closeCallGraphExpansion(cursor))));
  assert.deepEqual(cursor.gaps.map(gap => [gap.ownerRef, gap.reachedDepth, gap.receiptRef, gap.errorRef]), [
    ["site:A:X", 0, choice.decisionReceiptRef, "error:read-X"],
    [active.entryRef, 2, choice.decisionReceiptRef, "error:read-X"],
  ]);
  assert.equal(evaluateCallGraphCursor(cursor), "unknown");
});

test("same-depth joins visit the declaration once and retain each incoming edge", () => {
  let cursor = reported(openNext(start(2)), "A", [site("A", "B"), site("A", "C")]);
  cursor = closeCallGraphExpansion(confirmed(confirmed(cursor, "A", "B", 1), "A", "C", 1));
  for (const caller of ["B", "C"]) {
    assert.equal(nextCallGraphExpansion(cursor).declarationRef, caller);
    cursor = reported(openNext(cursor), caller, [site(caller, "D")]);
    cursor = closeCallGraphExpansion(confirmed(cursor, caller, "D", 2));
  }
  cursor = exhausted(closeScope(openNext(cursor)));
  assert.deepEqual(cursor.visited.filter(entry => entry.declarationRef === "D").map(entry => entry.reachedDepth), [2]);
  assert.deepEqual(cursor.ledgers.edgeOccurrences.filter(edge => edge.calleeDeclarationRef === "D")
    .map(edge => edge.witnessPathRef), ["witness:B-D-2", "witness:C-D-2"]);
  assert.deepEqual(cursor.ledgers.depthBoundaries.map(edge => [edge.declarationRef, edge.reachedDepth]), [["D", 2]]);
  assert.equal(evaluateCallGraphCursor(cursor), "satisfied");
});

test("root evaluation separates zero-depth, incomplete scope and one witnessed early result", () => {
  const zero = start(0);
  assert.equal(nextCallGraphExpansion(zero), null);
  assert.deepEqual(zero.ledgers.depthBoundaries[0].evidenceRefs, ["source:A"]);
  assert.equal(evaluateCallGraphCursor(exhausted(closeScope(zero))), "satisfied");
  assert.equal(evaluateCallGraphCursor(exhausted(closeScope(start(0, "one")))), "unmet");
  assert.equal(evaluateCallGraphCursor(exhausted(zero)), "unknown");
  assert.throws(() => exhausted(start(2)), /work remaining/);
  let cursor = reported(openNext(start(3, "one")), "A", [site("A", "B")]);
  cursor = confirmed(cursor, "A", "B", 1);
  cursor = stopCallGraph(cursor, { reason: "one_satisfied", sourceRef: "witness:A-B-1",
    receiptRef: "decision:relation:A:B", errorRef: null });
  assert.equal(cursor.coverage.status, "partial");
  assert.equal(evaluateCallGraphCursor(cursor), "satisfied");
});

test("a coverage gap or execution failure remains distinct from a semantic unknown", () => {
  for (const [kind, reason] of [["coverage", "out_of_scope"], ["execution", "execution_failed"]]) {
    let cursor = reported(openNext(start(2)), "A", [site("A", "B")]);
    const choice = decision("relation:A:B", kind);
    cursor = openCallGraphRelation(cursor, choice.pendingRelationRef, choice.candidateGroupRef);
    cursor = recordCallGraphOutcome(cursor, { ...choice, reason, errorRef: "error:source" });
    cursor = exhausted(closeScope(closeCallGraphExpansion(cursor)));
    assert.equal(cursor.ledgers.relations[0].status, kind);
    assert.equal(cursor.ledgers.relations[0].unknownReason, null);
    assert.equal(cursor.ledgers.callSites[0].status, "incomplete");
    assert.equal(cursor.gaps[0].kind, reason);
    assert.equal(evaluateCallGraphCursor(cursor), "unknown");
  }
});

test("failed scope and resource stop retain their actual owning gaps", () => {
  let cursor = start(0);
  assert.throws(() => recordCallGraphScope(cursor, "src", { status: "failed", nextRef: null, enumeratedRefs: [] }),
    /failure.*receipt/);
  cursor = recordCallGraphScope(cursor, "src", { status: "failed", nextRef: null, enumeratedRefs: [],
    stateRef: "state:scope", receiptRef: "receipt:scope", errorRef: "error:enumeration" });
  cursor = exhausted(cursor);
  assert.equal(cursor.coverage.failedCount, 1);
  assert.equal(cursor.gaps[0].ownerRef, cursor.ledgers.scope[0].cursorRef);
  assert.equal(cursor.gaps[0].errorRef, "error:enumeration");
  assert.equal(cursor.gaps[0].receiptRef, "receipt:scope");
  assert.equal(evaluateCallGraphCursor(cursor), "unknown");
  cursor = reported(openNext(start(2)), "A", [site("A", "B")]);
  cursor = confirmed(cursor, "A", "B", 1);
  const expansion = cursor.frontier.find(entry => entry.status === "active");
  cursor = stopCallGraph(cursor, { reason: "budget_exhausted", sourceRef: expansion.entryRef,
    receiptRef: null, errorRef: "error:budget" });
  assert.equal(cursor.ledgers.edgeOccurrences.length, 1);
  assert.equal(cursor.gaps[0].kind, "budget_exhausted");
  assert.equal(cursor.gaps[0].ownerRef, expansion.entryRef);
  assert.equal(cursor.gaps[0].errorRef, "error:budget");
  assert.equal(evaluateCallGraphCursor(cursor), "unknown");
  const pending = start(2);
  const scope = pending.ledgers.scope[0];
  const enumerationStop = stopCallGraph(pending, { reason: "budget_exhausted", sourceRef: scope.cursorRef,
    receiptRef: "receipt:partial-enumeration", errorRef: "error:budget" });
  assert.deepEqual([enumerationStop.gaps[0].ownerRef, enumerationStop.gaps[0].reachedDepth],
    [scope.cursorRef, null]);
});

test("a witnessed one remains satisfied after natural exhaustion with an unrelated unknown", () => {
  let cursor = reported(openNext(start(1, "one")), "A", [site("A", "B"), site("A", "X")]);
  cursor = confirmed(cursor, "A", "B", 1);
  const choice = decision("relation:A:X", "unknown");
  cursor = recordCallGraphOutcome(openCallGraphRelation(cursor, choice.pendingRelationRef, choice.candidateGroupRef),
    { ...choice, reason: "dynamic_undecidable" });
  cursor = exhausted(closeScope(openNext(closeCallGraphExpansion(cursor))));
  assert.equal(evaluateCallGraphCursor(cursor), "satisfied");
});

test("a related unclosed or failed candidate blocks one on the whole requested path", () => {
  for (const [kind, reason] of [["coverage", "coverage_incomplete"], ["execution", "execution_failed"]]) {
    let cursor = reported(openNext(start(2, "one")), "A", [site("A", "B", ["B", "decoy"])]);
    cursor = confirmed(cursor, "A", "B", 1);
    const early = { reason: "one_satisfied", sourceRef: "witness:A-B-1",
      receiptRef: "decision:relation:A:B", errorRef: null };
    assert.throws(() => stopCallGraph(cursor, early), /requested witness/);
    const choice = decision("relation:A:decoy", kind);
    cursor = recordCallGraphOutcome(openCallGraphRelation(cursor, choice.pendingRelationRef, choice.candidateGroupRef),
      { ...choice, reason, errorRef: "error:read-decoy" });
    assert.throws(() => stopCallGraph(cursor, early), /requested witness/);
    cursor = reported(openNext(closeCallGraphExpansion(cursor)), "B", [site("B", "Y")]);
    cursor = confirmed(cursor, "B", "Y", 2);
    assert.throws(() => stopCallGraph(cursor, { ...early, sourceRef: "witness:B-Y-2",
      receiptRef: "decision:relation:B:Y" }), /requested witness/);
    cursor = exhausted(closeScope(openNext(closeCallGraphExpansion(cursor))));
    assert.equal(evaluateCallGraphCursor(cursor), "unknown");
  }
});

const relationPackage = process.env.NN_CODE_TEST_TSJS_PACKAGE;

test("continuation rejects a candidate group from another pending call", async () => {
  const { restoreCallGraphCursor } = await import("../dist/adapters/tsjs-call-graph-continuation.js");
  const root = witness("A");
  let cursor = reported(openNext(start(2)), "A", [site("A", "B"), site("A", "X")]);
  const selected = decision("relation:A:B", "observe");
  cursor = openCallGraphRelation(cursor, selected.pendingRelationRef, selected.candidateGroupRef);
  const runtime = {
    acceptedRoot: { requestId: cursor.requestRef, rootFrameId: "frame:root", rootGoal: cursor.request },
    stopReason: "step_boundary",
    stop: null,
    remainingRequirements: [{ frameId: "frame:root", conditionId: selected.pendingRelationRef }],
    states: new Set([root.stateRef]),
    evidence: new Set(root.evidenceRefs),
    receipts: new Map([["read:A", {
      stateRef: root.stateRef, kind: "source", expansionRef: "request:graph:expansion:0:A",
      declarationRef: "A", sites: [site("A", "B"), site("A", "X")],
    }]]),
    witnesses: new Map([[root.witnessPathRef, { ...root, declarationRef: "A", reachedDepth: 0, edge: null }]]),
    groups: new Map([
      [selected.candidateGroupRef, { pendingRelationRef: selected.pendingRelationRef, callSiteRelationRef: "site:A:B" }],
      ["group:wrong", { pendingRelationRef: "relation:A:X", callSiteRelationRef: "site:A:X" }],
    ]),
    errors: new Set(),
    scope: [{ scopeRef: "src", cursorRef: "request:graph:scope:0", status: "open", enumeratedRefs: [], nextRef: null }],
  };
  assert.deepEqual(restoreCallGraphCursor(JSON.parse(JSON.stringify(cursor)), runtime), cursor);
  assert.throws(() => restoreCallGraphCursor({
    ...cursor, active: { ...cursor.active, candidateGroupRef: "group:wrong" },
  }, runtime), /candidate group/);
  assert.throws(() => restoreCallGraphCursor(cursor, { ...runtime, remainingRequirements: [] }), /remaining requirements/);
  assert.throws(() => restoreCallGraphCursor(start(2), { ...runtime, remainingRequirements: [] }), /source observation/);
  const observed = recordCallGraphOutcome(cursor, selected);
  runtime.states.add(selected.stateRef);
  for (const ref of selected.evidenceRefs) runtime.evidence.add(ref);
  runtime.receipts.set(selected.decisionReceiptRef, {
    kind: "observe", candidateGroupRef: selected.candidateGroupRef, stateRef: selected.stateRef,
    evidenceRefs: selected.evidenceRefs,
  });
  assert.deepEqual(restoreCallGraphCursor(observed, runtime), observed);
  assert.throws(() => restoreCallGraphCursor(cursor, runtime), /decision receipt/);
  const falseDecision = { ...selected, kind: "false", decisionReceiptRef: "decision:after-observe", evidenceRefs: [] };
  const afterObserve = recordCallGraphOutcome(observed, falseDecision);
  const falseRuntime = { ...runtime, remainingRequirements: [], receipts: new Map(runtime.receipts) };
  falseRuntime.receipts.set(falseDecision.decisionReceiptRef, {
    kind: "false", candidateGroupRef: selected.candidateGroupRef, stateRef: selected.stateRef, evidenceRefs: [],
  });
  assert.deepEqual(restoreCallGraphCursor(afterObserve, falseRuntime), afterObserve);
  const unresolved = { ...selected, kind: "unknown", reason: "dynamic_undecidable" };
  runtime.states.add(unresolved.stateRef);
  for (const ref of unresolved.evidenceRefs) runtime.evidence.add(ref);
  runtime.receipts.set(unresolved.decisionReceiptRef, {
    kind: "unknown", candidateGroupRef: unresolved.candidateGroupRef, stateRef: unresolved.stateRef,
    evidenceRefs: unresolved.evidenceRefs, reason: unresolved.reason,
  });
  runtime.remainingRequirements = [];
  const partial = recordCallGraphOutcome(cursor, unresolved);
  assert.deepEqual(restoreCallGraphCursor(JSON.parse(JSON.stringify(partial)), runtime), partial);
  const withoutGap = structuredClone(partial);
  withoutGap.ledgers.callSites[0].gapRefs = [];
  withoutGap.gaps = [];
  assert.throws(() => restoreCallGraphCursor(withoutGap, runtime), /lacks its original gap/);
});

test("continuation keeps the original scope failure and budget stop without accepting invented gaps", async () => {
  const { restoreCallGraphCursor } = await import("../dist/adapters/tsjs-call-graph-continuation.js");
  const root = witness("A");
  const initial = start(0);
  const scopeCursorRef = "request:graph:scope:0";
  const runtime = {
    acceptedRoot: { requestId: initial.requestRef, rootFrameId: "frame:root", rootGoal: initial.request },
    stopReason: "no_remaining_work", stop: { reason: "frontier_exhausted", sourceRef: "frontier",
      receiptRef: null, errorRef: null },
    remainingRequirements: [], states: new Set([root.stateRef]), evidence: new Set(root.evidenceRefs),
    receipts: new Map(), witnesses: new Map([[root.witnessPathRef, {
      ...root, declarationRef: "A", reachedDepth: 0, edge: null,
    }]]), groups: new Map(), errors: new Set(["error:scope"]),
  };
  const scope = { scopeRef: "src", cursorRef: scopeCursorRef, status: "failed", nextRef: null, enumeratedRefs: [] };
  const failure = { kind: "scope_failure", scopeCursorRef, stateRef: root.stateRef, errorRef: "error:scope" };
  const failureRef = "receipt:scope";
  const failed = exhausted(recordCallGraphScope(initial, "src", { ...scope, ...failure, receiptRef: failureRef }));
  const failureRuntime = { ...runtime, scope: [scope], receipts: new Map([[failureRef, failure]]) };
  assert.deepEqual(restoreCallGraphCursor(failed, failureRuntime), failed);
  const omitted = { ...failed, gaps: [] };
  assert.throws(() => restoreCallGraphCursor({ ...omitted, coverage: callGraphCoverage(omitted) }, failureRuntime),
    /scope failure/);
  const invented = { ...failed, gaps: [...failed.gaps, {
    ...failed.gaps[0], gapRef: "forged", kind: "coverage_incomplete", terminal: false,
  }] };
  assert.throws(() => restoreCallGraphCursor({ ...invented, coverage: callGraphCoverage(invented) }, failureRuntime),
    /unreferenced gap/);
  const stop = { reason: "budget_exhausted", sourceRef: initial.requestRef, receiptRef: null, errorRef: null };
  const budgetRuntime = { ...runtime, stopReason: "budget", stop, scope: [{ ...scope, status: "open" }] };
  const stopped = stopCallGraph(initial, stop);
  assert.deepEqual(restoreCallGraphCursor(stopped, budgetRuntime), stopped);
  const relocated = stopCallGraph(initial, { ...stop, sourceRef: initial.frontier[0].entryRef });
  assert.throws(() => restoreCallGraphCursor(relocated, budgetRuntime), /runtime stop/);
  const altered = { ...stopped, gaps: stopped.gaps.map(gap => ({ ...gap, terminal: true, stateRef: root.stateRef })) };
  assert.throws(() => restoreCallGraphCursor({ ...altered, coverage: callGraphCoverage(altered) }, budgetRuntime),
    /stopped work lacks its runtime gap/);
});

async function verifySavedModelGraph(t, language) {
  const { restoreCallGraphCursor } = await import("../dist/adapters/tsjs-call-graph-continuation.js");
  const sourceRoot = await mkdtemp(join(tmpdir(), "nn-model-graph-cursor-"));
  t.after(() => rm(sourceRoot, { recursive: true, force: true }));
  const packagePath = join(sourceRoot, "candidate-package.json");
  const manifest = JSON.parse(await readFile(relationPackage, "utf8"));
  for (const ref of ["thresholdsRef", "missingModeTableRef", "slotMapRef"]) {
    if (manifest.resources[ref] !== undefined) {
      manifest.resources[ref] = resolve(dirname(relationPackage), manifest.resources[ref]);
    }
  }
  await writeFile(packagePath, JSON.stringify(manifest));
  const runRelation = createTsJsUnifiedMultiStepRunner(packagePath);
  const extension = language === "typescript" ? "ts" : "js";
  const entryFile = `entry.${extension}`;
  const middleFile = `middle.${extension}`;
  const leafFile = `leaf.${extension}`;
  const files = {
    [entryFile]: 'import { branch } from "./middle.js";\nexport function root() { return branch(); }\nexport function sibling() { return 2; }\n',
    [middleFile]: 'import { leaf } from "./leaf.js";\nexport function branch() { return leaf(); }\n',
    [leafFile]: "export function leaf() { return 42; }\n",
  };
  for (const [filename, source] of Object.entries(files)) await writeFile(join(sourceRoot, filename), source);
  // Raw locator and target candidates for the approved anchored relation
  // consumer. No actual relation verdict is provided to the model.
  const root = `decl:${entryFile}#top:root`;
  const branch = `decl:${middleFile}#top:branch`;
  const leaf = `decl:${leafFile}#top:leaf`;
  const observedSites = {
    [root]: { callerFile: entryFile, targetFile: middleFile, candidate: "branch" },
    [branch]: { callerFile: middleFile, targetFile: leafFile, candidate: "leaf" },
  };
  const requestedFiles = Object.keys(files).sort();
  let cursor = createCallGraphCursor("request:graph", {
    entryDeclarationRef: root, scopeRefs: ["."], maxDepth: 2, outcome: "all",
  }, witness(root));
  const captures = [];
  const rootSource = await readFile(join(sourceRoot, entryFile), "utf8");
  assert.match(rootSource, /export function root\(\)/);
  const entryWitness = witness(root);
  const runtime = {
    acceptedRoot: { requestId: "request:graph", rootFrameId: "frame:root", rootGoal: cursor.request },
    stopReason: "step_boundary",
    stop: null,
    remainingRequirements: [],
    states: new Set([entryWitness.stateRef]),
    evidence: new Set(entryWitness.evidenceRefs),
    receipts: new Map(),
    witnesses: new Map([[entryWitness.witnessPathRef, {
      ...entryWitness, declarationRef: root, reachedDepth: 0, edge: null,
    }]]),
    groups: new Map(),
    errors: new Set(),
    scope: [{ scopeRef: ".", cursorRef: "request:graph:scope:0", status: "open", enumeratedRefs: [], nextRef: null }],
  };
  const checkpoint = join(sourceRoot, "graph-continuation.json");
  const observations = [];
  while (nextCallGraphExpansion(cursor) !== null) {
    const next = nextCallGraphExpansion(cursor);
    cursor = openNext(cursor);
    if (next.remainingDepth === 0) continue;
    const { callerFile, targetFile, candidate } = observedSites[next.declarationRef];
    const callerLine = files[callerFile].split("\n")[1];
    const call = `${candidate}()`;
    const col = callerLine.indexOf(call) + 1;
    const callSiteRef = `call:${callerFile}@2:${col}-2:${col + call.length}`;
    const occurrence = { ...site(next.declarationRef, candidate), callSiteRelationRef: callSiteRef };
    const [{ pendingRelationRef }] = occurrence.candidates;
    const requestedDeclaration = {
      declarationRef: `decl:${targetFile}#top:${candidate}`, moduleRef: `module:${targetFile}`,
      name: candidate, role: "export", kind: "function", evidenceRefs: [],
    };
    const family = { sourceGroup: "graph-known-source", language, semanticStratum: "module_export",
      partition: "LIVE", derivationFamily: "graph-known-source" };
    const requestRef = `request:graph:${next.declarationRef}`;
    const bridge = await observeTsJsStepwiseRequest({
      ...family, sampleId: requestRef, entryFile: callerFile, route: "lexical",
      request: { requestRef, requestedDeclaration, relationObligation: { requestRef, pendingRelationRef, callSiteRef, calleeName: null } },
      stepId: "step:0", fromStepId: null, remainingObligations: [],
      localCandidateCursor: { pendingRelationRef, state: "closed", evidenceRefs: [] },
      producerRequest: { repo: sourceRoot, language, scope: ["."], files: Object.keys(files) },
    });
    assert.ok(bridge.record, bridge.reasons.join("; "));
    const episodes = readStepwiseEpisodeRecords(family, [bridge.record]);
    const sourceRead = episodes[0].receipts[0];
    assert.equal(sourceRead.outcome, "success");
    observations.push({
      declarationRef: next.declarationRef, receiptRef: sourceRead.receiptId,
      sites: [{ callSiteRelationRef: callSiteRef, candidates: [{
        bindingCandidateRef: relationStepContext(episodes[0]).candidateGroup.candidates
          .find(item => item.optionSemantics === "judge=true").bindingProjection?.symbolRef ?? null,
        episode: episodes[0],
      }] }],
    });
    runtime.receipts.set(sourceRead.receiptId, {
      stateRef: next.stateRef, kind: "source", expansionRef: next.entryRef,
      declarationRef: next.declarationRef, sites: [occurrence],
    });
    cursor = recordCallGraphSites(cursor, {
      stateRef: next.stateRef, receiptRef: sourceRead.receiptId, sites: [occurrence],
    });
    const request = {
      requestId: requestRef, episodes, grantedEffects: ["read_only"],
      executor: createTsJsFileBackedStepExecutor({ sourceRoot, files: Object.keys(files) }),
    };
    if (next.reachedDepth === 1) {
      await rename(packagePath, `${packagePath}.withheld`);
      await assert.rejects(runTsJsUnifiedMultiStepDecision({ ...request, packagePath }), { code: "MODEL_NOT_FOUND" });
    }
    const result = await runRelation({
      ...request,
      onStepSelection(capture) {
        const groupRef = capture.context.candidateGroup.candidateGroupRef;
        runtime.groups.set(groupRef, { pendingRelationRef, callSiteRelationRef: callSiteRef });
        cursor = openCallGraphRelation(cursor, pendingRelationRef, groupRef);
        captures.push(capture.chosen);
      },
    });
    assert.equal(result.modelBinding.packageRef, packagePath);
    assert.equal(result.modelBinding.version, manifest.version);
    assert.equal(result.rootCompletion.queryCompletion, "complete_true", JSON.stringify(result.rootCompletion));
    const chosen = captures.at(-1);
    assert.equal(result.steps[0].candidateChoice.candidateRef, chosen.candidateRef);
    assert.equal(result.steps[0].candidateChoice.score, chosen.score);
    const execution = result.steps[0].executionReceipt;
    assert.equal(execution.action, "submit_terminal_judgement");
    assert.equal(execution.terminalJudgement, "judge=true");
    const depth = next.reachedDepth + 1;
    const sourceEvidence = result.rootCompletion.evidenceRefs;
    for (const state of result.recursiveGoal.report.states) runtime.states.add(state.id);
    for (const observed of result.recursiveGoal.report.evidence) {
      if (observed.validity === "valid") runtime.evidence.add(observed.id);
    }
    assert.ok(sourceEvidence.every(ref => runtime.evidence.has(ref)), "result evidence must resolve in runtime");
    const candidateGroupRef = cursor.active.candidateGroupRef;
    runtime.receipts.set(execution.receiptId, {
      stateRef: execution.postStateRef, kind: "true", candidateGroupRef, evidenceRefs: sourceEvidence,
    });
    const parentPath = runtime.witnesses.get(next.witnessPathRef);
    assert.equal(parentPath.declarationRef, next.declarationRef);
    assert.equal(parentPath.reachedDepth, depth - 1);
    const witnessPathRef = `witness:${next.witnessPathRef}:${callSiteRef}:${depth}`;
    const confirmedEdgeRef = `edge:${callSiteRef}:${requestedDeclaration.declarationRef}`;
    runtime.witnesses.set(witnessPathRef, {
      witnessPathRef, stateRef: execution.postStateRef, evidenceRefs: sourceEvidence,
      declarationRef: requestedDeclaration.declarationRef, reachedDepth: depth,
      edge: { confirmedEdgeRef, parentWitnessPathRef: next.witnessPathRef, receiptRef: execution.receiptId,
        callSiteRelationRef: callSiteRef },
    });
    cursor = recordCallGraphOutcome(cursor, {
      kind: "true", pendingRelationRef, candidateGroupRef,
      decisionReceiptRef: execution.receiptId, stateRef: execution.postStateRef, evidenceRefs: sourceEvidence,
      edge: edgeWitness(cursor, { confirmedEdgeRef,
        calleeDeclarationRef: requestedDeclaration.declarationRef, stateRef: execution.postStateRef,
        witnessPathRef, evidenceRefs: sourceEvidence }, execution.receiptId),
    });
    cursor = closeCallGraphExpansion(cursor);
    if (depth === 1) {
      await writeFile(checkpoint, JSON.stringify(cursor));
      const saved = JSON.parse(await readFile(checkpoint, "utf8"));
      const missingReceipt = new Map(runtime.receipts);
      missingReceipt.delete(execution.receiptId);
      assert.throws(() => restoreCallGraphCursor(saved, { ...runtime, receipts: missingReceipt }), /execution receipt/);
      assert.throws(() => restoreCallGraphCursor(saved, { ...runtime, stopReason: "budget" }), /runtime stop reason/);
      assert.throws(() => restoreCallGraphCursor({
        ...saved, coverage: { ...saved.coverage, status: "complete" },
      }, runtime), /coverage differs/);
      const wrongWitness = new Map(runtime.witnesses);
      const firstEdge = wrongWitness.get(witnessPathRef);
      wrongWitness.set(witnessPathRef, { ...firstEdge, edge: { ...firstEdge.edge, parentWitnessPathRef: "witness:other" } });
      assert.throws(() => restoreCallGraphCursor(saved, { ...runtime, witnesses: wrongWitness }), /edge occurrence/);
      cursor = restoreCallGraphCursor(saved, runtime);
      assert.equal(nextCallGraphExpansion(cursor).declarationRef, branch);
    }
  }
  const observedFiles = (await readdir(sourceRoot)).filter(filename => requestedFiles.includes(filename)).sort();
  assert.deepEqual(observedFiles, requestedFiles);
  const incomplete = exhausted(recordCallGraphScope(cursor, ".", {
    status: "open", nextRef: middleFile, enumeratedRefs: observedFiles.filter(file => file !== middleFile),
  }));
  assert.equal(incomplete.ledgers.edgeOccurrences.length, 2);
  assert.equal(evaluateCallGraphCursor(incomplete), "unknown");
  cursor = exhausted(recordCallGraphScope(cursor, ".", {
    status: "closed", nextRef: null, enumeratedRefs: observedFiles,
  }));
  runtime.scope = [{
    scopeRef: ".", cursorRef: "request:graph:scope:0", status: "closed", enumeratedRefs: observedFiles, nextRef: null,
  }];
  runtime.stopReason = "no_remaining_work";
  runtime.stop = { reason: "frontier_exhausted", sourceRef: "frontier", receiptRef: null, errorRef: null };
  const final = JSON.parse(JSON.stringify(cursor));
  assert.deepEqual(restoreCallGraphCursor(final, runtime), cursor);
  final.ledgers.depthBoundaries[0].evidenceRefs = entryWitness.evidenceRefs;
  assert.throws(() => restoreCallGraphCursor(final, runtime), /depth boundary differs/);
  assert.deepEqual(cursor.ledgers.depthBoundaries.map(row => [row.declarationRef, row.reachedDepth]), [[leaf, 2]]);
  assert.deepEqual(captures.map(choice => choice.candidateRef), ["c:judge:true", "c:judge:true"]);
  assert.deepEqual(cursor.ledgers.edgeOccurrences.map(edge => [
    edge.parentDeclarationRef, edge.calleeDeclarationRef, edge.reachedDepth,
  ]), [[root, branch, 1], [branch, leaf, 2]]);
  assert.ok(cursor.ledgers.edgeOccurrences.every(edge => edge.receiptRef && edge.evidenceRefs.length > 0));
  for (const edge of cursor.ledgers.edgeOccurrences) {
    const path = runtime.witnesses.get(edge.witnessPathRef);
    assert.deepEqual([path.declarationRef, path.reachedDepth, path.edge.receiptRef],
      [edge.calleeDeclarationRef, edge.reachedDepth, edge.receiptRef]);
  }
  assert.equal(evaluateCallGraphCursor(cursor), "satisfied");
  t.diagnostic(JSON.stringify({
    captures, paths: [...runtime.witnesses.values()], edgeOccurrences: cursor.ledgers.edgeOccurrences,
  }));

  const { runTsJsObservedCallGraph } = await import("../dist/adapters/tsjs-observed-call-graph.js");
  const rootRequest = {
    requestId: "request:graph:single-root", graph: cursor.request, repo: sourceRoot, entryFile, packagePath, entryWitness,
    scopeProofs: [{ scopeRef: ".", enumeratedRefs: observedFiles }],
    observations,
  };
  const choices = [];
  const runQuery = { ...rootRequest, onStepSelection: capture => choices.push(capture.chosen) };
  await assert.rejects(runTsJsObservedCallGraph(runQuery), { code: "MODEL_NOT_FOUND" });
  assert.equal(choices.length, 0);
  await rename(`${packagePath}.withheld`, packagePath);
  const [firstObservation, ...otherObservations] = observations;
  const [firstSite] = firstObservation.sites;
  const [firstCandidate] = firstSite.candidates;
  const withFirst = (observation) => [observation, ...otherObservations];
  for (const wrongCaller of [`decl:${entryFile}#top:absent`, `decl:${entryFile}#top:sibling`]) {
    await assert.rejects(runTsJsObservedCallGraph({
      ...runQuery, graph: { ...rootRequest.graph, entryDeclarationRef: wrongCaller },
      observations: withFirst({ ...firstObservation, declarationRef: wrongCaller }),
    }), /caller declaration/);
  }
  await assert.rejects(runTsJsObservedCallGraph({
    ...runQuery, observations: withFirst({ ...firstObservation, sites: [{
      ...firstSite, candidates: [{ ...firstCandidate, bindingCandidateRef: null }],
    }] }),
  }), /binding candidate/);
  await assert.rejects(runTsJsObservedCallGraph({
    ...runQuery, observations: withFirst({ ...firstObservation, sites: [{
      ...firstSite, candidates: [{ ...firstCandidate, episode: {
        ...firstCandidate.episode, requestedDeclaration: {
          ...firstCandidate.episode.requestedDeclaration, declarationRef: `decl:${leafFile}#top:leaf`,
        },
      } }],
    }] }),
  }), /target declaration/);
  await assert.rejects(runTsJsObservedCallGraph({
    ...runQuery, observations: withFirst({ ...firstObservation, receiptRef: "fake-terminal", sites: [{
      ...firstSite, candidates: [{ ...firstCandidate, episode: {
        ...firstCandidate.episode, receipts: [...firstCandidate.episode.receipts, {
          receiptId: "fake-terminal", action: "submit_terminal_judgement", origin: "model_execution",
          outcome: "success", result: null, evidenceRefs: [],
        }],
      } }],
    }] }),
  }), /source receipt/);
  await assert.rejects(runTsJsObservedCallGraph({
    ...runQuery, graph: { ...rootRequest.graph, scopeRefs: ["outside"] },
    scopeProofs: [{ scopeRef: "outside", enumeratedRefs: ["outside/only.ts"] }],
  }), /SOURCE_OUTSIDE_SCOPE/);
  await assert.rejects(runTsJsObservedCallGraph({
    ...runQuery, graph: { ...rootRequest.graph, maxDepth: 0, scopeRefs: ["outside"] }, observations: [],
    scopeProofs: [{ scopeRef: "outside", enumeratedRefs: ["outside/only.ts"] }],
  }), /SOURCE_OUTSIDE_SCOPE/);
  assert.equal(choices.length, 0);

  const unobserved = `unobserved.${extension}`;
  await writeFile(join(sourceRoot, unobserved), "export function notObserved() { return 33; }\n");
  const result = await runTsJsObservedCallGraph({
    ...runQuery, observations: withFirst({ ...firstObservation, sites: [{
      ...firstSite, candidates: [{ ...firstCandidate, episode: {
        ...firstCandidate.episode, coverage: {
          ...firstCandidate.episode.coverage, coveredModules: [...requestedFiles, unobserved],
        },
      } }],
    }] }),
  });
  assert.equal(result.kind, "run_result", JSON.stringify(result));
  const { report, acceptedRoot } = result;
  assert.equal(acceptedRoot.requestId, rootRequest.requestId);
  const rootFrame = report.frames.find(frame => frame.frameId === acceptedRoot.rootFrameId);
  const calls = report.atomicResults;
  assert.equal(calls.length, 2, JSON.stringify({ control: report.control, errors: report.errors }));
  assert.ok(report.frames.filter(frame => calls.some(call => call.frameId === frame.frameId))
    .every(frame => frame.parentFrameId === rootFrame.frameId));
  assert.ok(observations.every(observation => report.evidence.some(item =>
    item.id === observation.receiptRef && item.payload.kind === "source"
    && item.payload.declarationRef === observation.declarationRef)));
  assert.ok(rootFrame.cursor.visited.filter(expansion => expansion.receiptRef !== null).every(expansion =>
    report.evidence.some(item => item.id === expansion.receiptRef && item.stateRef === expansion.stateRef)));
  assert.deepEqual(calls.map(call => call.sourceResult.value.candidateChoice.candidateRef),
    choices.map(choice => choice.candidateRef));
  assert.deepEqual(calls.map(call => call.sourceResult.value.candidateChoice.score), choices.map(choice => choice.score));
  assert.deepEqual(choices.map(choice => choice.candidateRef), ["c:judge:true", "c:judge:true"]);
  const child = report.frames.find(frame => frame.frameId === calls[1].frameId);
  assert.equal(child.goal.parentStateRef, calls[0].observedStateRef);
  const firstWitness = rootFrame.cursor.ledgers.edgeOccurrences[0];
  assert.equal(child.goal.parentWitnessPathRef, firstWitness.witnessPathRef);
  assert.equal(firstWitness.receiptRef, calls[0].sourceResult.value.executionReceipt.receiptId);
  assert.deepEqual(rootFrame.cursor.ledgers.depthBoundaries.map(row => [row.declarationRef, row.reachedDepth]), [[leaf, 2]]);
  assert.deepEqual(rootFrame.cursor.ledgers.edgeOccurrences.map(edge => [edge.parentDeclarationRef, edge.calleeDeclarationRef]),
    [[root, branch], [branch, leaf]]);
  assert.ok(rootFrame.cursor.ledgers.edgeOccurrences.every(edge => edge.evidenceRefs.every(ref =>
    report.evidence.some(evidence => evidence.id === ref && evidence.validity === "valid"))));
  for (const [index, edge] of rootFrame.cursor.ledgers.edgeOccurrences.entries()) {
    const expectedFile = [middleFile, leafFile][index];
    const confirmation = report.evidence.find(evidence => edge.evidenceRefs.includes(evidence.id) && evidence.payload.kind === "confirmation");
    assert.equal(confirmation?.payload.confirmation.reason, null);
    assert.equal(confirmation.payload.confirmation.target.file, expectedFile);
    assert.equal(confirmation.payload.confirmation.directImport.moduleFile, expectedFile);
    assert.ok(confirmation.payload.confirmation.reads.every(read => read.file !== unobserved));
  }
  assert.equal(evaluateCallGraphCursor(rootFrame.cursor), "unknown");
  assert.equal(report.control.stopReason, "fatal_error");
  assert.ok(report.errors.some(error => error.source.category === "derivation_closed"));
  t.diagnostic(JSON.stringify({ root: acceptedRoot.requestId, control: report.control,
    receipts: calls.map(call => call.sourceResult.value.executionReceipt),
    coverage: rootFrame.cursor.coverage, boundaries: rootFrame.cursor.ledgers.depthBoundaries }));

  const partial = await runTsJsObservedCallGraph({
    ...rootRequest, requestId: "request:graph:partial", observations: observations.slice(0, 1),
  });
  assert.equal(partial.kind, "run_result", JSON.stringify(partial));
  const partialCursor = partial.report.frames.find(frame => frame.frameId === partial.acceptedRoot.rootFrameId).cursor;
  assert.equal(partial.report.atomicResults.length, 1);
  assert.equal(partialCursor.ledgers.edgeOccurrences.length, 1);
  assert.equal(nextCallGraphExpansion(partialCursor).declarationRef, branch);
  assert.deepEqual(partialCursor.frontier.filter(entry => entry.status === "pending").map(entry => entry.declarationRef),
    [branch]);
  assert.equal(evaluateCallGraphCursor(partialCursor), "unknown");

  if (language === "typescript") {
    const [importLine, callerLine] = files[entryFile].split("\n");
    const parameterPrefix = "export function root(x = ";
    const paddedParameter = parameterPrefix.padEnd(callerLine.indexOf("branch()")) + "branch()) {}";
    for (const [name, source, caller] of [
      ["renamed", files[entryFile].replace("function root()", "function rout()"), "rout"],
      ["parameter", `${importLine}\n${paddedParameter}\n`, null],
    ]) {
      const changedSources = [];
      const movedCall = await runTsJsObservedCallGraph({
        ...rootRequest, requestId: `request:graph:caller-${name}`, observations: [firstObservation],
        onStepSelection: capture => {
          changedSources.push(capture.chosen.candidateRef);
          writeFileSync(join(sourceRoot, entryFile), source);
        },
      }).finally(() => writeFile(join(sourceRoot, entryFile), files[entryFile]));
      assert.equal(movedCall.kind, "run_result", JSON.stringify(movedCall));
      assert.deepEqual(changedSources, ["c:judge:true"]);
      const movedCursor = movedCall.report.frames.find(frame => frame.frameId === movedCall.acceptedRoot.rootFrameId).cursor;
      assert.deepEqual(movedCursor.ledgers.edgeOccurrences, []);
      const movedProof = movedCall.report.evidence.find(item => item.payload.kind === "confirmation");
      assert.equal(movedProof.payload.confirmation.reason, "caller_declaration_unconfirmed");
      assert.equal(movedProof.payload.confirmation.caller?.name ?? null, caller);
    }

    const sourcePath = join(sourceRoot, entryFile);
    const backupPath = `${sourcePath}.saved`;
    const noSource = await runTsJsObservedCallGraph({
      ...rootRequest, requestId: "request:graph:unreadable-caller", observations: [firstObservation],
      onStepSelection: () => {
        renameSync(sourcePath, backupPath);
        mkdirSync(sourcePath);
      },
    }).finally(async () => {
      await rm(sourcePath, { recursive: true });
      await rename(backupPath, sourcePath);
    });
    assert.equal(noSource.kind, "run_result", JSON.stringify(noSource));
    assert.equal(noSource.report.atomicResults[0]?.sourceResult?.value?.candidateChoice?.candidateRef, "c:judge:true");
    const noSourceCursor = noSource.report.frames.find(frame => frame.frameId === noSource.acceptedRoot.rootFrameId).cursor;
    assert.deepEqual(noSourceCursor.ledgers.edgeOccurrences, []);
    assert.equal(noSourceCursor.gaps[0].kind, "coverage_incomplete");
    const noSourceProof = noSource.report.evidence.find(item => item.payload.kind === "confirmation").payload.confirmation;
    assert.equal(noSourceProof.reason, "compiler_confirmation_failed");
    const failedRead = noSourceProof.reads.find(row => row.file === entryFile);
    assert.equal(failedRead.outcome, "failed");
    assert.ok(failedRead.diagnostics.some(diagnostic => diagnostic.includes("EISDIR")));
  }

  const entryOnly = await runTsJsObservedCallGraph({
    ...rootRequest, requestId: "request:graph:entry-only", observations: [],
    graph: { ...rootRequest.graph, maxDepth: 0 },
  });
  assert.equal(entryOnly.kind, "run_result", JSON.stringify(entryOnly));
  assert.equal(entryOnly.report.atomicResults.length, 0);
  const entryFrame = entryOnly.report.frames.find(frame => frame.frameId === entryOnly.acceptedRoot.rootFrameId);
  assert.deepEqual(entryFrame.cursor.ledgers.depthBoundaries.map(row => [row.declarationRef, row.reachedDepth]), [[root, 0]]);
  assert.ok(entryOnly.report.evidence.some(item => item.payload.kind === "entry"
    && item.payload.declaration.file === entryFile && item.payload.declaration.name === "root"));
}

for (const language of ["typescript", "javascript"]) {
  test(`a ${language} traversal keeps its saved model binding from the first confirmed hop to the second`, {
    skip: !relationPackage && "requires a saved TS/JS model package",
  }, t => verifySavedModelGraph(t, language));
}

test("a traversal preserves the model decision but does not visit an edge with a different direct import", {
  skip: !relationPackage && "requires a saved TS/JS model package",
}, async t => {
  const { runTsJsObservedCallGraph } = await import("../dist/adapters/tsjs-observed-call-graph.js");
  const repo = await mkdtemp(join(tmpdir(), "nn-code-call-graph-import-"));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const entryFile = "entry.ts";
  const targetFile = "primary/index.ts";
  const files = [entryFile, targetFile, "primary.native.ts"];
  await mkdir(join(repo, "primary"));
  await writeFile(join(repo, entryFile), 'import { branch } from "./primary";\nexport function root() { return branch(); }\n');
  await writeFile(join(repo, targetFile), "export function branch() { return 42; }\n");
  await writeFile(join(repo, "primary.native.ts"), 'export { branch } from "./primary/index.js";\n');
  await writeFile(join(repo, "tsconfig.json"), '{"compilerOptions":{"module":"NodeNext","moduleSuffixes":[".native", ""]}}');
  const entry = "decl:entry.ts#top:root";
  const target = `decl:${targetFile}#top:branch`;
  const callSiteRef = "call:entry.ts@2:33-2:41";
  const requestId = "call-graph-import-origin";
  const pendingRelationRef = "relation:import-origin";
  const family = { sourceGroup: requestId, language: "typescript", semanticStratum: "module_export",
    partition: "LIVE", derivationFamily: requestId };
  const bridge = await observeTsJsStepwiseRequest({
    ...family, sampleId: requestId, entryFile, route: "lexical", stepId: "step:0", fromStepId: null,
    request: { requestRef: requestId,
      requestedDeclaration: { declarationRef: target, moduleRef: `module:${targetFile}`,
        name: "branch", role: "export", kind: "function", evidenceRefs: [] },
      relationObligation: { requestRef: requestId, pendingRelationRef, callSiteRef, calleeName: null } },
    producerRequest: { repo, language: "typescript", scope: ["."], files },
    remainingObligations: [], localCandidateCursor: { pendingRelationRef, state: "closed", evidenceRefs: [] },
  });
  assert.ok(bridge.record, bridge.reasons.join("; "));
  const [episode] = readStepwiseEpisodeRecords(family, [bridge.record]);
  const bindingCandidateRef = relationStepContext(episode).candidateGroup.candidates
    .find(item => item.optionSemantics === "judge=true").bindingProjection?.symbolRef ?? null;
  const graphRequest = {
    requestId: `${requestId}:root`, repo, entryFile, packagePath: relationPackage, entryWitness: witness(entry),
    graph: { entryDeclarationRef: entry, maxDepth: 1, outcome: "all", scopeRefs: ["."] },
    scopeProofs: [{ scopeRef: ".", enumeratedRefs: files }],
    observations: [{ declarationRef: entry, receiptRef: episode.receipts[0].receiptId, sites: [
      { callSiteRelationRef: callSiteRef, candidates: [{ episode, bindingCandidateRef }] },
    ] }],
  };
  const result = await runTsJsObservedCallGraph(graphRequest);
  assert.equal(result.kind, "run_result", JSON.stringify(result));
  const { report } = result;
  assert.deepEqual(report.atomicResults.map(row => row.sourceResult.value.candidateChoice.candidateRef), ["c:judge:true"]);
  const { cursor } = report.frames.find(frame => frame.frameId === result.acceptedRoot.rootFrameId);
  assert.deepEqual(cursor.ledgers.edgeOccurrences, []);
  assert.equal(cursor.ledgers.relations[0].unknownReason, "evidence_insufficient");
  const proof = report.evidence.find(item => item.payload.kind === "confirmation");
  assert.equal(proof.payload.confirmation.reason, "observed_import_unconfirmed");
  assert.equal(proof.payload.confirmation.directImport.moduleFile, "primary.native.ts");
  assert.equal(proof.payload.confirmation.target.file, targetFile);

  await writeFile(join(repo, "tsconfig.json"), "{");
  const failed = await runTsJsObservedCallGraph({ ...graphRequest, requestId: `${requestId}:invalid-config` });
  assert.equal(failed.kind, "run_result", JSON.stringify(failed));
  assert.deepEqual(failed.report.atomicResults.map(row => row.sourceResult.value.candidateChoice.candidateRef), ["c:judge:true"]);
  const stopped = failed.report.frames.find(frame => frame.frameId === failed.acceptedRoot.rootFrameId).cursor;
  assert.deepEqual(stopped.ledgers.edgeOccurrences, []);
  assert.equal(stopped.ledgers.relations[0].status, "coverage");
  assert.equal(stopped.gaps[0].kind, "coverage_incomplete");
  const failure = failed.report.evidence.find(item => item.payload.kind === "confirmation");
  assert.equal(failure.payload.confirmation.reason, "compiler_confirmation_failed");
  assert.ok(failure.payload.confirmation.diagnostic.includes("expected"));

  await writeFile(join(repo, "tsconfig.json"), '{"compilerOptions":{"module":"NodeNext","resolveJsonModule":true}}');
  await writeFile(join(repo, "unobserved.json"), '{"visible":true}');
  await writeFile(join(repo, entryFile), 'import { branch } from "./primary";\nexport function root() { return branch(); }\n'
    + 'import config from "./unobserved.json";\nvoid config;\n');
  const unobserved = await runTsJsObservedCallGraph({ ...graphRequest, requestId: `${requestId}:unobserved-json` });
  assert.equal(unobserved.kind, "run_result", JSON.stringify(unobserved));
  assert.deepEqual(unobserved.report.atomicResults.map(row => row.sourceResult.value.candidateChoice.candidateRef), ["c:judge:true"]);
  const blocked = unobserved.report.evidence.find(item => item.payload.kind === "confirmation").payload.confirmation;
  const sourceRead = blocked.reads.find(read => read.file === "unobserved.json");
  assert.equal(sourceRead?.outcome, "failed");
  assert.deepEqual(sourceRead.diagnostics, ["SOURCE_NOT_IN_OBSERVED_SET"]);
});

test("a graph model observes the anchored caller with a real read and keeps the relation pending", {
  skip: !relationPackage && "requires a saved TS/JS model package",
}, async t => {
  const { runTsJsObservedCallGraph } = await import("../dist/adapters/tsjs-observed-call-graph.js");
  const repo = await mkdtemp(join(tmpdir(), "nn-code-call-graph-observe-"));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const entryFile = "entry.ts";
  const targetFile = "middle.ts";
  await writeFile(join(repo, entryFile), 'import { branch } from "./middle.js";\nexport function root() { return branch(); }\n');
  const otherCall = "Math.abs(42)";
  const otherSource = `export function branch() { return ${otherCall}; }\n`;
  await writeFile(join(repo, targetFile), otherSource);
  const requestId = "graph-observe-known";
  const entry = "decl:entry.ts#top:root";
  const callSiteRef = "call:entry.ts@2:33-2:41";
  const pendingRelationRef = "relation:direct-observe";
  const family = { sourceGroup: requestId, language: "typescript", semanticStratum: "module_export",
    partition: "LIVE", derivationFamily: requestId };
  const bridge = await observeTsJsStepwiseRequest({
    ...family, sampleId: requestId, entryFile, route: "lexical", stepId: "step:0", fromStepId: null,
    request: { requestRef: requestId,
      requestedDeclaration: { declarationRef: "decl:middle.ts#top:branch", moduleRef: `module:${targetFile}`,
        name: "branch", role: "export", kind: "function", evidenceRefs: [] },
      relationObligation: { requestRef: requestId, pendingRelationRef, callSiteRef, calleeName: null } },
    producerRequest: { repo, language: "typescript", scope: ["."], files: [entryFile] },
    remainingObligations: [{ kind: "observe", ref: `module:${targetFile}`, pendingRelationRef,
      arguments: [{ name: "target", type: "call_site", valueRef: callSiteRef }],
      informationGain: { state: "known", value: "resolves_target", evidenceRefs: [] } }],
    localCandidateCursor: { pendingRelationRef, state: "closed", evidenceRefs: [] },
  });
  assert.ok(bridge.record, bridge.reasons.join("; "));
  const [episode] = readStepwiseEpisodeRecords(family, [bridge.record]);
  const observation = { declarationRef: entry, receiptRef: episode.receipts[0].receiptId, sites: [
    { callSiteRelationRef: callSiteRef, candidates: [{ episode, bindingCandidateRef: null }] },
  ] };
  const graphRequest = {
    requestId: `${requestId}:root`, repo, entryFile, packagePath: relationPackage, entryWitness: witness(entry),
    graph: { entryDeclarationRef: entry, maxDepth: 1, outcome: "all", scopeRefs: ["."] },
    scopeProofs: [{ scopeRef: ".", enumeratedRefs: [entryFile, targetFile] }],
    observations: [observation],
  };
  const result = await runTsJsObservedCallGraph(graphRequest);
  assert.equal(result.kind, "run_result", JSON.stringify(result));
  assert.equal(result.report.atomicResults.length, 1);
  const { candidateChoice, executionReceipt, observedPostState } = result.report.atomicResults[0].sourceResult.value;
  assert.equal(candidateChoice.optionSemantics, "observe");
  assert.equal(executionReceipt.action, "submit_observe");
  assert.equal(executionReceipt.outcome, "success");
  assert.deepEqual(executionReceipt.evidenceRefs, ["ev:step:0:entry.ts:read"]);
  assert.ok(observedPostState.observedFacts.includes("import:branch as branch<-./middle.js"));
  const { cursor } = result.report.frames.find(frame => frame.frameId === result.acceptedRoot.rootFrameId);
  assert.equal(cursor.active.pendingRelationRef, pendingRelationRef);
  assert.equal(cursor.active.decisionReceiptRef, executionReceipt.receiptId);
  assert.deepEqual(cursor.ledgers.edgeOccurrences, []);
  assert.equal(evaluateCallGraphCursor(cursor), "unknown");

  const variantFile = `${entryFile}.ts`;
  const entryPath = join(repo, entryFile);
  const backupPath = `${entryPath}.saved`;
  await writeFile(join(repo, variantFile), await readFile(entryPath, "utf8"));
  const missing = await runTsJsObservedCallGraph({
    ...graphRequest, requestId: `${requestId}:missing-caller`,
    scopeProofs: [{ scopeRef: ".", enumeratedRefs: [entryFile, targetFile, variantFile] }],
    onStepSelection: () => renameSync(entryPath, backupPath),
  }).finally(() => rename(backupPath, entryPath));
  assert.equal(missing.kind, "run_result");
  const fileFailure = missing.report.atomicResults[0].sourceResult.value;
  assert.equal(fileFailure.candidateChoice.optionSemantics, "observe");
  assert.equal(fileFailure.executionReceipt.outcome, "failed");
  assert.equal(fileFailure.executionReceipt.failure.nativeCode, "ENOENT");
  assert.deepEqual(fileFailure.executionReceipt.evidenceRefs, []);

  const column = otherSource.indexOf(otherCall) + 1;
  const wrongSite = `call:${targetFile}@1:${column}-1:${column + otherCall.length}`;
  const [site] = observation.sites;
  const mismatched = await runTsJsObservedCallGraph({
    ...graphRequest, requestId: `${requestId}:different-call-site`, observations: [{ ...observation, sites: [{
      ...site, candidates: [{ episode: { ...episode, remainingObligations: [{ ...episode.remainingObligations[0],
        arguments: [{ name: "target", type: "call_site", valueRef: wrongSite }],
      }] }, bindingCandidateRef: null }],
    }] }],
  });
  assert.equal(mismatched.kind, "run_result");
  const siteFailure = mismatched.report.atomicResults[0].sourceResult.value;
  assert.equal(siteFailure.candidateChoice.optionSemantics, "observe");
  assert.equal(siteFailure.executionReceipt.outcome, "failed");
  assert.equal(siteFailure.executionReceipt.terminalJudgement, "none");
  assert.deepEqual(siteFailure.executionReceipt.evidenceRefs, []);
});
