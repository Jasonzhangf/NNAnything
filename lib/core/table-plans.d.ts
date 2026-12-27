import type * as Tables from "./static-tables.js";

type Plans<K extends "REPOSITORY_TRANSITIONS" | "RUN_TRANSITIONS" | "SCHEDULE_TRANSITIONS"> = ReadonlyMap<string, (typeof Tables)[K][number]>;
export const REPOSITORY_TRANSITIONS: Plans<"REPOSITORY_TRANSITIONS">;
export const RUN_TRANSITIONS: Plans<"RUN_TRANSITIONS">;
export const SCHEDULE_TRANSITIONS: Plans<"SCHEDULE_TRANSITIONS">;
type Decision<T extends {domain: Record<string, readonly unknown[]>; rows: readonly unknown[]}> =
  (facts: { [K in keyof T["domain"]]: T["domain"][K][number] }) => Omit<T["rows"][number], "when"> | undefined;
export const ENTRY_OUTCOMES: Decision<typeof Tables.ENTRY_OUTCOMES>;
export const CONTENT_OUTCOMES: Decision<typeof Tables.CONTENT_OUTCOMES>;
export const LOGIC_GATE: Decision<typeof Tables.LOGIC_GATE>;
export const WAIT_ACTION: Decision<typeof Tables.WAIT_ACTION>;
export const GOAL_OUTCOME: Decision<typeof Tables.GOAL_OUTCOME>;
