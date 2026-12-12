import { isDeepStrictEqual } from "node:util";
import type { EncodedGroup } from "./group-loss.js";
import {
  DISCOVER_VERIFY_ENCODER_VERSION,
  DISCOVER_VERIFY_STATE_SLOTS,
  encodeDiscoverVerifyGroup,
  encodeLiteralSearchGroup,
  LITERAL_SEARCH_ENCODER_VERSION,
  LITERAL_SEARCH_RECHECK_ENCODER_VERSION,
  LITERAL_SEARCH_INITIAL_OBSERVATION,
  type DiscoverVerifyAction,
  type DiscoverVerifyObservation,
  type LiteralSearchEncoderVersion,
  type LiteralSearchObservation,
} from "./literal-search-encoder.js";

const observations: readonly LiteralSearchObservation[] = [
  LITERAL_SEARCH_INITIAL_OBSERVATION,
  { coverage: "complete", matches: "some" },
  { coverage: "complete", matches: "none" },
  { coverage: "partial", matches: "some" },
  { coverage: "partial", matches: "none" },
];

function decodeDiscoverVerifyObservation(vector: readonly number[]): DiscoverVerifyObservation {
  const coverage = vector[0] === 1 ? "complete" : vector[1] === 1 ? "partial" : vector[2] === 1 ? "unknown" : null;
  const matches = vector[3] === 1 ? "none" : vector[4] === 1 ? "some" : vector[5] === 1 ? "unknown" : null;
  if (coverage === null || matches === null) {
    throw new TypeError("discover-verify candidate vector missing coverage or matches slot");
  }
  const hasRecheck = vector[11] === 1 && vector[12] === 1;
  const semanticVerify = vector[DISCOVER_VERIFY_STATE_SLOTS.querySemanticVerify] === 1;
  if (!semanticVerify) {
    return { coverage, matches, ...(hasRecheck ? { recheck: "stdout_limit_with_grant" as const } : {}), semanticVerify: false };
  }
  const verifyStatus = vector[DISCOVER_VERIFY_STATE_SLOTS.verifyStatusAchieved] === 1
    ? "achieved"
    : vector[DISCOVER_VERIFY_STATE_SLOTS.verifyStatusIncomplete] === 1
      ? "incomplete"
      : "none";
  return {
    coverage,
    matches,
    ...(hasRecheck ? { recheck: "stdout_limit_with_grant" as const } : {}),
    semanticVerify: true,
    resultModeAll: vector[DISCOVER_VERIFY_STATE_SLOTS.queryResultModeAll] === 1,
    anchorKnown: vector[DISCOVER_VERIFY_STATE_SLOTS.anchorKnown] === 1,
    scopeReadyForVerify: vector[DISCOVER_VERIFY_STATE_SLOTS.scopeReadyForVerify] === 1,
    scopeExpandableCandidate: vector[DISCOVER_VERIFY_STATE_SLOTS.scopeExpandableCandidate] === 1,
    verifyStatus,
    verifyMissingObservedDep: vector[DISCOVER_VERIFY_STATE_SLOTS.verifyMissingObservedDep] === 1,
    verifyUnrecoverableGap: vector[DISCOVER_VERIFY_STATE_SLOTS.verifyUnrecoverableGap] === 1,
    verifyScopeClosureComplete: vector[DISCOVER_VERIFY_STATE_SLOTS.verifyScopeClosureComplete] === 1,
    verifyRemainingCandidates: vector[DISCOVER_VERIFY_STATE_SLOTS.verifyRemainingCandidates] === 1,
    bridgeStepRemaining: vector[DISCOVER_VERIFY_STATE_SLOTS.grantBridgeStepRemaining] === 1,
  };
}

/** Check the groups sent to the optimizer, using action identities independent of candidate refs. */
export function validateLiteralSearchTrainGroups(groups: readonly EncodedGroup[],
  version: LiteralSearchEncoderVersion = LITERAL_SEARCH_ENCODER_VERSION): void {
  if (version === DISCOVER_VERIFY_ENCODER_VERSION) {
    const entries: DiscoverVerifyTrainGroup[] = groups.map(group => {
      const first = group.candidates[0];
      if (!first) throw new TypeError(`empty discover-verify group ${group.groupRef}`);
      return { group, observation: decodeDiscoverVerifyObservation(first.input) };
    });
    validateDiscoverVerifyTrainGroups(entries);
    return;
  }
  const recheck = version === LITERAL_SEARCH_RECHECK_ENCODER_VERSION;
  const allowedObservations = recheck ? [...observations,
    { coverage: "partial", matches: "some", recheck: "stdout_limit_with_grant" } as const,
    { coverage: "partial", matches: "none", recheck: "stdout_limit_with_grant" } as const,
  ] : observations;
  const groupRefs = new Set<string>();
  const labelsByProjection = new Map<number, string>();
  for (const group of groups) {
    if (groupRefs.has(group.groupRef)) throw new TypeError(`duplicate literal search group ${group.groupRef}`);
    groupRefs.add(group.groupRef);
    const byAction = new Map(group.candidates.map(candidate => [candidate.optionSemantics, candidate]));
    const projection = allowedObservations.findIndex(observation => {
      const expected = encodeLiteralSearchGroup(observation, version);
      return expected.length === group.candidates.length && expected.length === byAction.size
        && expected.every(({ action, vector }) => {
          const candidate = byAction.get(action);
          return candidate?.candidateKind === "action" && isDeepStrictEqual(candidate.input, vector);
        });
    });
    if (projection < 0 || new Set(group.candidates.map(candidate => candidate.candidateRef)).size !== byAction.size) {
      throw new TypeError(`invalid literal search candidate group ${group.groupRef}`);
    }
    const label = group.candidates.find(candidate => candidate.candidateRef === group.allowedCandidateRefs[0])?.optionSemantics;
    if (label === undefined || group.allowedCandidateRefs.length !== 1) {
      throw new TypeError(`expected one supervised literal search action for ${group.groupRef}`);
    }
    const previous = labelsByProjection.get(projection);
    if (previous !== undefined && previous !== label) {
      throw new TypeError(`conflicting supervision for literal search group ${group.groupRef}`);
    }
    labelsByProjection.set(projection, label);
  }
  if (new Set(labelsByProjection.values()).size !== (recheck ? 5 : 4)) {
    throw new TypeError("literal search training requires supervision for all supported actions");
  }
}

export type DiscoverVerifyTrainGroup = Readonly<{
  group: EncodedGroup;
  observation: DiscoverVerifyObservation;
}>;

const ALL_DISCOVER_VERIFY_ACTIONS: readonly DiscoverVerifyAction[] = Object.freeze([
  "SEARCH_RG",
  "RECHECK_RG",
  "STOP_MATCHES",
  "STOP_NO_MATCH",
  "STOP_INCOMPLETE",
  "EXPAND_SCOPE",
  "DISPATCH_VERIFY",
  "STOP_ACHIEVED",
]);

/** Validates joint literal-search + discover-verify bridge train groups before optimization. */
export function validateDiscoverVerifyTrainGroups(entries: readonly DiscoverVerifyTrainGroup[]): void {
  const groupRefs = new Set<string>();
  const labelsByProjection = new Map<string, DiscoverVerifyAction>();
  const coveredActions = new Set<DiscoverVerifyAction>();
  for (const { group, observation } of entries) {
    if (groupRefs.has(group.groupRef)) {
      throw new TypeError(`duplicate discover-verify group ${group.groupRef}`);
    }
    groupRefs.add(group.groupRef);
    const expected = encodeDiscoverVerifyGroup(observation);
    const byAction = new Map(group.candidates.map(candidate => [candidate.optionSemantics, candidate]));
    const matchesExpected = expected.length === group.candidates.length
      && expected.length === byAction.size
      && new Set(group.candidates.map(candidate => candidate.candidateRef)).size === byAction.size
      && expected.every(({ action, vector }) => {
        const candidate = byAction.get(action);
        return candidate?.candidateKind === "action" && isDeepStrictEqual(candidate.input, vector);
      });
    if (!matchesExpected) {
      throw new TypeError(`invalid discover-verify candidate group ${group.groupRef}`);
    }
    const label = group.candidates.find(
      candidate => candidate.candidateRef === group.allowedCandidateRefs[0],
    )?.optionSemantics as DiscoverVerifyAction | undefined;
    if (label === undefined || group.allowedCandidateRefs.length !== 1) {
      throw new TypeError(`expected one supervised discover-verify action for ${group.groupRef}`);
    }
    const projectionKey = JSON.stringify(expected.map(({ action, vector }) => [action, vector]));
    const previous = labelsByProjection.get(projectionKey);
    if (previous !== undefined && previous !== label) {
      throw new TypeError(`conflicting supervision for discover-verify group ${group.groupRef}`);
    }
    labelsByProjection.set(projectionKey, label);
    coveredActions.add(label);
  }
  for (const action of ALL_DISCOVER_VERIFY_ACTIONS) {
    if (!coveredActions.has(action)) {
      throw new TypeError(`discover-verify training requires supervision for action ${action} (${DISCOVER_VERIFY_ENCODER_VERSION})`);
    }
  }
}
