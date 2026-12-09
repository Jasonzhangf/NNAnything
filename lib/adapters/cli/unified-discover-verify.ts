import { randomUUID } from "node:crypto";
import { forwardUnifiedScore, type UnifiedTensors } from "../../training/unified-forward.js";
import {
  DISCOVER_VERIFY_ENCODER_VERSION,
  encodeDiscoverVerifyGroup,
  type DiscoverVerifyAction,
  type DiscoverVerifyObservation,
} from "../../training/literal-search-encoder.js";

export type BridgeCandidateHit = Readonly<{
  file: string;
  line: number;
  column: number;
  snippet?: string;
}>;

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
  outcome?: "found" | "not_found" | "unknown";
  verifiedEntities: readonly unknown[];
  gaps: readonly Readonly<{ code: string; file?: string; reason: string }>[];
  missingObservedDeps: readonly string[];
  unrecoverableGap: boolean;
  scopeClosureComplete: boolean;
  remainingCandidateFiles: readonly string[];
  bindingStable?: boolean;
  reasons?: readonly string[];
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
  readonly maxBridgeSteps?: number;
}>;

export type BridgeStepRecord = Readonly<{
  stepIndex: number;
  observation: DiscoverVerifyObservation;
  scores: readonly Readonly<{ action: DiscoverVerifyAction; score: number }>[];
  vectors: readonly Readonly<{ action: DiscoverVerifyAction; vector: readonly number[] }>[];
  selectedAction: DiscoverVerifyAction | null;
  selectionReason: string | null;
  receiptRef: string | null;
}>;

export type DiscoverVerifyResult = Readonly<{
  requestId: string;
  status: "achieved" | "matches" | "not_found" | "incomplete";
  discoveryCoverage: "complete" | "partial" | "not_run";
  terminalAction: DiscoverVerifyAction | null;
  verifiedEntities: readonly unknown[];
  gaps: readonly Readonly<{ code: string; file?: string; reason: string }>[];
  unverifiedCandidates: readonly BridgeCandidateHit[];
  observedFiles: readonly string[];
  configFiles: readonly string[];
  remainingCandidateFiles: readonly string[];
  reasons: readonly string[];
  steps: readonly BridgeStepRecord[];
}>;

function uniqueStrings(items: readonly string[]): string[] {
  return [...new Set(items)];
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

function mergeVerifiedEntities(existing: readonly unknown[], incoming: readonly unknown[]): unknown[] {
  if (incoming.length === 0) return [...existing];
  const incomingFileSets = incoming
    .filter(isEntityRecord)
    .map(entry => new Set(Array.isArray(entry.files) ? entry.files : []));

  // Drop earlier entity snapshots whose observed file set is subsumed by an incoming wider verification.
  const retained = existing.filter(entry => {
    if (!isEntityRecord(entry) || !Array.isArray(entry.files) || entry.files.length === 0) return true;
    return !incomingFileSets.some(fileSet => fileSet.size >= entry.files!.length && entry.files!.every(f => fileSet.has(f)));
  });

  const seenDecls = new Set<string>();
  const seenRefs = new Set<string>();
  const merged: unknown[] = [];

  for (const entry of [...retained, ...incoming]) {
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

/**
 * Executes a single-request discover -> expand -> verify reasoning chain.
 * Every step decision is produced by the 64-dim unified A-head model; the harness
 * only executes the selected operator and enforces hard safety/closure invariants.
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
    maxBridgeSteps = 8,
  } = request;

  if (!authorizedScope || !symbol) {
    throw new TypeError("discover-verify requires nonempty authorizedScope and symbol");
  }
  if (!Number.isSafeInteger(maxBridgeSteps) || maxBridgeSteps < 1) {
    throw new TypeError("maxBridgeSteps must be a positive safe integer");
  }

  const requestId = randomUUID();
  let coverage: "complete" | "partial" | "unknown" = "unknown";
  let matches: "none" | "some" | "unknown" = "unknown";
  let recheckEligible = false;
  let lastSearchReceiptRef: string | null = null;
  let anchorKnown = initialAnchorKnown;
  let scopeReadyForVerify = initialScopeReadyForVerify && !(scopeIsDirectory && resultMode === "all");
  let observedFiles = uniqueStrings(initialObservedFiles);
  let configFiles = uniqueStrings(initialConfigFiles);
  let candidateFiles: string[] = [];
  let unverifiedCandidates: BridgeCandidateHit[] = [];
  let remainingCandidateFiles: string[] = [];
  let missingObservedDeps: string[] = [];
  let verifyStatus: "none" | "achieved" | "incomplete" = "none";
  let verifyUnrecoverableGap = false;
  let verifyScopeClosureComplete = false;
  let verifiedEntities: unknown[] = [];
  let gaps: Readonly<{ code: string; file?: string; reason: string }>[] = [];
  let bindingStable = true;
  let moreExpandableCandidates = false;
  let stepsExecuted = 0;

  const reasons: string[] = [];
  const steps: BridgeStepRecord[] = [];

  const currentObservation = (): DiscoverVerifyObservation => {
    const bridgeStepRemaining = bindingStable && stepsExecuted < maxBridgeSteps;
    const scopeExpandableCandidate = bindingStable && (
      moreExpandableCandidates
      || missingObservedDeps.length > 0
      || remainingCandidateFiles.some(file => !observedFiles.includes(file))
    );
    return {
      coverage,
      matches,
      ...(recheckEligible ? { recheck: "stdout_limit_with_grant" as const } : {}),
      semanticVerify,
      resultModeAll: resultMode === "all",
      anchorKnown,
      scopeReadyForVerify,
      scopeExpandableCandidate,
      verifyStatus,
      verifyMissingObservedDep: missingObservedDeps.length > 0,
      verifyUnrecoverableGap,
      verifyScopeClosureComplete,
      verifyRemainingCandidates: remainingCandidateFiles.length > 0,
      bridgeStepRemaining,
    };
  };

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

  const finish = (
    status: DiscoverVerifyResult["status"],
    terminalAction: DiscoverVerifyAction | null,
    extraReason?: string,
  ): DiscoverVerifyResult => ({
    requestId,
    status,
    discoveryCoverage: coverage === "unknown" ? "not_run" : coverage,
    terminalAction,
    verifiedEntities,
    gaps,
    unverifiedCandidates,
    observedFiles,
    configFiles,
    remainingCandidateFiles,
    reasons: extraReason ? [...reasons, extraReason] : [...reasons],
    steps,
  });

  // Allow up to maxBridgeSteps dispatches plus one final terminal decision.
  for (let stepIndex = 0; stepIndex <= maxBridgeSteps; stepIndex += 1) {
    const observation = currentObservation();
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
      return finish("incomplete", null, decision.selectionReason ?? "MODEL_SELECTION_FAILED");
    }

    const action = decision.selectedAction;

    if (action === "STOP_ACHIEVED") {
      steps.push({ stepIndex, observation, scores: decision.scores, vectors: decision.vectors, selectedAction: action, selectionReason: null, receiptRef: null });
      if (semanticVerify && verifyStatus === "achieved" && verifyScopeClosureComplete && bindingStable) {
        return finish("achieved", action);
      }
      return finish("incomplete", action, "MODEL_PREMATURE_ACHIEVED_REJECTED");
    }

    if (action === "STOP_NO_MATCH") {
      steps.push({ stepIndex, observation, scores: decision.scores, vectors: decision.vectors, selectedAction: action, selectionReason: null, receiptRef: null });
      if (coverage === "complete" && matches === "none" && bindingStable) {
        return finish("not_found", action);
      }
      return finish("incomplete", action, "MODEL_PREMATURE_NO_MATCH_REJECTED");
    }

    if (action === "STOP_MATCHES") {
      steps.push({ stepIndex, observation, scores: decision.scores, vectors: decision.vectors, selectedAction: action, selectionReason: null, receiptRef: null });
      if (!semanticVerify && coverage === "complete" && matches === "some" && bindingStable) {
        return finish("matches", action);
      }
      return finish("incomplete", action, "MODEL_PREMATURE_MATCHES_REJECTED");
    }

    if (action === "STOP_INCOMPLETE") {
      steps.push({ stepIndex, observation, scores: decision.scores, vectors: decision.vectors, selectedAction: action, selectionReason: null, receiptRef: null });
      return finish("incomplete", action, reasons.length === 0 ? "MODEL_STOPPED_INCOMPLETE" : undefined);
    }

    if (stepsExecuted >= maxBridgeSteps || !bindingStable) {
      steps.push({ stepIndex, observation, scores: decision.scores, vectors: decision.vectors, selectedAction: action, selectionReason: null, receiptRef: null });
      return finish("incomplete", action, !bindingStable ? "SCOPE_BINDING_CHANGED" : "BRIDGE_STEP_BUDGET_EXHAUSTED");
    }

    stepsExecuted += 1;

    if (action === "SEARCH_RG" || action === "RECHECK_RG") {
      const receipt: BridgeSearchReceipt | undefined = action === "RECHECK_RG"
        ? await operators.recheckSearch?.({ authorizedScope, symbol, priorReceiptRef: lastSearchReceiptRef ?? "" })
        : await operators.search({ authorizedScope, symbol });
      if (!receipt) {
        steps.push({ stepIndex, observation, scores: decision.scores, vectors: decision.vectors, selectedAction: action, selectionReason: null, receiptRef: null });
        return finish("incomplete", action, "RECHECK_OPERATOR_UNAVAILABLE");
      }
      lastSearchReceiptRef = receipt.receiptRef;
      bindingStable = bindingStable && (receipt.bindingStable ?? true);
      coverage = bindingStable ? receipt.coverage : "partial";
      matches = receipt.matches;
      recheckEligible = bindingStable
        && action === "SEARCH_RG"
        && coverage === "partial"
        && receipt.stdoutLimitHit === true
        && receipt.recheckGrantRemaining === true;
      candidateFiles = uniqueStrings([...candidateFiles, ...receipt.candidateFiles]);
      unverifiedCandidates = [...receipt.candidateHits];
      remainingCandidateFiles = candidateFiles.filter(file => !observedFiles.includes(file));
      anchorKnown = anchorKnown || receipt.candidateHits.length > 0;
      moreExpandableCandidates = remainingCandidateFiles.length > 0;
      if (receipt.reasons) reasons.push(...receipt.reasons);
      steps.push({ stepIndex, observation, scores: decision.scores, vectors: decision.vectors, selectedAction: action, selectionReason: null, receiptRef: receipt.receiptRef });
      continue;
    }

    if (action === "EXPAND_SCOPE") {
      const receipt = await operators.expandScope({
        authorizedScope,
        symbol,
        observedFiles,
        configFiles,
        candidateFiles,
        missingObservedDeps,
      });
      bindingStable = bindingStable && (receipt.bindingStable ?? true);
      observedFiles = uniqueStrings([...observedFiles, ...receipt.addedFiles]);
      configFiles = uniqueStrings([...configFiles, ...receipt.addedConfigFiles]);
      anchorKnown = anchorKnown || receipt.anchorKnown;
      scopeReadyForVerify = receipt.scopeReadyForVerify;
      moreExpandableCandidates = receipt.moreExpandableCandidates;
      remainingCandidateFiles = uniqueStrings(receipt.remainingCandidateFiles);
      missingObservedDeps = [];
      verifyStatus = "none";
      verifyUnrecoverableGap = false;
      verifyScopeClosureComplete = false;
      if (receipt.reasons) reasons.push(...receipt.reasons);
      steps.push({ stepIndex, observation, scores: decision.scores, vectors: decision.vectors, selectedAction: action, selectionReason: null, receiptRef: receipt.receiptRef });
      continue;
    }

    if (action === "DISPATCH_VERIFY") {
      const receipt = await operators.verify({
        authorizedScope,
        symbol,
        resultMode,
        observedFiles,
        configFiles,
      });
      const unverifiedCandidateFiles = candidateFiles.filter(file => !observedFiles.includes(file));
      remainingCandidateFiles = uniqueStrings([...unverifiedCandidateFiles, ...receipt.remainingCandidateFiles]);
      bindingStable = bindingStable && (receipt.bindingStable ?? true);
      verifyStatus = bindingStable ? receipt.status : "incomplete";
      verifiedEntities = mergeVerifiedEntities(verifiedEntities, receipt.verifiedEntities);
      gaps = [...receipt.gaps];
      missingObservedDeps = uniqueStrings(receipt.missingObservedDeps);
      verifyUnrecoverableGap = receipt.unrecoverableGap;
      const directoryDiscoveryClosed = !scopeIsDirectory || resultMode === "one" || coverage === "complete";
      verifyScopeClosureComplete = bindingStable
        && receipt.scopeClosureComplete
        && directoryDiscoveryClosed
        && (resultMode === "one" || remainingCandidateFiles.length === 0);
      moreExpandableCandidates = missingObservedDeps.length > 0 || remainingCandidateFiles.length > 0;
      if (receipt.reasons) reasons.push(...receipt.reasons);
      steps.push({ stepIndex, observation, scores: decision.scores, vectors: decision.vectors, selectedAction: action, selectionReason: null, receiptRef: receipt.receiptRef });
      continue;
    }
  }

  return finish("incomplete", null, "BRIDGE_STEP_BUDGET_EXHAUSTED");
}
