type Bit = 0 | 1;
type Evidence = { readonly version: number; readonly evidence: string };
export type Reading = Evidence &
  (
    | { kind: "fixed"; value: Bit }
    | { kind: "model"; value: Bit; prediction: unknown }
    | { kind: "missing" | "conflict" | "expired"; value?: never }
    | { kind: "combined"; value?: Bit; inputs: readonly Reading[]; op: Logic }
  );
type Logic = "AND" | "OR" | "NOT";

const truth = {
  AND: [
    [0, 0, 0],
    [0, 1, null],
    [0, null, null],
  ],
  OR: [
    [0, 1, null],
    [1, 1, 1],
    [null, 1, null],
  ],
  NOT: [1, 0, null],
} as const;

export function readBit(r: Reading): Bit | null {
  if (!Number.isSafeInteger(r.version) || r.version < 0 || !r.evidence?.trim())
    throw new TypeError("invalid evidence");
  if (r.kind === "model" && r.prediction === undefined)
    throw new TypeError("missing prediction");
  if (
    ["missing", "expired", "conflict"].includes(r.kind) &&
    r.value === undefined
  )
    return null;
  if (r.kind === "combined" && r.value === undefined) return null;
  if (
    ["fixed", "model", "combined"].includes(r.kind) &&
    (r.value === 0 || r.value === 1)
  )
    return r.value;
  throw new TypeError("invalid binary reading");
}

export function check(op: Logic, inputs: readonly Reading[]): Reading {
  if (
    !Object.hasOwn(truth, op) ||
    !inputs.length ||
    (op === "NOT" && inputs.length !== 1)
  )
    throw new TypeError("invalid condition");
  const values = inputs.map(readBit);
  const value =
    op === "NOT"
      ? truth.NOT[values[0] ?? 2]
      : values.reduce((a, b) => truth[op][a ?? 2][b ?? 2]);
  return {
    kind: "combined",
    op,
    inputs: [...inputs],
    version: Math.max(...inputs.map((r) => r.version)),
    evidence: op,
    ...(value === null ? {} : { value }),
  };
}

export function branch<T>(
  reading: Reading,
  routes: { then: T; else: T; unknown: T },
): T {
  const key = (["else", "then", "unknown"] as const)[readBit(reading) ?? 2];
  if (!Object.hasOwn(routes, key))
    throw new TypeError("missing branch: " + key);
  return routes[key];
}
