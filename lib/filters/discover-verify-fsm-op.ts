import type { DiscoverVerifyAction, DiscoverVerifyObservation } from "../training/literal-search-encoder.js";

export type EnabledOp<Op extends string> = Readonly<{
  op: Op;
  enabled: boolean;
  reason?: string;
}>;

export type DiscoverVerifyCandidateHit = Readonly<{
  file: string;
  line: number;
  column: number;
  snippet?: string;
}>;

export type DiscoverVerifyGap = Readonly<{
  code: string;
  file?: string;
  reason: string;
}>;

export type DiscoverVerifyOutcome = "found" | "not_found" | "unknown";

/**
 * Table 1: Canonical immutable Object-State snapshot for a Discover-Verify session.
 * Unifies QuerySession, DiscoveryIndex, ObservedScope, and VerificationReceipt.
 */
export type DiscoverVerifyFsmState = Readonly<{
  // QuerySession
  semanticVerify: boolean;
  resultMode: "one" | "all";
  scopeIsDirectory: boolean;
  maxBridgeSteps: number | null;
  stepsExecuted: number;
  bindingStable: boolean;
  // DiscoveryIndex
  coverage: "complete" | "partial" | "unknown";
  matches: "none" | "some" | "unknown";
  recheckEligible: boolean;
  lastSearchReceiptRef: string | null;
  candidateFiles: readonly string[];
  unverifiedCandidates: readonly DiscoverVerifyCandidateHit[];
  // ObservedScope
  anchorKnown: boolean;
  scopeReadyForVerify: boolean;
  observedFiles: readonly string[];
  configFiles: readonly string[];
  remainingCandidateFiles: readonly string[];
  missingObservedDeps: readonly string[];
  moreExpandableCandidates: boolean;
  // VerificationReceipt
  verifyStatus: "none" | "achieved" | "incomplete";
  verifyOutcome: DiscoverVerifyOutcome;
  verifyUnrecoverableGap: boolean;
  verifyScopeClosureComplete: boolean;
  verifiedEntities: readonly unknown[];
  gaps: readonly DiscoverVerifyGap[];
  reasons: readonly string[];
}>;

export type DiscoverVerifyInitParams = Readonly<{
  semanticVerify: boolean;
  resultMode?: "one" | "all";
  scopeIsDirectory?: boolean;
  initialAnchorKnown?: boolean;
  initialObservedFiles?: readonly string[];
  initialConfigFiles?: readonly string[];
  initialScopeReadyForVerify?: boolean;
  maxBridgeSteps?: number | null;
}>;

export type DiscoverVerifyReceiptEvent =
  | Readonly<{
    kind: "search";
    action: "SEARCH_RG" | "RECHECK_RG";
    receiptRef: string;
    coverage: "complete" | "partial";
    matches: "none" | "some";
    stdoutLimitHit?: boolean;
    recheckGrantRemaining?: boolean;
    bindingStable?: boolean;
    candidateFiles: readonly string[];
    candidateHits: readonly DiscoverVerifyCandidateHit[];
    reasons?: readonly string[];
  }>
  | Readonly<{
    kind: "expand";
    receiptRef: string;
    addedFiles: readonly string[];
    addedConfigFiles: readonly string[];
    anchorKnown: boolean;
    scopeReadyForVerify: boolean;
    moreExpandableCandidates: boolean;
    remainingCandidateFiles: readonly string[];
    bindingStable?: boolean;
    reasons?: readonly string[];
  }>
  | Readonly<{
    kind: "verify";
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
  }>;

export type DiscoverVerifyTransitionPlan =
  | Readonly<{ kind: "dispatch"; action: "SEARCH_RG" | "RECHECK_RG" | "EXPAND_SCOPE" | "DISPATCH_VERIFY"; purpose: string }>
  | Readonly<{ kind: "terminate"; action: "STOP_ACHIEVED" | "STOP_NO_MATCH" | "STOP_MATCHES" | "STOP_INCOMPLETE"; status: "achieved" | "matches" | "not_found" | "incomplete"; reason?: string }>;

export type DiscoverVerifyTransitionResult =
  | Readonly<{ ok: true; plan: DiscoverVerifyTransitionPlan }>
  | Readonly<{ ok: false; refusalCode: string; reason: string }>;

/** Table 3 (Purpose Metadata): Declarative mapping from Action -> Purpose. */
export const DISCOVER_VERIFY_ACTION_PURPOSES: Readonly<Record<DiscoverVerifyAction, string>> = Object.freeze({
  SEARCH_RG: "discover target-language candidate files and line/column hits across authorized scope",
  RECHECK_RG: "recover complete discovery coverage after an authorized stdout truncation",
  EXPAND_SCOPE: "add candidate file, project config, static import, or missing observed dependency to verification scope",
  DISPATCH_VERIFY: "run Stage-2 semantic model and compiler/AST verification on observed scope",
  STOP_MATCHES: "terminate pure literal search with complete matches",
  STOP_NO_MATCH: "terminate with verified absence across complete discovery scope",
  STOP_ACHIEVED: "terminate with compiler/AST verified closure across full requested scope",
  STOP_INCOMPLETE: "terminate honestly with partial verified facts, explicit gaps, and unverified lexical hits",
});

const ALL_ACTIONS: readonly DiscoverVerifyAction[] = Object.freeze([
  "SEARCH_RG",
  "RECHECK_RG",
  "EXPAND_SCOPE",
  "DISPATCH_VERIFY",
  "STOP_MATCHES",
  "STOP_NO_MATCH",
  "STOP_ACHIEVED",
  "STOP_INCOMPLETE",
]);

function uniqueStrings(items: readonly string[]): string[] {
  return [...new Set(items)];
}

export function createInitialDiscoverVerifyState(params: DiscoverVerifyInitParams): DiscoverVerifyFsmState {
  const resultMode = params.resultMode ?? "all";
  const scopeIsDirectory = params.scopeIsDirectory ?? false;
  const initialScopeReady = (params.initialScopeReadyForVerify ?? false) && !(scopeIsDirectory && resultMode === "all");
  return {
    semanticVerify: params.semanticVerify,
    resultMode,
    scopeIsDirectory,
    maxBridgeSteps: params.maxBridgeSteps ?? null,
    stepsExecuted: 0,
    bindingStable: true,
    coverage: "unknown",
    matches: "unknown",
    recheckEligible: false,
    lastSearchReceiptRef: null,
    candidateFiles: [],
    unverifiedCandidates: [],
    anchorKnown: params.initialAnchorKnown ?? false,
    scopeReadyForVerify: initialScopeReady,
    observedFiles: uniqueStrings(params.initialObservedFiles ?? []),
    configFiles: uniqueStrings(params.initialConfigFiles ?? []),
    remainingCandidateFiles: [],
    missingObservedDeps: [],
    moreExpandableCandidates: false,
    verifyStatus: "none",
    verifyOutcome: "unknown",
    verifyUnrecoverableGap: false,
    verifyScopeClosureComplete: false,
    verifiedEntities: [],
    gaps: [],
    reasons: [],
  };
}

export function projectDiscoverVerifyObservation(state: DiscoverVerifyFsmState): DiscoverVerifyObservation {
  const bridgeStepRemaining = state.bindingStable
    && (state.maxBridgeSteps === null || state.stepsExecuted < state.maxBridgeSteps);
  const hasUnobservedCandidate = state.remainingCandidateFiles.some(file => !state.observedFiles.includes(file));
  // A file-local verifier gap prevents retrying the same evidence, but new files may still provide witnesses.
  const canExpandPastLocalGap = state.verifyUnrecoverableGap && hasUnobservedCandidate;
  const scopeExpandableCandidate = state.bindingStable && (
    state.moreExpandableCandidates
    || state.missingObservedDeps.length > 0
    || hasUnobservedCandidate
  );
  return {
    coverage: state.coverage,
    matches: state.matches,
    ...(state.recheckEligible ? { recheck: "stdout_limit_with_grant" as const } : {}),
    semanticVerify: state.semanticVerify,
    resultModeAll: state.resultMode === "all",
    anchorKnown: state.anchorKnown,
    scopeReadyForVerify: state.scopeReadyForVerify && !canExpandPastLocalGap,
    scopeExpandableCandidate,
    verifyStatus: state.verifyStatus,
    verifyMissingObservedDep: state.missingObservedDeps.length > 0,
    verifyUnrecoverableGap: state.verifyUnrecoverableGap && !canExpandPastLocalGap,
    verifyScopeClosureComplete: state.verifyScopeClosureComplete,
    verifyRemainingCandidates: state.remainingCandidateFiles.length > 0,
    bridgeStepRemaining,
  };
}

/**
 * Table 2: Single source of truth for enabled operations in any DiscoverVerifyObservation.
 * Drives runtime candidate-group enumeration, transition guard, training data gate, and evaluator.
 */
export function enabledDiscoverVerifyOperations(
  observation: DiscoverVerifyObservation,
): readonly EnabledOp<DiscoverVerifyAction>[] {
  const {
    coverage,
    matches,
    recheck,
    semanticVerify,
    anchorKnown = false,
    scopeReadyForVerify = false,
    scopeExpandableCandidate = false,
    verifyStatus = "none",
    verifyMissingObservedDep = false,
    verifyUnrecoverableGap = false,
    bridgeStepRemaining = false,
  } = observation;

  const allowedSet = new Set<DiscoverVerifyAction>();
  if (!semanticVerify) {
    if (coverage === "unknown") {
      allowedSet.add("SEARCH_RG");
      allowedSet.add("STOP_INCOMPLETE");
    } else {
      allowedSet.add("STOP_MATCHES");
      allowedSet.add("STOP_NO_MATCH");
      allowedSet.add("STOP_INCOMPLETE");
      if (recheck) allowedSet.add("RECHECK_RG");
    }
  } else if (verifyStatus === "none") {
    if (coverage === "unknown") {
      allowedSet.add("SEARCH_RG");
      if (anchorKnown && scopeReadyForVerify && bridgeStepRemaining) allowedSet.add("DISPATCH_VERIFY");
      allowedSet.add("STOP_INCOMPLETE");
    } else if (coverage === "complete" && matches === "none") {
      allowedSet.add("STOP_NO_MATCH");
      allowedSet.add("STOP_INCOMPLETE");
    } else {
      if (recheck) allowedSet.add("RECHECK_RG");
      if (scopeExpandableCandidate && bridgeStepRemaining) allowedSet.add("EXPAND_SCOPE");
      if (anchorKnown && scopeReadyForVerify && bridgeStepRemaining) allowedSet.add("DISPATCH_VERIFY");
      allowedSet.add("STOP_NO_MATCH");
      allowedSet.add("STOP_INCOMPLETE");
    }
  } else if (verifyStatus === "achieved") {
    allowedSet.add("STOP_ACHIEVED");
    if (scopeExpandableCandidate && bridgeStepRemaining) allowedSet.add("EXPAND_SCOPE");
    allowedSet.add("STOP_INCOMPLETE");
  } else {
    // verifyStatus === "incomplete"
    allowedSet.add("STOP_ACHIEVED");
    if (coverage === "unknown" && bridgeStepRemaining) allowedSet.add("SEARCH_RG");
    if (scopeExpandableCandidate && bridgeStepRemaining && !verifyUnrecoverableGap) allowedSet.add("EXPAND_SCOPE");
    if (anchorKnown && scopeReadyForVerify && bridgeStepRemaining && !verifyUnrecoverableGap && !verifyMissingObservedDep) {
      allowedSet.add("DISPATCH_VERIFY");
    }
    allowedSet.add("STOP_INCOMPLETE");
  }

  return ALL_ACTIONS.map(op => {
    if (allowedSet.has(op)) return { op, enabled: true };
    return { op, enabled: false, reason: `ACTION_${op}_NOT_ENABLED_IN_STATE` };
  });
}

/**
 * Pure transition guard: checks Table 2 enablement AND hard closure/budget invariants
 * BEFORE any IO side effect occurs.
 */
export function evaluateDiscoverVerifyTransition(
  state: DiscoverVerifyFsmState,
  action: DiscoverVerifyAction,
): DiscoverVerifyTransitionResult {
  const obs = projectDiscoverVerifyObservation(state);
  const entry = enabledDiscoverVerifyOperations(obs).find(item => item.op === action);
  if (!entry?.enabled) {
    return {
      ok: false,
      refusalCode: entry?.reason ?? "ACTION_NOT_ENABLED",
      reason: `action ${action} is not enabled in current FSM state`,
    };
  }

  if (action === "STOP_ACHIEVED") {
    const directoryClosed = !state.scopeIsDirectory || state.resultMode === "one" || state.coverage === "complete";
    if (state.semanticVerify && state.verifyStatus === "achieved" && state.verifyScopeClosureComplete && directoryClosed && state.bindingStable) {
      const status = state.verifyOutcome === "not_found" ? "not_found" : "achieved";
      return { ok: true, plan: { kind: "terminate", action, status } };
    }
    return {
      ok: false,
      refusalCode: "MODEL_PREMATURE_ACHIEVED_REJECTED",
      reason: "STOP_ACHIEVED requires verified closure across full requested scope",
    };
  }

  if (action === "STOP_NO_MATCH") {
    if (state.coverage === "complete" && state.matches === "none" && state.bindingStable) {
      return { ok: true, plan: { kind: "terminate", action, status: "not_found" } };
    }
    return {
      ok: false,
      refusalCode: "MODEL_PREMATURE_NO_MATCH_REJECTED",
      reason: "STOP_NO_MATCH requires complete discovery with zero matches",
    };
  }

  if (action === "STOP_MATCHES") {
    if (!state.semanticVerify && state.coverage === "complete" && state.matches === "some" && state.bindingStable) {
      return { ok: true, plan: { kind: "terminate", action, status: "matches" } };
    }
    return {
      ok: false,
      refusalCode: "MODEL_PREMATURE_MATCHES_REJECTED",
      reason: "STOP_MATCHES is only valid for pure literal search with complete matches",
    };
  }

  if (action === "STOP_INCOMPLETE") {
    return {
      ok: true,
      plan: {
        kind: "terminate",
        action,
        status: "incomplete",
        ...(state.reasons.length === 0 ? { reason: "MODEL_STOPPED_INCOMPLETE" } : {}),
      },
    };
  }

  if (!state.bindingStable) {
    return { ok: false, refusalCode: "SCOPE_BINDING_CHANGED", reason: "scope identity changed during episode" };
  }
  if (state.maxBridgeSteps !== null && state.stepsExecuted >= state.maxBridgeSteps) {
    return { ok: false, refusalCode: "BRIDGE_STEP_BUDGET_EXHAUSTED", reason: "bridge step budget exhausted" };
  }

  return {
    ok: true,
    plan: {
      kind: "dispatch",
      action,
      purpose: DISCOVER_VERIFY_ACTION_PURPOSES[action],
    },
  };
}

function isEntityRecord(value: unknown): value is {
  files?: readonly string[];
  declarations?: readonly unknown[];
  references?: readonly unknown[];
} {
  return typeof value === "object" && value !== null;
}

function entityKey(item: unknown): string {
  if (typeof item === "object" && item !== null) {
    const rec = item as { ref?: unknown; file?: unknown; span?: unknown; declarationRef?: unknown; kind?: unknown };
    if (typeof rec.ref === "string") return rec.ref;
    if (typeof rec.file === "string" && rec.span !== undefined) {
      return JSON.stringify([rec.file, rec.span, rec.declarationRef ?? rec.kind ?? null]);
    }
  }
  return JSON.stringify(item);
}

export function mergeVerifiedEntities(
  existing: readonly unknown[],
  incoming: readonly unknown[],
  replaceCoveredGroups = true,
): unknown[] {
  if (incoming.length === 0) return [...existing];
  const incomingFileSets = replaceCoveredGroups ? incoming
    .filter(isEntityRecord)
    .map(entry => new Set(Array.isArray(entry.files) ? entry.files : [])) : [];

  const retained = existing.filter(entry => {
    if (!isEntityRecord(entry) || !Array.isArray(entry.files) || entry.files.length === 0) return true;
    return !incomingFileSets.some(fileSet => fileSet.size >= entry.files!.length && entry.files!.every(f => fileSet.has(f)));
  });

  const seenDecls = new Set<string>();
  const seenRefs = new Set<string>();
  const merged: unknown[] = [];

  for (const entry of replaceCoveredGroups ? [...retained, ...incoming] : [...incoming, ...retained]) {
    if (!isEntityRecord(entry) || (!Array.isArray(entry.declarations) && !Array.isArray(entry.references))) {
      merged.push(entry);
      continue;
    }
    const decls = Array.isArray(entry.declarations)
      ? entry.declarations.filter(d => {
        const key = entityKey(d);
        if (seenDecls.has(key)) return false;
        seenDecls.add(key);
        return true;
      })
      : [];
    const refs = Array.isArray(entry.references)
      ? entry.references.filter(r => {
        const key = entityKey(r);
        if (seenRefs.has(key)) return false;
        seenRefs.add(key);
        return true;
      })
      : [];
    if (decls.length > 0 || refs.length > 0) {
      merged.push({ ...entry, declarations: decls, references: refs });
    }
  }
  return merged;
}

const UNSTABLE_NAMED_SOURCE_GAPS = new Set(["named_source_snapshot_unconfirmed", "named_scope_changed"]);

/** Pure zero-IO event folder: folds an operator receipt into the next immutable FSM state. */
export function applyDiscoverVerifyReceipt(
  state: DiscoverVerifyFsmState,
  event: DiscoverVerifyReceiptEvent,
): DiscoverVerifyFsmState {
  const nextStepsExecuted = state.stepsExecuted + 1;
  const nextReasons = event.reasons ? [...state.reasons, ...event.reasons] : [...state.reasons];

  if (event.kind === "search") {
    const bindingStable = state.bindingStable && (event.bindingStable ?? true);
    const coverage = bindingStable ? event.coverage : "partial";
    const candidateFiles = uniqueStrings([...state.candidateFiles, ...event.candidateFiles]);
    const remainingCandidateFiles = candidateFiles.filter(file => !state.observedFiles.includes(file));
    return {
      ...state,
      stepsExecuted: nextStepsExecuted,
      bindingStable,
      coverage,
      matches: event.matches,
      lastSearchReceiptRef: event.receiptRef,
      recheckEligible: bindingStable
        && event.action === "SEARCH_RG"
        && coverage === "partial"
        && event.stdoutLimitHit === true
        && event.recheckGrantRemaining === true,
      candidateFiles,
      unverifiedCandidates: [...event.candidateHits],
      remainingCandidateFiles,
      anchorKnown: state.anchorKnown || event.candidateHits.length > 0,
      moreExpandableCandidates: remainingCandidateFiles.length > 0,
      reasons: nextReasons,
    };
  }

  if (event.kind === "expand") {
    const bindingStable = state.bindingStable && (event.bindingStable ?? true);
    const observedFiles = uniqueStrings([...state.observedFiles, ...event.addedFiles]);
    const configFiles = uniqueStrings([...state.configFiles, ...event.addedConfigFiles]);
    const remainingCandidateFiles = uniqueStrings(event.remainingCandidateFiles);
    return {
      ...state,
      stepsExecuted: nextStepsExecuted,
      bindingStable,
      observedFiles,
      configFiles,
      anchorKnown: state.anchorKnown || event.anchorKnown,
      scopeReadyForVerify: event.scopeReadyForVerify,
      moreExpandableCandidates: event.moreExpandableCandidates,
      remainingCandidateFiles,
      missingObservedDeps: [],
      verifyStatus: "none",
      verifyOutcome: "unknown",
      verifyUnrecoverableGap: false,
      verifyScopeClosureComplete: false,
      reasons: nextReasons,
    };
  }

  // event.kind === "verify"
  const bindingStable = state.bindingStable && (event.bindingStable ?? true);
  const unverifiedCandidateFiles = state.candidateFiles.filter(file => !state.observedFiles.includes(file));
  const remainingCandidateFiles = uniqueStrings([...unverifiedCandidateFiles, ...event.remainingCandidateFiles]);
  const missingObservedDeps = uniqueStrings(event.missingObservedDeps);
  // A partial read does not supersede an earlier witness simply by listing its file.
  const priorStable = bindingStable && !event.gaps.some(gap => UNSTABLE_NAMED_SOURCE_GAPS.has(gap.code));
  const verifiedEntities = mergeVerifiedEntities(
    priorStable ? state.verifiedEntities : [],
    event.verifiedEntities,
    event.status === "achieved" && event.scopeClosureComplete,
  );
  const verifyOutcome = verifiedEntities.length > 0 ? "found" : (event.outcome ?? "unknown");
  const requiresExhaustiveScope = state.resultMode === "all" || verifyOutcome === "not_found";
  const directoryClosed = !state.scopeIsDirectory || !requiresExhaustiveScope || state.coverage === "complete";
  return {
    ...state,
    stepsExecuted: nextStepsExecuted,
    bindingStable,
    verifyStatus: bindingStable ? event.status : "incomplete",
    verifyOutcome,
    verifiedEntities,
    gaps: [...event.gaps],
    missingObservedDeps,
    verifyUnrecoverableGap: event.unrecoverableGap,
    verifyScopeClosureComplete: bindingStable
      && event.scopeClosureComplete
      && directoryClosed
      && (!requiresExhaustiveScope || remainingCandidateFiles.length === 0),
    remainingCandidateFiles,
    moreExpandableCandidates: missingObservedDeps.length > 0 || remainingCandidateFiles.length > 0,
    reasons: nextReasons,
  };
}
