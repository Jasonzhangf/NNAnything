// Fixed L2 search result-links 64-dim 2-layer MLP encoder, trainer, and top-N selector.
//
// Built on top of basic foreground/link/list/container semantics and multi-anchor
// post-submit page-change features. Never receives CSS selectors, sourceFamily,
// or raw URLs/hostnames as student features.

import {
  createXavierTensors,
  forwardUnified,
  type MutableUnifiedTensors,
  type UnifiedTensors,
} from "./unified-forward.js";
import {
  bA1FullBatchEpochStep,
  bA1ParameterLoss,
} from "./b-a1-group-loss.js";
import {
  epochLoss,
  fullBatchEpochStep,
  type EncodedCandidate,
  type EncodedGroup,
} from "./group-loss.js";
import {
  L2_COUNT_SATISFACTION_ENCODER_VERSION,
  L2_DEDUP_ENCODER_VERSION,
  L2_PAGE_ACTION_ENCODER_VERSION,
  L2_PAGE_BOTTOM_ENCODER_VERSION,
  L2_PAGINATION_ENCODER_VERSION,
  L2_SEARCH_LINKS_ENCODER_VERSION,
  createUnifiedModelPackage,
  loadUnifiedModelPackageFromFile,
  saveUnifiedModelPackageAtomic,
  type UnifiedModelPackage,
  type UnifiedModelPackageResources,
} from "./unified-model-package.js";
import { monotonicSeconds } from "./unified-timing.js";

export {
  L2_COUNT_SATISFACTION_ENCODER_VERSION,
  L2_DEDUP_ENCODER_VERSION,
  L2_PAGE_ACTION_ENCODER_VERSION,
  L2_PAGE_BOTTOM_ENCODER_VERSION,
  L2_PAGINATION_ENCODER_VERSION,
  L2_SEARCH_LINKS_ENCODER_VERSION,
};

export interface L2ResultLinkCandidateInput {
  readonly linkRef: string;
  readonly href: string;
  readonly foregroundVisible: boolean | null;
  readonly intersectsViewport: boolean | null;
  readonly inMainOrContentRegion: boolean | null;
  readonly inNavOrHeaderOrFooter: boolean | null;
  readonly inRepeatedListItem: boolean | null;
  readonly hasQueryTokenMatch: boolean | null;
  readonly textLenBand: 0 | 1 | 2 | null;
  readonly hasAdjacentSnippetText: boolean | null;
  readonly isPaginationOrControlLink: boolean | null;
  readonly isExternalOrAdLike: boolean | null;
  readonly depthBand: "shallow" | "middle" | "deep" | null;
  readonly multiAnchorPageChanged: boolean | null;
  readonly noNewObstacleOverlay: boolean | null;
}

function boolVal(v: boolean | null): number {
  return v === true ? 1 : 0;
}

function isUnmeasured(v: unknown): number {
  return v === null || v === undefined ? 1 : 0;
}

/** Encodes a foreground-visible result-link candidate into a 64-dim vector. */
export function encodeL2ResultLinkVector(candidate: L2ResultLinkCandidateInput): readonly number[] {
  const x = new Array<number>(64).fill(0);

  // Slots 0..3: multi-anchor page & safety gates (from post-submit observation)
  x[0] = boolVal(candidate.foregroundVisible);
  x[1] = boolVal(candidate.multiAnchorPageChanged);
  x[2] = boolVal(candidate.noNewObstacleOverlay);
  x[3] = boolVal(candidate.intersectsViewport);

  // Slots 4..15: structural, basic-semantic, and query-relevance features
  x[4] = boolVal(candidate.inMainOrContentRegion);
  x[5] = boolVal(candidate.inNavOrHeaderOrFooter);
  x[6] = boolVal(candidate.inRepeatedListItem);
  x[7] = boolVal(candidate.hasQueryTokenMatch);
  x[8] = candidate.textLenBand === 0 ? 1 : 0;
  x[9] = candidate.textLenBand === 1 ? 1 : 0;
  x[10] = candidate.textLenBand === 2 ? 1 : 0;
  x[11] = boolVal(candidate.hasAdjacentSnippetText);
  x[12] = boolVal(candidate.isPaginationOrControlLink);
  x[13] = boolVal(candidate.isExternalOrAdLike);
  x[14] = candidate.depthBand === "shallow" ? 1 : 0;
  x[15] = candidate.depthBand === "middle" ? 1 : 0;
  x[16] = candidate.depthBand === "deep" ? 1 : 0;

  // Slots 17..29: independent missingness masks
  x[17] = isUnmeasured(candidate.foregroundVisible);
  x[18] = isUnmeasured(candidate.intersectsViewport);
  x[19] = isUnmeasured(candidate.inMainOrContentRegion);
  x[20] = isUnmeasured(candidate.inNavOrHeaderOrFooter);
  x[21] = isUnmeasured(candidate.inRepeatedListItem);
  x[22] = isUnmeasured(candidate.hasQueryTokenMatch);
  x[23] = isUnmeasured(candidate.textLenBand);
  x[24] = isUnmeasured(candidate.hasAdjacentSnippetText);
  x[25] = isUnmeasured(candidate.isPaginationOrControlLink);
  x[26] = isUnmeasured(candidate.isExternalOrAdLike);
  x[27] = isUnmeasured(candidate.depthBand);
  x[28] = isUnmeasured(candidate.multiAnchorPageChanged);
  x[29] = isUnmeasured(candidate.noNewObstacleOverlay);

  // Slots 56..57: route/control constants
  x[56] = 1;
  x[57] = 1;
  return x;
}

export function buildL2ResultLinksGroup(
  groupRef: string,
  candidates: readonly L2ResultLinkCandidateInput[],
  allowedLinkRefs: readonly string[],
): EncodedGroup {
  const encoded: EncodedCandidate[] = candidates.map((c) => ({
    candidateRef: c.linkRef,
    input: encodeL2ResultLinkVector(c),
    optionSemantics: "select",
    candidateKind: "relation",
  }));
  return {
    groupRef,
    candidates: encoded,
    allowedCandidateRefs: [...allowedLinkRefs],
  };
}

export interface L2SelectedResultLink {
  readonly linkRef: string;
  readonly href: string;
  readonly score: number;
}

export interface L2ResultLinksSelection {
  readonly targetLinkCount: number;
  readonly selectedLinks: readonly L2SelectedResultLink[];
  readonly countReached: boolean;
  readonly needsExpandRange: boolean;
  readonly excludedNotVisibleCount: number;
}

export function selectTopNResultLinks(
  candidates: readonly L2ResultLinkCandidateInput[],
  tensors: UnifiedTensors,
  targetLinkCount: number,
  options: { readonly minScore?: number } = {},
): L2ResultLinksSelection {
  if (!Number.isInteger(targetLinkCount) || targetLinkCount <= 0) {
    throw new TypeError("targetLinkCount must be a positive integer");
  }
  const minScore = options.minScore ?? 0.5;
  let excludedNotVisibleCount = 0;

  const scored: L2SelectedResultLink[] = [];
  for (const candidate of candidates) {
    if (candidate.foregroundVisible !== true) {
      excludedNotVisibleCount += 1;
      continue;
    }
    const score = forwardUnified(encodeL2ResultLinkVector(candidate), tensors).score;
    if (score >= minScore) {
      scored.push({ linkRef: candidate.linkRef, href: candidate.href, score });
    }
  }
  scored.sort((a, b) => b.score - a.score);

  const seenHrefs = new Set<string>();
  const deduped: L2SelectedResultLink[] = [];
  for (const item of scored) {
    if (seenHrefs.has(item.href)) continue;
    seenHrefs.add(item.href);
    deduped.push(item);
    if (deduped.length >= targetLinkCount) break;
  }

  return {
    targetLinkCount,
    selectedLinks: deduped,
    countReached: deduped.length >= targetLinkCount,
    needsExpandRange: deduped.length < targetLinkCount,
    excludedNotVisibleCount,
  };
}

export interface L2ResultLinksTrainResult {
  readonly modelId: string;
  readonly version: string;
  readonly packagePath: string;
  readonly calibrated: false;
  readonly candidateAdoption: "not_applied";
  readonly initialLoss: number;
  readonly finalLoss: number;
  readonly completedEpochs: number;
  readonly optimizationSeconds: number;
  readonly reloadVerified: boolean;
  readonly package: UnifiedModelPackage;
}

export async function trainL2ResultLinksSelector(options: {
  readonly trainGroups: readonly EncodedGroup[];
  readonly packageOutPath: string;
  readonly resources: UnifiedModelPackageResources;
  readonly modelId?: string;
  readonly version?: string;
  readonly learningRate?: number;
  readonly maxEpochs?: number;
  readonly seed?: number;
}): Promise<L2ResultLinksTrainResult> {
  if (options.trainGroups.length === 0) {
    throw new TypeError("trainGroups must not be empty");
  }
  const modelId = options.modelId ?? "l2-search-result-links";
  const version = options.version ?? "0.1.0-candidate";
  const learningRate = options.learningRate ?? 0.02;
  const maxEpochs = options.maxEpochs ?? 200;
  const seed = options.seed ?? 20261104;

  const tensors = createXavierTensors(seed) as MutableUnifiedTensors;
  const initialLoss = bA1ParameterLoss(options.trainGroups, tensors);
  const optStart = process.hrtime.bigint();
  let lastLoss = initialLoss;
  for (let epoch = 0; epoch < maxEpochs; epoch += 1) {
    lastLoss = bA1FullBatchEpochStep(tensors, options.trainGroups, learningRate).loss;
  }
  const optimizationSeconds = monotonicSeconds(optStart);

  const pkg = createUnifiedModelPackage({
    modelId,
    version,
    route: { domain: "browser", decisionKind: "R" },
    encoderVersion: L2_SEARCH_LINKS_ENCODER_VERSION,
    tensors,
    resources: options.resources,
    fixedStages: ["encodeL2ResultLinkVector", "selectTopNResultLinks"],
  });

  const savedPath = await saveUnifiedModelPackageAtomic(options.packageOutPath, pkg);
  const reloaded = await loadUnifiedModelPackageFromFile(savedPath, { verifyResources: true });
  const reloadVerified = reloaded.package.modelId === modelId
    && reloaded.package.encoderVersion === L2_SEARCH_LINKS_ENCODER_VERSION;

  return {
    modelId,
    version,
    packagePath: savedPath,
    calibrated: false,
    candidateAdoption: "not_applied",
    initialLoss,
    finalLoss: lastLoss,
    completedEpochs: maxEpochs,
    optimizationSeconds,
    reloadVerified,
    package: reloaded.package,
  };
}

// ---------------------------------------------------------------------------
// Pagination control selection & 4 required search-page progress skills
// ---------------------------------------------------------------------------

export interface L2PaginationControlCandidateInput {
  readonly controlRef: string;
  readonly foregroundVisible: boolean | null;
  readonly isButtonOrLink: boolean | null;
  readonly inPaginationContainer: boolean | null;
  readonly inNavOrHeader: boolean | null;
  readonly hasNextCue: boolean | null;
  readonly hasPrevCue: boolean | null;
  readonly isNumericPageLink: boolean | null;
  readonly isDisabledOrCurrent: boolean | null;
  readonly nearBottomOfResults: boolean | null;
  readonly textLenBand: 0 | 1 | 2 | null;
}

/** Encodes a foreground-visible pagination/load-more control candidate into 64 dims. */
export function encodeL2PaginationControlVector(
  candidate: L2PaginationControlCandidateInput,
): readonly number[] {
  const x = new Array<number>(64).fill(0);

  x[0] = boolVal(candidate.foregroundVisible);
  x[1] = boolVal(candidate.isButtonOrLink);
  x[2] = boolVal(candidate.inPaginationContainer);
  x[3] = boolVal(candidate.inNavOrHeader);
  x[4] = boolVal(candidate.hasNextCue);
  x[5] = boolVal(candidate.hasPrevCue);
  x[6] = boolVal(candidate.isNumericPageLink);
  x[7] = boolVal(candidate.isDisabledOrCurrent);
  x[8] = boolVal(candidate.nearBottomOfResults);
  x[9] = candidate.textLenBand === 0 ? 1 : 0;
  x[10] = candidate.textLenBand === 1 ? 1 : 0;
  x[11] = candidate.textLenBand === 2 ? 1 : 0;

  x[17] = isUnmeasured(candidate.foregroundVisible);
  x[18] = isUnmeasured(candidate.isButtonOrLink);
  x[19] = isUnmeasured(candidate.inPaginationContainer);
  x[20] = isUnmeasured(candidate.inNavOrHeader);
  x[21] = isUnmeasured(candidate.hasNextCue);
  x[22] = isUnmeasured(candidate.hasPrevCue);
  x[23] = isUnmeasured(candidate.isNumericPageLink);
  x[24] = isUnmeasured(candidate.isDisabledOrCurrent);
  x[25] = isUnmeasured(candidate.nearBottomOfResults);
  x[26] = isUnmeasured(candidate.textLenBand);

  x[56] = 1;
  x[57] = 1;
  return x;
}

export function buildL2PaginationGroup(
  groupRef: string,
  candidates: readonly L2PaginationControlCandidateInput[],
  allowedControlRefs: readonly string[],
): EncodedGroup {
  return {
    groupRef,
    candidates: candidates.map((c) => ({
      candidateRef: c.controlRef,
      input: encodeL2PaginationControlVector(c),
      optionSemantics: "select",
      candidateKind: "relation",
    })),
    allowedCandidateRefs: [...allowedControlRefs],
  };
}

export interface L2NextPageSelection {
  readonly hasNextPage: boolean;
  readonly selectedControlRef: string | null;
  readonly score: number | null;
}

export function selectNextPageControl(
  candidates: readonly L2PaginationControlCandidateInput[],
  tensors: UnifiedTensors,
  options: { readonly minScore?: number } = {},
): L2NextPageSelection {
  const minScore = options.minScore ?? 0.5;
  let best: { ref: string; score: number } | null = null;
  for (const candidate of candidates) {
    if (candidate.foregroundVisible !== true || candidate.isDisabledOrCurrent === true) {
      continue;
    }
    const score = forwardUnified(encodeL2PaginationControlVector(candidate), tensors).score;
    if (score >= minScore && (best === null || score > best.score)) {
      best = { ref: candidate.controlRef, score };
    }
  }
  return {
    hasNextPage: best !== null,
    selectedControlRef: best?.ref ?? null,
    score: best?.score ?? null,
  };
}

export async function trainL2PaginationSelector(options: {
  readonly trainGroups: readonly EncodedGroup[];
  readonly packageOutPath: string;
  readonly resources: UnifiedModelPackageResources;
  readonly modelId?: string;
  readonly version?: string;
  readonly learningRate?: number;
  readonly maxEpochs?: number;
  readonly seed?: number;
}): Promise<L2ResultLinksTrainResult> {
  if (options.trainGroups.length === 0) {
    throw new TypeError("trainGroups must not be empty");
  }
  const modelId = options.modelId ?? "l2-pagination-control";
  const version = options.version ?? "0.1.0-candidate";
  const learningRate = options.learningRate ?? 0.05;
  const maxEpochs = options.maxEpochs ?? 200;
  const seed = options.seed ?? 20261104;

  const tensors = createXavierTensors(seed) as MutableUnifiedTensors;
  const initialLoss = bA1ParameterLoss(options.trainGroups, tensors);
  const optStart = process.hrtime.bigint();
  let lastLoss = initialLoss;
  for (let epoch = 0; epoch < maxEpochs; epoch += 1) {
    lastLoss = bA1FullBatchEpochStep(tensors, options.trainGroups, learningRate).loss;
  }
  const optimizationSeconds = monotonicSeconds(optStart);

  const pkg = createUnifiedModelPackage({
    modelId,
    version,
    route: { domain: "browser", decisionKind: "R" },
    encoderVersion: L2_PAGINATION_ENCODER_VERSION,
    tensors,
    resources: options.resources,
    fixedStages: ["encodeL2PaginationControlVector", "selectNextPageControl"],
  });

  const savedPath = await saveUnifiedModelPackageAtomic(options.packageOutPath, pkg);
  const reloaded = await loadUnifiedModelPackageFromFile(savedPath, { verifyResources: true });
  const reloadVerified = reloaded.package.modelId === modelId
    && reloaded.package.encoderVersion === L2_PAGINATION_ENCODER_VERSION;

  return {
    modelId,
    version,
    packagePath: savedPath,
    calibrated: false,
    candidateAdoption: "not_applied",
    initialLoss,
    finalLoss: lastLoss,
    completedEpochs: maxEpochs,
    optimizationSeconds,
    reloadVerified,
    package: reloaded.package,
  };
}

export interface SearchPageProgressSnapshot {
  readonly url: string;
  readonly scrollY: number;
  readonly viewportHeight: number;
  readonly scrollHeight: number;
  readonly hasExplicitEndCue: boolean;
  readonly historyLength: number;
  readonly visibleResultHrefs: readonly string[];
  readonly paginationCandidates: readonly L2PaginationControlCandidateInput[];
}

export interface SearchPageProgressAssessment {
  readonly atPageBottom: boolean;
  readonly hasNextPage: boolean;
  readonly nextControlRef: string | null;
  readonly nextControlScore: number | null;
  readonly arrivedNewPage: boolean;
  readonly newResultHrefCount: number;
  readonly canReturnToPreviousPage: boolean;
  readonly returnVia: "prev_control" | "browser_history" | "none";
  readonly prevControlRef: string | null;
  readonly reachedEnd: boolean;
}

/** Evaluates the 4 required search-result progress semantics on a page snapshot. */
export function evaluateSearchPageProgress(
  current: SearchPageProgressSnapshot,
  paginationTensors: UnifiedTensors,
  previous?: {
    readonly url: string;
    readonly seenResultHrefs: ReadonlySet<string>;
  },
): SearchPageProgressAssessment {
  const bottomMarginPx = 32;
  const atPageBottom = current.hasExplicitEndCue
    || (current.scrollY + current.viewportHeight >= current.scrollHeight - bottomMarginPx);

  const nextSelection = selectNextPageControl(current.paginationCandidates, paginationTensors);

  const prevControl = current.paginationCandidates.find(
    (c) => c.foregroundVisible === true && c.isDisabledOrCurrent !== true && c.hasPrevCue === true,
  ) ?? null;

  let newResultHrefCount = current.visibleResultHrefs.length;
  let arrivedNewPage = false;
  if (previous !== undefined) {
    newResultHrefCount = current.visibleResultHrefs.filter(
      (href) => !previous.seenResultHrefs.has(href),
    ).length;
    arrivedNewPage = current.url !== previous.url || newResultHrefCount > 0;
  }

  const returnVia: SearchPageProgressAssessment["returnVia"] = prevControl !== null
    ? "prev_control"
    : current.historyLength > 1
      ? "browser_history"
      : "none";

  const reachedEnd = current.hasExplicitEndCue
    || (!nextSelection.hasNextPage && atPageBottom && (previous === undefined || !arrivedNewPage));

  return {
    atPageBottom,
    hasNextPage: nextSelection.hasNextPage,
    nextControlRef: nextSelection.selectedControlRef,
    nextControlScore: nextSelection.score,
    arrivedNewPage,
    newResultHrefCount,
    canReturnToPreviousPage: returnVia !== "none",
    returnVia,
    prevControlRef: prevControl?.controlRef ?? null,
    reachedEnd,
  };
}

// ---------------------------------------------------------------------------
// L2 Search Page Action Policy (`browser / A`): model decides scroll vs next
// page vs stop based on collected items and semantic bottom/next signals.
// ---------------------------------------------------------------------------

export const L2_SEARCH_PAGE_ACTIONS = Object.freeze([
  "scroll_current_page",
  "seek_next_page",
  "stop_satisfied",
  "stop_reached_end",
  "stop_obstacle",
] as const);

export type L2SearchPageAction = (typeof L2_SEARCH_PAGE_ACTIONS)[number];

export interface L2SearchPageActionInput {
  readonly targetReached: boolean | null;
  readonly itemsAddedThisPageBand: 0 | 1 | 2 | null;
  readonly itemsAddedLastExpandBand: 0 | 1 | null;
  readonly scrollRatioBand: 0 | 1 | 2 | null;
  readonly bottomSemanticSignal: number | null;
  readonly nextControlSignal: number | null;
  readonly prevControlAvailable: boolean | null;
  readonly arrivedNewPage: boolean | null;
  readonly obstacleDetected: boolean | null;
}

function clampUnit(v: number | null): number {
  if (v === null || !Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(1, v));
}

/** Encodes (page collected-item state, candidate action) into a 64-dim vector. */
export function encodeL2SearchPageActionVector(
  state: L2SearchPageActionInput,
  action: L2SearchPageAction,
): readonly number[] {
  const x = new Array<number>(64).fill(0);

  const actionIdx = L2_SEARCH_PAGE_ACTIONS.indexOf(action);
  if (actionIdx < 0) throw new TypeError(`unsupported L2 search page action: ${String(action)}`);
  x[actionIdx] = 1;

  x[5] = boolVal(state.targetReached);
  x[6] = state.itemsAddedThisPageBand === 0 ? 1 : 0;
  x[7] = state.itemsAddedThisPageBand === 1 ? 1 : 0;
  x[8] = state.itemsAddedThisPageBand === 2 ? 1 : 0;
  x[9] = state.itemsAddedLastExpandBand === 1 ? 1 : 0;
  x[10] = state.scrollRatioBand === 0 ? 1 : 0;
  x[11] = state.scrollRatioBand === 1 ? 1 : 0;
  x[12] = state.scrollRatioBand === 2 ? 1 : 0;
  x[13] = clampUnit(state.bottomSemanticSignal);
  x[14] = clampUnit(state.nextControlSignal);
  x[15] = boolVal(state.prevControlAvailable);
  x[16] = boolVal(state.arrivedNewPage);
  x[17] = boolVal(state.obstacleDetected);

  // Independent missingness masks
  x[18] = isUnmeasured(state.targetReached);
  x[19] = isUnmeasured(state.itemsAddedThisPageBand);
  x[20] = isUnmeasured(state.itemsAddedLastExpandBand);
  x[21] = isUnmeasured(state.scrollRatioBand);
  x[22] = isUnmeasured(state.bottomSemanticSignal);
  x[23] = isUnmeasured(state.nextControlSignal);
  x[24] = isUnmeasured(state.prevControlAvailable);
  x[25] = isUnmeasured(state.arrivedNewPage);
  x[26] = isUnmeasured(state.obstacleDetected);

  x[56] = 1;
  x[57] = 1;
  return x;
}

export function buildL2PageActionGroup(
  groupRef: string,
  state: L2SearchPageActionInput,
  expectedAction: L2SearchPageAction,
): EncodedGroup {
  return {
    groupRef,
    candidates: L2_SEARCH_PAGE_ACTIONS.map((action) => ({
      candidateRef: `${groupRef}::${action}`,
      input: encodeL2SearchPageActionVector(state, action),
      optionSemantics: `action=${action}`,
      candidateKind: "action",
    })),
    allowedCandidateRefs: [`${groupRef}::${expectedAction}`],
  };
}

export interface L2SearchPageActionDecision {
  readonly status: "selected" | "unknown";
  readonly action: L2SearchPageAction | null;
  readonly probability: number;
  readonly margin: number;
}

export function decideL2SearchPageAction(
  state: L2SearchPageActionInput,
  tensors: UnifiedTensors,
  options: { readonly minProb?: number; readonly minMargin?: number } = {},
): L2SearchPageActionDecision {
  const minProb = options.minProb ?? 0.45;
  const minMargin = options.minMargin ?? 0.05;

  const rawScores = L2_SEARCH_PAGE_ACTIONS.map((action) => ({
    action,
    score: forwardUnified(encodeL2SearchPageActionVector(state, action), tensors).score,
  }));
  let maxScore = -Infinity;
  for (const r of rawScores) if (r.score > maxScore) maxScore = r.score;
  const exps = rawScores.map((r) => Math.exp(r.score - maxScore));
  const sumExp = exps.reduce((a, b) => a + b, 0);
  const ranked = rawScores
    .map((r, i) => ({ action: r.action, prob: (exps[i] ?? 0) / sumExp }))
    .sort((a, b) => b.prob - a.prob);

  const top1 = ranked[0]!;
  const top2 = ranked[1]!;
  const margin = top1.prob - top2.prob;
  if (top1.prob >= minProb && margin >= minMargin) {
    return { status: "selected", action: top1.action, probability: top1.prob, margin };
  }
  return { status: "unknown", action: null, probability: top1.prob, margin };
}

export async function trainL2SearchPageActionPolicy(options: {
  readonly trainGroups: readonly EncodedGroup[];
  readonly packageOutPath: string;
  readonly resources: UnifiedModelPackageResources;
  readonly modelId?: string;
  readonly version?: string;
  readonly learningRate?: number;
  readonly maxEpochs?: number;
  readonly seed?: number;
}): Promise<L2ResultLinksTrainResult> {
  if (options.trainGroups.length === 0) {
    throw new TypeError("trainGroups must not be empty");
  }
  const modelId = options.modelId ?? "l2-search-page-action";
  const version = options.version ?? "0.1.0-candidate";
  const learningRate = options.learningRate ?? 0.1;
  const maxEpochs = options.maxEpochs ?? 250;
  const seed = options.seed ?? 20261104;

  const tensors = createXavierTensors(seed) as MutableUnifiedTensors;
  const initialLoss = epochLoss(options.trainGroups, tensors).loss;
  const optStart = process.hrtime.bigint();
  let lastLoss = initialLoss;
  for (let epoch = 0; epoch < maxEpochs; epoch += 1) {
    lastLoss = fullBatchEpochStep(tensors, options.trainGroups, learningRate).loss;
  }
  const optimizationSeconds = monotonicSeconds(optStart);

  const pkg = createUnifiedModelPackage({
    modelId,
    version,
    route: { domain: "browser", decisionKind: "A" },
    encoderVersion: L2_PAGE_ACTION_ENCODER_VERSION,
    tensors,
    resources: options.resources,
    fixedStages: ["encodeL2SearchPageActionVector", "decideL2SearchPageAction"],
  });

  const savedPath = await saveUnifiedModelPackageAtomic(options.packageOutPath, pkg);
  const reloaded = await loadUnifiedModelPackageFromFile(savedPath, { verifyResources: true });
  const reloadVerified = reloaded.package.modelId === modelId
    && reloaded.package.encoderVersion === L2_PAGE_ACTION_ENCODER_VERSION;

  return {
    modelId,
    version,
    packagePath: savedPath,
    calibrated: false,
    candidateAdoption: "not_applied",
    initialLoss,
    finalLoss: lastLoss,
    completedEpochs: maxEpochs,
    optimizationSeconds,
    reloadVerified,
    package: reloaded.package,
  };
}

// ---------------------------------------------------------------------------
// 1) Semantic Bottom Recognition (`browser / E`)
// ---------------------------------------------------------------------------

export interface L2PageBottomInput {
  readonly scrollProgressRatio: number | null;
  readonly scrollHeightChangedAfterScroll: boolean | null;
  readonly hasEndOfListCue: boolean | null;
  readonly hasLoadingSpinner: boolean | null;
  readonly nearBottomPaginationVisible: boolean | null;
  readonly newItemsAfterLastScroll: boolean | null;
}

export const L2_BOTTOM_STATES = Object.freeze(["at_bottom", "not_at_bottom"] as const);
export type L2BottomState = (typeof L2_BOTTOM_STATES)[number];

export function encodeL2PageBottomVector(
  input: L2PageBottomInput,
  option: L2BottomState,
): readonly number[] {
  const x = new Array<number>(64).fill(0);
  x[L2_BOTTOM_STATES.indexOf(option)] = 1;

  x[2] = clampUnit(input.scrollProgressRatio);
  x[3] = boolVal(input.scrollHeightChangedAfterScroll);
  x[4] = boolVal(input.hasEndOfListCue);
  x[5] = boolVal(input.hasLoadingSpinner);
  x[6] = boolVal(input.nearBottomPaginationVisible);
  x[7] = boolVal(input.newItemsAfterLastScroll);

  x[18] = isUnmeasured(input.scrollProgressRatio);
  x[19] = isUnmeasured(input.scrollHeightChangedAfterScroll);
  x[20] = isUnmeasured(input.hasEndOfListCue);
  x[21] = isUnmeasured(input.hasLoadingSpinner);
  x[22] = isUnmeasured(input.nearBottomPaginationVisible);
  x[23] = isUnmeasured(input.newItemsAfterLastScroll);

  x[56] = 1;
  x[57] = 1;
  return x;
}

export function buildL2PageBottomGroup(
  groupRef: string,
  input: L2PageBottomInput,
  expected: L2BottomState,
): EncodedGroup {
  return {
    groupRef,
    candidates: L2_BOTTOM_STATES.map((opt) => ({
      candidateRef: `${groupRef}::${opt}`,
      input: encodeL2PageBottomVector(input, opt),
      optionSemantics: `judge=${opt}`,
      candidateKind: "relation",
    })),
    allowedCandidateRefs: [`${groupRef}::${expected}`],
  };
}

export function evaluateL2PageBottom(
  input: L2PageBottomInput,
  tensors: UnifiedTensors,
): { readonly atBottom: boolean; readonly bottomSignal: number } {
  const sAt = forwardUnified(encodeL2PageBottomVector(input, "at_bottom"), tensors).score;
  const sNot = forwardUnified(encodeL2PageBottomVector(input, "not_at_bottom"), tensors).score;
  const maxS = Math.max(sAt, sNot);
  const eAt = Math.exp(sAt - maxS);
  const eNot = Math.exp(sNot - maxS);
  const bottomSignal = eAt / (eAt + eNot);
  return { atBottom: bottomSignal >= 0.5, bottomSignal };
}

// ---------------------------------------------------------------------------
// 2) Semantic Deduplication (`browser / R`)
// ---------------------------------------------------------------------------

export interface L2DedupPairInput {
  readonly exactHrefMatch: boolean | null;
  readonly samePathIgnoringQueryAndHash: boolean | null;
  readonly sameNormalizedTitleText: boolean | null;
  readonly sameParentCardOrPost: boolean | null;
  readonly onlyTrackingParamsDiffer: boolean | null;
}

export const L2_DEDUP_STATES = Object.freeze(["duplicate", "distinct"] as const);
export type L2DedupState = (typeof L2_DEDUP_STATES)[number];

export function encodeL2DedupVector(
  input: L2DedupPairInput,
  option: L2DedupState,
): readonly number[] {
  const x = new Array<number>(64).fill(0);
  x[L2_DEDUP_STATES.indexOf(option)] = 1;

  x[2] = boolVal(input.exactHrefMatch);
  x[3] = boolVal(input.samePathIgnoringQueryAndHash);
  x[4] = boolVal(input.sameNormalizedTitleText);
  x[5] = boolVal(input.sameParentCardOrPost);
  x[6] = boolVal(input.onlyTrackingParamsDiffer);

  x[18] = isUnmeasured(input.exactHrefMatch);
  x[19] = isUnmeasured(input.samePathIgnoringQueryAndHash);
  x[20] = isUnmeasured(input.sameNormalizedTitleText);
  x[21] = isUnmeasured(input.sameParentCardOrPost);
  x[22] = isUnmeasured(input.onlyTrackingParamsDiffer);

  x[56] = 1;
  x[57] = 1;
  return x;
}

export function buildL2DedupGroup(
  groupRef: string,
  input: L2DedupPairInput,
  expected: L2DedupState,
): EncodedGroup {
  return {
    groupRef,
    candidates: L2_DEDUP_STATES.map((opt) => ({
      candidateRef: `${groupRef}::${opt}`,
      input: encodeL2DedupVector(input, opt),
      optionSemantics: `judge=${opt}`,
      candidateKind: "relation",
    })),
    allowedCandidateRefs: [`${groupRef}::${expected}`],
  };
}

export function judgeL2DuplicateLink(
  input: L2DedupPairInput,
  tensors: UnifiedTensors,
): { readonly isDuplicate: boolean; readonly duplicateProb: number } {
  const sDup = forwardUnified(encodeL2DedupVector(input, "duplicate"), tensors).score;
  const sDist = forwardUnified(encodeL2DedupVector(input, "distinct"), tensors).score;
  const maxS = Math.max(sDup, sDist);
  const eDup = Math.exp(sDup - maxS);
  const eDist = Math.exp(sDist - maxS);
  const duplicateProb = eDup / (eDup + eDist);
  return { isDuplicate: duplicateProb >= 0.5, duplicateProb };
}

// ---------------------------------------------------------------------------
// 3) Count & Satisfaction Evaluation (`browser / E`)
// ---------------------------------------------------------------------------

export const L2_COUNT_SATISFACTION_STATES = Object.freeze([
  "satisfied",
  "continue_collecting",
  "unsatisfied_reached_end",
  "blocked_obstacle",
] as const);

export type L2CountSatisfactionState = (typeof L2_COUNT_SATISFACTION_STATES)[number];

export interface L2CountSatisfactionInput {
  readonly collectedRatio: number | null;
  readonly countMeetsOrExceedsTarget: boolean | null;
  readonly validResultScoreMean: number | null;
  readonly bottomSemanticSignal: number | null;
  readonly nextControlSignal: number | null;
  readonly noNewUniqueItems: boolean | null;
  readonly obstacleDetected: boolean | null;
}

export function encodeL2CountSatisfactionVector(
  input: L2CountSatisfactionInput,
  option: L2CountSatisfactionState,
): readonly number[] {
  const x = new Array<number>(64).fill(0);
  x[L2_COUNT_SATISFACTION_STATES.indexOf(option)] = 1;

  x[4] = clampUnit(input.collectedRatio);
  x[5] = boolVal(input.countMeetsOrExceedsTarget);
  x[6] = clampUnit(input.validResultScoreMean);
  x[7] = clampUnit(input.bottomSemanticSignal);
  x[8] = clampUnit(input.nextControlSignal);
  x[9] = boolVal(input.noNewUniqueItems);
  x[10] = boolVal(input.obstacleDetected);

  x[18] = isUnmeasured(input.collectedRatio);
  x[19] = isUnmeasured(input.countMeetsOrExceedsTarget);
  x[20] = isUnmeasured(input.validResultScoreMean);
  x[21] = isUnmeasured(input.bottomSemanticSignal);
  x[22] = isUnmeasured(input.nextControlSignal);
  x[23] = isUnmeasured(input.noNewUniqueItems);
  x[24] = isUnmeasured(input.obstacleDetected);

  x[56] = 1;
  x[57] = 1;
  return x;
}

export function buildL2CountSatisfactionGroup(
  groupRef: string,
  input: L2CountSatisfactionInput,
  expected: L2CountSatisfactionState,
): EncodedGroup {
  return {
    groupRef,
    candidates: L2_COUNT_SATISFACTION_STATES.map((opt) => ({
      candidateRef: `${groupRef}::${opt}`,
      input: encodeL2CountSatisfactionVector(input, opt),
      optionSemantics: `judge=${opt}`,
      candidateKind: "relation",
    })),
    allowedCandidateRefs: [`${groupRef}::${expected}`],
  };
}

export function evaluateL2CountSatisfaction(
  input: L2CountSatisfactionInput,
  tensors: UnifiedTensors,
): { readonly state: L2CountSatisfactionState; readonly probability: number } {
  const scored = L2_COUNT_SATISFACTION_STATES.map((opt) => ({
    opt,
    score: forwardUnified(encodeL2CountSatisfactionVector(input, opt), tensors).score,
  }));
  let maxS = -Infinity;
  for (const s of scored) if (s.score > maxS) maxS = s.score;
  const exps = scored.map((s) => Math.exp(s.score - maxS));
  const sum = exps.reduce((a, b) => a + b, 0);
  const ranked = scored
    .map((s, i) => ({ opt: s.opt, prob: (exps[i] ?? 0) / sum }))
    .sort((a, b) => b.prob - a.prob);
  return { state: ranked[0]!.opt, probability: ranked[0]!.prob };
}

export async function trainL2SemanticGroupUnit(options: {
  readonly trainGroups: readonly EncodedGroup[];
  readonly packageOutPath: string;
  readonly resources: UnifiedModelPackageResources;
  readonly route: { readonly domain: "browser"; readonly decisionKind: "R" | "E" };
  readonly encoderVersion: string;
  readonly modelId: string;
  readonly version?: string;
  readonly learningRate?: number;
  readonly maxEpochs?: number;
  readonly seed?: number;
}): Promise<L2ResultLinksTrainResult> {
  if (options.trainGroups.length === 0) throw new TypeError("trainGroups must not be empty");
  const version = options.version ?? "0.1.0-candidate";
  const learningRate = options.learningRate ?? 0.1;
  const maxEpochs = options.maxEpochs ?? 200;
  const seed = options.seed ?? 20261104;

  const tensors = createXavierTensors(seed) as MutableUnifiedTensors;
  const initialLoss = epochLoss(options.trainGroups, tensors).loss;
  const optStart = process.hrtime.bigint();
  let lastLoss = initialLoss;
  for (let epoch = 0; epoch < maxEpochs; epoch += 1) {
    lastLoss = fullBatchEpochStep(tensors, options.trainGroups, learningRate).loss;
  }
  const optimizationSeconds = monotonicSeconds(optStart);

  const pkg = createUnifiedModelPackage({
    modelId: options.modelId,
    version,
    route: options.route,
    encoderVersion: options.encoderVersion,
    tensors,
    resources: options.resources,
    fixedStages: [options.encoderVersion],
  });

  const savedPath = await saveUnifiedModelPackageAtomic(options.packageOutPath, pkg);
  const reloaded = await loadUnifiedModelPackageFromFile(savedPath, { verifyResources: true });
  const reloadVerified = reloaded.package.modelId === options.modelId
    && reloaded.package.encoderVersion === options.encoderVersion;

  return {
    modelId: options.modelId,
    version,
    packagePath: savedPath,
    calibrated: false,
    candidateAdoption: "not_applied",
    initialLoss,
    finalLoss: lastLoss,
    completedEpochs: maxEpochs,
    optimizationSeconds,
    reloadVerified,
    package: reloaded.package,
  };
}

// ---------------------------------------------------------------------------
// 4) Configurable Human-Like Pacing & Pointer/Scroll Path Jitter
// ---------------------------------------------------------------------------

export interface L2HumanPacingConfig {
  /** Min/max delay (ms) between page transitions (pagination / next page). */
  readonly paginationDelayMsRange: readonly [number, number];
  /** Min/max delay (ms) between ordinary browser operations (click/type/scroll). */
  readonly actionDelayMsRange: readonly [number, number];
  /** Min/max vertical scroll distance jitter (px) added around base scroll step. */
  readonly scrollJitterPxRange: readonly [number, number];
  /** Max pointer coordinate jitter (px) around target center or path waypoints. */
  readonly pointerJitterPx: number;
  /** Number of intermediate waypoints for curved/jittered pointer movement. */
  readonly pointerPathSteps: number;
}

export const DEFAULT_L2_HUMAN_PACING_CONFIG: L2HumanPacingConfig = Object.freeze({
  paginationDelayMsRange: [1200, 3200] as const,
  actionDelayMsRange: [280, 920] as const,
  scrollJitterPxRange: [-140, 220] as const,
  pointerJitterPx: 14,
  pointerPathSteps: 5,
});

export interface L2HumanPacingSample {
  readonly paginationDelayMs: number;
  readonly actionDelayMs: number;
  readonly scrollJitterPx: number;
  readonly pointerOffsetX: number;
  readonly pointerOffsetY: number;
}

function sampleRange(
  range: readonly [number, number],
  rng: () => number,
): number {
  const min = Math.min(range[0], range[1]);
  const max = Math.max(range[0], range[1]);
  return Math.round(min + rng() * (max - min));
}

/** Sample randomized delays and jitter within configured bounds. */
export function sampleHumanPacingStep(
  config: L2HumanPacingConfig = DEFAULT_L2_HUMAN_PACING_CONFIG,
  rng: () => number = Math.random,
): L2HumanPacingSample {
  const jitterRadius = Math.max(0, config.pointerJitterPx);
  return {
    paginationDelayMs: Math.max(0, sampleRange(config.paginationDelayMsRange, rng)),
    actionDelayMs: Math.max(0, sampleRange(config.actionDelayMsRange, rng)),
    scrollJitterPx: sampleRange(config.scrollJitterPxRange, rng),
    pointerOffsetX: Math.round((rng() * 2 - 1) * jitterRadius),
    pointerOffsetY: Math.round((rng() * 2 - 1) * jitterRadius),
  };
}

/** Generate intermediate pointer waypoints with bounded micro-jitter between two points. */
export function sampleJitteredPointerPath(
  from: { readonly x: number; readonly y: number },
  to: { readonly x: number; readonly y: number },
  config: L2HumanPacingConfig = DEFAULT_L2_HUMAN_PACING_CONFIG,
  rng: () => number = Math.random,
): readonly { readonly x: number; readonly y: number }[] {
  const steps = Math.max(2, Math.floor(config.pointerPathSteps));
  const jitterRadius = Math.max(0, config.pointerJitterPx);
  const points: { readonly x: number; readonly y: number }[] = [];
  for (let i = 1; i <= steps; i += 1) {
    const t = i / steps;
    const isFinal = i === steps;
    const scale = isFinal ? 0.35 : Math.sin(Math.PI * t);
    const jx = (rng() * 2 - 1) * jitterRadius * scale;
    const jy = (rng() * 2 - 1) * jitterRadius * scale;
    points.push({
      x: Math.round(from.x + (to.x - from.x) * t + jx),
      y: Math.round(from.y + (to.y - from.y) * t + jy),
    });
  }
  return points;
}
