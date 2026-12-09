import type { EnabledOp } from "./discover-verify-fsm-op.js";

export type BrowserSearchPhase = "init" | "navigated" | "collecting" | "terminated";

export type BrowserSearchFsmAction =
  | "NAVIGATE"
  | "SUBMIT_SEARCH"
  | "SCROLL_CURRENT_PAGE"
  | "SEEK_NEXT_PAGE"
  | "STOP_SATISFIED"
  | "STOP_OBSTACLE"
  | "STOP_REACHED_END"
  | "STOP_UNSEARCHABLE"
  | "STOP_NAVIGATION_ERROR";

export type BrowserSearchTerminalStatus =
  | "satisfied"
  | "reached_end"
  | "blocked_obstacle"
  | "unsearchable_page"
  | "navigation_error";

/** Table 1: Canonical immutable Object-State for Browser L2 Search collection. */
export type BrowserSearchFsmState = Readonly<{
  phase: BrowserSearchPhase;
  pageUrl: string;
  finalUrl: string;
  targetLinkCount: number;
  collectedCount: number;
  maxSteps: number;
  stepsVisited: number;
  arrivedNewPageCount: number;
  canReturnToPreviousPageCount: number;
  isErrorPage: boolean;
  httpStatus: number | null;
  obstacleDetected: boolean;
  obstacleReason?: string | undefined;
  hasVisibleSearchInput: boolean;
  hasNextPage: boolean;
  nextControlRef: string | null;
  atBottom: boolean;
  heightGrew: boolean;
  reason?: string | undefined;
}>;

export type BrowserSearchReceiptEvent =
  | Readonly<{ kind: "navigated"; ok: boolean; url: string; error?: string | undefined }>
  | Readonly<{
    kind: "entry_observed";
    url: string;
    httpStatus: number | null;
    isErrorPage: boolean;
    obstacleDetected: boolean;
    obstacleReason?: string | undefined;
    hasVisibleSearchInput: boolean;
  }>
  | Readonly<{ kind: "search_submitted"; ok: boolean; error?: string | undefined }>
  | Readonly<{
    kind: "page_collected";
    url: string;
    collectedCount: number;
    obstacleDetected: boolean;
    obstacleReason?: string | undefined;
    hasNextPage: boolean;
    nextControlRef: string | null;
    atBottom: boolean;
    heightGrew: boolean;
    arrivedNewPage: boolean;
    canReturnToPreviousPage: boolean;
  }>;

export type BrowserSearchTransitionPlan =
  | Readonly<{ kind: "dispatch"; action: "NAVIGATE" | "SUBMIT_SEARCH" | "SCROLL_CURRENT_PAGE" | "SEEK_NEXT_PAGE"; purpose: string }>
  | Readonly<{ kind: "terminate"; action: "STOP_SATISFIED" | "STOP_OBSTACLE" | "STOP_REACHED_END" | "STOP_UNSEARCHABLE" | "STOP_NAVIGATION_ERROR"; status: BrowserSearchTerminalStatus; reason?: string | undefined }>;

export type BrowserSearchTransitionResult =
  | Readonly<{ ok: true; plan: BrowserSearchTransitionPlan }>
  | Readonly<{ ok: false; refusalCode: string; reason: string }>;

/** Table 3 (Purpose Metadata): Declarative mapping from Browser Action -> Purpose. */
export const BROWSER_SEARCH_ACTION_PURPOSES: Readonly<Record<BrowserSearchFsmAction, string>> = Object.freeze({
  NAVIGATE: "navigate browser page to authorized entry URL",
  SUBMIT_SEARCH: "type keyword into foreground-visible search input and submit search",
  SCROLL_CURRENT_PAGE: "scroll current page to reveal more result items or bottom pagination controls",
  SEEK_NEXT_PAGE: "click verified next-page pagination control to advance to next result page",
  STOP_SATISFIED: "terminate with collectedCount >= targetLinkCount",
  STOP_OBSTACLE: "terminate immediately on login/captcha/anti-bot obstacle without bypassing",
  STOP_REACHED_END: "terminate honestly when page bottom reached and no further pagination is available",
  STOP_UNSEARCHABLE: "terminate on HTTP >= 400 error page, missing visible search input, or failed submit",
  STOP_NAVIGATION_ERROR: "terminate on invalid URL or navigation failure",
});

const ALL_BROWSER_ACTIONS: readonly BrowserSearchFsmAction[] = Object.freeze([
  "NAVIGATE",
  "SUBMIT_SEARCH",
  "SCROLL_CURRENT_PAGE",
  "SEEK_NEXT_PAGE",
  "STOP_SATISFIED",
  "STOP_OBSTACLE",
  "STOP_REACHED_END",
  "STOP_UNSEARCHABLE",
  "STOP_NAVIGATION_ERROR",
]);

export function createInitialBrowserSearchFsmState(params: {
  pageUrl: string;
  targetLinkCount: number;
  maxSteps?: number;
}): BrowserSearchFsmState {
  return {
    phase: "init",
    pageUrl: params.pageUrl,
    finalUrl: params.pageUrl,
    targetLinkCount: params.targetLinkCount,
    collectedCount: 0,
    maxSteps: params.maxSteps ?? 15,
    stepsVisited: 0,
    arrivedNewPageCount: 0,
    canReturnToPreviousPageCount: 0,
    isErrorPage: false,
    httpStatus: null,
    obstacleDetected: false,
    hasVisibleSearchInput: false,
    hasNextPage: false,
    nextControlRef: null,
    atBottom: false,
    heightGrew: false,
  };
}

/** Table 2: Single source of truth for enabled operations in any BrowserSearchFsmState. */
export function enabledBrowserSearchOperations(
  state: BrowserSearchFsmState,
): readonly EnabledOp<BrowserSearchFsmAction>[] {
  const allowed = new Set<BrowserSearchFsmAction>();
  const budgetLeft = state.stepsVisited < state.maxSteps;
  const targetReached = state.collectedCount >= state.targetLinkCount;
  const httpError = state.isErrorPage || (typeof state.httpStatus === "number" && state.httpStatus >= 400);

  if (state.phase === "init") {
    allowed.add("NAVIGATE");
    allowed.add("STOP_NAVIGATION_ERROR");
    allowed.add("STOP_UNSEARCHABLE");
  } else if (state.phase === "navigated") {
    if (httpError) {
      allowed.add("STOP_UNSEARCHABLE");
    } else if (state.obstacleDetected) {
      allowed.add("STOP_OBSTACLE");
    } else if (!state.hasVisibleSearchInput) {
      allowed.add("STOP_UNSEARCHABLE");
    } else {
      allowed.add("SUBMIT_SEARCH");
      allowed.add("STOP_UNSEARCHABLE");
    }
  } else if (state.phase === "collecting") {
    if (state.obstacleDetected) {
      allowed.add("STOP_OBSTACLE");
    } else if (targetReached) {
      allowed.add("STOP_SATISFIED");
    } else {
      if (budgetLeft && state.hasNextPage && state.nextControlRef) allowed.add("SEEK_NEXT_PAGE");
      if (budgetLeft && (state.heightGrew || !state.atBottom)) allowed.add("SCROLL_CURRENT_PAGE");
      allowed.add("STOP_REACHED_END");
    }
  }

  return ALL_BROWSER_ACTIONS.map(op =>
    allowed.has(op)
      ? { op, enabled: true }
      : { op, enabled: false, reason: `BROWSER_ACTION_${op}_NOT_ENABLED_IN_${state.phase.toUpperCase()}` },
  );
}

/** Pure transition guard: checks Table 2 enablement and hard invariants BEFORE any browser IO. */
export function evaluateBrowserSearchTransition(
  state: BrowserSearchFsmState,
  action: BrowserSearchFsmAction,
): BrowserSearchTransitionResult {
  const entry = enabledBrowserSearchOperations(state).find(item => item.op === action);
  if (!entry?.enabled) {
    return {
      ok: false,
      refusalCode: entry?.reason ?? "BROWSER_ACTION_NOT_ENABLED",
      reason: `browser action ${action} is not enabled in phase ${state.phase}`,
    };
  }

  switch (action) {
    case "STOP_SATISFIED":
      if (state.collectedCount < state.targetLinkCount) {
        return { ok: false, refusalCode: "PREMATURE_SATISFIED_REJECTED", reason: "collectedCount < targetLinkCount" };
      }
      return { ok: true, plan: { kind: "terminate", action, status: "satisfied" } };
    case "STOP_OBSTACLE":
      if (!state.obstacleDetected) {
        return { ok: false, refusalCode: "OBSTACLE_NOT_OBSERVED", reason: "obstacleDetected is false" };
      }
      return { ok: true, plan: { kind: "terminate", action, status: "blocked_obstacle", reason: state.obstacleReason ?? "obstacle_detected" } };
    case "STOP_REACHED_END":
      return { ok: true, plan: { kind: "terminate", action, status: "reached_end", reason: state.reason } };
    case "STOP_UNSEARCHABLE":
      return { ok: true, plan: { kind: "terminate", action, status: "unsearchable_page", reason: state.reason } };
    case "STOP_NAVIGATION_ERROR":
      return { ok: true, plan: { kind: "terminate", action, status: "navigation_error", reason: state.reason } };
    default:
      return {
        ok: true,
        plan: { kind: "dispatch", action, purpose: BROWSER_SEARCH_ACTION_PURPOSES[action] },
      };
  }
}

/** Pure zero-IO event folder: folds browser driver/model receipts into the next immutable state. */
export function applyBrowserSearchReceipt(
  state: BrowserSearchFsmState,
  event: BrowserSearchReceiptEvent,
): BrowserSearchFsmState {
  if (event.kind === "navigated") {
    return {
      ...state,
      phase: event.ok ? "navigated" : "init",
      finalUrl: event.url || state.finalUrl,
      reason: event.ok ? undefined : (event.error ?? "navigation_failed"),
    };
  }
  if (event.kind === "entry_observed") {
    const httpError = event.isErrorPage || (typeof event.httpStatus === "number" && event.httpStatus >= 400);
    return {
      ...state,
      phase: "navigated",
      finalUrl: event.url,
      httpStatus: event.httpStatus,
      isErrorPage: event.isErrorPage,
      obstacleDetected: event.obstacleDetected,
      obstacleReason: event.obstacleReason,
      hasVisibleSearchInput: event.hasVisibleSearchInput,
      reason: httpError
        ? `error_page_http_${event.httpStatus ?? "unknown"}`
        : event.obstacleDetected
          ? (event.obstacleReason ?? "obstacle_detected_on_entry")
          : !event.hasVisibleSearchInput
            ? "no_searchable_input_on_current_page"
            : undefined,
    };
  }
  if (event.kind === "search_submitted") {
    return {
      ...state,
      phase: event.ok ? "collecting" : "navigated",
      reason: event.ok ? undefined : (event.error ?? "search_submit_failed"),
    };
  }
  // event.kind === "page_collected"
  return {
    ...state,
    phase: "collecting",
    finalUrl: event.url,
    stepsVisited: state.stepsVisited + 1,
    collectedCount: event.collectedCount,
    obstacleDetected: event.obstacleDetected,
    obstacleReason: event.obstacleReason,
    hasNextPage: event.hasNextPage,
    nextControlRef: event.nextControlRef,
    atBottom: event.atBottom,
    heightGrew: event.heightGrew,
    arrivedNewPageCount: state.arrivedNewPageCount + (event.arrivedNewPage ? 1 : 0),
    canReturnToPreviousPageCount: state.canReturnToPreviousPageCount + (event.canReturnToPreviousPage ? 1 : 0),
  };
}
