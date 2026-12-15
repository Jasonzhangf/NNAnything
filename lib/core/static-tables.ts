// @table:transitions object=RecursiveGoalRun module=recursive-goal initial=executing terminal=reported,faulted
export const RUN_TRANSITIONS = [
  { from: "executing", op: "stop", to: "stopped" },
  { from: "stopped", op: "start_report", to: "reporting" },
  { from: "reporting", op: "finish_report", to: "reported" },
  { from: "executing", op: "workflow_fault", to: "faulted" },
  { from: "stopped", op: "workflow_fault", to: "faulted" },
  { from: "reporting", op: "workflow_fault", to: "faulted" },
  { from: "reported", op: "workflow_fault", to: "faulted" },
] as const;

// @table:transitions object=GoalSchedule module=goal-schedule initial=ready terminal=done
export const SCHEDULE_TRANSITIONS = [
  { from: "ready", op: "start", to: "task_running" },
  { from: "task_running", op: "wait", to: "waiting" },
  { from: "task_running", op: "continue", to: "ready" },
  { from: "waiting", op: "wake", to: "ready" },
  { from: "task_running", op: "finish", to: "done" },
  { from: "waiting", op: "finish", to: "done" },
  { from: "ready", op: "finish", to: "done" },
] as const;

// Exact, disjoint predicates. Omitted dimensions do not affect that rule.
const bit = [false, true] as const;
export const CONTENT_OUTCOMES = {
  domain: { budget: bit, failed: bit, interrupted: bit, root: ["satisfied", "unsatisfied", "unknown"], rejected: bit, hit: bit },
  rows: [
    { when: { budget: true }, status: "unknown", resolution: "budget_exhausted", satisfaction: null },
    { when: { budget: false, failed: true }, status: "failed", resolution: "failed", satisfaction: null },
    { when: { budget: false, failed: false, interrupted: true }, status: "unknown", resolution: "interrupted", satisfaction: null },
    { when: { budget: false, failed: false, interrupted: false, root: "satisfied" }, status: "achieved", resolution: "matched", satisfaction: 100 },
    { when: { budget: false, failed: false, interrupted: false, root: "unsatisfied" }, status: "unmet", resolution: "not_found", satisfaction: 0 },
    { when: { budget: false, failed: false, interrupted: false, root: "unknown", rejected: true }, status: "rejected", resolution: "rejected", satisfaction: null },
    { when: { budget: false, failed: false, interrupted: false, root: "unknown", rejected: false, hit: true }, status: "unknown", resolution: "partial", satisfaction: null },
    { when: { budget: false, failed: false, interrupted: false, root: "unknown", rejected: false, hit: false }, status: "unknown", resolution: "insufficient_evidence", satisfaction: null },
  ],
} as const;

const observedRoots = ["matched", "type_mismatch", "not_found", "partial", "stale_or_unverified", "insufficient_evidence"] as const;
export const ENTRY_OUTCOMES = {
  domain: {
    budget: bit,
    error: ["denied", "interruption", "execution_failed", "policy_error", "other"],
    root: ["absent", ...observedRoots],
  },
  rows: [
    { when: { budget: true }, op: "budget", status: "unknown", resolution: "budget_exhausted" },
    { when: { budget: false, error: "denied" }, op: "rejected", status: "rejected", resolution: "rejected" },
    { when: { budget: false, error: "interruption" }, op: "interrupted", status: "unknown", resolution: "interrupted" },
    { when: { budget: false, error: "execution_failed" }, op: "failed", status: "failed", resolution: "failed" },
    { when: { budget: false, error: "policy_error", root: "absent" }, op: "rejected", status: "rejected", resolution: "rejected" },
    ...observedRoots.map(root =>
      ({ when: { budget: false, error: "policy_error", root }, op: "failed", status: "failed", resolution: "failed" } as const)),
    { when: { budget: false, error: "other", root: "absent" }, op: "failed", status: "failed", resolution: "failed" },
    { when: { budget: false, error: "other", root: "matched" }, op: "satisfied", status: "achieved", resolution: "matched" },
    { when: { budget: false, error: "other", root: "type_mismatch" }, op: "unsatisfied", status: "unmet", resolution: "type_mismatch" },
    { when: { budget: false, error: "other", root: "not_found" }, op: "unsatisfied", status: "unmet", resolution: "not_found" },
    { when: { budget: false, error: "other", root: "partial" }, op: "inconclusive", status: "unknown", resolution: "partial" },
    { when: { budget: false, error: "other", root: "stale_or_unverified" }, op: "inconclusive", status: "unknown", resolution: "stale_or_unverified" },
    { when: { budget: false, error: "other", root: "insufficient_evidence" }, op: "inconclusive", status: "unknown", resolution: "insufficient_evidence" },
  ],
} as const;
