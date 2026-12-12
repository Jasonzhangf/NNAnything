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

type RunTransition = typeof RUN_TRANSITIONS[number];
export type RunPhase = RunTransition["from"] | RunTransition["to"];
export type RunOperation = RunTransition["op"];
