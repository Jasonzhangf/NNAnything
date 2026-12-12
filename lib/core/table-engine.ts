export interface TransitionRule<State extends string, Operation extends string, Context = undefined> {
  readonly from: State;
  readonly op: Operation;
  readonly to: State;
  readonly guard?: string;
  readonly check?: (context: Context) => string | null;
  readonly emit?: string;
}

type TransitionResult<State> =
  | { readonly ok: true; readonly next: State; readonly emit?: string }
  | { readonly ok: false; readonly reason: string };

export function evaluateTableTransition<State extends string, Operation extends string, Context>(
  rows: readonly TransitionRule<State, Operation, Context>[],
  state: State,
  op: Operation,
  context: Context,
): TransitionResult<State> {
  const row = rows.find(rule => rule.from === state && rule.op === op);
  if (row === undefined) return { ok: false, reason: `illegal transition: ${state} + ${op}` };
  const denial = row.check?.(context) ?? null;
  if (denial !== null) return { ok: false, reason: denial };
  return row.emit === undefined ? { ok: true, next: row.to } : { ok: true, next: row.to, emit: row.emit };
}

interface DecisionRow {
  readonly state: string;
  readonly fact: string;
  readonly op: string;
}

export function findTableDecision<Row extends DecisionRow>(
  rows: readonly Row[],
  state: string,
  fact: string,
): Row | undefined {
  return rows.find(row => row.state === state && row.fact === fact);
}
