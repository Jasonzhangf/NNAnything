export const namedDeclarationActionSlots = {
  read_next_page: 16,
  verify_declarations: 17,
  finish: 18,
  insufficient_evidence: 19,
} as const;

export type NamedDeclarationActionKind = keyof typeof namedDeclarationActionSlots;

export function encodeNamedDeclarationAction(
  action: NamedDeclarationActionKind,
  state: { remaining: boolean; incomplete: boolean; pending: boolean; witnessed: boolean; one: boolean },
): number[] {
  const vector = new Array<number>(64).fill(0);
  vector[namedDeclarationActionSlots[action]] = 1;
  vector[20] = Number(state.remaining);
  vector[21] = Number(state.incomplete);
  vector[22] = Number(state.pending);
  vector[23] = Number(state.witnessed);
  vector[24] = Number(state.one);
  return vector;
}
