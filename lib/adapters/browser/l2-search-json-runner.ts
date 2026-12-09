import type { UnifiedTensors } from "../../training/unified-forward.js";
import {
  applyBrowserSearchReceipt,
  createInitialBrowserSearchFsmState,
  evaluateBrowserSearchTransition,
  type BrowserSearchFsmAction,
  type BrowserSearchFsmState,
} from "../../filters/browser-search-fsm-op.js";
import {
  decideL2SearchPageAction,
  DEFAULT_L2_HUMAN_PACING_CONFIG,
  evaluateL2CountSatisfaction,
  evaluateL2PageBottom,
  evaluateSearchPageProgress,
  judgeL2DuplicateLink,
  sampleHumanPacingStep,
  selectTopNResultLinks,
  type L2HumanPacingConfig,
  type L2PaginationControlCandidateInput,
  type L2ResultLinkCandidateInput,
} from "../../training/l2-search-result-links.js";

export type L2SearchJsonStatus =
  | "satisfied"
  | "reached_end"
  | "blocked_obstacle"
  | "unsearchable_page"
  | "navigation_error";

export interface L2SearchJsonInput {
  readonly pageUrl: string;
  readonly keyword: string;
  readonly targetLinkCount: number;
  readonly maxSteps?: number;
  readonly pacingConfig?: L2HumanPacingConfig;
}

export interface L2SearchJsonLink {
  readonly rank: number;
  readonly href: string;
  readonly text: string;
  readonly score: number;
}

export interface L2SearchJsonOutput {
  readonly schema: "nnanything.l2-search-result-links.v1";
  readonly status: L2SearchJsonStatus;
  readonly input: {
    readonly pageUrl: string;
    readonly keyword: string;
    readonly targetLinkCount: number;
  };
  readonly finalUrl: string;
  readonly collectedCount: number;
  readonly targetLinkCount: number;
  readonly links: readonly L2SearchJsonLink[];
  readonly progress: {
    readonly stepsVisited: number;
    readonly arrivedNewPageCount: number;
    readonly canReturnToPreviousPageCount: number;
  };
  readonly obstacle: {
    readonly detected: boolean;
    readonly reason?: string;
  };
  readonly reason?: string;
}

export interface L2SearchInputCandidate {
  readonly inputRef: string;
  readonly foregroundVisible: boolean;
  readonly scoreHint?: number;
}

export interface L2ObservedLinkCandidate extends L2ResultLinkCandidateInput {
  readonly text: string;
  readonly cardId: string | null;
}

export interface L2ObservedPageSnapshot {
  readonly url: string;
  readonly httpStatus?: number | null;
  readonly isErrorPage?: boolean;
  readonly obstacleDetected: boolean;
  readonly obstacleReason?: string;
  readonly scrollY: number;
  readonly viewportHeight: number;
  readonly scrollHeight: number;
  readonly historyLength: number;
  readonly hasExplicitEndCue: boolean;
  readonly searchInputs: readonly L2SearchInputCandidate[];
  readonly links: readonly L2ObservedLinkCandidate[];
  readonly paginationCandidates: readonly L2PaginationControlCandidateInput[];
}

export interface L2SearchBrowserDriver {
  goto(url: string): Promise<{ readonly ok: boolean; readonly url: string; readonly error?: string }>;
  observe(keyword: string): Promise<L2ObservedPageSnapshot>;
  submitSearch(inputRef: string, keyword: string, pacing: L2HumanPacingConfig): Promise<{ readonly ok: boolean; readonly error?: string }>;
  scrollBy(deltaPx: number, delayMs: number): Promise<void>;
  clickPagination(controlRef: string, pacing: L2HumanPacingConfig): Promise<boolean>;
}

export interface L2SearchJsonModels {
  readonly linksTensors: UnifiedTensors;
  readonly paginationTensors: UnifiedTensors;
  readonly dedupTensors: UnifiedTensors;
  readonly bottomTensors: UnifiedTensors;
  readonly countSatisfactionTensors: UnifiedTensors;
  readonly pageActionTensors: UnifiedTensors;
  readonly scoreSearchInput?: (candidate: L2SearchInputCandidate) => number;
}

function buildErrorOutput(
  input: L2SearchJsonInput,
  status: L2SearchJsonStatus,
  finalUrl: string,
  reason: string,
  obstacleDetected = false,
): L2SearchJsonOutput {
  return {
    schema: "nnanything.l2-search-result-links.v1",
    status,
    input: {
      pageUrl: input.pageUrl,
      keyword: input.keyword,
      targetLinkCount: input.targetLinkCount,
    },
    finalUrl,
    collectedCount: 0,
    targetLinkCount: input.targetLinkCount,
    links: [],
    progress: {
      stepsVisited: 0,
      arrivedNewPageCount: 0,
      canReturnToPreviousPageCount: 0,
    },
    obstacle: obstacleDetected ? { detected: true, reason } : { detected: false },
    reason,
  };
}

function isUrlSafeToVisit(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * End-to-end current-page browser search & link collection returning structured JSON.
 * Operates strictly on `input.pageUrl`; returns `unsearchable_page` / `blocked_obstacle`
 * / `navigation_error` cleanly when the current page cannot be searched.
 */
export async function runL2SearchToJson(
  input: L2SearchJsonInput,
  driver: L2SearchBrowserDriver,
  models: L2SearchJsonModels,
): Promise<L2SearchJsonOutput> {
  const pacing = input.pacingConfig ?? DEFAULT_L2_HUMAN_PACING_CONFIG;
  const maxSteps = input.maxSteps ?? 15;
  let fsmState: BrowserSearchFsmState = createInitialBrowserSearchFsmState({
    pageUrl: input.pageUrl,
    targetLinkCount: input.targetLinkCount,
    maxSteps,
  });
  const collected: { readonly href: string; readonly text: string; readonly cardId: string | null; readonly score: number }[] = [];

  const finalize = (status: L2SearchJsonStatus, reason?: string): L2SearchJsonOutput => ({
    schema: "nnanything.l2-search-result-links.v1",
    status,
    input: {
      pageUrl: input.pageUrl,
      keyword: input.keyword,
      targetLinkCount: input.targetLinkCount,
    },
    finalUrl: fsmState.finalUrl,
    collectedCount: collected.length,
    targetLinkCount: input.targetLinkCount,
    links: collected.map((l, idx) => ({
      rank: idx + 1,
      href: l.href,
      text: l.text,
      score: Number(l.score.toFixed(4)),
    })),
    progress: {
      stepsVisited: fsmState.stepsVisited,
      arrivedNewPageCount: fsmState.arrivedNewPageCount,
      canReturnToPreviousPageCount: fsmState.canReturnToPreviousPageCount,
    },
    obstacle: status === "blocked_obstacle"
      ? { detected: true, reason: reason ?? fsmState.obstacleReason ?? "obstacle_detected" }
      : { detected: false },
    ...(reason ? { reason } : {}),
  });

  if (!isUrlSafeToVisit(input.pageUrl)) return finalize("navigation_error", "invalid_page_url");
  if (!input.keyword || input.keyword.trim().length === 0) return finalize("unsearchable_page", "empty_keyword");
  if (!Number.isInteger(input.targetLinkCount) || input.targetLinkCount <= 0) {
    return finalize("unsearchable_page", "invalid_target_link_count");
  }

  const navGate = evaluateBrowserSearchTransition(fsmState, "NAVIGATE");
  if (!navGate.ok) return finalize("navigation_error", navGate.refusalCode);
  const nav = await driver.goto(input.pageUrl);
  fsmState = applyBrowserSearchReceipt(fsmState, { kind: "navigated", ok: nav.ok, url: nav.url || input.pageUrl, error: nav.error });
  if (!nav.ok) return finalize("navigation_error", fsmState.reason);

  const initialSnap = await driver.observe(input.keyword);
  const visibleInputs = initialSnap.searchInputs.filter((s) => s.foregroundVisible);
  fsmState = applyBrowserSearchReceipt(fsmState, {
    kind: "entry_observed",
    url: initialSnap.url,
    httpStatus: initialSnap.httpStatus ?? null,
    isErrorPage: Boolean(initialSnap.isErrorPage),
    obstacleDetected: initialSnap.obstacleDetected,
    obstacleReason: initialSnap.obstacleReason,
    hasVisibleSearchInput: visibleInputs.length > 0,
  });

  const submitGate = evaluateBrowserSearchTransition(fsmState, "SUBMIT_SEARCH");
  if (!submitGate.ok) {
    if (fsmState.obstacleDetected) return finalize("blocked_obstacle", fsmState.reason);
    return finalize("unsearchable_page", fsmState.reason ?? submitGate.refusalCode);
  }

  const scoreFn = models.scoreSearchInput ?? ((c: L2SearchInputCandidate) => c.scoreHint ?? 0);
  const bestInput = [...visibleInputs].sort((a, b) => scoreFn(b) - scoreFn(a))[0]!;
  const submitRes = await driver.submitSearch(bestInput.inputRef, input.keyword, pacing);
  fsmState = applyBrowserSearchReceipt(fsmState, { kind: "search_submitted", ok: submitRes.ok, error: submitRes.error });
  if (!submitRes.ok) return finalize("unsearchable_page", fsmState.reason);

  let prevUrl: string | null = null;
  let seenRefs = new Set<string>();

  for (let step = 0; step < maxSteps; step += 1) {
    const snap = await driver.observe(input.keyword);
    if (snap.obstacleDetected) {
      fsmState = applyBrowserSearchReceipt(fsmState, {
        kind: "page_collected",
        url: snap.url,
        collectedCount: collected.length,
        obstacleDetected: true,
        obstacleReason: snap.obstacleReason ?? "obstacle_detected_during_collection",
        hasNextPage: false,
        nextControlRef: null,
        atBottom: false,
        heightGrew: false,
        arrivedNewPage: false,
        canReturnToPreviousPage: false,
      });
      return finalize("blocked_obstacle", fsmState.obstacleReason);
    }

    const selection = snap.links.length > 0
      ? selectTopNResultLinks(snap.links, models.linksTensors, snap.links.length, { minScore: 0.5 })
      : { selectedLinks: [] };
    const scoreByRef = new Map(selection.selectedLinks.map((s) => [s.linkRef, s.score]));
    const validLinks = snap.links.filter((l) => scoreByRef.has(l.linkRef));

    let addedThisStep = 0;
    for (const cand of validLinks) {
      let isDup = false;
      let candBase = cand.href;
      try {
        const u = new URL(cand.href);
        candBase = `${u.origin}${u.pathname}`;
      } catch {
        // keep raw href
      }
      for (const prev of collected) {
        let prevBase = prev.href;
        try {
          const pu = new URL(prev.href);
          prevBase = `${pu.origin}${pu.pathname}`;
        } catch {
          // keep raw href
        }
        const exactHrefMatch = cand.href === prev.href;
        const samePathIgnoringQueryAndHash = candBase === prevBase;
        const sameNormalizedTitleText = cand.text.length > 4 && cand.text === prev.text;
        const sameParentCardOrPost = Boolean(cand.cardId && prev.cardId && cand.cardId === prev.cardId);
        const onlyTrackingParamsDiffer = !exactHrefMatch && samePathIgnoringQueryAndHash;

        if (exactHrefMatch || samePathIgnoringQueryAndHash || (sameNormalizedTitleText && sameParentCardOrPost)) {
          const dj = judgeL2DuplicateLink(
            { exactHrefMatch, samePathIgnoringQueryAndHash, sameNormalizedTitleText, sameParentCardOrPost, onlyTrackingParamsDiffer },
            models.dedupTensors,
          );
          if (dj.isDuplicate) {
            isDup = true;
            break;
          }
        }
      }
      if (!isDup) {
        collected.push({
          href: cand.href,
          text: cand.text,
          cardId: cand.cardId,
          score: scoreByRef.get(cand.linkRef) ?? 0.5,
        });
        addedThisStep += 1;
        if (collected.length >= input.targetLinkCount) break;
      }
    }

    const pStep = sampleHumanPacingStep(pacing);
    const distToBottom = Math.max(600, snap.scrollHeight - snap.scrollY - snap.viewportHeight + 120);
    await driver.scrollBy(Math.max(500, distToBottom + pStep.scrollJitterPx), pStep.actionDelayMs);

    const postSnap = await driver.observe(input.keyword);
    const heightGrew = postSnap.scrollHeight > snap.scrollHeight + 40;

    const bottomEval = evaluateL2PageBottom(
      {
        scrollProgressRatio: Math.min(1, (postSnap.scrollY + postSnap.viewportHeight) / Math.max(1, postSnap.scrollHeight)),
        scrollHeightChangedAfterScroll: heightGrew,
        hasEndOfListCue: postSnap.hasExplicitEndCue,
        hasLoadingSpinner: false,
        nearBottomPaginationVisible: postSnap.paginationCandidates.length > 0,
        newItemsAfterLastScroll: heightGrew || postSnap.links.length > snap.links.length,
      },
      models.bottomTensors,
    );

    const pagEval = evaluateSearchPageProgress(
      {
        url: postSnap.url,
        scrollY: postSnap.scrollY,
        viewportHeight: postSnap.viewportHeight,
        scrollHeight: postSnap.scrollHeight,
        hasExplicitEndCue: postSnap.hasExplicitEndCue,
        historyLength: postSnap.historyLength,
        visibleResultHrefs: postSnap.links.map((l) => l.href),
        paginationCandidates: postSnap.paginationCandidates,
      },
      models.paginationTensors,
      prevUrl ? { url: prevUrl, seenResultHrefs: seenRefs } : undefined,
    );

    fsmState = applyBrowserSearchReceipt(fsmState, {
      kind: "page_collected",
      url: postSnap.url,
      collectedCount: collected.length,
      obstacleDetected: postSnap.obstacleDetected,
      obstacleReason: postSnap.obstacleReason,
      hasNextPage: pagEval.hasNextPage,
      nextControlRef: pagEval.nextControlRef ?? null,
      atBottom: bottomEval.atBottom,
      heightGrew,
      arrivedNewPage: pagEval.arrivedNewPage,
      canReturnToPreviousPage: pagEval.canReturnToPreviousPage,
    });

    const targetReached = collected.length >= input.targetLinkCount;
    const validScoreMean = selection.selectedLinks.length > 0
      ? selection.selectedLinks.reduce((s, x) => s + x.score, 0) / selection.selectedLinks.length
      : 0;

    const countEval = evaluateL2CountSatisfaction(
      {
        collectedRatio: Math.min(1, collected.length / input.targetLinkCount),
        countMeetsOrExceedsTarget: targetReached,
        validResultScoreMean: validScoreMean,
        bottomSemanticSignal: bottomEval.bottomSignal,
        nextControlSignal: pagEval.hasNextPage ? 0.9 : 0.05,
        noNewUniqueItems: addedThisStep === 0 && !heightGrew,
        obstacleDetected: postSnap.obstacleDetected,
      },
      models.countSatisfactionTensors,
    );

    const actionEval = decideL2SearchPageAction(
      {
        targetReached,
        itemsAddedThisPageBand: addedThisStep === 0 ? 0 : addedThisStep < 10 ? 1 : 2,
        itemsAddedLastExpandBand: heightGrew ? 1 : 0,
        scrollRatioBand: bottomEval.atBottom ? 2 : 1,
        bottomSemanticSignal: bottomEval.bottomSignal,
        nextControlSignal: pagEval.hasNextPage ? 0.9 : 0.05,
        prevControlAvailable: pagEval.canReturnToPreviousPage,
        arrivedNewPage: pagEval.arrivedNewPage,
        obstacleDetected: postSnap.obstacleDetected,
      },
      models.pageActionTensors,
    );

    const proposedAction: BrowserSearchFsmAction = postSnap.obstacleDetected || actionEval.action === "stop_obstacle"
      ? "STOP_OBSTACLE"
      : targetReached
        ? "STOP_SATISFIED"
        : actionEval.action === "stop_satisfied" || countEval.state === "satisfied"
          ? "STOP_REACHED_END"
          : actionEval.action === "seek_next_page"
            ? "SEEK_NEXT_PAGE"
            : actionEval.action === "scroll_current_page"
              ? "SCROLL_CURRENT_PAGE"
              : "STOP_REACHED_END";

    const transition = evaluateBrowserSearchTransition(fsmState, proposedAction);
    if (!transition.ok) {
      return finalize("reached_end", transition.refusalCode);
    }
    if (transition.plan.kind === "terminate") {
      return finalize(transition.plan.status, transition.plan.reason);
    }
    if (transition.plan.action === "SEEK_NEXT_PAGE" && fsmState.nextControlRef) {
      prevUrl = postSnap.url;
      seenRefs = new Set(postSnap.links.map((l) => l.href));
      const clicked = await driver.clickPagination(fsmState.nextControlRef, pacing);
      if (!clicked) return finalize("reached_end");
      continue;
    }
    if (transition.plan.action === "SCROLL_CURRENT_PAGE") {
      continue;
    }
  }

  return finalize("reached_end");
}
