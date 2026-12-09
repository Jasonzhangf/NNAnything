import assert from "node:assert/strict";
import test from "node:test";
import {
  applyBrowserSearchReceipt,
  createInitialBrowserSearchFsmState,
  enabledBrowserSearchOperations,
  evaluateBrowserSearchTransition,
} from "../dist/filters/browser-search-fsm-op.js";

test("browser search FSM enforces legal transitions and rejects premature satisfied/obstacle", () => {
  let state = createInitialBrowserSearchFsmState({ pageUrl: "https://example.com", targetLinkCount: 5, maxSteps: 3 });

  // Phase init: NAVIGATE enabled, SUBMIT_SEARCH rejected
  assert.equal(evaluateBrowserSearchTransition(state, "NAVIGATE").ok, true);
  assert.equal(evaluateBrowserSearchTransition(state, "SUBMIT_SEARCH").ok, false);

  // Navigate ok -> entry_observed with HTTP 404 -> SUBMIT_SEARCH rejected, STOP_UNSEARCHABLE enabled
  state = applyBrowserSearchReceipt(state, { kind: "navigated", ok: true, url: "https://example.com" });
  const errState = applyBrowserSearchReceipt(state, {
    kind: "entry_observed", url: "https://example.com", httpStatus: 404, isErrorPage: true,
    obstacleDetected: false, hasVisibleSearchInput: false,
  });
  assert.equal(evaluateBrowserSearchTransition(errState, "SUBMIT_SEARCH").ok, false);
  const stopUnsearchable = evaluateBrowserSearchTransition(errState, "STOP_UNSEARCHABLE");
  assert.equal(stopUnsearchable.ok, true);
  if (stopUnsearchable.ok && stopUnsearchable.plan.kind === "terminate") {
    assert.equal(stopUnsearchable.plan.status, "unsearchable_page");
  }

  // Normal entry with visible input -> SUBMIT_SEARCH -> collecting
  state = applyBrowserSearchReceipt(state, {
    kind: "entry_observed", url: "https://example.com", httpStatus: 200, isErrorPage: false,
    obstacleDetected: false, hasVisibleSearchInput: true,
  });
  assert.equal(evaluateBrowserSearchTransition(state, "SUBMIT_SEARCH").ok, true);
  state = applyBrowserSearchReceipt(state, { kind: "search_submitted", ok: true });

  // Collecting 2/5 with next page available: SEEK_NEXT_PAGE enabled, STOP_SATISFIED rejected!
  state = applyBrowserSearchReceipt(state, {
    kind: "page_collected", url: "https://example.com?q=x&p=1", collectedCount: 2,
    obstacleDetected: false, hasNextPage: true, nextControlRef: "next-btn",
    atBottom: true, heightGrew: false, arrivedNewPage: false, canReturnToPreviousPage: false,
  });
  assert.equal(evaluateBrowserSearchTransition(state, "STOP_SATISFIED").ok, false);
  assert.equal(evaluateBrowserSearchTransition(state, "SEEK_NEXT_PAGE").ok, true);

  // Obstacle detected during collection: only STOP_OBSTACLE enabled
  const obsState = applyBrowserSearchReceipt(state, {
    kind: "page_collected", url: "https://example.com/login", collectedCount: 2,
    obstacleDetected: true, obstacleReason: "login_wall", hasNextPage: false, nextControlRef: null,
    atBottom: false, heightGrew: false, arrivedNewPage: true, canReturnToPreviousPage: true,
  });
  const obsEnabled = enabledBrowserSearchOperations(obsState).filter(e => e.enabled).map(e => e.op);
  assert.deepEqual(obsEnabled, ["STOP_OBSTACLE"]);

  // Target reached (5/5): STOP_SATISFIED accepted
  const doneState = applyBrowserSearchReceipt(state, {
    kind: "page_collected", url: "https://example.com?q=x&p=2", collectedCount: 5,
    obstacleDetected: false, hasNextPage: false, nextControlRef: null,
    atBottom: true, heightGrew: false, arrivedNewPage: true, canReturnToPreviousPage: true,
  });
  const sat = evaluateBrowserSearchTransition(doneState, "STOP_SATISFIED");
  assert.equal(sat.ok, true);
  if (sat.ok && sat.plan.kind === "terminate") assert.equal(sat.plan.status, "satisfied");
});
