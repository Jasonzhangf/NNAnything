import { randomUUID } from "node:crypto";
import {
  applyDiscoverVerifyReceipt,
  createInitialDiscoverVerifyState,
  evaluateDiscoverVerifyTransition,
  projectDiscoverVerifyObservation,
  type DiscoverVerifyCandidateHit,
  type DiscoverVerifyGap,
  type DiscoverVerifyOutcome,
} from "../../filters/discover-verify-fsm-op.js";
import { forwardUnifiedScore, type UnifiedTensors } from "../../training/unified-forward.js";
import {
  DISCOVER_VERIFY_ENCODER_VERSION,
  encodeDiscoverVerifyGroup,
  type DiscoverVerifyAction,
  type DiscoverVerifyObservation,
} from "../../training/literal-search-encoder.js";

export type BridgeCandidateHit = DiscoverVerifyCandidateHit;

export type BridgeSearchReceipt = Readonly<{
  receiptRef: string;
  coverage: "complete" | "partial";
  matches: "none" | "some";
  stdoutLimitHit?: boolean;
  recheckGrantRemaining?: boolean;
  bindingStable?: boolean;
  candidateFiles: readonly string[];
  candidateHits: readonly BridgeCandidateHit[];
  reasons?: readonly string[];
}>;

export type BridgeExpandReceipt = Readonly<{
  receiptRef: string;
  addedFiles: readonly string[];
  addedConfigFiles: readonly string[];
  anchorKnown: boolean;
  scopeReadyForVerify: boolean;
  moreExpandableCandidates: boolean;
  remainingCandidateFiles: readonly string[];
  bindingStable?: boolean;
  reasons?: readonly string[];
}>;

export type BridgeVerifyReceipt = Readonly<{
  receiptRef: string;
  status: "achieved" | "incomplete";
  outcome?: DiscoverVerifyOutcome;
  verifiedEntities: readonly unknown[];
  gaps: readonly DiscoverVerifyGap[];
  missingObservedDeps: readonly string[];
  unrecoverableGap: boolean;
  scopeClosureComplete: boolean;
  remainingCandidateFiles: readonly string[];
  bindingStable?: boolean;
  reasons?: readonly string[];
  invocations?: readonly BridgeVerificationInvocation[];
}>;

export type BridgeVerificationInvocation = Readonly<{
  argv: readonly string[];
  cwd: string;
  exitCode: number | null;
  stderr: string;
  response: unknown;
}>;

export type DiscoverVerifyModelBinding = Readonly<{
  packageRef: string;
  modelId: string;
  version: string;
  encoderVersion: typeof DISCOVER_VERIFY_ENCODER_VERSION;
  tensors: UnifiedTensors;
}>;

export type DiscoverVerifyOperators = Readonly<{
  search: (input: {
    readonly authorizedScope: string;
    readonly symbol: string;
    readonly observedFiles: readonly string[];
  }) => Promise<BridgeSearchReceipt>;
  recheckSearch?: (input: {
    readonly authorizedScope: string;
    readonly symbol: string;
    readonly priorReceiptRef: string;
  }) => Promise<BridgeSearchReceipt>;
  expandScope: (input: {
    readonly authorizedScope: string;
    readonly symbol: string;
    readonly observedFiles: readonly string[];
    readonly configFiles: readonly string[];
    readonly candidateFiles: readonly string[];
    readonly missingObservedDeps: readonly string[];
  }) => Promise<BridgeExpandReceipt>;
  verify: (input: {
    readonly authorizedScope: string;
    readonly symbol: string;
    readonly resultMode: "one" | "all";
    readonly observedFiles: readonly string[];
    readonly configFiles: readonly string[];
    readonly candidateHits: readonly BridgeCandidateHit[];
  }) => Promise<BridgeVerifyReceipt>;
}>;

export type DiscoverVerifyRequest = Readonly<{
  readonly model: DiscoverVerifyModelBinding;
  readonly operators: DiscoverVerifyOperators;
  readonly authorizedScope: string;
  readonly symbol: string;
  readonly semanticVerify: boolean;
  readonly resultMode?: "one" | "all";
  readonly initialAnchorKnown?: boolean;
  readonly initialObservedFiles?: readonly string[];
  readonly initialConfigFiles?: readonly string[];
  readonly initialScopeReadyForVerify?: boolean;
  readonly scopeIsDirectory?: boolean;
  readonly maxBridgeSteps?: number | null;
}>;

export type BridgeStepRecord = Readonly<{
  stepIndex: number;
  observation: DiscoverVerifyObservation;
  scores: readonly Readonly<{ action: DiscoverVerifyAction; score: number }>[];
  vectors: readonly Readonly<{ action: DiscoverVerifyAction; vector: readonly number[] }>[];
  selectedAction: DiscoverVerifyAction | null;
  selectionReason: string | null;
  receiptRef: string | null;
  verification?: Readonly<Pick<BridgeVerifyReceipt, "status" | "outcome" | "gaps"> & {
    files: readonly string[];
    invocations: readonly BridgeVerificationInvocation[];
  }>;
}>;

export type DiscoverVerifyResult = Readonly<{
  requestId: string;
  status: "achieved" | "matches" | "not_found" | "incomplete";
  discoveryCoverage: "complete" | "partial" | "not_run";
  terminalAction: DiscoverVerifyAction | null;
  verifiedEntities: readonly unknown[];
  gaps: readonly DiscoverVerifyGap[];
  unverifiedCandidates: readonly BridgeCandidateHit[];
  observedFiles: readonly string[];
  configFiles: readonly string[];
  remainingCandidateFiles: readonly string[];
  reasons: readonly string[];
  steps: readonly BridgeStepRecord[];
}>;

/**
 * Thin FSM skeleton:
 *   project state -> encode enabled ops (Table 2) -> score with 64-dim A-head MLP (Table 4)
 *   -> evaluate transition guard (Table 2) -> dispatch behavior operator (Table 3)
 *   -> fold receipt into immutable state (Table 1) -> single finalize exit.
 */
export async function runUnifiedDiscoverVerify(request: DiscoverVerifyRequest): Promise<DiscoverVerifyResult> {
  const {
    model,
    operators,
    authorizedScope,
    symbol,
    semanticVerify,
    resultMode = "all",
    initialAnchorKnown = false,
    initialObservedFiles = [],
    initialConfigFiles = [],
    initialScopeReadyForVerify = false,
    scopeIsDirectory = false,
    maxBridgeSteps = null,
  } = request;

  if (!authorizedScope || !symbol) {
    throw new TypeError("discover-verify requires nonempty authorizedScope and symbol");
  }
  if (maxBridgeSteps !== null && (!Number.isSafeInteger(maxBridgeSteps) || maxBridgeSteps < 1)) {
    throw new TypeError("maxBridgeSteps must be null or a positive safe integer");
  }

  const requestId = randomUUID();
  let state = createInitialDiscoverVerifyState({
    semanticVerify,
    resultMode,
    scopeIsDirectory,
    initialAnchorKnown,
    initialObservedFiles,
    initialConfigFiles,
    initialScopeReadyForVerify,
    maxBridgeSteps,
  });
  const steps: BridgeStepRecord[] = [];

  const finalize = (
    status: DiscoverVerifyResult["status"],
    terminalAction: DiscoverVerifyAction | null,
    extraReason?: string,
  ): DiscoverVerifyResult => ({
    requestId,
    status,
    discoveryCoverage: state.coverage === "unknown" ? "not_run" : state.coverage,
    terminalAction,
    verifiedEntities: state.verifiedEntities,
    gaps: state.gaps,
    unverifiedCandidates: state.unverifiedCandidates,
    observedFiles: state.observedFiles,
    configFiles: state.configFiles,
    remainingCandidateFiles: state.remainingCandidateFiles,
    reasons: extraReason ? [...state.reasons, extraReason] : [...state.reasons],
    steps,
  });

  const decide = (observation: DiscoverVerifyObservation) => {
    const encoded = encodeDiscoverVerifyGroup(observation);
    const scores = encoded.map(({ action, vector }) => ({
      action,
      score: forwardUnifiedScore(vector, model.tensors),
    }));
    const ordered = [...scores].sort((a, b) => b.score - a.score);
    const finite = scores.every(entry => Number.isFinite(entry.score));
    const unique = finite && ordered.length >= 2 && ordered[0]!.score > ordered[1]!.score;
    return {
      scores,
      vectors: encoded,
      selectedAction: unique ? ordered[0]!.action : null,
      selectionReason: !finite ? "MODEL_SCORE_NONFINITE" : !unique ? "MODEL_SCORE_TIE" : null,
    };
  };

  const HARD_ANTI_SPIN_LIMIT = 1024;
  const seenProgressKeys = new Set<string>();

  for (let stepIndex = 0; stepIndex < HARD_ANTI_SPIN_LIMIT; stepIndex += 1) {
    const observation = projectDiscoverVerifyObservation(state);
    const decision = decide(observation);

    if (decision.selectedAction === null) {
      steps.push({
        stepIndex,
        observation,
        scores: decision.scores,
        vectors: decision.vectors,
        selectedAction: null,
        selectionReason: decision.selectionReason,
        receiptRef: null,
      });
      return finalize("incomplete", null, decision.selectionReason ?? "MODEL_SELECTION_FAILED");
    }

    const action = decision.selectedAction;
    const transition = evaluateDiscoverVerifyTransition(state, action);
    if (!transition.ok) {
      steps.push({
        stepIndex,
        observation,
        scores: decision.scores,
        vectors: decision.vectors,
        selectedAction: action,
        selectionReason: null,
        receiptRef: null,
      });
      return finalize("incomplete", action, transition.refusalCode);
    }

    if (transition.plan.kind === "terminate") {
      steps.push({
        stepIndex,
        observation,
        scores: decision.scores,
        vectors: decision.vectors,
        selectedAction: action,
        selectionReason: null,
        receiptRef: null,
      });
      return finalize(transition.plan.status, action, transition.plan.reason);
    }

    const dispatchAction = transition.plan.action;
    const progressKey = JSON.stringify([
      dispatchAction,
      state.coverage,
      state.verifyStatus,
      state.observedFiles,
      state.missingObservedDeps,
      state.remainingCandidateFiles,
    ]);
    if (seenProgressKeys.has(progressKey)) {
      steps.push({ stepIndex, observation, scores: decision.scores, vectors: decision.vectors, selectedAction: action, selectionReason: null, receiptRef: null });
      return finalize("incomplete", action, "BRIDGE_NO_PROGRESS_LOOP_DETECTED");
    }
    seenProgressKeys.add(progressKey);
    if (dispatchAction === "SEARCH_RG" || dispatchAction === "RECHECK_RG") {
      const receipt: BridgeSearchReceipt | undefined = dispatchAction === "RECHECK_RG"
        ? await operators.recheckSearch?.({ authorizedScope, symbol, priorReceiptRef: state.lastSearchReceiptRef ?? "" })
        : await operators.search({ authorizedScope, symbol, observedFiles: state.observedFiles });
      if (!receipt) {
        steps.push({ stepIndex, observation, scores: decision.scores, vectors: decision.vectors, selectedAction: action, selectionReason: null, receiptRef: null });
        return finalize("incomplete", action, "RECHECK_OPERATOR_UNAVAILABLE");
      }
      state = applyDiscoverVerifyReceipt(state, { kind: "search", action: dispatchAction, ...receipt });
      steps.push({ stepIndex, observation, scores: decision.scores, vectors: decision.vectors, selectedAction: action, selectionReason: null, receiptRef: receipt.receiptRef });
      continue;
    }

    if (dispatchAction === "EXPAND_SCOPE") {
      const receipt = await operators.expandScope({
        authorizedScope,
        symbol,
        observedFiles: state.observedFiles,
        configFiles: state.configFiles,
        candidateFiles: state.candidateFiles,
        missingObservedDeps: state.missingObservedDeps,
      });
      state = applyDiscoverVerifyReceipt(state, { kind: "expand", ...receipt });
      steps.push({ stepIndex, observation, scores: decision.scores, vectors: decision.vectors, selectedAction: action, selectionReason: null, receiptRef: receipt.receiptRef });
      continue;
    }

    const receipt = await operators.verify({
      authorizedScope,
      symbol,
      resultMode,
      observedFiles: state.observedFiles,
      configFiles: state.configFiles,
      candidateHits: state.unverifiedCandidates,
    });
    const verification = receipt.invocations === undefined ? undefined : {
      files: state.observedFiles,
      status: receipt.status,
      ...(receipt.outcome === undefined ? {} : { outcome: receipt.outcome }),
      gaps: receipt.gaps,
      invocations: receipt.invocations,
    };
    state = applyDiscoverVerifyReceipt(state, { kind: "verify", ...receipt });
    steps.push({ stepIndex, observation, scores: decision.scores, vectors: decision.vectors, selectedAction: action,
      selectionReason: null, receiptRef: receipt.receiptRef, ...(verification === undefined ? {} : { verification }) });
  }

  return finalize("incomplete", null, "BRIDGE_STEP_BUDGET_EXHAUSTED");
}
