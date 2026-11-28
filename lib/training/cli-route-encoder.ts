// CLI unified route encoder: typed Goal/State observations -> 64-slot vector.
//
// This encoder owns the CLI/A route input contract. It deliberately does not
// reuse browser/R slot meanings and does not project legacy 10x31 weights.
// Missing observations stay explicit through mask slots; gate failures reject
// before any vector can enter training.

export const CLI_ROUTE_DOMAIN = "cli" as const;
export const CLI_ROUTE_DECISION_KIND = "A" as const;
export const CLI_INPUT_SCHEMA = "nnanything.unified-step.v1" as const;
export const CLI_ENCODER_VERSION =
  "nnanything.cli.command-policy.encoder.v1" as const;
export const CLI_RAW_ENCODER_VERSION =
  "nnanything.cli.command-policy.raw.encoder.v1" as const;

export const CLI_ARCHITECTURE = Object.freeze({
  input: 64,
  hidden: Object.freeze([64, 64] as const),
  output: 1,
  activation: "relu" as const,
});

export const CLI_STAGE0_HEADS = Object.freeze([
  "unsupported",
  "DEFER",
  "NOOP",
  "pwd",
  "cd",
  "ls",
  "path.resolve",
  "path.relative",
  "path.parts",
  "entry.inspect",
] as const);

export type CliStage0Head = (typeof CLI_STAGE0_HEADS)[number];
export type CliNativeSearchTool = "find" | "rg" | "grep";
export type CliRouteHead = CliStage0Head | CliNativeSearchTool;
export type CliNativeSearchObservation = CliNativeSearchTool | "none" | null;

export type CliSlotKind =
  | "gate-constant"
  | "control-constant"
  | "feature"
  | "reserved-constant";

export interface CliSlotContractEntry {
  readonly slot: number;
  readonly field: string;
  readonly kind: CliSlotKind;
  readonly constant?: number;
}

export const CLI_SLOT_CONTRACT: readonly CliSlotContractEntry[] = Object.freeze([
  { slot: 0, field: "gate.requestSchemaValid", kind: "gate-constant", constant: 1 },
  { slot: 1, field: "gate.allowedSandboxScopeKnown", kind: "gate-constant", constant: 1 },
  { slot: 2, field: "gate.candidateGroupEnumerationComplete", kind: "gate-constant", constant: 1 },
  { slot: 3, field: "gate.noUnassessedScopeLeakage", kind: "gate-constant", constant: 1 },
  { slot: 4, field: "gate.reserved0", kind: "reserved-constant", constant: 0 },
  { slot: 5, field: "gate.reserved1", kind: "reserved-constant", constant: 0 },
  { slot: 6, field: "gate.reserved2", kind: "reserved-constant", constant: 0 },
  { slot: 7, field: "gate.reserved3", kind: "reserved-constant", constant: 0 },
  { slot: 8, field: "goal.requestedHeadKnown", kind: "feature" },
  { slot: 9, field: "state.nativeSearchKnown", kind: "feature" },
  { slot: 10, field: "state.followUpReadKnown", kind: "feature" },
  { slot: 11, field: "state.goalStateObservationComplete", kind: "feature" },
  { slot: 12, field: "requestedHead.unsupported", kind: "feature" },
  { slot: 13, field: "requestedHead.DEFER", kind: "feature" },
  { slot: 14, field: "requestedHead.NOOP", kind: "feature" },
  { slot: 15, field: "requestedHead.pwd", kind: "feature" },
  { slot: 16, field: "requestedHead.cd", kind: "feature" },
  { slot: 17, field: "requestedHead.ls", kind: "feature" },
  { slot: 18, field: "requestedHead.path.resolve", kind: "feature" },
  { slot: 19, field: "requestedHead.path.relative", kind: "feature" },
  { slot: 20, field: "requestedHead.path.parts", kind: "feature" },
  { slot: 21, field: "requestedHead.entry.inspect", kind: "feature" },
  { slot: 22, field: "requestedHeadMissing.unsupported", kind: "feature" },
  { slot: 23, field: "requestedHeadMissing.DEFER", kind: "feature" },
  { slot: 24, field: "requestedHeadMissing.NOOP", kind: "feature" },
  { slot: 25, field: "requestedHeadMissing.pwd", kind: "feature" },
  { slot: 26, field: "requestedHeadMissing.cd", kind: "feature" },
  { slot: 27, field: "requestedHeadMissing.ls", kind: "feature" },
  { slot: 28, field: "requestedHeadMissing.path.resolve", kind: "feature" },
  { slot: 29, field: "requestedHeadMissing.path.relative", kind: "feature" },
  { slot: 30, field: "requestedHeadMissing.path.parts", kind: "feature" },
  { slot: 31, field: "requestedHeadMissing.entry.inspect", kind: "feature" },
  { slot: 32, field: "nativeSearch.find", kind: "feature" },
  { slot: 33, field: "nativeSearch.rg", kind: "feature" },
  { slot: 34, field: "nativeSearch.grep", kind: "feature" },
  { slot: 35, field: "nativeSearchMissing.find", kind: "feature" },
  { slot: 36, field: "nativeSearchMissing.rg", kind: "feature" },
  { slot: 37, field: "nativeSearchMissing.grep", kind: "feature" },
  { slot: 38, field: "followUpRead.observed", kind: "feature" },
  { slot: 39, field: "followUpRead.missing", kind: "feature" },
  { slot: 40, field: "candidateSemanticClass.action", kind: "feature" },
  { slot: 41, field: "candidateSemanticClass.control", kind: "feature" },
  { slot: 42, field: "candidateHead.unsupported", kind: "feature" },
  { slot: 43, field: "candidateHead.DEFER", kind: "feature" },
  { slot: 44, field: "candidateHead.NOOP", kind: "feature" },
  { slot: 45, field: "candidateHead.pwd", kind: "feature" },
  { slot: 46, field: "candidateHead.cd", kind: "feature" },
  { slot: 47, field: "candidateHead.ls", kind: "feature" },
  { slot: 48, field: "candidateHead.path.resolve", kind: "feature" },
  { slot: 49, field: "candidateHead.path.relative", kind: "feature" },
  { slot: 50, field: "candidateHead.path.parts", kind: "feature" },
  { slot: 51, field: "candidateHead.entry.inspect", kind: "feature" },
  { slot: 52, field: "candidateParameterSlotsComplete", kind: "feature" },
  { slot: 53, field: "candidatePriorAttempted", kind: "feature" },
  { slot: 54, field: "candidatePriorFailure", kind: "feature" },
  { slot: 55, field: "candidateNativeSearchTool.none_find_rg_grep", kind: "feature" },
  { slot: 56, field: "candidateKindIsAction", kind: "control-constant", constant: 1 },
  { slot: 57, field: "optionSemanticsIsSelect", kind: "control-constant", constant: 1 },
  { slot: 58, field: "candidateGroupEnumerationComplete", kind: "gate-constant", constant: 1 },
  { slot: 59, field: "scorableCountGreaterThanOne", kind: "gate-constant" },
  { slot: 60, field: "scorableCountEqualsOne", kind: "gate-constant" },
  { slot: 61, field: "reserved0", kind: "reserved-constant", constant: 0 },
  { slot: 62, field: "reserved1", kind: "reserved-constant", constant: 0 },
  { slot: 63, field: "reserved2", kind: "reserved-constant", constant: 0 },
]);

export const CLI_RESERVED_SLOTS: readonly number[] = Object.freeze(
  CLI_SLOT_CONTRACT
    .filter(entry => entry.kind === "reserved-constant")
    .map(entry => entry.slot),
);

export type CliEncoderErrorCode =
  | "ILLEGAL_CANDIDATE"
  | "MISSING_GATE"
  | "GATE_REJECTED"
  | "MISSING_FEATURE";

export class CliRouteEncoderError extends Error {
  readonly code: CliEncoderErrorCode;

  constructor(code: CliEncoderErrorCode, message: string) {
    super(message);
    this.name = "CliRouteEncoderError";
    this.code = code;
  }
}

export interface CliGateContext {
  readonly requestSchema: string;
  readonly allowedSandboxScopeRef: string | null;
  readonly candidateGroupEnumerationComplete: boolean | null;
  readonly unassessedScopeCount: number | null;
}

export interface CliGoalStateObservation {
  readonly requestedHead: CliStage0Head | null;
  readonly nativeSearchTool: CliNativeSearchObservation;
  readonly followUpRead: boolean | null;
  readonly goalStateObservationComplete: boolean;
}

export interface CliRouteCandidateInput {
  readonly candidateRef: string;
  readonly candidateKind: "action";
  readonly optionSemantics: "select";
  readonly scopeRef: string;
  readonly head: CliRouteHead;
  readonly parameterSlotsComplete: boolean;
  readonly priorAttempted: boolean;
  readonly priorFailure: boolean;
}

export interface CliRouteGroupInput {
  readonly groupRef: string;
  readonly gate: CliGateContext;
  readonly goalState: CliGoalStateObservation;
  readonly candidates: readonly CliRouteCandidateInput[];
  readonly allowedCandidateRefs: readonly string[];
}

export interface CliEncodedRouteCandidate {
  readonly candidateRef: string;
  readonly head: CliRouteHead;
  readonly candidateKind: "action";
  readonly optionSemantics: "select";
  readonly input: readonly number[];
}

export interface CliEncodedRouteGroup {
  readonly groupRef: string;
  readonly candidates: readonly CliEncodedRouteCandidate[];
  readonly allowedCandidateRefs: readonly string[];
}

const HEAD_SLOT: Readonly<Record<CliStage0Head, number>> = Object.freeze({
  unsupported: 12,
  DEFER: 13,
  NOOP: 14,
  pwd: 15,
  cd: 16,
  ls: 17,
  "path.resolve": 18,
  "path.relative": 19,
  "path.parts": 20,
  "entry.inspect": 21,
});

const HEAD_MISSING_SLOT: Readonly<Record<CliStage0Head, number>> = Object.freeze({
  unsupported: 22,
  DEFER: 23,
  NOOP: 24,
  pwd: 25,
  cd: 26,
  ls: 27,
  "path.resolve": 28,
  "path.relative": 29,
  "path.parts": 30,
  "entry.inspect": 31,
});

const CANDIDATE_HEAD_SLOT: Readonly<Record<CliStage0Head, number>> = Object.freeze({
  unsupported: 42,
  DEFER: 43,
  NOOP: 44,
  pwd: 45,
  cd: 46,
  ls: 47,
  "path.resolve": 48,
  "path.relative": 49,
  "path.parts": 50,
  "entry.inspect": 51,
});

const SEARCH_SLOT: Readonly<Record<CliNativeSearchTool, number>> = Object.freeze({
  find: 32,
  rg: 33,
  grep: 34,
});

const SEARCH_MISSING_SLOT: Readonly<Record<CliNativeSearchTool, number>> = Object.freeze({
  find: 35,
  rg: 36,
  grep: 37,
});

const CONTROL_HEADS = new Set<CliStage0Head>(["unsupported", "DEFER", "NOOP"]);

function bit(value: boolean): number {
  return value ? 1 : 0;
}

function requireNonEmpty(value: string, label: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new CliRouteEncoderError("MISSING_GATE", `${label} is not measured`);
  }
  return value;
}

function assertGate(gate: CliGateContext, candidate: CliRouteCandidateInput): void {
  if (gate === null || typeof gate !== "object") {
    throw new CliRouteEncoderError("MISSING_GATE", "gate context is not measured");
  }
  if (gate.requestSchema !== CLI_INPUT_SCHEMA) {
    throw new CliRouteEncoderError(
      "GATE_REJECTED",
      `request schema must be ${CLI_INPUT_SCHEMA}; got ${String(gate.requestSchema)}`,
    );
  }
  const allowedScope = requireNonEmpty(
    gate.allowedSandboxScopeRef as string,
    "gate.allowedSandboxScopeRef",
  );
  if (typeof gate.candidateGroupEnumerationComplete !== "boolean") {
    throw new CliRouteEncoderError(
      "MISSING_GATE",
      "gate.candidateGroupEnumerationComplete is not measured",
    );
  }
  if (!gate.candidateGroupEnumerationComplete) {
    throw new CliRouteEncoderError("GATE_REJECTED", "candidate group enumeration is incomplete");
  }
  if (typeof gate.unassessedScopeCount !== "number" || !Number.isFinite(gate.unassessedScopeCount)) {
    throw new CliRouteEncoderError("MISSING_GATE", "gate.unassessedScopeCount is not measured");
  }
  if (!Number.isInteger(gate.unassessedScopeCount) || gate.unassessedScopeCount !== 0) {
    throw new CliRouteEncoderError(
      "GATE_REJECTED",
      `unassessed scope leakage must be zero; got ${gate.unassessedScopeCount}`,
    );
  }
  if (candidate.scopeRef !== allowedScope) {
    throw new CliRouteEncoderError(
      "GATE_REJECTED",
      `candidate ${candidate.candidateRef} scope ${candidate.scopeRef} is outside allowed scope ${allowedScope}`,
    );
  }
}

function assertCandidate(candidate: CliRouteCandidateInput): void {
  if (candidate === null || typeof candidate !== "object") {
    throw new CliRouteEncoderError("ILLEGAL_CANDIDATE", "candidate is not an object");
  }
  if (typeof candidate.candidateRef !== "string" || candidate.candidateRef.length === 0) {
    throw new CliRouteEncoderError("ILLEGAL_CANDIDATE", "candidateRef must be non-empty");
  }
  if (candidate.candidateKind !== "action" || candidate.optionSemantics !== "select") {
    throw new CliRouteEncoderError(
      "ILLEGAL_CANDIDATE",
      `candidate ${candidate.candidateRef} must be candidateKind=action/optionSemantics=select`,
    );
  }
  if (![...CLI_STAGE0_HEADS, "find", "rg", "grep"].includes(candidate.head)) {
    throw new CliRouteEncoderError(
      "ILLEGAL_CANDIDATE",
      `candidate ${candidate.candidateRef} head ${String(candidate.head)} is not a Stage 0 head`,
    );
  }
  if (typeof candidate.scopeRef !== "string" || candidate.scopeRef.length === 0) {
    throw new CliRouteEncoderError(
      "ILLEGAL_CANDIDATE",
      `candidate ${candidate.candidateRef} scopeRef must be non-empty`,
    );
  }
  for (const [field, value] of [
    ["parameterSlotsComplete", candidate.parameterSlotsComplete],
    ["priorAttempted", candidate.priorAttempted],
    ["priorFailure", candidate.priorFailure],
  ] as const) {
    if (typeof value !== "boolean") {
      throw new CliRouteEncoderError(
        "MISSING_FEATURE",
        `candidate ${candidate.candidateRef} ${field} is not measured`,
      );
    }
  }
}

function assertGoalState(goalState: CliGoalStateObservation): void {
  if (goalState === null || typeof goalState !== "object") {
    throw new CliRouteEncoderError("MISSING_FEATURE", "goal/state observation is not measured");
  }
  if (typeof goalState.goalStateObservationComplete !== "boolean") {
    throw new CliRouteEncoderError(
      "MISSING_FEATURE",
      "goalStateObservationComplete is not measured",
    );
  }
  if (
    goalState.goalStateObservationComplete
    && (goalState.requestedHead === null
      || goalState.nativeSearchTool === null
      || goalState.followUpRead === null)
  ) {
    throw new CliRouteEncoderError(
      "MISSING_FEATURE",
      "goalStateObservationComplete=true requires requestedHead, nativeSearchTool and followUpRead",
    );
  }
  if (
    goalState.requestedHead !== null
    && !(CLI_STAGE0_HEADS as readonly string[]).includes(goalState.requestedHead)
  ) {
    throw new CliRouteEncoderError(
      "MISSING_FEATURE",
      `requestedHead ${String(goalState.requestedHead)} is not recognized`,
    );
  }
  if (
    goalState.nativeSearchTool !== null
    && goalState.nativeSearchTool !== "none"
    && goalState.nativeSearchTool !== "find"
    && goalState.nativeSearchTool !== "rg"
    && goalState.nativeSearchTool !== "grep"
  ) {
    throw new CliRouteEncoderError(
      "MISSING_FEATURE",
      `nativeSearchTool ${String(goalState.nativeSearchTool)} is not recognized`,
    );
  }
  if (goalState.followUpRead !== null && typeof goalState.followUpRead !== "boolean") {
    throw new CliRouteEncoderError("MISSING_FEATURE", "followUpRead is not measured");
  }
}

export function encodeCliRouteCandidate(
  gate: CliGateContext,
  goalState: CliGoalStateObservation,
  candidate: CliRouteCandidateInput,
): readonly number[] {
  assertCandidate(candidate);
  assertGoalState(goalState);
  assertGate(gate, candidate);

  const x = new Array<number>(64).fill(0);
  x[0] = 1;
  x[1] = 1;
  x[2] = 1;
  x[3] = 1;

  // Explicit unknown masks: an unmeasured head/tool/read stays visible and is
  // never encoded as a measured false value.
  if (goalState.requestedHead === null) {
    x[8] = 0;
    for (const head of CLI_STAGE0_HEADS) x[HEAD_MISSING_SLOT[head]] = 1;
  } else {
    x[8] = 1;
    x[HEAD_SLOT[goalState.requestedHead]] = 1;
  }
  if (goalState.nativeSearchTool === null) {
    x[9] = 0;
    for (const tool of ["find", "rg", "grep"] as const) x[SEARCH_MISSING_SLOT[tool]] = 1;
  } else {
    x[9] = 1;
    if (goalState.nativeSearchTool !== "none") x[SEARCH_SLOT[goalState.nativeSearchTool]] = 1;
  }
  x[10] = goalState.followUpRead === null ? 0 : 1;
  x[11] = bit(goalState.goalStateObservationComplete);
  if (goalState.followUpRead === null) {
    x[39] = 1;
  } else {
    x[38] = bit(goalState.followUpRead);
  }

  x[CONTROL_HEADS.has(candidate.head as CliStage0Head) ? 41 : 40] = 1;
  if ((CLI_STAGE0_HEADS as readonly string[]).includes(candidate.head)) {
    x[CANDIDATE_HEAD_SLOT[candidate.head as CliStage0Head]] = 1;
  } else {
    x[55] = ["find", "rg", "grep"].indexOf(candidate.head) + 1;
  }
  x[52] = bit(candidate.parameterSlotsComplete);
  x[53] = bit(candidate.priorAttempted);
  x[54] = bit(candidate.priorFailure);
  x[56] = 1;
  x[57] = 1;
  x[58] = 1;
  for (const slot of CLI_RESERVED_SLOTS) x[slot] = 0;
  return x;
}

function assertBooleanSlots(input: readonly number[], slots: readonly number[], label: string): void {
  for (const slot of slots) {
    if (input[slot] !== 0 && input[slot] !== 1) {
      throw new CliRouteEncoderError("ILLEGAL_CANDIDATE", `${label} x[${slot}] must be 0 or 1`);
    }
  }
}

function activeCount(input: readonly number[], slots: readonly number[]): number {
  return slots.reduce((count, slot) => count + (input[slot] === 1 ? 1 : 0), 0);
}

export function assertCliEncodedRouteVector(
  input: readonly number[],
  candidateRef: string,
  isRaw = false,
): void {
  if (!Array.isArray(input) || input.length !== 64) {
    throw new CliRouteEncoderError("ILLEGAL_CANDIDATE", `candidate ${candidateRef} must carry x[64]`);
  }
  input.forEach((value, slot) => {
    if (typeof value !== "number" || !Number.isFinite(value)) {
      throw new CliRouteEncoderError("ILLEGAL_CANDIDATE", `candidate ${candidateRef} x[${slot}] must be finite`);
    }
    if (value === -1) {
      throw new CliRouteEncoderError("MISSING_FEATURE", `candidate ${candidateRef} x[${slot}] uses -1 fill`);
    }
  });
  assertBooleanSlots(input, Array.from({ length: 55 }, (_, slot) => slot), candidateRef);
  if (input[11] === 1 && (input[8] !== 1 || input[9] !== 1 || input[10] !== 1)) {
    throw new CliRouteEncoderError("MISSING_FEATURE", `candidate ${candidateRef} marks missing observations complete`);
  }
  if (!Number.isInteger(input[55]) || input[55]! < 0 || input[55]! > 3) {
    throw new CliRouteEncoderError("ILLEGAL_CANDIDATE", `candidate ${candidateRef} has invalid native-search tool code`);
  }
  for (const entry of CLI_SLOT_CONTRACT) {
    if (entry.constant !== undefined && input[entry.slot] !== entry.constant) {
      throw new CliRouteEncoderError(
        entry.kind === "feature" ? "ILLEGAL_CANDIDATE" : "GATE_REJECTED",
        `candidate ${candidateRef} x[${entry.slot}] must be ${entry.constant}`,
      );
    }
  }
  const headSlots = CLI_STAGE0_HEADS.map(head => HEAD_SLOT[head]);
  const headMissingSlots = CLI_STAGE0_HEADS.map(head => HEAD_MISSING_SLOT[head]);
  if (isRaw) {
    if (input[8] === 1) {
      if (activeCount(input, [12, 13, 14, 15, 16, 17, 18]) !== 1 || activeCount(input, [19, 20, 21]) !== 1) {
        throw new CliRouteEncoderError("MISSING_FEATURE", `candidate ${candidateRef} has inconsistent raw Goal/State encoding`);
      }
    } else if (input[8] !== 0) {
      throw new CliRouteEncoderError("MISSING_FEATURE", `candidate ${candidateRef} x[8] must be 0 or 1`);
    }
  } else if (input[8] === 1) {
    if (activeCount(input, headSlots) !== 1 || activeCount(input, headMissingSlots) !== 0) {
      throw new CliRouteEncoderError("MISSING_FEATURE", `candidate ${candidateRef} has inconsistent requested-head encoding`);
    }
  } else if (input[8] === 0) {
    if (activeCount(input, headSlots) !== 0 || activeCount(input, headMissingSlots) !== CLI_STAGE0_HEADS.length) {
      throw new CliRouteEncoderError("MISSING_FEATURE", `candidate ${candidateRef} has inconsistent requested-head missing mask`);
    }
  } else {
    throw new CliRouteEncoderError("MISSING_FEATURE", `candidate ${candidateRef} x[8] must be 0 or 1`);
  }
  assertBooleanSlots(input, [10, 11, 38, 39], candidateRef);
  const searchSlots = [32, 33, 34];
  const searchMissingSlots = [35, 36, 37];
  if (input[9] === 1) {
    if (activeCount(input, searchSlots) > 1 || activeCount(input, searchMissingSlots) !== 0) {
      throw new CliRouteEncoderError("MISSING_FEATURE", `candidate ${candidateRef} has inconsistent native-search encoding`);
    }
  } else if (input[9] === 0) {
    if (activeCount(input, searchSlots) !== 0 || activeCount(input, searchMissingSlots) !== 3) {
      throw new CliRouteEncoderError("MISSING_FEATURE", `candidate ${candidateRef} has inconsistent native-search missing mask`);
    }
  } else {
    throw new CliRouteEncoderError("MISSING_FEATURE", `candidate ${candidateRef} x[9] must be 0 or 1`);
  }
  if (input[10] === 1) {
    if (input[39] !== 0) throw new CliRouteEncoderError("MISSING_FEATURE", `candidate ${candidateRef} has inconsistent follow-up-read encoding`);
  } else if (input[39] !== 1 || input[38] !== 0) {
    throw new CliRouteEncoderError("MISSING_FEATURE", `candidate ${candidateRef} has inconsistent follow-up-read missing mask`);
  }
  assertBooleanSlots(input, [40, 41], candidateRef);
  if (activeCount(input, [40, 41]) !== 1) {
    throw new CliRouteEncoderError("ILLEGAL_CANDIDATE", `candidate ${candidateRef} semantic-class slots must be one-hot`);
  }
  const candidateHeadSlots = CLI_STAGE0_HEADS.map(head => CANDIDATE_HEAD_SLOT[head]);
  if (activeCount(input, candidateHeadSlots) !== (input[55] === 0 ? 1 : 0)) {
    throw new CliRouteEncoderError("ILLEGAL_CANDIDATE", `candidate ${candidateRef} candidate-head slots must be one-hot`);
  }
  const isControl = activeCount(input, [42, 43, 44]) === 1;
  if (input[41] !== bit(isControl) || input[40] !== bit(!isControl)) {
    throw new CliRouteEncoderError("ILLEGAL_CANDIDATE", `candidate ${candidateRef} head/class mismatch`);
  }
  assertBooleanSlots(input, [52, 53, 54, 56, 57, 58, 59, 60], candidateRef);
}

function readCliRouteCandidateHead(input: readonly number[]): CliRouteHead {
  const nativeHead = (["find", "rg", "grep"] as const)[input[55]! - 1];
  if (nativeHead !== undefined) return nativeHead;
  const headIndex = CLI_STAGE0_HEADS.findIndex((head, index) => input[42 + index] === 1);
  const head = CLI_STAGE0_HEADS[headIndex];
  if (head === undefined) {
    throw new CliRouteEncoderError("ILLEGAL_CANDIDATE", "encoded candidate does not identify a CLI action head");
  }
  return head;
}

export function decodeCliRouteCandidateHead(
  input: readonly number[],
  candidateRef: string,
): CliRouteHead {
  assertCliEncodedRouteVector(input, candidateRef);
  return readCliRouteCandidateHead(input);
}

export function encodeCliRouteGroup(input: CliRouteGroupInput): CliEncodedRouteGroup {
  if (!Array.isArray(input.candidates) || input.candidates.length === 0) {
    throw new CliRouteEncoderError("ILLEGAL_CANDIDATE", `group ${input.groupRef} has no candidates`);
  }
  const encoded = input.candidates.map(candidate => ({
    candidateRef: candidate.candidateRef,
    head: candidate.head,
    candidateKind: "action" as const,
    optionSemantics: "select" as const,
    input: [...encodeCliRouteCandidate(input.gate, input.goalState, candidate)],
  }));
  const refs = new Set(encoded.map(candidate => candidate.candidateRef));
  if (refs.size !== encoded.length) {
    throw new CliRouteEncoderError("ILLEGAL_CANDIDATE", `group ${input.groupRef} has duplicate candidate refs`);
  }
  if (input.allowedCandidateRefs.length === 0) {
    throw new CliRouteEncoderError("ILLEGAL_CANDIDATE", `group ${input.groupRef} has empty A_g`);
  }
  for (const ref of input.allowedCandidateRefs) {
    if (!refs.has(ref)) {
      throw new CliRouteEncoderError("ILLEGAL_CANDIDATE", `A_g ref ${ref} is outside S_g for ${input.groupRef}`);
    }
  }
  const greaterThanOne = encoded.length > 1 ? 1 : 0;
  const equalsOne = encoded.length === 1 ? 1 : 0;
  for (const candidate of encoded) {
    candidate.input[59] = greaterThanOne;
    candidate.input[60] = equalsOne;
    assertCliEncodedRouteVector(candidate.input, candidate.candidateRef);
  }
  return {
    groupRef: input.groupRef,
    candidates: encoded,
    allowedCandidateRefs: [...input.allowedCandidateRefs],
  };
}

export function assertCliEncodedRouteGroup(group: CliEncodedRouteGroup, isRaw = false): void {
  const refs = new Set<string>();
  const state = group.candidates[0]?.input.slice(0, 40);
  for (const candidate of group.candidates) {
    assertCliEncodedRouteVector(candidate.input, candidate.candidateRef, isRaw);
    if (candidate.head !== readCliRouteCandidateHead(candidate.input)) {
      throw new CliRouteEncoderError(
        "ILLEGAL_CANDIDATE",
        `candidate ${candidate.candidateRef} head disagrees with its encoded candidate-head features`,
      );
    }
    if (refs.has(candidate.candidateRef)) {
      throw new CliRouteEncoderError("ILLEGAL_CANDIDATE", `group ${group.groupRef} has duplicate candidate ${candidate.candidateRef}`);
    }
    refs.add(candidate.candidateRef);
    if (state === undefined || candidate.input.slice(0, 40).some((value, index) => value !== state[index])) {
      throw new CliRouteEncoderError("ILLEGAL_CANDIDATE", `group ${group.groupRef} candidates disagree on Goal/State slots`);
    }
    const expected59 = group.candidates.length > 1 ? 1 : 0;
    const expected60 = group.candidates.length === 1 ? 1 : 0;
    if (candidate.input[59] !== expected59 || candidate.input[60] !== expected60) {
      throw new CliRouteEncoderError("ILLEGAL_CANDIDATE", `group ${group.groupRef} has inconsistent cardinality slots`);
    }
  }
  if (group.allowedCandidateRefs.length === 0) {
    throw new CliRouteEncoderError("ILLEGAL_CANDIDATE", `group ${group.groupRef} has empty A_g`);
  }
  for (const ref of group.allowedCandidateRefs) {
    if (!refs.has(ref)) throw new CliRouteEncoderError("ILLEGAL_CANDIDATE", `A_g ref ${ref} is outside S_g for ${group.groupRef}`);
  }
}

export type CliRawPropertyGroup =
  | "sessionCwd"
  | "directoryEntries"
  | "pathAbsolute"
  | "pathRelative"
  | "pathParts"
  | "entryInspect"
  | "unregistered";

export type CliRawPredicateKind = "observe" | "equals" | "unregistered";

export interface CliRawGoalStateObservation {
  readonly propertyGroup: CliRawPropertyGroup | null;
  readonly predicateKind: CliRawPredicateKind | null;
  readonly hasFreshEvidence: boolean | null;
  readonly requiredConditionHolds: boolean | null;
  readonly hasUnresolvedBinding: boolean | null;
  readonly hasDestinationRef: boolean | null;
  readonly nativeSearchTool: CliNativeSearchObservation;
  readonly followUpRead: boolean | null;
  readonly goalStateObservationComplete: boolean;
}

export interface CliRawRouteGroupInput {
  readonly groupRef: string;
  readonly gate: CliGateContext;
  readonly goalState: CliRawGoalStateObservation;
  readonly candidates: readonly CliRouteCandidateInput[];
  readonly allowedCandidateRefs: readonly string[];
}

const RAW_PROPERTY_SLOT: Readonly<Record<CliRawPropertyGroup, number>> = Object.freeze({
  sessionCwd: 12,
  directoryEntries: 13,
  pathAbsolute: 14,
  pathRelative: 15,
  pathParts: 16,
  entryInspect: 17,
  unregistered: 18,
});

const RAW_PREDICATE_SLOT: Readonly<Record<CliRawPredicateKind, number>> = Object.freeze({
  observe: 19,
  equals: 20,
  unregistered: 21,
});

export function encodeCliRawRouteCandidate(
  gate: CliGateContext,
  goalState: CliRawGoalStateObservation,
  candidate: CliRouteCandidateInput,
): readonly number[] {
  assertCandidate(candidate);
  if (goalState === null || typeof goalState !== "object") {
    throw new CliRouteEncoderError("MISSING_FEATURE", "raw goal/state observation is not measured");
  }
  if (typeof goalState.goalStateObservationComplete !== "boolean") {
    throw new CliRouteEncoderError("MISSING_FEATURE", "goalStateObservationComplete is not measured");
  }
  if (
    goalState.goalStateObservationComplete
    && (goalState.propertyGroup === null
      || goalState.predicateKind === null
      || goalState.hasFreshEvidence === null
      || goalState.requiredConditionHolds === null
      || goalState.hasUnresolvedBinding === null
      || goalState.hasDestinationRef === null
      || goalState.nativeSearchTool === null
      || goalState.followUpRead === null)
  ) {
    throw new CliRouteEncoderError("MISSING_FEATURE", "goalStateObservationComplete=true requires all raw Goal/State fields");
  }
  assertGate(gate, candidate);

  const x = new Array<number>(64).fill(0);
  x[0] = 1;
  x[1] = 1;
  x[2] = 1;
  x[3] = 1;
  x[8] = goalState.propertyGroup !== null && goalState.predicateKind !== null ? 1 : 0;

  if (goalState.propertyGroup === null) {
    x[26] = 1;
  } else {
    const slot = RAW_PROPERTY_SLOT[goalState.propertyGroup];
    if (slot === undefined) throw new CliRouteEncoderError("MISSING_FEATURE", `unknown propertyGroup ${String(goalState.propertyGroup)}`);
    x[slot] = 1;
  }
  if (goalState.predicateKind === null) {
    x[27] = 1;
  } else {
    const slot = RAW_PREDICATE_SLOT[goalState.predicateKind];
    if (slot === undefined) throw new CliRouteEncoderError("MISSING_FEATURE", `unknown predicateKind ${String(goalState.predicateKind)}`);
    x[slot] = 1;
  }
  const statePairs: readonly [boolean | null, number, number][] = [
    [goalState.hasFreshEvidence, 22, 28],
    [goalState.requiredConditionHolds, 23, 29],
    [goalState.hasUnresolvedBinding, 24, 30],
    [goalState.hasDestinationRef, 25, 31],
  ];
  for (const [val, valSlot, maskSlot] of statePairs) {
    if (val === null) x[maskSlot] = 1;
    else x[valSlot] = bit(val);
  }

  if (goalState.nativeSearchTool === null) {
    x[9] = 0;
    for (const tool of ["find", "rg", "grep"] as const) x[SEARCH_MISSING_SLOT[tool]] = 1;
  } else {
    x[9] = 1;
    if (goalState.nativeSearchTool !== "none") x[SEARCH_SLOT[goalState.nativeSearchTool]] = 1;
  }
  x[10] = goalState.followUpRead === null ? 0 : 1;
  x[11] = bit(goalState.goalStateObservationComplete);
  if (goalState.followUpRead === null) x[39] = 1;
  else x[38] = bit(goalState.followUpRead);

  x[CONTROL_HEADS.has(candidate.head as CliStage0Head) ? 41 : 40] = 1;
  if ((CLI_STAGE0_HEADS as readonly string[]).includes(candidate.head)) {
    x[CANDIDATE_HEAD_SLOT[candidate.head as CliStage0Head]] = 1;
  } else {
    x[55] = ["find", "rg", "grep"].indexOf(candidate.head) + 1;
  }
  x[52] = bit(candidate.parameterSlotsComplete);
  x[53] = bit(candidate.priorAttempted);
  x[54] = bit(candidate.priorFailure);
  x[56] = 1;
  x[57] = 1;
  x[58] = 1;
  for (const slot of CLI_RESERVED_SLOTS) x[slot] = 0;
  return x;
}

export function encodeCliRawRouteGroup(input: CliRawRouteGroupInput): CliEncodedRouteGroup {
  if (!Array.isArray(input.candidates) || input.candidates.length === 0) {
    throw new CliRouteEncoderError("ILLEGAL_CANDIDATE", `group ${input.groupRef} has no candidates`);
  }
  const encoded = input.candidates.map(candidate => ({
    candidateRef: candidate.candidateRef,
    head: candidate.head,
    candidateKind: "action" as const,
    optionSemantics: "select" as const,
    input: [...encodeCliRawRouteCandidate(input.gate, input.goalState, candidate)],
  }));
  const greaterThanOne = encoded.length > 1 ? 1 : 0;
  const equalsOne = encoded.length === 1 ? 1 : 0;
  for (const candidate of encoded) {
    candidate.input[59] = greaterThanOne;
    candidate.input[60] = equalsOne;
  }
  return {
    groupRef: input.groupRef,
    candidates: encoded,
    allowedCandidateRefs: [...input.allowedCandidateRefs],
  };
}
