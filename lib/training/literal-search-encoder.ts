import { UNIFIED_INPUT_SIZE } from "./unified-forward.js";

export const LITERAL_SEARCH_ENCODER_VERSION = "nnanything.cli.literal-search.encoder.v1";
export const LITERAL_SEARCH_RECHECK_ENCODER_VERSION = "nnanything.cli.literal-search.recheck.encoder.v1";
export const DISCOVER_VERIFY_ENCODER_VERSION = "nnanything.cli.discover-verify.encoder.v1";
export type LiteralSearchEncoderVersion =
  | typeof LITERAL_SEARCH_ENCODER_VERSION
  | typeof LITERAL_SEARCH_RECHECK_ENCODER_VERSION
  | typeof DISCOVER_VERIFY_ENCODER_VERSION;

export function isLiteralSearchEncoder(version: string): version is LiteralSearchEncoderVersion {
  return version === LITERAL_SEARCH_ENCODER_VERSION
    || version === LITERAL_SEARCH_RECHECK_ENCODER_VERSION
    || version === DISCOVER_VERIFY_ENCODER_VERSION;
}
export const LITERAL_SEARCH_RESOURCE_SCHEMAS = {
  thresholdsSchema: "nnanything.cli.literal-search.thresholds.v1",
  missingModeSchema: "nnanything.cli.literal-search.missing-mode.v1",
} as const;

const coverageSlots = { complete: 0, partial: 1, unknown: 2 } as const;
const matchSlots = { none: 3, some: 4, unknown: 5 } as const;
const baseActionSlots = { SEARCH_RG: 6, STOP_MATCHES: 7, STOP_NO_MATCH: 8, STOP_INCOMPLETE: 9 } as const;
const recheckActionSlots = { ...baseActionSlots, RECHECK_RG: 10 } as const;
const bridgeActionSlots = {
  ...recheckActionSlots,
  EXPAND_SCOPE: 13,
  DISPATCH_VERIFY: 14,
  STOP_ACHIEVED: 15,
} as const;

export const DISCOVER_VERIFY_STATE_SLOTS = Object.freeze({
  querySemanticVerify: 16,
  queryResultModeAll: 17,
  anchorKnown: 18,
  scopeReadyForVerify: 19,
  scopeExpandableCandidate: 20,
  verifyStatusAchieved: 21,
  verifyStatusIncomplete: 22,
  verifyMissingObservedDep: 23,
  verifyUnrecoverableGap: 24,
  verifyScopeClosureComplete: 25,
  verifyRemainingCandidates: 26,
  grantBridgeStepRemaining: 27,
} as const);

export const LITERAL_SEARCH_SLOT_MAP = Object.freeze([
  "coverage.complete", "coverage.partial", "coverage.unknown",
  "matches.none", "matches.some", "matches.unknown",
  ...Object.keys(baseActionSlots).map(action => `action.${action}`),
  ...Array<string>(UNIFIED_INPUT_SIZE - 10).fill("reserved"),
]);
const recheckSlotMap = Object.freeze([
  ...LITERAL_SEARCH_SLOT_MAP.slice(0, 10), "action.RECHECK_RG", "receipt.stdout_limit", "grant.recheck_remaining",
  ...LITERAL_SEARCH_SLOT_MAP.slice(13),
]);
export const DISCOVER_VERIFY_SLOT_MAP = Object.freeze([
  ...recheckSlotMap.slice(0, 13),
  "action.EXPAND_SCOPE",
  "action.DISPATCH_VERIFY",
  "action.STOP_ACHIEVED",
  "query.semantic_verify",
  "query.result_mode_all",
  "anchor.known",
  "scope.ready_for_verify",
  "scope.expandable_candidate",
  "verify.status_achieved",
  "verify.status_incomplete",
  "verify.missing_observed_dep",
  "verify.unrecoverable_gap",
  "verify.scope_closure_complete",
  "verify.remaining_candidates",
  "grant.bridge_step_remaining",
  ...Array<string>(UNIFIED_INPUT_SIZE - 28).fill("reserved"),
]);

export function literalSearchSlotMap(version: LiteralSearchEncoderVersion) {
  if (version === DISCOVER_VERIFY_ENCODER_VERSION) return DISCOVER_VERIFY_SLOT_MAP;
  return version === LITERAL_SEARCH_RECHECK_ENCODER_VERSION ? recheckSlotMap : LITERAL_SEARCH_SLOT_MAP;
}

export type LiteralSearchAction = keyof typeof recheckActionSlots;
export type DiscoverVerifyAction = keyof typeof bridgeActionSlots;
export type LiteralSearchObservation = Readonly<{
  coverage: keyof typeof coverageSlots;
  matches: keyof typeof matchSlots;
  recheck?: "stdout_limit_with_grant";
}>;

export type DiscoverVerifyObservation = Readonly<{
  coverage: keyof typeof coverageSlots;
  matches: keyof typeof matchSlots;
  recheck?: "stdout_limit_with_grant";
  semanticVerify: boolean;
  resultModeAll?: boolean;
  anchorKnown?: boolean;
  scopeReadyForVerify?: boolean;
  scopeExpandableCandidate?: boolean;
  verifyStatus?: "none" | "achieved" | "incomplete";
  verifyMissingObservedDep?: boolean;
  verifyUnrecoverableGap?: boolean;
  verifyScopeClosureComplete?: boolean;
  verifyRemainingCandidates?: boolean;
  bridgeStepRemaining?: boolean;
}>;

export const LITERAL_SEARCH_INITIAL_OBSERVATION: LiteralSearchObservation = Object.freeze({
  coverage: "unknown",
  matches: "unknown",
});

export function encodeLiteralSearchGroup(observation: LiteralSearchObservation,
  version: LiteralSearchEncoderVersion = LITERAL_SEARCH_ENCODER_VERSION) {
  const { coverage, matches } = observation;
  if (!Object.hasOwn(coverageSlots, coverage) || !Object.hasOwn(matchSlots, matches)
    || (coverage === "unknown") !== (matches === "unknown")) {
    throw new TypeError("literal search observation has inconsistent coverage and matches");
  }
  const supportsRecheck = version === LITERAL_SEARCH_RECHECK_ENCODER_VERSION
    || version === DISCOVER_VERIFY_ENCODER_VERSION;
  if (observation.recheck !== undefined && (observation.recheck !== "stdout_limit_with_grant"
    || coverage !== "partial" || !supportsRecheck)) {
    throw new TypeError("literal search recheck requires the extended encoder and a partial capture with a grant");
  }
  const actions: readonly LiteralSearchAction[] = coverage === "unknown"
    ? ["SEARCH_RG", "STOP_INCOMPLETE"]
    : ["STOP_MATCHES", "STOP_NO_MATCH", "STOP_INCOMPLETE", ...(observation.recheck ? ["RECHECK_RG" as const] : [])];
  return actions.map(action => {
    const vector = new Array<number>(UNIFIED_INPUT_SIZE).fill(0);
    vector[coverageSlots[coverage]] = 1;
    vector[matchSlots[matches]] = 1;
    vector[recheckActionSlots[action]] = 1;
    if (observation.recheck) {
      vector[11] = 1;
      vector[12] = 1;
    }
    return { action, vector };
  });
}

export function legalDiscoverVerifyActions(observation: DiscoverVerifyObservation): readonly DiscoverVerifyAction[] {
  if (!observation.semanticVerify) {
    return encodeLiteralSearchGroup(observation, DISCOVER_VERIFY_ENCODER_VERSION).map(entry => entry.action);
  }
  const {
    coverage,
    matches,
    recheck,
    anchorKnown = false,
    scopeReadyForVerify = false,
    scopeExpandableCandidate = false,
    verifyStatus = "none",
    verifyUnrecoverableGap = false,
    bridgeStepRemaining = false,
  } = observation;
  if (!Object.hasOwn(coverageSlots, coverage) || !Object.hasOwn(matchSlots, matches)
    || (coverage === "unknown") !== (matches === "unknown")) {
    throw new TypeError("discover-verify observation has inconsistent coverage and matches");
  }
  if (recheck !== undefined && (recheck !== "stdout_limit_with_grant" || coverage !== "partial")) {
    throw new TypeError("discover-verify recheck requires a partial capture with a grant");
  }
  if (verifyStatus === "achieved" && verifyUnrecoverableGap) {
    throw new TypeError("discover-verify observation cannot be both achieved and unrecoverable");
  }
  if (verifyStatus === "none") {
    if (coverage === "unknown") {
      return [
        "SEARCH_RG",
        ...(anchorKnown && scopeReadyForVerify && bridgeStepRemaining ? ["DISPATCH_VERIFY" as const] : []),
        "STOP_INCOMPLETE",
      ];
    }
    if (coverage === "complete" && matches === "none") {
      return ["STOP_NO_MATCH", "STOP_INCOMPLETE"];
    }
    const actions: DiscoverVerifyAction[] = [];
    if (recheck) actions.push("RECHECK_RG");
    if (scopeExpandableCandidate && bridgeStepRemaining) actions.push("EXPAND_SCOPE");
    if (anchorKnown && scopeReadyForVerify && bridgeStepRemaining) actions.push("DISPATCH_VERIFY");
    actions.push("STOP_NO_MATCH", "STOP_INCOMPLETE");
    return actions;
  }
  if (verifyStatus === "achieved") {
    const actions: DiscoverVerifyAction[] = ["STOP_ACHIEVED"];
    if (scopeExpandableCandidate && bridgeStepRemaining) actions.push("EXPAND_SCOPE");
    actions.push("STOP_INCOMPLETE");
    return actions;
  }
  const actions: DiscoverVerifyAction[] = ["STOP_ACHIEVED"];
  if (coverage === "unknown" && bridgeStepRemaining) {
    actions.push("SEARCH_RG");
  }
  if (scopeExpandableCandidate && bridgeStepRemaining && !verifyUnrecoverableGap) {
    actions.push("EXPAND_SCOPE");
  }
  if (anchorKnown && scopeReadyForVerify && bridgeStepRemaining && !verifyUnrecoverableGap && !observation.verifyMissingObservedDep) {
    actions.push("DISPATCH_VERIFY");
  }
  actions.push("STOP_INCOMPLETE");
  return actions;
}

export function encodeDiscoverVerifyGroup(observation: DiscoverVerifyObservation) {
  if (!observation.semanticVerify) {
    return encodeLiteralSearchGroup(observation, DISCOVER_VERIFY_ENCODER_VERSION);
  }
  const actions = legalDiscoverVerifyActions(observation);
  const { coverage, matches } = observation;
  return actions.map(action => {
    const vector = new Array<number>(UNIFIED_INPUT_SIZE).fill(0);
    vector[coverageSlots[coverage]] = 1;
    vector[matchSlots[matches]] = 1;
    vector[bridgeActionSlots[action]] = 1;
    if (observation.recheck) {
      vector[11] = 1;
      vector[12] = 1;
    }
    vector[DISCOVER_VERIFY_STATE_SLOTS.querySemanticVerify] = 1;
    if (observation.resultModeAll) vector[DISCOVER_VERIFY_STATE_SLOTS.queryResultModeAll] = 1;
    if (observation.anchorKnown) vector[DISCOVER_VERIFY_STATE_SLOTS.anchorKnown] = 1;
    if (observation.scopeReadyForVerify) vector[DISCOVER_VERIFY_STATE_SLOTS.scopeReadyForVerify] = 1;
    if (observation.scopeExpandableCandidate) vector[DISCOVER_VERIFY_STATE_SLOTS.scopeExpandableCandidate] = 1;
    if (observation.verifyStatus === "achieved") vector[DISCOVER_VERIFY_STATE_SLOTS.verifyStatusAchieved] = 1;
    if (observation.verifyStatus === "incomplete") vector[DISCOVER_VERIFY_STATE_SLOTS.verifyStatusIncomplete] = 1;
    if (observation.verifyMissingObservedDep) vector[DISCOVER_VERIFY_STATE_SLOTS.verifyMissingObservedDep] = 1;
    if (observation.verifyUnrecoverableGap) vector[DISCOVER_VERIFY_STATE_SLOTS.verifyUnrecoverableGap] = 1;
    if (observation.verifyScopeClosureComplete) vector[DISCOVER_VERIFY_STATE_SLOTS.verifyScopeClosureComplete] = 1;
    if (observation.verifyRemainingCandidates) vector[DISCOVER_VERIFY_STATE_SLOTS.verifyRemainingCandidates] = 1;
    if (observation.bridgeStepRemaining) vector[DISCOVER_VERIFY_STATE_SLOTS.grantBridgeStepRemaining] = 1;
    return { action, vector };
  });
}
