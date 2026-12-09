import assert from "node:assert/strict";
import test from "node:test";
import {
  applyBrowserDetailReceipt,
  createInitialBrowserDetailFsmState,
  enabledBrowserDetailOperations,
  evaluateBrowserDetailTransition,
} from "../dist/filters/browser-detail-fsm-op.js";

test("browser detail FSM enforces reply budget, obstacle isolation, and target satisfaction", () => {
  let state = createInitialBrowserDetailFsmState({
    detailUrl: "https://example.com/post/1",
    targetCommentCount: 10,
    maxCommentSteps: 5,
    maxReplyExpands: 1,
  });

  // Init: NAVIGATE enabled, EXPAND_REPLIES rejected
  assert.equal(evaluateBrowserDetailTransition(state, "NAVIGATE").ok, true);
  assert.equal(evaluateBrowserDetailTransition(state, "EXPAND_REPLIES").ok, false);

  // Navigate ok -> collecting
  state = applyBrowserDetailReceipt(state, { kind: "navigated", ok: true, url: "https://example.com/post/1" });
  state = applyBrowserDetailReceipt(state, {
    kind: "detail_step_observed",
    url: "https://example.com/post/1",
    collectedCount: 4,
    obstacleDetected: false,
    atCommentBottom: false,
    heightGrew: true,
    hasExpandableReplies: true,
    hasLoadMoreOrNext: true,
  });

  // Before target reached: STOP_SATISFIED rejected, EXPAND_REPLIES enabled
  assert.equal(evaluateBrowserDetailTransition(state, "STOP_SATISFIED").ok, false);
  assert.equal(evaluateBrowserDetailTransition(state, "EXPAND_REPLIES").ok, true);

  // After 1 reply expand (budget=1 exhausted): EXPAND_REPLIES disabled, CLICK_LOAD_MORE_OR_NEXT still enabled
  state = applyBrowserDetailReceipt(state, { kind: "control_clicked", controlKind: "expand_replies", ok: true });
  assert.equal(evaluateBrowserDetailTransition(state, "EXPAND_REPLIES").ok, false);
  assert.equal(evaluateBrowserDetailTransition(state, "CLICK_LOAD_MORE_OR_NEXT").ok, true);

  // Obstacle detected: only STOP_OBSTACLE enabled
  const blocked = applyBrowserDetailReceipt(state, {
    kind: "detail_step_observed",
    url: "https://example.com/login",
    collectedCount: 4,
    obstacleDetected: true,
    obstacleReason: "captcha",
    atCommentBottom: false,
    heightGrew: false,
    hasExpandableReplies: false,
    hasLoadMoreOrNext: false,
  });
  assert.deepEqual(
    enabledBrowserDetailOperations(blocked).filter(e => e.enabled).map(e => e.op),
    ["STOP_OBSTACLE"],
  );

  // Target reached (10/10): STOP_SATISFIED accepted
  const done = applyBrowserDetailReceipt(state, {
    kind: "detail_step_observed",
    url: "https://example.com/post/1",
    collectedCount: 10,
    obstacleDetected: false,
    atCommentBottom: true,
    heightGrew: false,
    hasExpandableReplies: false,
    hasLoadMoreOrNext: false,
  });
  const sat = evaluateBrowserDetailTransition(done, "STOP_SATISFIED");
  assert.equal(sat.ok, true);
  if (sat.ok && sat.plan.kind === "terminate") assert.equal(sat.plan.status, "satisfied");
});
