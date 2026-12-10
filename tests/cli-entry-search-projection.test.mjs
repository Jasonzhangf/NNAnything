import assert from "node:assert/strict";
import test from "node:test";
import { projectDomain } from "../dist/filters/cli-entry-search.js";

const request = {
  goal: { requirement: { predicate: { kind: "entrySelector", name: "target", type: "regular" } } },
};

test("entry terminal projection preserves state-dependent errors and budget priority", () => {
  const state = { directories: [], candidates: [], pendingDirectories: [] };
  for (const [code, withState, expectedStatus, expectedResolution, expectedKind] of [
    ["policy_error", false, "rejected", "rejected", "rejected"],
    ["policy_error", true, "failed", "failed", "failed"],
    ["invalid_binding", true, "rejected", "rejected", "rejected"],
    ["cancelled", false, "unknown", "interrupted", "interrupted"],
    ["cancelled", true, "unknown", "interrupted", "interrupted"],
    ["execution_failed", false, "failed", "failed", "failed"],
    [null, false, "failed", "failed", "failed"],
    [null, true, "unknown", "insufficient_evidence", "insufficient_evidence"],
  ]) {
    const continuation = { cursor: "retained" };
    const report = {
      states: withState ? [{ value: state }] : [],
      primaryErrorId: code === null ? null : "primary",
      errors: code === null ? [] : [{ errorId: "primary", code }],
      continuation,
    };
    const domain = projectDomain(request, { report });
    assert.deepEqual([domain.status, domain.resolution, domain.rootFact.kind],
      [expectedStatus, expectedResolution, expectedKind], `${code}, state=${withState}`);
    assert.equal(domain.satisfaction, null);
    assert.equal(domain.preserve.continuation, continuation);
    assert.deepEqual(domain.preserve.errors, report.errors);

    const budget = projectDomain(request, {
      report: { ...report, control: { outcome: "cancelled", stopReason: "budget" } },
    });
    assert.deepEqual([budget.status, budget.resolution, budget.rootFact.kind],
      ["unknown", "budget_exhausted", "insufficient_evidence"]);
    assert.equal(budget.satisfaction, null);
    assert.deepEqual(budget.preserve.errors, report.errors);
  }
});
