import assert from "node:assert/strict";
import test from "node:test";
import {
  DISCOVER_VERIFY_ENCODER_VERSION,
  DISCOVER_VERIFY_SLOT_MAP,
  DISCOVER_VERIFY_STATE_SLOTS,
  encodeDiscoverVerifyGroup,
  encodeLiteralSearchGroup,
  LITERAL_SEARCH_INITIAL_OBSERVATION,
  LITERAL_SEARCH_RECHECK_ENCODER_VERSION,
  literalSearchSlotMap,
} from "../dist/training/literal-search-encoder.js";
import { validateDiscoverVerifyTrainGroups } from "../dist/training/literal-search-train-data.js";
import { literalSearchResources } from "../dist/training/literal-search-package.js";
import { runUnifiedDiscoverVerify } from "../dist/adapters/cli/unified-discover-verify.js";
import { applyDiscoverVerifyReceipt, createInitialDiscoverVerifyState } from "../dist/filters/discover-verify-fsm-op.js";

function activeSlots({ vector }) {
  assert.equal(vector.length, 64);
  return vector.flatMap((value, index) => (value === 1 ? [index] : []));
}

/**
 * Deterministic test-only linear-in-ReLU-pass-through MLP tensor that maps
 * specific action slots to fixed positive weights for contract testing.
 * Not a trained candidate; used only to exercise harness state transitions.
 */
function makeContractTestTensors(slotWeights) {
  const hidden = 64;
  const W1 = new Array(hidden * 64).fill(0);
  const b1 = new Array(hidden).fill(0);
  const W2 = new Array(hidden * hidden).fill(0);
  const b2 = new Array(hidden).fill(0);
  const W3 = new Array(hidden).fill(0);
  const b3 = [0];
  // Use hidden unit 0 as a positive pass-through accumulator for active slot weights.
  for (const [slot, weight] of Object.entries(slotWeights)) {
    W1[Number(slot)] = weight;
  }
  W2[0] = 1;
  W3[0] = 1;
  return { W1, b1, W2, b2, W3, b3 };
}

test("discover-verify slot map preserves recheck slots 0..12 and uses slots 13..27", () => {
  const recheckSlots = literalSearchSlotMap(LITERAL_SEARCH_RECHECK_ENCODER_VERSION);
  assert.equal(DISCOVER_VERIFY_SLOT_MAP.length, 64);
  assert.deepEqual(DISCOVER_VERIFY_SLOT_MAP.slice(0, 13), recheckSlots.slice(0, 13));
  assert.equal(DISCOVER_VERIFY_SLOT_MAP[13], "action.EXPAND_SCOPE");
  assert.equal(DISCOVER_VERIFY_SLOT_MAP[14], "action.DISPATCH_VERIFY");
  assert.equal(DISCOVER_VERIFY_SLOT_MAP[15], "action.STOP_ACHIEVED");
  assert.equal(DISCOVER_VERIFY_SLOT_MAP[DISCOVER_VERIFY_STATE_SLOTS.querySemanticVerify], "query.semantic_verify");
  assert.equal(DISCOVER_VERIFY_SLOT_MAP[DISCOVER_VERIFY_STATE_SLOTS.grantBridgeStepRemaining], "grant.bridge_step_remaining");
  assert.ok(DISCOVER_VERIFY_SLOT_MAP.slice(28).every(slot => slot === "reserved"));

  // Resource schema helper stays aligned with the new encoder version.
  const resources = literalSearchResources(DISCOVER_VERIFY_ENCODER_VERSION);
  assert.equal(resources.slotMap.encoderVersion, DISCOVER_VERIFY_ENCODER_VERSION);
  assert.deepEqual(resources.slotMap.slots, DISCOVER_VERIFY_SLOT_MAP);
});

test("pure literal search encoding stays byte-identical under discover-verify encoder", () => {
  const obsList = [
    LITERAL_SEARCH_INITIAL_OBSERVATION,
    { coverage: "complete", matches: "some" },
    { coverage: "complete", matches: "none" },
    { coverage: "partial", matches: "some", recheck: "stdout_limit_with_grant" },
  ];
  for (const obs of obsList) {
    const legacy = encodeLiteralSearchGroup(obs, LITERAL_SEARCH_RECHECK_ENCODER_VERSION);
    const extended = encodeDiscoverVerifyGroup({ ...obs, semanticVerify: false });
    assert.deepEqual(extended, legacy);
  }
});

test("every semantic discover-verify legal group has >= 2 candidates and validates cleanly", () => {
  const sampleSpecs = [
    // Old literal search groups (5 actions)
    { id: "lit-init", obs: { ...LITERAL_SEARCH_INITIAL_OBSERVATION, semanticVerify: false }, label: "SEARCH_RG" },
    { id: "lit-match", obs: { coverage: "complete", matches: "some", semanticVerify: false }, label: "STOP_MATCHES" },
    { id: "lit-none", obs: { coverage: "complete", matches: "none", semanticVerify: false }, label: "STOP_NO_MATCH" },
    { id: "lit-partial", obs: { coverage: "partial", matches: "some", semanticVerify: false }, label: "STOP_INCOMPLETE" },
    { id: "lit-recheck", obs: { coverage: "partial", matches: "some", recheck: "stdout_limit_with_grant", semanticVerify: false }, label: "RECHECK_RG" },
    // New discover-verify bridge groups (adds EXPAND_SCOPE, DISPATCH_VERIFY, STOP_ACHIEVED)
    {
      id: "bridge-unknown-anchor",
      obs: { coverage: "unknown", matches: "unknown", semanticVerify: true, resultModeAll: true, bridgeStepRemaining: true },
      label: "SEARCH_RG",
    },
    {
      id: "bridge-known-anchor",
      obs: {
        coverage: "unknown", matches: "unknown", semanticVerify: true, resultModeAll: true,
        anchorKnown: true, scopeReadyForVerify: true, bridgeStepRemaining: true,
      },
      label: "DISPATCH_VERIFY",
    },
    {
      id: "bridge-expand-after-search",
      obs: {
        coverage: "complete", matches: "some", semanticVerify: true, resultModeAll: true,
        anchorKnown: true, scopeReadyForVerify: false, scopeExpandableCandidate: true, bridgeStepRemaining: true,
      },
      label: "EXPAND_SCOPE",
    },
    {
      id: "bridge-verify-after-expand",
      obs: {
        coverage: "complete", matches: "some", semanticVerify: true, resultModeAll: true,
        anchorKnown: true, scopeReadyForVerify: true, bridgeStepRemaining: true,
      },
      label: "DISPATCH_VERIFY",
    },
    {
      id: "bridge-stop-achieved",
      obs: {
        coverage: "complete", matches: "some", semanticVerify: true, resultModeAll: true,
        anchorKnown: true, scopeReadyForVerify: true, verifyStatus: "achieved", verifyScopeClosureComplete: true,
      },
      label: "STOP_ACHIEVED",
    },
    {
      id: "bridge-unrecoverable-stop",
      obs: {
        coverage: "complete", matches: "some", semanticVerify: true, resultModeAll: true,
        anchorKnown: true, scopeReadyForVerify: true, verifyStatus: "incomplete", verifyUnrecoverableGap: true,
      },
      label: "STOP_INCOMPLETE",
    },
  ];

  const trainEntries = sampleSpecs.map(({ id, obs, label }) => {
    const encoded = encodeDiscoverVerifyGroup(obs);
    assert.ok(encoded.length >= 2, `group ${id} must have at least 2 candidates`);
    return {
      observation: obs,
      group: {
        groupRef: id,
        candidates: encoded.map(({ action, vector }) => ({
          candidateRef: `${id}:${action}`,
          input: vector,
          optionSemantics: action,
          candidateKind: "action",
        })),
        allowedCandidateRefs: [`${id}:${label}`],
      },
    };
  });

  assert.doesNotThrow(() => validateDiscoverVerifyTrainGroups(trainEntries));

  // Reject conflicting supervision for the same projection.
  assert.throws(() => validateDiscoverVerifyTrainGroups([
    ...trainEntries,
    {
      observation: sampleSpecs[9].obs,
      group: {
        ...trainEntries[9].group,
        groupRef: "bridge-stop-achieved-conflict",
        allowedCandidateRefs: ["bridge-stop-achieved:STOP_INCOMPLETE"],
      },
    },
  ]), /conflicting supervision/);

  // Verify exact active slots on the known-anchor fast-path group.
  const fastPath = encodeDiscoverVerifyGroup(sampleSpecs[6].obs);
  assert.deepEqual(fastPath.map(e => e.action), ["SEARCH_RG", "DISPATCH_VERIFY", "STOP_INCOMPLETE"]);
  assert.deepEqual(activeSlots(fastPath[1]), [2, 5, 14, 16, 17, 18, 19, 27]);
});

test("bridge executes SEARCH_RG -> EXPAND_SCOPE -> DISPATCH_VERIFY -> STOP_ACHIEVED in one request", async () => {
  // Rank preference: STOP_ACHIEVED > DISPATCH_VERIFY > EXPAND_SCOPE > SEARCH_RG > STOP_INCOMPLETE
  const tensors = makeContractTestTensors({ 15: 5, 14: 4, 13: 3, 6: 2, 9: 1, 8: 0.5 });
  const result = await runUnifiedDiscoverVerify({
    model: {
      packageRef: "test-fixture",
      modelId: "test.discover-verify.a",
      version: "0.0.0-test",
      encoderVersion: DISCOVER_VERIFY_ENCODER_VERSION,
      tensors,
    },
    authorizedScope: "docs/ui/operators",
    symbol: "formatOwnerLabel",
    semanticVerify: true,
    resultMode: "all",
    operators: {
      async search() {
        return {
          receiptRef: "search-1",
          coverage: "complete",
          matches: "some",
          candidateFiles: ["docs/ui/operators/task-tree.js"],
          candidateHits: [{ file: "docs/ui/operators/task-tree.js", line: 28, column: 17 }],
        };
      },
      async expandScope({ candidateFiles }) {
        return {
          receiptRef: "expand-1",
          addedFiles: candidateFiles,
          addedConfigFiles: [],
          anchorKnown: true,
          scopeReadyForVerify: true,
          moreExpandableCandidates: false,
          remainingCandidateFiles: [],
        };
      },
      async verify({ observedFiles }) {
        assert.deepEqual(observedFiles, ["docs/ui/operators/task-tree.js"]);
        return {
          receiptRef: "verify-1",
          status: "achieved",
          outcome: "found",
          verifiedEntities: [{ file: "docs/ui/operators/task-tree.js", decls: 1, refs: 3 }],
          gaps: [],
          missingObservedDeps: [],
          unrecoverableGap: false,
          scopeClosureComplete: true,
          remainingCandidateFiles: [],
        };
      },
    },
  });

  assert.equal(result.status, "achieved");
  assert.equal(result.terminalAction, "STOP_ACHIEVED");
  assert.deepEqual(result.steps.map(s => s.selectedAction), [
    "SEARCH_RG",
    "EXPAND_SCOPE",
    "DISPATCH_VERIFY",
    "STOP_ACHIEVED",
  ]);
  assert.equal(result.verifiedEntities.length, 1);
  assert.equal(result.gaps.length, 0);
});

test("bridge recovers from SOURCE_NOT_IN_OBSERVED_SET in the same request", async () => {
  const tensors = makeContractTestTensors({ 15: 5, 14: 4, 13: 3, 6: 2, 9: 1, 8: 0.5 });
  let verifyCalls = 0;
  const result = await runUnifiedDiscoverVerify({
    model: {
      packageRef: "test-fixture",
      modelId: "test.discover-verify.a",
      version: "0.0.0-test",
      encoderVersion: DISCOVER_VERIFY_ENCODER_VERSION,
      tensors,
    },
    authorizedScope: "src",
    symbol: "run",
    semanticVerify: true,
    resultMode: "one",
    initialAnchorKnown: true,
    initialObservedFiles: ["src/main.ts"],
    initialScopeReadyForVerify: true,
    operators: {
      async search() {
        throw new Error("should not call search on known-anchor fast path");
      },
      async expandScope({ missingObservedDeps }) {
        assert.deepEqual(missingObservedDeps, ["src/types.ts"]);
        return {
          receiptRef: "expand-dep-1",
          addedFiles: ["src/types.ts"],
          addedConfigFiles: ["tsconfig.json"],
          anchorKnown: true,
          scopeReadyForVerify: true,
          moreExpandableCandidates: false,
          remainingCandidateFiles: [],
        };
      },
      async verify({ observedFiles }) {
        verifyCalls += 1;
        if (verifyCalls === 1) {
          return {
            receiptRef: "verify-dep-miss",
            status: "incomplete",
            verifiedEntities: [],
            gaps: [{ code: "SOURCE_NOT_IN_OBSERVED_SET", file: "src/types.ts", reason: "missing imported types" }],
            missingObservedDeps: ["src/types.ts"],
            unrecoverableGap: false,
            scopeClosureComplete: false,
            remainingCandidateFiles: [],
          };
        }
        assert.deepEqual(observedFiles, ["src/main.ts", "src/types.ts"]);
        return {
          receiptRef: "verify-dep-ok",
          status: "achieved",
          outcome: "found",
          verifiedEntities: [{ edge: "main->run" }],
          gaps: [],
          missingObservedDeps: [],
          unrecoverableGap: false,
          scopeClosureComplete: true,
          remainingCandidateFiles: [],
        };
      },
    },
  });

  // Note: when verify returns incomplete + missingObservedDeps, EXPAND_SCOPE (slot 13) vs STOP_ACHIEVED (slot 15):
  // Here we test that if a model picks STOP_ACHIEVED prematurely, the harness rejects it,
  // whereas a model ranking EXPAND_SCOPE > STOP_ACHIEVED recovers cleanly.
  assert.equal(result.status, "incomplete");
  assert.ok(result.reasons.includes("MODEL_PREMATURE_ACHIEVED_REJECTED"));

  // Now run with a tensor that prefers EXPAND_SCOPE over STOP_ACHIEVED when incomplete (missing_dep active):
  const recoverTensors = makeContractTestTensors({ 13: 6, 14: 4, 15: 3, 6: 2, 9: 1, 8: 0.5 });
  verifyCalls = 0;
  const recovered = await runUnifiedDiscoverVerify({
    model: {
      packageRef: "test-fixture",
      modelId: "test.discover-verify.a",
      version: "0.0.0-test",
      encoderVersion: DISCOVER_VERIFY_ENCODER_VERSION,
      tensors: recoverTensors,
    },
    authorizedScope: "src",
    symbol: "run",
    semanticVerify: true,
    resultMode: "one",
    initialAnchorKnown: true,
    initialObservedFiles: ["src/main.ts"],
    initialScopeReadyForVerify: true,
    operators: {
      async search() {
        throw new Error("should not call search on known-anchor fast path");
      },
      async expandScope({ missingObservedDeps }) {
        assert.deepEqual(missingObservedDeps, ["src/types.ts"]);
        return {
          receiptRef: "expand-dep-1",
          addedFiles: ["src/types.ts"],
          addedConfigFiles: ["tsconfig.json"],
          anchorKnown: true,
          scopeReadyForVerify: true,
          moreExpandableCandidates: false,
          remainingCandidateFiles: [],
        };
      },
      async verify({ observedFiles }) {
        verifyCalls += 1;
        if (verifyCalls === 1) {
          return {
            receiptRef: "verify-dep-miss",
            status: "incomplete",
            verifiedEntities: [],
            gaps: [{ code: "SOURCE_NOT_IN_OBSERVED_SET", file: "src/types.ts", reason: "missing imported types" }],
            missingObservedDeps: ["src/types.ts"],
            unrecoverableGap: false,
            scopeClosureComplete: false,
            remainingCandidateFiles: [],
          };
        }
        assert.deepEqual(observedFiles, ["src/main.ts", "src/types.ts"]);
        return {
          receiptRef: "verify-dep-ok",
          status: "achieved",
          outcome: "found",
          verifiedEntities: [{ edge: "main->run" }],
          gaps: [],
          missingObservedDeps: [],
          unrecoverableGap: false,
          scopeClosureComplete: true,
          remainingCandidateFiles: [],
        };
      },
    },
  });

  assert.equal(recovered.status, "achieved");
  assert.deepEqual(recovered.steps.map(s => s.selectedAction), [
    "DISPATCH_VERIFY",
    "EXPAND_SCOPE",
    "DISPATCH_VERIFY",
    "STOP_ACHIEVED",
  ]);
  assert.deepEqual(recovered.configFiles, ["tsconfig.json"]);
});

test("bridge stops cleanly on unrecoverable Rust gap and retains unverified candidates + gaps", async () => {
  // Rank STOP_INCOMPLETE above STOP_ACHIEVED so the model stops cleanly on unrecoverable gap.
  const tensors = makeContractTestTensors({ 14: 5, 13: 4, 6: 3, 9: 2, 15: 1, 8: 0.5 });
  const result = await runUnifiedDiscoverVerify({
    model: {
      packageRef: "test-fixture",
      modelId: "test.discover-verify.a",
      version: "0.0.0-test",
      encoderVersion: DISCOVER_VERIFY_ENCODER_VERSION,
      tensors,
    },
    authorizedScope: "src",
    symbol: "default_allowed_tools",
    semanticVerify: true,
    resultMode: "all",
    operators: {
      async search() {
        return {
          receiptRef: "search-rust",
          coverage: "complete",
          matches: "some",
          candidateFiles: ["src/tools.rs"],
          candidateHits: [{ file: "src/tools.rs", line: 3, column: 8, snippet: "pub fn default_allowed_tools()" }],
        };
      },
      async expandScope({ candidateFiles }) {
        return {
          receiptRef: "expand-rust",
          addedFiles: candidateFiles,
          addedConfigFiles: [],
          anchorKnown: true,
          scopeReadyForVerify: true,
          moreExpandableCandidates: false,
          remainingCandidateFiles: [],
        };
      },
      async verify() {
        return {
          receiptRef: "verify-rust",
          status: "incomplete",
          verifiedEntities: [],
          gaps: [{ code: "RUST_DECLARATION_ELIGIBILITY_UNRESOLVED", file: "src/tools.rs", reason: "Use item blocks scope closure" }],
          missingObservedDeps: [],
          unrecoverableGap: true,
          scopeClosureComplete: false,
          remainingCandidateFiles: [],
        };
      },
    },
  });

  assert.equal(result.status, "incomplete");
  assert.equal(result.terminalAction, "STOP_INCOMPLETE");
  assert.deepEqual(result.steps.map(s => s.selectedAction), [
    "SEARCH_RG",
    "EXPAND_SCOPE",
    "DISPATCH_VERIFY",
    "STOP_INCOMPLETE",
  ]);
  assert.equal(result.unverifiedCandidates.length, 1);
  assert.equal(result.unverifiedCandidates[0].file, "src/tools.rs");
  assert.equal(result.gaps[0].code, "RUST_DECLARATION_ELIGIBILITY_UNRESOLVED");
});

test("bridge deduplicates subsumed verifiedEntities and blocks directory-all premature achieved", async () => {
  const tensors = makeContractTestTensors({ 15: 6, 14: 5, 13: 4, 6: 3, 9: 2, 8: 1 });
  let verifyRound = 0;
  const result = await runUnifiedDiscoverVerify({
    model: {
      packageRef: "test-fixture",
      modelId: "test.discover-verify.a",
      version: "0.0.0-test",
      encoderVersion: DISCOVER_VERIFY_ENCODER_VERSION,
      tensors,
    },
    authorizedScope: ".",
    symbol: "target",
    semanticVerify: true,
    resultMode: "all",
    scopeIsDirectory: true,
    initialAnchorKnown: true,
    initialObservedFiles: ["a.ts"],
    initialScopeReadyForVerify: true,
    operators: {
      async search() {
        return {
          receiptRef: "search-dir",
          coverage: "complete",
          matches: "some",
          candidateFiles: ["a.ts", "b.ts"],
          candidateHits: [
            { file: "a.ts", line: 1, column: 17 },
            { file: "b.ts", line: 1, column: 17 },
          ],
        };
      },
      async expandScope({ observedFiles, candidateFiles }) {
        const next = candidateFiles.find(f => !observedFiles.includes(f));
        const nextObserved = next ? [...observedFiles, next] : [...observedFiles];
        const remaining = candidateFiles.filter(f => !nextObserved.includes(f));
        return {
          receiptRef: `expand-${nextObserved.length}`,
          addedFiles: next ? [next] : [],
          addedConfigFiles: [],
          anchorKnown: true,
          scopeReadyForVerify: true,
          moreExpandableCandidates: remaining.length > 0,
          remainingCandidateFiles: remaining,
        };
      },
      async verify({ observedFiles }) {
        verifyRound += 1;
        const decls = observedFiles.map(file => ({
          name: "target",
          file,
          ref: JSON.stringify([file, "1:17-1:23", "function"]),
        }));
        return {
          receiptRef: `verify-${verifyRound}`,
          status: "achieved",
          outcome: "found",
          verifiedEntities: [{ files: [...observedFiles], declarations: decls, references: [] }],
          gaps: [],
          missingObservedDeps: [],
          unrecoverableGap: false,
          scopeClosureComplete: true,
          remainingCandidateFiles: [],
        };
      },
    },
  });

  // Directory-all with anchor must run SEARCH_RG first and deduplicate final declarations.
  assert.equal(result.steps[0].selectedAction, "SEARCH_RG");
  assert.equal(result.status, "achieved");
  const finalDecls = result.verifiedEntities.flatMap(e => e.declarations);
  assert.equal(finalDecls.length, 2);
  assert.deepEqual(finalDecls.map(d => d.file).sort(), ["a.ts", "b.ts"]);
});

test("a source freshness rejection withdraws earlier witnesses", () => {
  const initial = createInitialDiscoverVerifyState({ semanticVerify: true });
  const witness = { files: ["a.ts"], declarations: [{ file: "a.ts", ref: "a:target" }] };
  const facts = {
    kind: "verify", receiptRef: "complete", status: "achieved", verifiedEntities: [witness], gaps: [],
    missingObservedDeps: [], remainingCandidateFiles: [], unrecoverableGap: false, scopeClosureComplete: true,
  };
  const verified = applyDiscoverVerifyReceipt(initial, facts);
  assert.equal(verified.verifiedEntities.length, 1);
  for (const code of ["named_source_snapshot_unconfirmed", "named_scope_changed"]) {
    const invalidated = applyDiscoverVerifyReceipt(verified, {
      ...facts,
      receiptRef: "changed",
      status: "incomplete",
      verifiedEntities: [],
      gaps: [{ code, reason: code }],
      scopeClosureComplete: false,
    });
    assert.deepEqual(invalidated.verifiedEntities, []);
    assert.deepEqual(invalidated.gaps, [{ code, reason: code }]);
  }
});

