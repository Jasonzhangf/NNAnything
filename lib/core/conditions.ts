import { LOGIC_GATE } from "./table-plans.js";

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
const checkedCombinations = new WeakSet<Reading>();

// Preserve the decision fields even if the producer reuses its mutable object.
// A deserialized combination must agree with the inputs that actually justify it.
export function snapshot(r: Reading, path = new Set<Reading>()): Reading {
  if (checkedCombinations.has(r)) return r;
  const fact = { ...r };
  if (!Number.isSafeInteger(fact.version) || fact.version < 0 ||
      typeof fact.evidence !== "string" || !fact.evidence.trim())
    throw new TypeError("invalid evidence");
  if (fact.kind === "combined") {
    if (path.has(r)) throw new TypeError("cyclic condition");
    path.add(r);
    const checked = combine(fact.op, fact.inputs, path);
    path.delete(r);
    if (fact.value !== checked.value || fact.version !== checked.version)
      throw new TypeError("inconsistent combined evidence");
    return Object.freeze({ ...fact, inputs: checked.inputs });
  }
  if (fact.kind === "model" && fact.prediction === undefined)
    throw new TypeError("missing prediction");
  if (fact.kind === "fixed" || fact.kind === "model") {
    if (fact.value === 0 || fact.value === 1) return Object.freeze(fact);
  } else if (["missing", "expired", "conflict"].includes(fact.kind) && fact.value === undefined) {
    return Object.freeze(fact);
  }
  throw new TypeError("invalid binary reading");
}

export function readBit(r: Reading): Bit | null {
  return snapshot(r).value ?? null;
}

export function joinBits(op: "AND" | "OR", values: readonly (Bit | null)[]) {
  return values.reduce((left, right) => {
    const plan = LOGIC_GATE({op, left, right});
    if (!plan) throw new TypeError("missing logic gate");
    return plan.value;
  });
}

function combine(op: Logic, inputs: readonly Reading[], path: Set<Reading>): Extract<Reading,{kind:"combined"}> {
  if (!["AND","OR","NOT"].includes(op) || !Array.isArray(inputs) || !inputs.length ||
      (op === "NOT" && inputs.length !== 1))
    throw new TypeError("invalid condition");
  const captured = Object.freeze(Array.from(inputs, input => snapshot(input, path)));
  const values = captured.map(input => input.value ?? null);
  const value = op === "NOT" ? ([1, 0, null] as const)[values[0] ?? 2]
    : joinBits(op, values);
  const result = Object.freeze({
    kind: "combined" as const,
    op,
    inputs: captured,
    version: Math.max(...captured.map(r => r.version)),
    evidence: op,
    ...(value === null ? {} : { value }),
  });
  checkedCombinations.add(result);
  return result;
}

export function check(op: Logic, inputs: readonly Reading[]): Reading {
  return combine(op, inputs, new Set());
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
