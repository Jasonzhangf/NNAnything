// @table:transitions object=RepositoryTable module=repository-table initial=offline terminal=stopped
export const REPOSITORY_TRANSITIONS = [
  { from: "offline", op: "first", to: "building" },
  { from: "offline", op: "resume", to: "updating" },
  { from: "building", op: "check", to: "building" },
  { from: "updating", op: "check", to: "updating" },
  { from: "ready", op: "check", to: "ready" },
  { from: "first_failed", op: "check", to: "building" },
  { from: "update_failed", op: "check", to: "updating" },
  { from: "building", op: "changing", to: "building" },
  { from: "updating", op: "changing", to: "updating" },
  { from: "ready", op: "changing", to: "updating" },
  { from: "first_failed", op: "changing", to: "first_failed" },
  { from: "update_failed", op: "changing", to: "update_failed" },
  { from: "building", op: "settled", to: "ready" },
  { from: "updating", op: "settled", to: "ready" },
  { from: "ready", op: "settled", to: "ready" },
  { from: "building", op: "fault", to: "first_failed" },
  { from: "updating", op: "fault", to: "update_failed" },
  { from: "ready", op: "fault", to: "update_failed" },
  { from: "first_failed", op: "fault", to: "first_failed" },
  { from: "update_failed", op: "fault", to: "update_failed" },
  { from: "building", op: "stop", to: "stopped" },
  { from: "updating", op: "stop", to: "stopped" },
  { from: "ready", op: "stop", to: "stopped" },
  { from: "first_failed", op: "stop", to: "stopped" },
  { from: "update_failed", op: "stop", to: "stopped" },
] as const;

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

// Binary gates use null for unknown. NOT is the fixed unary inversion.
const logic = [0, 1, null] as const;
export const LOGIC_GATE = {
  domain: { op: ["AND", "OR"], left: logic, right: logic },
  rows: [
    { when: { op: "AND", left: 0 }, value: 0 },
    { when: { op: "OR", left: 1 }, value: 1 },
    ...logic.flatMap(right => [
      { when: { op: "AND", left: 1, right }, value: right },
      { when: { op: "OR", left: 0, right }, value: right },
    ]),
    { when: { op: "AND", left: null, right: 0 }, value: 0 },
    { when: { op: "AND", left: null, right: 1 }, value: null },
    { when: { op: "OR", left: null, right: 0 }, value: null },
    { when: { op: "OR", left: null, right: 1 }, value: 1 },
    { when: { op: "AND", left: null, right: null }, value: null },
    { when: { op: "OR", left: null, right: null }, value: null },
  ],
} as const;

export const WAIT_ACTION = {
  domain: { failed: bit, due: bit, positive: bit, timely: bit, budget: bit },
  rows: [
    { when: { failed: true }, action: "producer_failed" },
    { when: { failed: false, due: true, positive: false }, action: "deadline" },
    { when: { failed: false, due: true, positive: true, timely: false }, action: "deadline" },
    { when: { failed: false, due: true, positive: true, timely: true }, action: "run" },
    { when: { failed: false, due: false, positive: true }, action: "run" },
    { when: { failed: false, due: false, positive: false, budget: false }, action: "budget" },
    { when: { failed: false, due: false, positive: false, budget: true }, action: "park" },
  ],
} as const;

export const GOAL_OUTCOME = {
  domain: { kind: ["fixed","model","combined","missing","expired","conflict"], value: logic },
  rows: [
    { when: { kind: "fixed", value: 1 }, reason: "verified" },
    { when: { kind: "fixed", value: 0 }, reason: "unsatisfied" },
    { when: { kind: "fixed", value: null }, reason: "missing" },
    { when: { kind: "model" }, reason: "unverified" },
    { when: { kind: "combined" }, reason: "unverified" },
    { when: { kind: "missing" }, reason: "missing" },
    { when: { kind: "expired" }, reason: "expired" },
    { when: { kind: "conflict" }, reason: "conflict" },
  ],
} as const;
