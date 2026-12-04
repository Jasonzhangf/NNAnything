import assert from "node:assert/strict";
import test from "node:test";
import {
  encodeLiteralSearchGroup,
  LITERAL_SEARCH_INITIAL_OBSERVATION,
  LITERAL_SEARCH_SLOT_MAP,
} from "../dist/training/literal-search-encoder.js";
import { validateLiteralSearchTrainGroups } from "../dist/training/literal-search-train-data.js";

function activeSlots({ vector }) {
  assert.equal(vector.length, 64);
  return vector.flatMap((value, index) => value === 1 ? [index] : []);
}

test("the same fixed slots encode all pre-search and post-search candidates", () => {
  assert.equal(LITERAL_SEARCH_SLOT_MAP.length, 64);
  assert.deepEqual(encodeLiteralSearchGroup(LITERAL_SEARCH_INITIAL_OBSERVATION).map(activeSlots),
    [[2, 5, 6], [2, 5, 9]]);
  assert.deepEqual(encodeLiteralSearchGroup({ coverage: "complete", matches: "none" }).map(activeSlots),
    [[0, 3, 7], [0, 3, 8], [0, 3, 9]]);
  assert.deepEqual(encodeLiteralSearchGroup({ coverage: "partial", matches: "some" }).map(activeSlots),
    [[1, 4, 7], [1, 4, 8], [1, 4, 9]]);
  assert.throws(() => encodeLiteralSearchGroup({ coverage: "complete", matches: "unknown" }),
    /inconsistent/);
});

function group(groupRef, observation, label) {
  return {
    groupRef,
    candidates: encodeLiteralSearchGroup(observation).map(({ action, vector }) => ({
      candidateRef: `${groupRef}:${action}`, input: vector, optionSemantics: action, candidateKind: "action",
    })),
    allowedCandidateRefs: [`${groupRef}:${label}`],
  };
}

test("the fit group validator rejects a swapped input and detects conflicting labels across new IDs", () => {
  const noMatch = { coverage: "complete", matches: "none" };
  const groups = [
    group("pre", LITERAL_SEARCH_INITIAL_OBSERVATION, "SEARCH_RG"),
    group("hits", { coverage: "complete", matches: "some" }, "STOP_MATCHES"),
    group("empty", noMatch, "STOP_NO_MATCH"),
    group("partial", { coverage: "partial", matches: "some" }, "STOP_INCOMPLETE"),
  ];
  assert.doesNotThrow(() => validateLiteralSearchTrainGroups(groups));
  assert.throws(() => validateLiteralSearchTrainGroups([
    ...groups, group("renamed-empty", noMatch, "STOP_MATCHES"),
  ]), /conflicting supervision/);
  const replaced = structuredClone(groups);
  replaced[1].candidates[0].input[63] = 1;
  assert.throws(() => validateLiteralSearchTrainGroups(replaced), /invalid literal search candidate group/);
});
