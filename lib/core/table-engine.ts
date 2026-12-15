// Runtime only reads exact plans compiled by AppSDK at build time.
export function evaluateTableTransition<State extends string>(
  plans: ReadonlyMap<string, { readonly to: State }>,
  state: string,
  op: string,
) {
  const plan = plans.get(JSON.stringify([state, op]));
  return plan === undefined
    ? { ok: false, reason: `illegal transition: ${state} + ${op}` } as const
    : { ok: true, next: plan.to } as const;
}
