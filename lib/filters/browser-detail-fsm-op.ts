import type { EnabledOp } from "./discover-verify-fsm-op.js";

export type BrowserDetailPhase = "init" | "collecting" | "terminated";

export type BrowserDetailFsmAction =
  | "NAVIGATE"
  | "EXPAND_REPLIES"
  | "CLICK_LOAD_MORE_OR_NEXT"
  | "SCROLL_COMMENTS"
  | "STOP_SATISFIED"
  | "STOP_OBSTACLE"
  | "STOP_REACHED_END"
  | "STOP_NAVIGATION_ERROR";

export type BrowserDetailTerminalStatus =
  | "satisfied"
  | "reached_end"
  | "blocked_obstacle"
  | "navigation_error";

/** Table 1: Canonical immutable Object-State for Browser Stage-2 Detail & Comment collection. */
export type BrowserDetailFsmState = Readonly<{
  phase: BrowserDetailPhase;
  detailUrl: string;
  finalUrl: string;
  targetCommentCount: number;
  collectedCount: number;
  maxCommentSteps: number;
  stepsVisited: number;
  maxReplyExpands: number;
  expandedReplyCount: number;
  paginationOrLoadMoreClicks: number;
  atCommentBottom: boolean;
  heightGrew: boolean;
  hasExpandableReplies: boolean;
  hasLoadMoreOrNext: boolean;
  obstacleDetected: boolean;
  obstacleReason?: string | undefined;
  reason?: string | undefined;
}>;

export type BrowserDetailReceiptEvent =
  | Readonly<{ kind: "navigated"; ok: boolean; url: string; error?: string | undefined }>
  | Readonly<{
    kind: "detail_step_observed";
    url: string;
    collectedCount: number;
    obstacleDetected: boolean;
    obstacleReason?: string | undefined;
    atCommentBottom: boolean;
    heightGrew: boolean;
    hasExpandableReplies: boolean;
    hasLoadMoreOrNext: boolean;
  }>
  | Readonly<{ kind: "control_clicked"; controlKind: "expand_replies" | "load_more_or_next"; ok: boolean }>;

export type BrowserDetailTransitionPlan =
  | Readonly<{ kind: "dispatch"; action: "NAVIGATE" | "EXPAND_REPLIES" | "CLICK_LOAD_MORE_OR_NEXT" | "SCROLL_COMMENTS"; purpose: string }>
  | Readonly<{ kind: "terminate"; action: "STOP_SATISFIED" | "STOP_OBSTACLE" | "STOP_REACHED_END" | "STOP_NAVIGATION_ERROR"; status: BrowserDetailTerminalStatus; reason?: string | undefined }>;

export type BrowserDetailTransitionResult =
  | Readonly<{ ok: true; plan: BrowserDetailTransitionPlan }>
  | Readonly<{ ok: false; refusalCode: string; reason: string }>;

/** Table 3 (Purpose Metadata): Declarative mapping from Detail Action -> Purpose. */
export const BROWSER_DETAIL_ACTION_PURPOSES: Readonly<Record<BrowserDetailFsmAction, string>> = Object.freeze({
  NAVIGATE: "navigate browser page to post detail URL",
  EXPAND_REPLIES: "click verified expand-replies control within reply-expansion budget",
  CLICK_LOAD_MORE_OR_NEXT: "click verified load-more or next-comment-page control",
  SCROLL_COMMENTS: "scroll comment list to reveal additional comments or controls",
  STOP_SATISFIED: "terminate with collectedCount >= targetCommentCount",
  STOP_OBSTACLE: "terminate immediately on login/captcha/anti-bot obstacle",
  STOP_REACHED_END: "terminate honestly when comment bottom reached with no further controls",
  STOP_NAVIGATION_ERROR: "terminate on detail page navigation failure",
});

const ALL_DETAIL_ACTIONS: readonly BrowserDetailFsmAction[] = Object.freeze([
  "NAVIGATE",
  "EXPAND_REPLIES",
  "CLICK_LOAD_MORE_OR_NEXT",
  "SCROLL_COMMENTS",
  "STOP_SATISFIED",
  "STOP_OBSTACLE",
  "STOP_REACHED_END",
  "STOP_NAVIGATION_ERROR",
]);

export function createInitialBrowserDetailFsmState(params: {
  detailUrl: string;
  targetCommentCount: number;
  maxCommentSteps?: number;
  maxReplyExpands?: number;
}): BrowserDetailFsmState {
  return {
    phase: "init",
    detailUrl: params.detailUrl,
    finalUrl: params.detailUrl,
    targetCommentCount: params.targetCommentCount,
    collectedCount: 0,
    maxCommentSteps: params.maxCommentSteps ?? 8,
    stepsVisited: 0,
    maxReplyExpands: params.maxReplyExpands ?? 6,
    expandedReplyCount: 0,
    paginationOrLoadMoreClicks: 0,
    atCommentBottom: false,
    heightGrew: false,
    hasExpandableReplies: false,
    hasLoadMoreOrNext: false,
    obstacleDetected: false,
  };
}

/** Table 2: Single source of truth for enabled operations in any BrowserDetailFsmState. */
export function enabledBrowserDetailOperations(
  state: BrowserDetailFsmState,
): readonly EnabledOp<BrowserDetailFsmAction>[] {
  const allowed = new Set<BrowserDetailFsmAction>();
  const budgetLeft = state.stepsVisited < state.maxCommentSteps;
  const targetReached = state.collectedCount >= state.targetCommentCount;

  if (state.phase === "init") {
    allowed.add("NAVIGATE");
    allowed.add("STOP_NAVIGATION_ERROR");
  } else if (state.phase === "collecting") {
    if (state.obstacleDetected) {
      allowed.add("STOP_OBSTACLE");
    } else if (targetReached) {
      allowed.add("STOP_SATISFIED");
    } else {
      if (budgetLeft && state.hasExpandableReplies && state.expandedReplyCount < state.maxReplyExpands) {
        allowed.add("EXPAND_REPLIES");
      }
      if (budgetLeft && state.hasLoadMoreOrNext) {
        allowed.add("CLICK_LOAD_MORE_OR_NEXT");
      }
      if (budgetLeft && (state.heightGrew || !state.atCommentBottom)) {
        allowed.add("SCROLL_COMMENTS");
      }
      allowed.add("STOP_REACHED_END");
    }
  }

  return ALL_DETAIL_ACTIONS.map(op =>
    allowed.has(op)
      ? { op, enabled: true }
      : { op, enabled: false, reason: `DETAIL_ACTION_${op}_NOT_ENABLED_IN_${state.phase.toUpperCase()}` },
  );
}

/** Pure transition guard: checks Table 2 enablement and hard invariants BEFORE any browser IO. */
export function evaluateBrowserDetailTransition(
  state: BrowserDetailFsmState,
  action: BrowserDetailFsmAction,
): BrowserDetailTransitionResult {
  const entry = enabledBrowserDetailOperations(state).find(item => item.op === action);
  if (!entry?.enabled) {
    return {
      ok: false,
      refusalCode: entry?.reason ?? "DETAIL_ACTION_NOT_ENABLED",
      reason: `detail action ${action} is not enabled in phase ${state.phase}`,
    };
  }

  switch (action) {
    case "STOP_SATISFIED":
      if (state.collectedCount < state.targetCommentCount) {
        return { ok: false, refusalCode: "PREMATURE_DETAIL_SATISFIED_REJECTED", reason: "collectedCount < targetCommentCount" };
      }
      return { ok: true, plan: { kind: "terminate", action, status: "satisfied" } };
    case "STOP_OBSTACLE":
      return { ok: true, plan: { kind: "terminate", action, status: "blocked_obstacle", reason: state.obstacleReason ?? "obstacle_detected_in_comments" } };
    case "STOP_REACHED_END":
      return { ok: true, plan: { kind: "terminate", action, status: "reached_end", reason: state.reason } };
    case "STOP_NAVIGATION_ERROR":
      return { ok: true, plan: { kind: "terminate", action, status: "navigation_error", reason: state.reason } };
    default:
      return {
        ok: true,
        plan: { kind: "dispatch", action, purpose: BROWSER_DETAIL_ACTION_PURPOSES[action] },
      };
  }
}

/** Pure zero-IO event folder: folds detail page observation/click receipts into next immutable state. */
export function applyBrowserDetailReceipt(
  state: BrowserDetailFsmState,
  event: BrowserDetailReceiptEvent,
): BrowserDetailFsmState {
  if (event.kind === "navigated") {
    return {
      ...state,
      phase: event.ok ? "collecting" : "init",
      finalUrl: event.url || state.finalUrl,
      reason: event.ok ? undefined : (event.error ?? "navigation_failed"),
    };
  }
  if (event.kind === "control_clicked") {
    if (!event.ok) return state;
    return {
      ...state,
      expandedReplyCount: state.expandedReplyCount + (event.controlKind === "expand_replies" ? 1 : 0),
      paginationOrLoadMoreClicks: state.paginationOrLoadMoreClicks + (event.controlKind === "load_more_or_next" ? 1 : 0),
    };
  }
  return {
    ...state,
    phase: "collecting",
    finalUrl: event.url,
    stepsVisited: state.stepsVisited + 1,
    collectedCount: event.collectedCount,
    obstacleDetected: event.obstacleDetected,
    obstacleReason: event.obstacleReason,
    atCommentBottom: event.atCommentBottom,
    heightGrew: event.heightGrew,
    hasExpandableReplies: event.hasExpandableReplies,
    hasLoadMoreOrNext: event.hasLoadMoreOrNext,
  };
}
