import assert from "node:assert/strict";
import { test } from "node:test";
import { evaluateTableTransition } from "../dist/core/table-engine.js";
import { RUN_TRANSITIONS } from "../dist/workflow/recursive-goal/run-lifecycle.js";

test("recursive run can start reporting exactly once after stopping", () => {
  const transition = (state, op) => evaluateTableTransition(RUN_TRANSITIONS, state, op, undefined);
  assert.equal(transition("unknown", "stop").ok, false);
  assert.equal(transition("executing", "start_report").ok, false);
  assert.deepEqual(transition("executing", "stop"), { ok: true, next: "stopped" });
  assert.deepEqual(transition("stopped", "start_report"), { ok: true, next: "reporting" });
  assert.equal(transition("reporting", "start_report").ok, false);
  assert.deepEqual(transition("reporting", "finish_report"), { ok: true, next: "reported" });
  assert.equal(transition("reported", "start_report").ok, false);
});
