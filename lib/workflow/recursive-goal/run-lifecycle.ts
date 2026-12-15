import type { RUN_TRANSITIONS } from "../../core/static-tables.js";
export { RUN_TRANSITIONS } from "../../core/table-plans.js";

type RunTransition = typeof RUN_TRANSITIONS[number];
export type RunPhase = RunTransition["from"] | RunTransition["to"];
export type RunOperation = RunTransition["op"];
