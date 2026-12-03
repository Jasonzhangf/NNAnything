import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import {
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

test("a traversal keeps its saved model binding from the first confirmed hop to the second", {
  skip: !relationPackage && "requires a saved TS/JS model package",
}, async t => {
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
  const files = {
    "entry.ts": 'import { branch } from "./middle.js";\nexport function root() { return branch(); }\n',
    "middle.ts": 'import { leaf } from "./leaf.js";\nexport function branch() { return leaf(); }\n',
    "leaf.ts": "export function leaf() { return 42; }\n",
  };
  for (const [filename, source] of Object.entries(files)) await writeFile(join(sourceRoot, filename), source);
  // Raw locator and target candidates for the approved anchored relation
  // consumer. No actual relation verdict is provided to the model.
  const root = "decl:entry.ts#top:root";
  const branch = "decl:middle.ts#top:branch";
  const leaf = "decl:leaf.ts#top:leaf";
  const observedSites = {
    [root]: { callerFile: "entry.ts", targetFile: "middle.ts", candidate: "branch" },
    [branch]: { callerFile: "middle.ts", targetFile: "leaf.ts", candidate: "leaf" },
  };
  const requestedFiles = Object.keys(files).sort();
  let cursor = createCallGraphCursor("request:graph", {
    entryDeclarationRef: root, scopeRefs: ["."], maxDepth: 2, outcome: "all",
  }, witness(root));
  const captures = [];
  const rootSource = await readFile(join(sourceRoot, "entry.ts"), "utf8");
  assert.match(rootSource, /export function root\(\)/);
  const pathEvidence = new Map([[cursor.frontier[0].witnessPathRef, { declarationRef: root, depth: 0 }]]);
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
    const family = { sourceGroup: "graph-known-source", language: "typescript", semanticStratum: "module_export",
      partition: "LIVE", derivationFamily: "graph-known-source" };
    const requestRef = `request:graph:${next.declarationRef}`;
    const bridge = await observeTsJsStepwiseRequest({
      ...family, sampleId: requestRef, entryFile: callerFile, route: "lexical",
      request: { requestRef, requestedDeclaration, relationObligation: { requestRef, pendingRelationRef, callSiteRef, calleeName: null } },
      stepId: "step:0", fromStepId: null, remainingObligations: [],
      localCandidateCursor: { pendingRelationRef, state: "closed", evidenceRefs: [] },
      producerRequest: { repo: sourceRoot, language: "typescript", scope: ["."], files: Object.keys(files) },
    });
    assert.ok(bridge.record, bridge.reasons.join("; "));
    const episodes = readStepwiseEpisodeRecords(family, [bridge.record]);
    const sourceRead = episodes[0].receipts[0];
    assert.equal(sourceRead.outcome, "success");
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
        cursor = openCallGraphRelation(cursor, pendingRelationRef, capture.context.candidateGroup.candidateGroupRef);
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
    const parentPath = pathEvidence.get(next.witnessPathRef);
    assert.equal(parentPath.declarationRef, next.declarationRef);
    assert.equal(parentPath.depth, depth - 1);
    const witnessPathRef = `witness:${next.witnessPathRef}:${callSiteRef}:${depth}`;
    pathEvidence.set(witnessPathRef, {
      parentWitnessPathRef: next.witnessPathRef, declarationRef: requestedDeclaration.declarationRef,
      callSiteRef, depth, receiptRef: execution.receiptId, sourceEvidence,
    });
    cursor = recordCallGraphOutcome(cursor, {
      kind: "true", pendingRelationRef, candidateGroupRef: cursor.active.candidateGroupRef,
      decisionReceiptRef: execution.receiptId, stateRef: execution.postStateRef, evidenceRefs: sourceEvidence,
      edge: edgeWitness(cursor, { confirmedEdgeRef: `edge:${callSiteRef}:${requestedDeclaration.declarationRef}`,
        calleeDeclarationRef: requestedDeclaration.declarationRef, stateRef: execution.postStateRef,
        witnessPathRef, evidenceRefs: sourceEvidence }, execution.receiptId),
    });
    cursor = closeCallGraphExpansion(cursor);
  }
  const observedFiles = (await readdir(sourceRoot)).filter(filename => requestedFiles.includes(filename)).sort();
  assert.deepEqual(observedFiles, requestedFiles);
  const incomplete = exhausted(recordCallGraphScope(cursor, ".", {
    status: "open", nextRef: "middle.ts", enumeratedRefs: observedFiles.filter(file => file !== "middle.ts"),
  }));
  assert.equal(incomplete.ledgers.edgeOccurrences.length, 2);
  assert.equal(evaluateCallGraphCursor(incomplete), "unknown");
  cursor = exhausted(recordCallGraphScope(cursor, ".", {
    status: "closed", nextRef: null, enumeratedRefs: observedFiles,
  }));
  assert.deepEqual(cursor.ledgers.depthBoundaries.map(row => [row.declarationRef, row.reachedDepth]), [[leaf, 2]]);
  assert.deepEqual(captures.map(choice => choice.candidateRef), ["c:judge:true", "c:judge:true"]);
  assert.deepEqual(cursor.ledgers.edgeOccurrences.map(edge => [
    edge.parentDeclarationRef, edge.calleeDeclarationRef, edge.reachedDepth,
  ]), [[root, branch, 1], [branch, leaf, 2]]);
  assert.ok(cursor.ledgers.edgeOccurrences.every(edge => edge.receiptRef && edge.evidenceRefs.length > 0));
  for (const edge of cursor.ledgers.edgeOccurrences) {
    const path = pathEvidence.get(edge.witnessPathRef);
    assert.deepEqual([path.declarationRef, path.depth, path.receiptRef],
      [edge.calleeDeclarationRef, edge.reachedDepth, edge.receiptRef]);
  }
  assert.equal(evaluateCallGraphCursor(cursor), "satisfied");
  t.diagnostic(JSON.stringify({ captures, paths: [...pathEvidence], edgeOccurrences: cursor.ledgers.edgeOccurrences }));
});
