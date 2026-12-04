import { isDeepStrictEqual } from "node:util";
import type { EncodedGroup } from "./group-loss.js";
import {
  encodeLiteralSearchGroup,
  LITERAL_SEARCH_ENCODER_VERSION,
  LITERAL_SEARCH_RECHECK_ENCODER_VERSION,
  LITERAL_SEARCH_INITIAL_OBSERVATION,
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

/** Check the groups sent to the optimizer, using action identities independent of candidate refs. */
export function validateLiteralSearchTrainGroups(groups: readonly EncodedGroup[],
  version: LiteralSearchEncoderVersion = LITERAL_SEARCH_ENCODER_VERSION): void {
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
