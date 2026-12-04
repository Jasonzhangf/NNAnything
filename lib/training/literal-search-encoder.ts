import { UNIFIED_INPUT_SIZE } from "./unified-forward.js";

export const LITERAL_SEARCH_ENCODER_VERSION = "nnanything.cli.literal-search.encoder.v1";
export const LITERAL_SEARCH_RECHECK_ENCODER_VERSION = "nnanything.cli.literal-search.recheck.encoder.v1";
export type LiteralSearchEncoderVersion = typeof LITERAL_SEARCH_ENCODER_VERSION | typeof LITERAL_SEARCH_RECHECK_ENCODER_VERSION;

export function isLiteralSearchEncoder(version: string): version is LiteralSearchEncoderVersion {
  return version === LITERAL_SEARCH_ENCODER_VERSION || version === LITERAL_SEARCH_RECHECK_ENCODER_VERSION;
}
export const LITERAL_SEARCH_RESOURCE_SCHEMAS = {
  thresholdsSchema: "nnanything.cli.literal-search.thresholds.v1",
  missingModeSchema: "nnanything.cli.literal-search.missing-mode.v1",
} as const;

const coverageSlots = { complete: 0, partial: 1, unknown: 2 } as const;
const matchSlots = { none: 3, some: 4, unknown: 5 } as const;
const baseActionSlots = { SEARCH_RG: 6, STOP_MATCHES: 7, STOP_NO_MATCH: 8, STOP_INCOMPLETE: 9 } as const;
const actionSlots = { ...baseActionSlots, RECHECK_RG: 10 } as const;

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

export function literalSearchSlotMap(version: LiteralSearchEncoderVersion) {
  return version === LITERAL_SEARCH_RECHECK_ENCODER_VERSION ? recheckSlotMap : LITERAL_SEARCH_SLOT_MAP;
}

export type LiteralSearchAction = keyof typeof actionSlots;
export type LiteralSearchObservation = Readonly<{
  coverage: keyof typeof coverageSlots;
  matches: keyof typeof matchSlots;
  recheck?: "stdout_limit_with_grant";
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
  if (observation.recheck !== undefined && (observation.recheck !== "stdout_limit_with_grant"
    || coverage !== "partial" || version !== LITERAL_SEARCH_RECHECK_ENCODER_VERSION)) {
    throw new TypeError("literal search recheck requires the extended encoder and a partial capture with a grant");
  }
  const actions: readonly LiteralSearchAction[] = coverage === "unknown"
    ? ["SEARCH_RG", "STOP_INCOMPLETE"]
    : ["STOP_MATCHES", "STOP_NO_MATCH", "STOP_INCOMPLETE", ...(observation.recheck ? ["RECHECK_RG" as const] : [])];
  return actions.map(action => {
    const vector = new Array<number>(UNIFIED_INPUT_SIZE).fill(0);
    vector[coverageSlots[coverage]] = 1;
    vector[matchSlots[matches]] = 1;
    vector[actionSlots[action]] = 1;
    if (observation.recheck) {
      vector[11] = 1;
      vector[12] = 1;
    }
    return { action, vector };
  });
}
