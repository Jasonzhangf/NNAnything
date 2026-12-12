import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  callGraphCoverage,
  callGraphStepCondition,
  closeCallGraphExpansion,
  createCallGraphCursor,
  evaluateCallGraphCursor,
  nextCallGraphExpansion,
  nextCallGraphRelation,
  oneCallGraphWitness,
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
import { createXavierTensors } from "../dist/training/unified-forward.js";
import { createUnifiedModelPackage } from "../dist/training/unified-model-package.js";
import { UNIFIED_FEATURE_THRESHOLDS_SCHEMA, UNIFIED_MISSING_MODE_SCHEMA } from "../dist/training/unified-thresholds.js";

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
    assert.equal(oneCallGraphWitness(cursor), null);
    assert.throws(() => stopCallGraph(cursor, early), /requested witness/);
    const choice = decision("relation:A:decoy", kind);
    cursor = recordCallGraphOutcome(openCallGraphRelation(cursor, choice.pendingRelationRef, choice.candidateGroupRef),
      { ...choice, reason, errorRef: "error:read-decoy" });
    assert.equal(oneCallGraphWitness(cursor), null);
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

test("live body receipts restore across budget boundaries without fabricated freshness", {
  skip: !relationPackage && "requires a saved nn-code TS/JS model package",
}, async t => {
  const { runTsJsObservedCallGraph } = await import("../dist/adapters/tsjs-observed-call-graph.js");
  const { restoreCallGraphCursor } = await import("../dist/adapters/tsjs-call-graph-continuation.js");
  const repo = await realpath(await mkdtemp(join(tmpdir(), "nn-body-budget-")));
  t.after(() => rm(repo, { recursive: true, force: true }));
  await writeFile(join(repo, "entry.ts"), "export function entry(){ return 780; }\n");
  const entryDeclarationRef = "decl:entry.ts#top:entry";
  const entryWitness = witness(entryDeclarationRef);
  const graph = { entryDeclarationRef, maxDepth: 1, outcome: "all", scopeRefs: ["."] };
  for (const maxTransitions of [6, 10, 13, 17]) {
    const requestId = `graph-body-budget:${maxTransitions}`;
    const result = await runTsJsObservedCallGraph({
      requestId, repo, entryFile: "entry.ts", packagePath: relationPackage,
      graph, entryWitness, scopeProofs: [{ scopeRef: ".", enumeratedRefs: ["entry.ts"] }],
      limits: { maxTransitions }, async proposeExpansion({ declarationRef }) {
        return { declarationRef, receiptRef: "body:entry", sites: [] };
      },
    });
    assert.equal(result.report.control.stopReason, "budget");
    const checkpoint = result.report.continuation;
    const frame = result.report.frames.find(item => item.frameId === result.acceptedRoot.rootFrameId);
    const receipts = new Map(result.report.evidence.flatMap(({ id, payload, stateRef }) => {
      if (payload.kind === "coverage") return [[id, { kind: "source", stateRef, expansionRef: payload.expansionRef,
        declarationRef: payload.proof.declarationRef, sites: payload.sites,
        liveDispatch: { reachedDepth: payload.reachedDepth, witnessPathRef: payload.witnessPathRef } }]];
      if (payload.kind === "body_receipt" && payload.purpose === "freshness") return [[id, { kind: "body_freshness",
        stateRef, expansionRef: payload.expansionRef, reachedDepth: payload.reachedDepth,
        witnessPathRef: payload.witnessPathRef, current: payload.result === "current" }]];
      return [];
    }));
    const runtime = {
      acceptedRoot: { ...checkpoint.acceptedRoot, rootGoal: graph }, stopReason: "budget", stop: frame.cursor.stop,
      remainingRequirements: checkpoint.remainingRequirements,
      states: new Set(checkpoint.states.map(item => item.id)), evidence: new Set(result.report.evidence.map(item => item.id)),
      receipts, witnesses: new Map([[entryWitness.witnessPathRef, {
        ...entryWitness, declarationRef: entryDeclarationRef, reachedDepth: 0, edge: null,
      }]]), groups: new Map(), errors: new Set(checkpoint.errors.map(item => item.errorId)),
      bodyStages: new Map(checkpoint.dependencies.filter(({ condition }) => condition.goal.kind === "tsjs.call_graph.read_body")
        .map(({ condition }) => [condition.id, { purpose: condition.goal.purpose, expansionRef: condition.goal.expansion.entryRef,
          witnessPathRef: condition.goal.expansion.witnessPathRef }])),
      completionStageRef: checkpoint.dependencies.find(({ condition }) => condition.goal.kind === "tsjs.call_graph.coverage_proof")?.condition.id,
      scope: [{ scopeRef: ".", cursorRef: `${requestId}:scope:0`, status: "closed", enumeratedRefs: ["entry.ts"], nextRef: null }],
    };
    let restored;
    assert.doesNotThrow(() => { restored = restoreCallGraphCursor(JSON.parse(JSON.stringify(frame.cursor)), runtime); },
      JSON.stringify({ maxTransitions, remaining: runtime.remainingRequirements, completion: runtime.completionStageRef,
        bodyStages: [...runtime.bodyStages], coverage: frame.cursor.coverage }));
    assert.deepEqual(restored, frame.cursor);
    if (maxTransitions === 6) assert.equal(frame.cursor.visited.length, 0);
    if (maxTransitions === 17) {
      const compromised = new Map([...receipts].filter(([, receipt]) => receipt.kind !== "body_freshness"));
      assert.throws(() => restoreCallGraphCursor(frame.cursor, { ...runtime, receipts: compromised }), /committed body freshness/);
    }
  }
});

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
  const nextGroup = "group:A:B:after-read";
  const advanced = recordCallGraphOutcome(cursor, { ...selected, nextCandidateGroupRef: nextGroup });
  const conditionId = callGraphStepCondition(selected.pendingRelationRef, nextGroup);
  const previousActionRef = "action:read";
  const advancedRuntime = {
    ...runtime,
    groups: new Map(runtime.groups).set(nextGroup, runtime.groups.get(selected.candidateGroupRef)),
    receipts: new Map(runtime.receipts).set(selected.decisionReceiptRef, {
      ...runtime.receipts.get(selected.decisionReceiptRef), actionRef: previousActionRef,
    }),
    stateGroups: new Map([[selected.stateRef, { candidateGroupRef: nextGroup,
      previousReceiptRef: selected.decisionReceiptRef, previousActionRef }]]),
    stages: new Map([[conditionId, { candidateGroupRef: nextGroup,
      pendingRelationRef: selected.pendingRelationRef, stateRef: selected.stateRef }]]),
    remainingRequirements: [{ frameId: "frame:root", conditionId }],
  };
  assert.deepEqual(restoreCallGraphCursor(JSON.parse(JSON.stringify(advanced)), advancedRuntime), advanced);
  assert.throws(() => restoreCallGraphCursor(advanced, { ...advancedRuntime, remainingRequirements: runtime.remainingRequirements }),
    /remaining requirements/);
  const nextDecision = { ...selected, kind: "false", candidateGroupRef: nextGroup, decisionReceiptRef: "decision:next-group", evidenceRefs: [] };
  const finished = recordCallGraphOutcome(advanced, nextDecision);
  const nextReceipt = { kind: "false", candidateGroupRef: nextGroup, stateRef: selected.stateRef, evidenceRefs: [] };
  const finishedRuntime = { ...advancedRuntime, remainingRequirements: [],
    receipts: new Map(advancedRuntime.receipts).set(nextDecision.decisionReceiptRef, nextReceipt) };
  assert.deepEqual(restoreCallGraphCursor(JSON.parse(JSON.stringify(finished)), finishedRuntime), finished);
  const extra = new Map(finishedRuntime.receipts).set("decision:after-terminal", nextReceipt);
  assert.throws(() => restoreCallGraphCursor(finished, { ...finishedRuntime, receipts: extra }), /terminal result/);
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

async function verifySavedModelGraph(t, language, entrySignature = "") {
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
    [entryFile]: `import { branch } from "./middle.js";${entrySignature}\nexport function root() { return branch(); }\nexport function sibling() { return 2; }\n`,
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
  observedFiles.push(unobserved);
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
    item.id === observation.receiptRef && item.payload.kind === "coverage"
    && item.payload.proof.declarationRef === observation.declarationRef)));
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
  assert.ok(rootFrame.cursor.ledgers.edgeOccurrences.every(edge =>
    edge.witnessPathRef.length <= edge.confirmedEdgeRef.length + rootRequest.requestId.length + 64));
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
  assert.equal(report.control.stopReason, "root_evaluation", JSON.stringify(report.errors));
  assert.equal(report.control.outcome, "completed");
  assert.equal(rootFrame.cursor.stop.reason, "frontier_exhausted");
  assert.equal(evaluateCallGraphCursor(rootFrame.cursor), "satisfied");
  assert.equal(report.rootEvaluation.result, "satisfied");
  assert.equal(report.continuation, null);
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

  const leafProof = { declarationRef: leaf, receiptRef: "receipt:empty-leaf", sites: [] };
  const emptyLeaf = await runTsJsObservedCallGraph({
    ...rootRequest, requestId: "request:graph:verified-empty-leaf",
    observations: [...observations, leafProof], graph: { ...rootRequest.graph, maxDepth: 3 },
  });
  assert.equal(emptyLeaf.kind, "run_result");
  assert.equal(emptyLeaf.report.control.stopReason, "root_evaluation");
  assert.equal(emptyLeaf.report.rootEvaluation.result, "satisfied");
  const leafReceipt = emptyLeaf.report.evidence.find(item => item.id === leafProof.receiptRef);
  assert.deepEqual(leafReceipt.payload.proof.callSiteRefs, []);
  assert.deepEqual(leafReceipt.payload.proof.unsupported, []);

  const omittedSite = await runTsJsObservedCallGraph({
    ...rootRequest, requestId: "request:graph:omitted-site",
    observations: [{ ...firstObservation, sites: [] }],
  });
  assert.equal(omittedSite.kind, "run_result");
  assert.equal(omittedSite.report.rootEvaluation.result, "unknown");
  const omittedCursor = omittedSite.report.frames.find(frame => frame.frameId === omittedSite.acceptedRoot.rootFrameId).cursor;
  assert.equal(omittedCursor.coverage.status, "open");
  assert.equal(omittedCursor.stop, null);
  const omittedReceipt = omittedSite.report.evidence.find(item => item.id === firstObservation.receiptRef);
  assert.deepEqual(omittedReceipt.payload.proof.callSiteRefs, [firstSite.callSiteRelationRef]);

  const editedDuringSelection = await runTsJsObservedCallGraph({
    ...rootRequest, requestId: "request:graph:caller-text-change", observations: [firstObservation],
    onStepSelection: () => writeFileSync(join(sourceRoot, entryFile), files[entryFile] + "// edited during inference\n"),
  }).finally(() => writeFile(join(sourceRoot, entryFile), files[entryFile]));
  assert.equal(editedDuringSelection.kind, "run_result");
  const editedCursor = editedDuringSelection.report.frames.find(frame => frame.frameId === editedDuringSelection.acceptedRoot.rootFrameId).cursor;
  assert.deepEqual(editedCursor.ledgers.edgeOccurrences, []);
  const editedConfirmation = editedDuringSelection.report.evidence.find(item => item.payload.kind === "confirmation");
  assert.equal(editedConfirmation.payload.confirmation.reason, "observed_caller_source_changed");

  const editedLeaf = await runTsJsObservedCallGraph({
    ...rootRequest, requestId: "request:graph:leaf-text-change",
    observations: [...observations, leafProof], graph: { ...rootRequest.graph, maxDepth: 3 },
    onStepSelection: capture => {
      if (capture.context.goal.requestedDeclaration?.name === "leaf") {
        writeFileSync(join(sourceRoot, leafFile), "export function leaf() { const nested = () => 42; return nested(); }\n");
      }
    },
  }).finally(() => writeFile(join(sourceRoot, leafFile), files[leafFile]));
  assert.equal(editedLeaf.kind, "run_result");
  const editedLeafCursor = editedLeaf.report.frames.find(frame => frame.frameId === editedLeaf.acceptedRoot.rootFrameId).cursor;
  assert.equal(editedLeafCursor.stop, null);
  assert.equal(editedLeafCursor.ledgers.edgeOccurrences.length, 1);
  const leafConfirmation = editedLeaf.report.evidence.find(item => item.payload.kind === "confirmation"
    && item.payload.confirmation.reason === "observed_source_changed");
  assert.deepEqual(leafConfirmation?.payload.confirmation.changedSources, [leafFile]);

  if (language === "typescript" && !entrySignature) {
    const config = join(sourceRoot, "tsconfig.json");
    const lazy = {
      ...rootRequest, observations: undefined, graph: { ...rootRequest.graph, maxDepth: 3 },
      async proposeExpansion({ declarationRef }) {
        return [...observations, leafProof].find(row => row.declarationRef === declarationRef);
      },
    };
    for (const change of ["target", "settings"]) {
      let mutated = false;
      const afterConfirmation = await runTsJsObservedCallGraph({
        ...lazy, requestId: `request:graph:live-change-${change}`,
        trace: { segmentId: `trace:live-change-${change}`, emit({ payload: event }) {
          if (event.kind !== "atomic_returned" || event.details.sourceResult?.value?.candidateChoice?.candidateRef !== "c:judge:true"
            || mutated) return;
          mutated = true;
          if (change === "target") writeFileSync(join(sourceRoot, middleFile), files[middleFile] + "// changed after confirmation\n");
          else writeFileSync(config, '{"compilerOptions":{"module":"NodeNext"}}\n');
        } },
      }).finally(async () => {
        await writeFile(join(sourceRoot, middleFile), files[middleFile]);
        await rm(config, { force: true });
      });
      assert.equal(mutated, true, JSON.stringify({ change, control: afterConfirmation.report.control,
        body: afterConfirmation.report.evidence.filter(item => item.payload.kind === "body_receipt"),
        results: afterConfirmation.report.atomicResults.map(item => item.sourceResult?.value?.candidateChoice ?? null) }));
      const frame = afterConfirmation.report.frames.find(item => item.frameId === afterConfirmation.acceptedRoot.rootFrameId);
      assert.equal(frame.cursor.ledgers.edgeOccurrences.length, 1);
      assert.notEqual(afterConfirmation.report.rootEvaluation.result, "satisfied");
      const changed = afterConfirmation.report.evidence.find(item => item.payload.kind === "body_receipt"
        && item.payload.result === "changed");
      assert.equal(changed?.payload.purpose, change === "target" ? "expand" : "freshness");
      assert.match(changed?.payload.reason ?? "", change === "target" ? /SOURCE_OBSERVATION_CHANGED/ : /configuration presence changed/);
    }

    for (const { maxTransitions, positionRoot } of [
      { maxTransitions: 12, positionRoot: false }, { maxTransitions: 13, positionRoot: false },
      { maxTransitions: 14, positionRoot: false }, { maxTransitions: 13, positionRoot: true },
    ]) {
      const graph = positionRoot ? { ...lazy.graph, entryCallSiteRef: firstSite.callSiteRelationRef } : lazy.graph;
      const paused = await runTsJsObservedCallGraph({
        ...lazy, graph, requestId: `request:graph:live-observation-budget:${maxTransitions}:${positionRoot}`,
        ...(positionRoot ? { entryAnchorText: files[entryFile] } : {}), limits: { maxTransitions },
      });
      assert.equal(paused.report.control.stopReason, "budget");
      const checkpoint = paused.report.continuation;
      const rootFrameId = paused.acceptedRoot.rootFrameId;
      const { cursor: saved } = checkpoint.frames.find(item => item.frameId === rootFrameId);
      assert.deepEqual(checkpoint.stack.find(item => item.frameId === rootFrameId).cursor, saved);
      assert.deepEqual(paused.report.frames.find(item => item.frameId === rootFrameId).cursor, saved);
      assert.equal(saved.stop.reason, "budget_exhausted");
      assert.equal(saved.active.decisionReceiptRef, null);
      const body = checkpoint.evidence.find(item => item.payload.kind === "coverage");
      assert.equal(body.payload.sites.length, 1);
      assert.equal(body.payload.reachedDepth, 0);
      const relationStages = checkpoint.dependencies.filter(({ condition }) => condition.goal.pendingRelationRef !== undefined);
      const stages = new Map(relationStages.map(({ condition }) => [condition.id, {
        candidateGroupRef: condition.goal.candidateGroupRef, pendingRelationRef: condition.goal.pendingRelationRef,
        stateRef: condition.goal.parentStateRef,
      }]));
      const groups = new Map([...stages.values()].map(({ candidateGroupRef, pendingRelationRef }) => {
        const site = body.payload.sites.find(row => row.candidates.some(candidate => candidate.pendingRelationRef === pendingRelationRef));
        return [candidateGroupRef, { pendingRelationRef, callSiteRelationRef: site.callSiteRelationRef }];
      }));
      const sourceReceipt = {
        kind: "source", stateRef: body.stateRef, expansionRef: body.payload.expansionRef,
        declarationRef: body.payload.proof.declarationRef, sites: body.payload.sites,
        liveDispatch: { reachedDepth: body.payload.reachedDepth, witnessPathRef: body.payload.witnessPathRef },
      };
      const receipts = new Map([[body.id, sourceReceipt]]);
      const last = checkpoint.states.findLast(state => state.value.last !== null)?.value.last;
      let committedDecision;
      if (last) {
        assert.equal(last.confirmationReason, null);
        const { executionReceipt, observedPostState } = last.payload;
        const stage = relationStages.find(({ condition }) => condition.goal.candidateGroupRef === observedPostState.candidateGroupRef);
        receipts.set(executionReceipt.receiptId, { kind: "true", stateRef: last.localState.stateRef,
          candidateGroupRef: observedPostState.candidateGroupRef, evidenceRefs: last.completion.evidenceRefs });
        committedDecision = { receiptRef: executionReceipt.receiptId, stateRef: last.localState.stateRef,
          conditionId: stage.condition.id, conditionSettled: stage.fact === "satisfied" };
      }
      assert.equal(committedDecision !== undefined, maxTransitions > 12);
      const { scopeRef, enumeratedRefs } = lazy.scopeProofs[0];
      const runtime = {
        acceptedRoot: { ...checkpoint.acceptedRoot, rootGoal: graph }, stopReason: "budget", stop: saved.stop,
        remainingRequirements: checkpoint.remainingRequirements,
        states: new Set(checkpoint.states.map(state => state.id)), evidence: new Set(checkpoint.evidence.map(item => item.id)),
        receipts, committedDecision,
        witnesses: new Map([[entryWitness.witnessPathRef, { ...entryWitness, declarationRef: root, reachedDepth: 0, edge: null }]]),
        groups, stages, errors: new Set(checkpoint.errors.map(error => error.errorId)),
        scope: [{ scopeRef, cursorRef: `${checkpoint.acceptedRoot.requestId}:scope:0`, status: "closed", enumeratedRefs, nextRef: null }],
      };
      assert.deepEqual(restoreCallGraphCursor(JSON.parse(JSON.stringify(saved)), runtime), saved);
      if (positionRoot) {
        assert.equal(saved.request.entryCallSiteRef, firstSite.callSiteRelationRef);
        const changed = { ...saved, request: { ...saved.request, entryCallSiteRef: "call:another-position" } };
        assert.throws(() => restoreCallGraphCursor(changed, runtime), /request differs from accepted root/);
        const sibling = { ...body.payload.sites[0], callSiteRelationRef: "call:sibling" };
        const swapped = new Map(receipts).set(body.id, { ...sourceReceipt, sites: [sibling] });
        assert.throws(() => restoreCallGraphCursor(saved, { ...runtime, receipts: swapped }), /position-root source includes a sibling/);
      }
      const invalid = new Map(receipts);
      invalid.set(body.id, { ...sourceReceipt, liveDispatch: { ...sourceReceipt.liveDispatch, witnessPathRef: "wrong" } });
      assert.throws(() => restoreCallGraphCursor(saved, { ...runtime, receipts: invalid }), /frontier witness/);
      if (committedDecision) assert.throws(() => restoreCallGraphCursor(saved, { ...runtime, committedDecision: undefined }), /decision receipt history/);
    }

    await writeFile(config, '{"compilerOptions":{"module":"NodeNext","moduleResolution":"NodeNext"}}\n');
    let selected = 0;
    const changedConfig = await runTsJsObservedCallGraph({
      ...rootRequest, requestId: "request:graph:config-change", onStepSelection() {
        if (++selected === 2) writeFileSync(config, '{"compilerOptions":{"module":"NodeNext","moduleResolution":"NodeNext"}}\n// edited\n');
      },
    }).finally(() => rm(config));
    assert.equal(changedConfig.kind, "run_result");
    const configCursor = changedConfig.report.frames.find(frame => frame.frameId === changedConfig.acceptedRoot.rootFrameId).cursor;
    assert.equal(configCursor.stop, null);
    assert.equal(configCursor.ledgers.edgeOccurrences.length, 1);
    const configFailure = changedConfig.report.evidence.find(item => item.payload.kind === "confirmation"
      && item.payload.confirmation.reason === "compiler_confirmation_failed");
    assert.match(configFailure?.payload.confirmation.diagnostic, /compiler configuration changed during traversal/);

    selected = 0;
    const appearedConfig = await runTsJsObservedCallGraph({
      ...rootRequest, requestId: "request:graph:config-appears", onStepSelection() {
        if (++selected === 2) writeFileSync(config, '{"compilerOptions":{"module":"NodeNext","moduleSuffixes":[".native",""]}}\n');
      },
    }).finally(() => rm(config, { force: true }));
    assert.equal(appearedConfig.kind, "run_result");
    const appearedCursor = appearedConfig.report.frames.find(frame => frame.frameId === appearedConfig.acceptedRoot.rootFrameId).cursor;
    assert.equal(appearedCursor.stop, null);
    assert.equal(appearedCursor.ledgers.edgeOccurrences.length, 1);
    const appearedFailure = appearedConfig.report.evidence.find(item => item.payload.kind === "confirmation"
      && item.payload.confirmation.reason === "compiler_confirmation_failed");
    assert.match(appearedFailure?.payload.confirmation.diagnostic, /compiler configuration presence changed during traversal/);
  }

  const oneRequest = {
    ...rootRequest, requestId: "request:graph:one", observations,
    graph: { ...rootRequest.graph, outcome: "one" }, scopeProofs: [],
  };
  const one = await runTsJsObservedCallGraph(oneRequest);
  assert.equal(one.kind, "run_result", JSON.stringify(one));
  assert.equal(one.report.control.stopReason, "root_evaluation", JSON.stringify(one.report.errors));
  assert.equal(one.report.rootEvaluation.result, "satisfied");
  assert.equal(one.report.atomicResults.length, 1);
  assert.equal(one.report.continuation, null);
  const oneCursor = one.report.frames.find(frame => frame.frameId === one.acceptedRoot.rootFrameId).cursor;
  assert.equal(oneCursor.stop.reason, "one_satisfied");
  assert.equal(oneCursor.coverage.status, "partial");
  assert.ok(oneCursor.frontier.some(work => work.declarationRef === branch && work.status === "pending"));
  assert.equal(oneCursor.active, null);
  const [oneEdge] = oneCursor.ledgers.edgeOccurrences;
  assert.equal(oneCursor.stop.sourceRef, oneEdge.witnessPathRef);
  assert.equal(oneCursor.stop.receiptRef, one.report.atomicResults[0].sourceResult.value.executionReceipt.receiptId);
  assert.ok(oneEdge.evidenceRefs.every(ref => one.report.rootEvaluation.evidenceRefs.includes(ref)));
  assert.equal(evaluateCallGraphCursor(oneCursor), "satisfied");
  t.diagnostic(JSON.stringify({ one: one.report.control, rootEvaluation: one.report.rootEvaluation,
    stop: oneCursor.stop, witness: oneEdge, coverage: oneCursor.coverage }));

  if (language === "typescript") {
    const budgeted = await runTsJsObservedCallGraph({ ...oneRequest, requestId: "request:graph:one-budget",
      limits: { maxTransitions: one.report.rootEvaluation.evaluatedAtTransition - 1 },
    });
    assert.equal(budgeted.kind, "run_result");
    assert.equal(budgeted.report.control.stopReason, "budget");
    const budgetedCursor = budgeted.report.frames.find(frame => frame.frameId === budgeted.acceptedRoot.rootFrameId).cursor;
    assert.equal(budgetedCursor.ledgers.edgeOccurrences.length, 1);
    assert.deepEqual(budgetedCursor.stop, {
      reason: "budget_exhausted", sourceRef: budgeted.acceptedRoot.requestId,
      receiptRef: null, errorRef: budgeted.report.primaryErrorId,
    });
    assert.equal(budgetedCursor.coverage.status, "partial");
    const [budgetedEdge] = budgetedCursor.ledgers.edgeOccurrences;
    assert.equal(budgetedEdge.confirmedEdgeRef, oneEdge.confirmedEdgeRef);
    assert.equal(budgetedEdge.reachedDepth, oneEdge.reachedDepth);
    assert.equal(budgetedEdge.receiptRef, budgeted.report.atomicResults[0].sourceResult.value.executionReceipt.receiptId);
    assert.notEqual(budgeted.report.rootEvaluation.result, "satisfied");

    const controller = new AbortController();
    let committedWitness;
    const cancelled = await runTsJsObservedCallGraph({ ...oneRequest, requestId: "request:graph:one-cancel",
      signal: controller.signal,
      trace: { segmentId: "one-cancel-after-witness", emit({ payload }) {
        if (payload.kind === "conditions_derived" && payload.details.expansion === "closed") {
          committedWitness = payload.details.cursor.ledgers.edgeOccurrences[0];
          controller.abort();
        }
      } },
    });
    assert.equal(cancelled.kind, "run_result");
    assert.equal(cancelled.report.control.stopReason, "cancel");
    const cancelledCursor = cancelled.report.frames.find(frame => frame.frameId === cancelled.acceptedRoot.rootFrameId).cursor;
    assert.ok(committedWitness);
    assert.deepEqual(cancelledCursor.ledgers.edgeOccurrences, [committedWitness]);
    assert.equal(committedWitness.receiptRef, cancelled.report.atomicResults[0].sourceResult.value.executionReceipt.receiptId);
    assert.deepEqual(cancelledCursor.stop, {
      reason: "cancelled", sourceRef: cancelled.acceptedRoot.requestId,
      receiptRef: null, errorRef: cancelled.report.primaryErrorId,
    });
    assert.equal(cancelledCursor.coverage.status, "cancelled");
    assert.notEqual(cancelled.report.rootEvaluation.result, "satisfied");
    t.diagnostic(JSON.stringify({ cancelled: cancelled.report.control, evaluation: cancelled.report.rootEvaluation,
      committedWitness, stop: cancelledCursor.stop }));

    // Each candidate is produced from a real, explicitly covered module variant.
    const variantFile = "middle.tsx";
    const otherFile = "other.ts";
    for (const file of [variantFile, otherFile]) {
      await writeFile(join(sourceRoot, file), "export function branch() { return -1; }\n");
    }
    observedFiles.push(variantFile, otherFile);
    const requestRef = "request:graph:other-candidate";
    const candidateFamily = { sourceGroup: "graph-known-source", language, semanticStratum: "module_export",
      partition: "LIVE", derivationFamily: "graph-known-source" };
    const alternate = await observeTsJsStepwiseRequest({
      ...candidateFamily, sampleId: requestRef, entryFile, route: "lexical", stepId: "step:0", fromStepId: null,
      request: { requestRef,
        requestedDeclaration: { ...firstCandidate.episode.requestedDeclaration,
          declarationRef: `decl:${otherFile}#top:branch`, moduleRef: `module:${otherFile}` },
        relationObligation: { requestRef, pendingRelationRef: requestRef, callSiteRef: firstSite.callSiteRelationRef, calleeName: null },
      },
      producerRequest: { repo: sourceRoot, language, scope: ["."], files: [entryFile, variantFile, otherFile] },
      remainingObligations: [], localCandidateCursor: { pendingRelationRef: requestRef, state: "closed", evidenceRefs: [] },
    });
    assert.ok(alternate.record, alternate.reasons.join("; "));
    const [episode] = readStepwiseEpisodeRecords(candidateFamily, [alternate.record]);
    const bindingCandidateRef = relationStepContext(episode).candidateGroup.candidates
      .find(candidate => candidate.optionSemantics === "judge=true").bindingProjection.symbolRef;
    assert.notEqual(bindingCandidateRef, firstCandidate.bindingCandidateRef);
    const oneWithAlternative = { ...oneRequest, observations: withFirst({ ...firstObservation, sites: [{
      ...firstSite, candidates: [...firstSite.candidates, { bindingCandidateRef, episode }],
    }] }) };
    const multiple = await runTsJsObservedCallGraph({ ...oneWithAlternative, requestId: "request:graph:one-two-candidates" });
    assert.equal(multiple.kind, "run_result");
    assert.equal(multiple.report.control.stopReason, "root_evaluation", JSON.stringify(multiple.report.errors));
    const multipleReceipts = multiple.report.atomicResults.map(step => step.sourceResult.value.executionReceipt);
    assert.deepEqual(multipleReceipts.map(receipt => receipt.terminalJudgement), ["judge=true", "judge=false"]);
    const multipleCursor = multiple.report.frames.find(frame => frame.frameId === multiple.acceptedRoot.rootFrameId).cursor;
    assert.equal(multipleCursor.stop.receiptRef, multipleReceipts[0].receiptId);
    assert.equal(multipleCursor.ledgers.callSites[0].status, "closed");
    assert.deepEqual(multipleCursor.ledgers.relations.map(relation => relation.status), ["true", "unknown"]);
    const relatedChecks = multiple.report.evidence.filter(item => item.payload.kind === "confirmation")
      .map(item => item.payload.confirmation.reason);
    assert.equal(relatedChecks[0], null);
    assert.ok(relatedChecks[1]);
    t.diagnostic(JSON.stringify({ relatedCandidates: multipleReceipts, confirmations: relatedChecks,
      root: multiple.report.rootEvaluation, stop: multipleCursor.stop }));

    const otherPath = join(sourceRoot, otherFile);
    const otherBackup = `${otherPath}.saved`;
    let selections = 0;
    let sourceWithheld = false;
    const incomplete = await runTsJsObservedCallGraph({ ...oneWithAlternative, requestId: "request:graph:one-related-gap",
      onStepSelection: () => {
        if (++selections === 2) {
          renameSync(otherPath, otherBackup);
          sourceWithheld = true;
          mkdirSync(otherPath);
        }
      },
    }).finally(async () => {
      if (sourceWithheld) {
        await rm(otherPath, { recursive: true });
        await rename(otherBackup, otherPath);
      }
    });
    assert.equal(incomplete.kind, "run_result");
    assert.notEqual(incomplete.report.control.stopReason, "root_evaluation");
    const incompleteCursor = incomplete.report.frames.find(frame => frame.frameId === incomplete.acceptedRoot.rootFrameId).cursor;
    const settledReceipts = incomplete.report.atomicResults.map(step => step.sourceResult.value.executionReceipt);
    assert.deepEqual(settledReceipts.map(receipt => receipt.terminalJudgement), ["judge=true", "judge=false", "judge=true"]);
    assert.ok(incompleteCursor.ledgers.edgeOccurrences.some(edge => edge.receiptRef === settledReceipts[0].receiptId));
    assert.equal(incompleteCursor.ledgers.callSites[0].status, "incomplete");
    assert.equal(incompleteCursor.gaps.find(gap => gap.receiptRef === settledReceipts[1].receiptId)?.kind, "coverage_incomplete");
    assert.equal(incompleteCursor.stop, null);
    t.diagnostic(JSON.stringify({ incompleteCandidates: settledReceipts, root: incomplete.report.rootEvaluation,
      gaps: incompleteCursor.gaps, stop: incompleteCursor.stop }));

    const callerSource = files[entryFile].replace(entrySignature, "");
    const [importLine, callerLine] = callerSource.split("\n");
    const parameterPrefix = "export function root(x = ";
    const paddedParameter = parameterPrefix.padEnd(callerLine.indexOf("branch()")) + "branch()) {}";
    for (const [name, source, caller] of [
      ["renamed", callerSource.replace("function root()", "function rout()"), "rout"],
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
      graph: { ...rootRequest.graph, outcome: "one" },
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
    assert.equal(noSourceCursor.stop, null);
    assert.notEqual(noSource.report.rootEvaluation.result, "satisfied");
    assert.equal(noSourceCursor.gaps[0].kind, "coverage_incomplete");
    const noSourceProof = noSource.report.evidence.find(item => item.payload.kind === "confirmation").payload.confirmation;
    assert.equal(noSourceProof.reason, "compiler_confirmation_failed");
    const failedRead = noSourceProof.reads.find(row => row.file === entryFile);
    assert.equal(failedRead.outcome, "failed");
    assert.ok(failedRead.diagnostics.some(diagnostic => diagnostic.includes("EISDIR")));
  }

  const entryOnlyRequest = {
    ...rootRequest, requestId: "request:graph:entry-only", observations: [],
    graph: { ...rootRequest.graph, maxDepth: 0 },
  };
  const entryOnly = await runTsJsObservedCallGraph(entryOnlyRequest);
  assert.equal(entryOnly.kind, "run_result", JSON.stringify(entryOnly));
  assert.equal(entryOnly.report.atomicResults.length, 0);
  const entryFrame = entryOnly.report.frames.find(frame => frame.frameId === entryOnly.acceptedRoot.rootFrameId);
  assert.deepEqual(entryFrame.cursor.ledgers.depthBoundaries.map(row => [row.declarationRef, row.reachedDepth]), [[root, 0]]);
  const entryDeclaration = entryOnly.report.evidence.find(item => item.payload.kind === "entry")?.payload.declaration;
  assert.equal(entryDeclaration?.file, entryFile);
  assert.equal(entryDeclaration?.name, "root");
  assert.equal(entryDeclaration?.declSpan.startLine, 2);
  if (entrySignature) {
    for (const source of [
      "export declare function root(): number;\n",
      "export function root() { return 1; }\nexport function root() { return 2; }\n",
      "export declare function root() { return 1; }\n",
    ]) {
      await writeFile(join(sourceRoot, entryFile), source);
      await assert.rejects(runTsJsObservedCallGraph(entryOnlyRequest), /entry caller declaration is not observed/);
    }
  }
}

for (const language of ["typescript", "javascript"]) {
  test(`a ${language} traversal keeps its saved model binding from the first confirmed hop to the second`, {
    skip: !relationPackage && "requires a saved TS/JS model package",
  }, t => verifySavedModelGraph(t, language));
}

test("a TypeScript traversal admits the unique runtime body behind an overload", {
  skip: !relationPackage && "requires a saved TS/JS model package",
}, t => verifySavedModelGraph(t, "typescript", " export function root(): number;"));

test("the native calls CLI resolves two JS and MJS imports with explicit file scopes", {
  skip: !relationPackage && "requires a saved TS/JS call model package",
}, async t => {
  const repo = await mkdtemp(join(tmpdir(), "nn-code-ecmascript-call-scope-"));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const binary = process.env.NN_CODE_TEST_BINARY
    ?? fileURLToPath(new URL("../dist/bin/nn-code", import.meta.url));
  for (const extension of ["js", "mjs"]) {
    const [entry, middle, leaf] = ["entry", "middle", "leaf"].map(name => `${name}.${extension}`);
    await writeFile(join(repo, entry), `import { middle } from './${middle}';\nexport function entry() { return middle(); }\n`);
    await writeFile(join(repo, middle), `import { leaf } from './${leaf}';\nexport function middle() { return leaf(); }\n`);
    await writeFile(join(repo, leaf), "export function leaf() { return 7; }\n");
    const query = (...scopes) => {
      const run = spawnSync(binary, ["calls", "--repo", repo, "--language", "js", "--no-log",
        "--entry-file", entry, "--entry-symbol", "entry", "--max-depth", "2", "--model-package", relationPackage,
        ...scopes.flatMap(file => ["--scope", file])], { encoding: "utf8" });
      assert.ifError(run.error);
      return { exit: run.status, body: JSON.parse(run.stdout) };
    };
    const complete = query(entry, middle, leaf);
    const open = query(entry, middle);
    assert.equal(complete.exit, 0, JSON.stringify(complete.body.gaps));
    assert.equal(complete.body.status, "achieved");
    assert.deepEqual(complete.body.edges.map(edge => [edge.reachedDepth, edge.calleeDeclarationRef]),
      [[1, `decl:${middle}#top:middle`], [2, `decl:${leaf}#top:leaf`]]);
    assert.ok(complete.body.edges.every(edge => edge.evidenceRefs.some(ref => ref.includes('"confirmation"'))));
    assert.ok(complete.body.trace.selections.length > 0);
    assert.equal(open.exit, 2);
    assert.ok(open.body.coverage.openGapRefs.length > 0);
    assert.ok(open.body.edges.every(edge => edge.reachedDepth === 1 && edge.calleeDeclarationRef === `decl:${middle}#top:middle`));
  }
});

test("the native calls CLI verifies scoped imports with explicitly authorized compiler metadata", {
  skip: !relationPackage && "requires a saved TS/JS call model package",
}, async t => {
  const repo = await mkdtemp(join(tmpdir(), "nn-code-call-metadata-"));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const binary = process.env.NN_CODE_TEST_BINARY
    ?? fileURLToPath(new URL("../dist/bin/nn-code", import.meta.url));
  for (const [extension, metadata, content] of [
    ["js", "package.json", '{"type":"module"}'],
    ["ts", "tsconfig.json", '{"compilerOptions":{"module":"NodeNext"},"files":["entry.ts","leaf.ts"]}'],
  ]) {
    const entry = `${extension}/entry.${extension}`;
    const leaf = `${extension}/leaf.${extension}`;
    const config = `${extension}/${metadata}`;
    await mkdir(join(repo, extension));
    await writeFile(join(repo, entry), "import { leaf } from './leaf.js';\nexport function entry() { return leaf(); }\n");
    await writeFile(join(repo, leaf), "export function leaf() { return 7; }\n");
    await writeFile(join(repo, config), content);
    const query = (...scopes) => {
      const run = spawnSync(binary, ["calls", "--repo", repo, "--language", extension, "--no-log",
        "--entry-file", entry, "--entry-symbol", "entry", "--max-depth", "1", "--model-package", relationPackage,
        ...scopes.flatMap(file => ["--scope", file])], { encoding: "utf8" });
      assert.ifError(run.error);
      return { exit: run.status, body: JSON.parse(run.stdout) };
    };
    const unauthorized = query(entry, leaf);
    assert.equal(unauthorized.exit, 2);
    assert.deepEqual(unauthorized.body.edges, []);
    assert.equal(unauthorized.body.reasonCode, "MODEL_CALL_COVERAGE_INCOMPLETE");
    assert.equal(unauthorized.body.trace.stoppedAt, "coverage_incomplete");
    assert.equal(unauthorized.body.coverage.status, "partial");
    assert.deepEqual(unauthorized.body.coverage.openGapRefs, unauthorized.body.gaps.map(gap => gap.gapRef));
    assert.ok(unauthorized.body.trace.selections.length > 0);
    assert.ok(JSON.stringify(unauthorized.body.result).includes(
      `compiler configuration lies outside the accepted source scope: ${config}`));

    const complete = query(entry, leaf, config);
    assert.equal(complete.exit, 0, JSON.stringify(complete.body));
    assert.equal(complete.body.status, "achieved");
    assert.deepEqual(complete.body.edges.map(edge => edge.calleeDeclarationRef), [`decl:${leaf}#top:leaf`]);
    assert.ok(complete.body.trace.selections.some(selection => selection.candidateScores.length > 1));
    assert.deepEqual(complete.body.trace.selections, unauthorized.body.trace.selections);

    const missingLeaf = query(entry, config);
    assert.equal(missingLeaf.exit, 2);
    assert.deepEqual(missingLeaf.body.edges, []);
    assert.ok(missingLeaf.body.coverage.openGapRefs.length > 0);

    await rename(join(repo, config), join(repo, extension, "real-config.json"));
    await symlink("real-config.json", join(repo, config));
    const symbolicConfig = query(entry, leaf, config);
    assert.equal(symbolicConfig.exit, 2);
    assert.deepEqual(symbolicConfig.body.edges, []);
    assert.ok(JSON.stringify(symbolicConfig.body.result).includes(`compiler configuration is not a regular file: ${config}`));
  }
});

test("one native calls request verifies two hops using explicitly read type dependencies", {
  skip: !relationPackage && "requires a saved TS/JS call model package",
}, async t => {
  const repo = await mkdtemp(join(tmpdir(), "nn-code-call-verification-dependency-"));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const binary = process.env.NN_CODE_TEST_BINARY
    ?? fileURLToPath(new URL("../dist/bin/nn-code", import.meta.url));
  await writeFile(join(repo, "entry.ts"), [
    "import type { Output } from './output';",
    "import { middle } from './middle';",
    "export function entry(): Output { return middle(); }",
  ].join("\n"));
  await writeFile(join(repo, "middle.ts"),
    "import { leaf } from './leaf';\nexport function middle() { return leaf(); }\n");
  await writeFile(join(repo, "leaf.ts"), "export function leaf() { return 7; }\n");
  await writeFile(join(repo, "output.ts"), "import type { Base } from './base';\nexport type Output = Base;\n");
  await writeFile(join(repo, "base.ts"), "export type Base = number;\n");
  const query = (scopes, ...options) => {
    const run = spawnSync(binary, ["calls", "--repo", repo, "--language", "ts", "--no-log", "--full",
      "--entry-file", "entry.ts", "--entry-symbol", "entry", "--max-depth", "2",
      "--result-mode", "all", "--model-package", relationPackage,
      ...scopes.flatMap(file => ["--scope", file]), ...options], { encoding: "utf8" });
    assert.ifError(run.error);
    return { exit: run.status, body: JSON.parse(run.stdout) };
  };
  const directScope = ["entry.ts", "middle.ts", "leaf.ts"];
  const scopes = [...directScope, "output.ts", "base.ts"];
  const unobserved = query(scopes);
  assert.equal(unobserved.exit, 2);
  assert.deepEqual(unobserved.body.edges, []);
  assert.ok(JSON.stringify(unobserved.body.result).includes("SOURCE_NOT_IN_OBSERVED_SET"));
  const completed = query(scopes, "--read-file", "output.ts", "--read-file", "base.ts");
  assert.equal(completed.exit, 0, JSON.stringify(completed.body));
  assert.deepEqual(completed.body.edges.map(edge => [edge.reachedDepth, edge.calleeDeclarationRef]),
    [[1, "decl:middle.ts#top:middle"], [2, "decl:leaf.ts#top:leaf"]]);
  assert.deepEqual(completed.body.trace.selections[0], unobserved.body.trace.selections[0]);
  const confirmations = completed.body.result.report.evidence.filter(row => row.payload.kind === "confirmation");
  assert.ok(confirmations.every(row => row.payload.confirmation.reason === null));
  assert.ok(confirmations.some(row => ["output.ts", "base.ts"].every(file =>
    row.payload.confirmation.reads.some(read => read.file === file && read.outcome === "read"))));
  assert.deepEqual(completed.body.trace.verificationFiles, ["output.ts", "base.ts"]);

  await writeFile(join(repo, "base.ts"), Buffer.from([0xff]));
  const unreadable = query(scopes, "--read-file", "output.ts", "--read-file", "base.ts");
  assert.equal(unreadable.exit, 2);
  assert.equal(unreadable.body.reasonCode, "MODEL_CALL_COVERAGE_INCOMPLETE");
  assert.deepEqual(unreadable.body.edges, []);
  assert.deepEqual(unreadable.body.trace.selections[0], unobserved.body.trace.selections[0]);
  assert.ok(unreadable.body.result.report.evidence.some(row => row.payload.kind === "confirmation"
    && row.payload.confirmation.reads.some(read => read.file === "base.ts" && read.outcome === "failed")));

  const outside = query(directScope, "--read-file", "output.ts");
  assert.equal(outside.exit, 2);
  assert.equal(outside.body.reasonCode, "SOURCE_OUTSIDE_SCOPE");
  assert.deepEqual(outside.body.trace.selections, []);
  assert.deepEqual(outside.body.trace.observations, []);
});

test("the native calls CLI preserves a verified first hop when an import has no observed declaration", {
  skip: !relationPackage && "requires a saved TS/JS call model package",
}, async t => {
  const repo = await mkdtemp(join(tmpdir(), "nn-code-call-unobserved-import-"));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const binary = process.env.NN_CODE_TEST_BINARY
    ?? fileURLToPath(new URL("../dist/bin/nn-code", import.meta.url));
  await writeFile(join(repo, "entry.ts"),
    "import { middle } from './middle';\nexport function entry() { return middle(); }\n");
  await writeFile(join(repo, "middle.ts"),
    "import { indirect } from './barrel';\nexport function middle() { return indirect(); }\n");
  await writeFile(join(repo, "barrel.ts"), "export { indirect } from './leaf';\n");
  await writeFile(join(repo, "leaf.ts"), "export function indirect() { return 7; }\n");
  const run = spawnSync(binary, ["calls", "--repo", repo, "--language", "ts", "--no-log",
    "--scope", "entry.ts", "--scope", "middle.ts", "--scope", "barrel.ts", "--scope", "leaf.ts",
    "--entry-file", "entry.ts", "--entry-symbol", "entry", "--max-depth", "2",
    "--result-mode", "all", "--model-package", relationPackage], { encoding: "utf8" });
  assert.ifError(run.error);
  const result = JSON.parse(run.stdout);
  assert.equal(run.status, 2, run.stderr);
  assert.equal(result.reasonCode, "MODEL_CALL_COVERAGE_INCOMPLETE", JSON.stringify(result.result?.report.errors));
  assert.equal(result.trace.stoppedAt, "coverage_incomplete");
  assert.deepEqual(result.edges.map(edge => [edge.reachedDepth, edge.calleeDeclarationRef]),
    [[1, "decl:middle.ts#top:middle"]]);
  assert.ok(result.trace.selections.some(selection => selection.candidateScores.length > 1));
  const unavailable = result.trace.observations.find(row =>
    row.kind === "candidate_source" && row.status === "unavailable");
  assert.ok(unavailable?.reasons.some(reason => reason.includes("barrel.ts") && reason.includes("indirect")));
  assert.deepEqual(unavailable.reads.map(receipt => receipt.modules[0].file), ["middle.ts", "barrel.ts"]);
  assert.ok(result.gaps.some(gap => gap.observationRef === unavailable.site));
});

test("the native calls CLI preserves entry and body coverage gaps with source evidence", async t => {
  const repo = await mkdtemp(join(tmpdir(), "nn-code-call-entry-"));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const binary = process.env.NN_CODE_TEST_BINARY
    ?? fileURLToPath(new URL("../dist/bin/nn-code", import.meta.url));
  let packagePath = relationPackage;
  if (!packagePath) {
    // A valid engineering package exercises loading. These entry failures stop before scoring.
    const fixtures = new URL("fixtures/unified-64-slot/", import.meta.url);
    const thresholdsRef = "feature-thresholds-r-unified-step-encoder-v2.json";
    const missingModeTableRef = "missing-mode-table.json";
    await copyFile(new URL(thresholdsRef, fixtures), join(repo, thresholdsRef));
    await copyFile(new URL(missingModeTableRef, fixtures), join(repo, missingModeTableRef));
    const engineeringPackage = createUnifiedModelPackage({
      modelId: "engineering-only-call-entry", version: "1", route: { domain: "tsjs", decisionKind: "R" },
      tensors: createXavierTensors(11), resources: {
        thresholdsRef, thresholdsSchema: UNIFIED_FEATURE_THRESHOLDS_SCHEMA,
        missingModeTableRef, missingModeSchema: UNIFIED_MISSING_MODE_SCHEMA,
      },
    });
    packagePath = join(repo, "candidate.json");
    await writeFile(packagePath, JSON.stringify(engineeringPackage));
  }
  const tsx = "function view() {\n  const callback = useCallback(() => leaf(), []);\n}\n";
  const js = "(function () {\n  function showFailure() { return message(); }\n})();\n";
  await writeFile(join(repo, "entry.tsx"), tsx);
  await writeFile(join(repo, "entry.js"), js);
  for (const [file, source, language, name, reason, declarations] of [
    ["entry.tsx", tsx, "ts", "callback", "MODEL_CALL_ENTRY_UNSUPPORTED", 1],
    ["entry.js", js, "js", "showFailure", "MODEL_CALL_ENTRY_UNSUPPORTED", 1],
    ["entry.js", js, "js", "missing", "MODEL_CALL_ENTRY_UNOBSERVED", 0],
  ]) {
    const run = spawnSync(binary, ["calls", "--repo", repo, "--scope", file, "--language", language,
      "--entry-file", file, "--entry-symbol", name, "--model-package", packagePath, "--no-log"], { encoding: "utf8" });
    assert.ifError(run.error);
    assert.equal(run.status, 2, run.stderr);
    const result = JSON.parse(run.stdout);
    assert.equal(result.status, "incomplete");
    assert.equal(result.reasonCode, reason);
    assert.deepEqual(result.edges, []);
    assert.equal(result.trace.stoppedAt, "entry_observation");
    assert.deepEqual(result.trace.entry.receipt, { file, bytes: Buffer.byteLength(source) });
    assert.equal(result.trace.entry.declarations.length, declarations);
    if (declarations > 0) assert.equal(result.trace.entry.declarations[0].nameSpan.startLine, 2);
    assert.deepEqual(result.trace.selections, []);
  }
  const bodyFile = "body.js";
  await writeFile(join(repo, bodyFile), "function entry() { console.log('value'); }\n");
  const run = spawnSync(binary, ["calls", "--repo", repo, "--scope", bodyFile, "--language", "js",
    "--entry-file", bodyFile, "--entry-symbol", "entry", "--model-package", packagePath, "--no-log"], { encoding: "utf8" });
  assert.ifError(run.error);
  assert.equal(run.status, 2, run.stderr);
  const report = JSON.parse(run.stdout);
  assert.equal(report.status, "incomplete");
  assert.equal(report.reasonCode, "MODEL_CALL_COVERAGE_INCOMPLETE");
  assert.deepEqual(report.edges, []);
  const observed = report.trace.observations.find(row => row.kind === "body_expansion");
  assert.equal(observed.unadmittedSites.length, 1);
  const [gap] = report.gaps;
  assert.equal(gap.kind, "unsupported");
  assert.equal(gap.observationRef, observed.unadmittedSites[0].callSiteRef);
  assert.deepEqual(report.coverage.openGapRefs, [gap.gapRef]);
  assert.ok(gap.receiptRef);
  assert.ok(report.result.report.evidence.some(row => row.id === gap.receiptRef && row.payload.kind === "coverage"));
});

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

test("a graph model observes the anchored caller and evaluates the same relation with the real receipt", {
  skip: !relationPackage && "requires a saved TS/JS model package",
}, async t => {
  const { runTsJsObservedCallGraph } = await import("../dist/adapters/tsjs-observed-call-graph.js");
  const repo = await mkdtemp(join(tmpdir(), "nn-code-call-graph-observe-"));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const entryFile = "entry.ts";
  const targetFile = "middle.ts";
  const entryLine = "export function root() { return branch() + extra(); }";
  await writeFile(join(repo, entryFile), `import { branch, extra } from "./middle";\n${entryLine}\n`);
  const otherCall = "Math.abs(42)";
  const otherSource = `export function branch() { return ${otherCall}; }\nexport function extra() { return 1; }\n`;
  await writeFile(join(repo, targetFile), otherSource);
  const requestId = "graph-observe-known";
  const entry = "decl:entry.ts#top:root";
  const callSiteRef = "call:entry.ts@2:33-2:41";
  const pendingRelationRef = "relation:direct-observe";
  const family = { sourceGroup: requestId, language: "typescript", semanticStratum: "module_export",
    partition: "LIVE", derivationFamily: requestId };
  const bridgeInput = {
    ...family, sampleId: requestId, entryFile, route: "lexical", stepId: "step:0", fromStepId: null,
    request: { requestRef: requestId,
      requestedDeclaration: { declarationRef: "decl:middle.ts#top:branch", moduleRef: `module:${targetFile}`,
        name: "branch", role: "export", kind: "function", evidenceRefs: [] },
      relationObligation: { requestRef: requestId, pendingRelationRef, callSiteRef, calleeName: null } },
    producerRequest: { repo, language: "typescript", scope: ["."], files: [entryFile] },
    remainingObligations: [`module:${targetFile}`, "second-reference-to-the-same-call"].map(ref => ({ kind: "observe", ref, pendingRelationRef,
      arguments: [{ name: "target", type: "call_site", valueRef: callSiteRef }],
      informationGain: { state: "known", value: "resolves_target", evidenceRefs: [] } })),
    localCandidateCursor: { pendingRelationRef, state: "closed", evidenceRefs: [] },
  };
  const bridge = await observeTsJsStepwiseRequest(bridgeInput);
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
  const captures = [];
  const result = await runTsJsObservedCallGraph({ ...graphRequest, onStepSelection: capture => captures.push(capture) });
  assert.equal(result.kind, "run_result", JSON.stringify(result));
  assert.equal(result.report.atomicResults.length, 2, JSON.stringify({ control: result.report.control, choices: captures.map(c => c.chosen) }));
  const { candidateChoice, executionReceipt, observedPostState } = result.report.atomicResults[0].sourceResult.value;
  assert.equal(candidateChoice.optionSemantics, "observe");
  assert.equal(executionReceipt.action, "submit_observe");
  assert.equal(executionReceipt.outcome, "success");
  assert.deepEqual(executionReceipt.evidenceRefs, ["ev:step:0:entry.ts:read"]);
  assert.ok(observedPostState.observedFacts.includes("import:branch as branch<-./middle"));
  const { cursor } = result.report.frames.find(frame => frame.frameId === result.acceptedRoot.rootFrameId);
  const next = result.report.atomicResults[1].sourceResult.value;
  assert.equal(next.previousActionRef, executionReceipt.actionRef);
  assert.equal(captures[1].context.action.receiptRef, executionReceipt.receiptId);
  assert.equal(captures[1].context.currentRelation.pendingRelationRef, pendingRelationRef);
  assert.ok(captures[1].context.state.facts.some(fact => fact.value.value === "import:branch as branch<-./middle"));
  assert.notEqual(captures[1].context.candidateGroup.candidateGroupRef, observedPostState.candidateGroupRef);
  assert.ok(!captures[1].candidates.some(candidate => candidate.candidateRef === candidateChoice.candidateRef));
  assert.ok(!captures[1].candidates.some(candidate => candidate.optionSemantics === "observe"));
  assert.equal(next.executionReceipt.terminalJudgement, "judge=unknown");
  const [readStep, judgeStep] = result.report.atomicResults;
  const judgeFrame = result.report.frames.find(frame => frame.frameId === judgeStep.frameId);
  assert.equal(judgeFrame.goal.parentStateRef, readStep.observedStateRef);
  const readEvidence = result.report.evidence.filter(item => item.payload.kind === "relation"
    && item.payload.sourceRef === executionReceipt.evidenceRefs[0]);
  assert.equal(readEvidence.length, 1);
  assert.equal(readEvidence[0].stateRef, readStep.observedStateRef);
  assert.equal(cursor.ledgers.relations.find(relation => relation.pendingRelationRef === pendingRelationRef).receiptRef,
    next.executionReceipt.receiptId);
  assert.deepEqual(cursor.ledgers.edgeOccurrences, []);
  assert.equal(evaluateCallGraphCursor(cursor), "unknown");

  const limited = await runTsJsObservedCallGraph({ ...graphRequest, requestId: `${requestId}:budget`, limits: { maxDerivedGoals: 1 } });
  assert.equal(limited.kind, "run_result");
  assert.equal(limited.report.control.stopReason, "budget");
  assert.equal(limited.report.atomicResults.length, 1);
  const limitedRead = limited.report.atomicResults[0].sourceResult.value.executionReceipt;
  const limitedCursor = limited.report.frames.find(frame => frame.frameId === limited.acceptedRoot.rootFrameId).cursor;
  assert.equal(limitedRead.outcome, "success");
  assert.equal(limitedCursor.active.pendingRelationRef, pendingRelationRef);
  assert.equal(limitedCursor.active.decisionReceiptRef, limitedRead.receiptId);
  assert.deepEqual(limitedCursor.ledgers.edgeOccurrences, []);

  const { restoreCallGraphCursor } = await import("../dist/adapters/tsjs-call-graph-continuation.js");
  const checkpoint = limited.report.continuation;
  const readStateRef = limited.report.atomicResults[0].observedStateRef;
  const stages = new Map(checkpoint.dependencies.map(({ condition }) => [condition.id, {
    candidateGroupRef: condition.goal.candidateGroupRef, pendingRelationRef: condition.goal.pendingRelationRef,
    stateRef: condition.goal.parentStateRef,
  }]));
  const stateGroups = new Map(checkpoint.states.flatMap(({ id, value }) => value.last === null ? [] : [[id, {
    candidateGroupRef: value.last.localState.candidateGroupRef,
    previousReceiptRef: value.last.localState.context.action.receiptRef,
    previousActionRef: value.last.localState.context.action.previousActionRef,
  }]]));
  const groups = new Map([...stages.values()].map(stage => [stage.candidateGroupRef, {
    pendingRelationRef: stage.pendingRelationRef, callSiteRelationRef: observation.sites[0].callSiteRelationRef,
  }]));
  const accepted = checkpoint.acceptedRoot;
  const rootWitness = graphRequest.entryWitness;
  const sourceReceipt = limited.report.evidence.find(item => item.id === observation.receiptRef);
  const { scopeRef, enumeratedRefs } = graphRequest.scopeProofs[0];
  const stop = { reason: "budget_exhausted", sourceRef: accepted.requestId, receiptRef: null, errorRef: checkpoint.primaryErrorId };
  const actualRead = { kind: "observe", candidateGroupRef: limited.report.atomicResults[0].sourceResult.value.observedPostState.candidateGroupRef,
    actionRef: limitedRead.actionRef, stateRef: readStateRef,
    evidenceRefs: limited.report.evidence.filter(item => item.payload.kind === "relation" && item.stateRef === readStateRef
      && limitedRead.evidenceRefs.includes(item.payload.sourceRef)).map(item => item.id) };
  const runtime = {
    acceptedRoot: { ...accepted, rootGoal: graphRequest.graph }, stopReason: limited.report.control.stopReason, stop,
    remainingRequirements: checkpoint.remainingRequirements, stages, groups, stateGroups,
    states: new Set(checkpoint.states.map(state => state.id)),
    evidence: new Set(limited.report.evidence.map(item => item.id)),
    receipts: new Map([[sourceReceipt.id, {
      kind: "source", stateRef: sourceReceipt.stateRef, expansionRef: `${accepted.requestId}:expansion:0:${entry}`,
      declarationRef: sourceReceipt.payload.proof.declarationRef,
      sites: [{ callSiteRelationRef: callSiteRef, candidates: [{ pendingRelationRef, bindingCandidateRef: null }] }],
    }], [limitedRead.receiptId, actualRead]]),
    witnesses: new Map([[rootWitness.witnessPathRef, { ...rootWitness, declarationRef: entry, reachedDepth: 0, edge: null }]]),
    errors: new Set(checkpoint.errors.map(error => error.errorId)),
    scope: [{ scopeRef, cursorRef: `${accepted.requestId}:scope:0`, status: "closed", enumeratedRefs, nextRef: null }],
  };
  const saved = JSON.parse(JSON.stringify(limitedCursor));
  assert.deepEqual(saved.stop, stop);
  assert.deepEqual(restoreCallGraphCursor(saved, runtime), saved);
  const activeStage = stages.get(checkpoint.remainingRequirements[0].conditionId);
  assert.equal(activeStage.stateRef, readStateRef);
  for (const groupRef of ["impostor-group", actualRead.candidateGroupRef]) {
    const conditionId = callGraphStepCondition(pendingRelationRef, groupRef);
    assert.throws(() => restoreCallGraphCursor({ ...saved, active: { ...saved.active, candidateGroupRef: groupRef } }, {
      ...runtime, groups: new Map(groups).set(groupRef, groups.get(activeStage.candidateGroupRef)),
      stages: new Map(stages).set(conditionId, { ...activeStage, candidateGroupRef: groupRef }),
      remainingRequirements: [{ frameId: accepted.rootFrameId, conditionId }],
    }), /active candidate group/);
  }
  for (const receipt of [{ ...actualRead, actionRef: "wrong-action" }, { ...actualRead, stateRef: rootWitness.stateRef },
    { ...actualRead, kind: "false" }]) {
    assert.throws(() => restoreCallGraphCursor(saved, {
      ...runtime, receipts: new Map(runtime.receipts).set(limitedRead.receiptId, receipt),
    }), /active candidate group|decision receipt history/);
  }

  const secondRequest = `${requestId}:extra`;
  const secondColumn = entryLine.indexOf("extra()") + 1;
  const secondSiteRef = `call:${entryFile}@2:${secondColumn}-2:${secondColumn + "extra()".length}`;
  const secondPendingRef = JSON.stringify([pendingRelationRef, activeStage.candidateGroupRef]);
  const secondBridge = await observeTsJsStepwiseRequest({
    ...family, sampleId: secondRequest, entryFile, route: "lexical", stepId: "step:0", fromStepId: null,
    request: { requestRef: secondRequest,
      requestedDeclaration: { declarationRef: "decl:middle.ts#top:extra", moduleRef: `module:${targetFile}`,
        name: "extra", role: "export", kind: "function", evidenceRefs: [] },
      relationObligation: { requestRef: secondRequest, pendingRelationRef: secondPendingRef, callSiteRef: secondSiteRef, calleeName: null } },
    producerRequest: { repo, language: "typescript", scope: ["."], files: [entryFile] },
    remainingObligations: [], localCandidateCursor: { pendingRelationRef: secondPendingRef, state: "closed", evidenceRefs: [] },
  });
  assert.ok(secondBridge.record, secondBridge.reasons.join("; "));
  const [secondEpisode] = readStepwiseEpisodeRecords(family, [secondBridge.record]);
  const collision = await runTsJsObservedCallGraph({ ...graphRequest, requestId: `${requestId}:two-relations`,
    observations: [{ ...observation, sites: [...observation.sites, { callSiteRelationRef: secondSiteRef,
      candidates: [{ episode: secondEpisode, bindingCandidateRef: null }],
    }] }],
  });
  assert.equal(collision.kind, "run_result");
  const collisionCursor = collision.report.frames.find(frame => frame.frameId === collision.acceptedRoot.rootFrameId).cursor;
  assert.equal(collision.report.atomicResults.length, 3, JSON.stringify(collision.report.errors));
  assert.deepEqual(collisionCursor.ledgers.relations.map(relation => relation.pendingRelationRef), [pendingRelationRef, secondPendingRef]);
  assert.ok(collisionCursor.ledgers.relations.every(relation => relation.status !== "pending"));

  const sourceBridge = await observeTsJsStepwiseRequest({
    ...bridgeInput, producerRequest: { ...bridgeInput.producerRequest, files: [entryFile, targetFile] },
  });
  assert.ok(sourceBridge.record, sourceBridge.reasons.join("; "));
  const [{ observedBindings: [observedEdge] }] = readStepwiseEpisodeRecords(family, [sourceBridge.record]);
  // Add the actual import identity to the caller-only fixture, with the target's contents withheld.
  const edgeEvidence = [callSiteRef, observation.receiptRef];
  const unreadEdge = {
    ...observedEdge,
    sourceContent: { state: "not_requested", resultRefs: [], reason: null, evidenceRefs: [] },
    sourceModule: { ...observedEdge.sourceModule, evidenceRefs: edgeEvidence },
    targetModule: { ...observedEdge.targetModule, evidenceRefs: edgeEvidence },
    visibility: { ...observedEdge.visibility, evidenceRefs: edgeEvidence },
    evidenceRefs: edgeEvidence,
  };
  const advanceEpisode = { ...episode, observedBindings: [unreadEdge], remainingObligations: [{
    kind: "advance", ref: unreadEdge.edgeRef, pendingRelationRef,
    arguments: [{ name: "target", type: "binding_edge", valueRef: unreadEdge.edgeRef }],
    informationGain: { state: "known", value: "advances_chain", evidenceRefs: edgeEvidence },
  }] };
  const advanceRequest = { ...graphRequest, requestId: `${requestId}:bound-read`, observations: [{ ...observation, sites: [{
    callSiteRelationRef: callSiteRef, candidates: [{ episode: advanceEpisode, bindingCandidateRef: null }],
  }] }] };
  const advances = [];
  const advanced = await runTsJsObservedCallGraph({ ...advanceRequest, onStepSelection: capture => advances.push(capture) });
  assert.equal(advanced.kind, "run_result");
  assert.equal(advanced.report.atomicResults.length, 2);
  const [advanceResult, advanceJudge] = advanced.report.atomicResults.map(step => step.sourceResult.value);
  assert.equal(advanceResult.executionReceipt.action, "submit_read");
  assert.equal(advanceResult.executionReceipt.outcome, "success");
  assert.ok(advanceResult.observedPostState.observedFacts.includes("export:branch"));
  assert.equal(advanceJudge.executionReceipt.action, "submit_terminal_judgement");
  assert.equal(advanceJudge.previousActionRef, advanceResult.executionReceipt.actionRef);
  assert.equal(advances[1].context.action.receiptRef, advanceResult.executionReceipt.receiptId);
  assert.ok(!advances[1].candidates.some(candidate => candidate.optionSemantics === "advance"));

  const twoReads = { ...advanceEpisode, remainingObligations: [...advanceEpisode.remainingObligations, episode.remainingObligations[0]] };
  const readCaptures = [];
  const combined = await runTsJsObservedCallGraph({ ...advanceRequest, requestId: `${requestId}:two-reads`,
    observations: [{ ...observation, sites: [{ callSiteRelationRef: callSiteRef,
      candidates: [{ episode: twoReads, bindingCandidateRef: null }],
    }] }],
    onStepSelection: capture => readCaptures.push(capture),
  });
  assert.equal(combined.kind, "run_result");
  const combinedReceipts = combined.report.atomicResults.map(step => step.sourceResult.value.executionReceipt);
  assert.deepEqual(combinedReceipts.map(receipt => receipt.action), ["submit_read", "submit_observe", "submit_terminal_judgement"]);
  assert.equal(readCaptures[1].context.action.receiptRef, combinedReceipts[0].receiptId);
  assert.equal(readCaptures[2].context.action.receiptRef, combinedReceipts[1].receiptId);
  const verifiedContent = readCaptures[1].context.bindingEdges.find(edge => edge.edgeRef === unreadEdge.edgeRef).sourceContent;
  assert.equal(verifiedContent.state, "observed");
  assert.deepEqual(verifiedContent.evidenceRefs, combinedReceipts[0].evidenceRefs);
  assert.deepEqual(readCaptures[2].context.bindingEdges.find(edge => edge.edgeRef === unreadEdge.edgeRef).sourceContent, verifiedContent);
  assert.ok(!readCaptures[2].candidates.some(candidate => candidate.optionSemantics === "advance" || candidate.optionSemantics === "observe"));

  const failedBinding = await runTsJsObservedCallGraph({ ...advanceRequest, requestId: `${requestId}:changed-export`,
    onStepSelection: () => writeFileSync(join(repo, targetFile), "export function other() {}\n"),
  }).finally(() => writeFile(join(repo, targetFile), otherSource));
  assert.equal(failedBinding.kind, "run_result");
  assert.equal(failedBinding.report.atomicResults.length, 1);
  const actual = failedBinding.report.atomicResults[0].sourceResult.value;
  assert.equal(actual.executionReceipt.outcome, "success");
  assert.ok(actual.observedPostState.observedFacts.includes("export:other"));
  const failedCursor = failedBinding.report.frames.find(frame => frame.frameId === failedBinding.acceptedRoot.rootFrameId).cursor;
  const [{ kind, receiptRef }] = failedCursor.gaps;
  assert.equal(kind, "coverage_incomplete");
  assert.equal(receiptRef, actual.executionReceipt.receiptId);
  assert.deepEqual(failedCursor.ledgers.edgeOccurrences, []);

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
    ...graphRequest, requestId: `${requestId}:different-call-site`,
    scopeProofs: [{ scopeRef: ".", enumeratedRefs: [entryFile, targetFile, variantFile] }],
    observations: [{ ...observation, sites: [{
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
