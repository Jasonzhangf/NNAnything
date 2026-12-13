import { check, readBit, type Reading } from "../core/conditions.js";
import { evaluateTableTransition } from "../core/table-engine.js";
import { runRecursiveGoal } from "./recursive-goal/module.js";
import type { RecursiveGoalDependencies } from "./recursive-goal/contracts.js";

type Context = {
  sharedBudget: { readonly limit: number; take: () => boolean };
  effects: ReadonlySet<string>;
  signal: AbortSignal;
  observed?: Reading;
};
type Uncertain = { kind: "uncertain"; receipt: unknown };
type Result = Reading | Uncertain;
type ContinueAt = {
  kind: "continue";
  wait: NonNullable<GoalTask["wait"]>;
  resume: GoalTask["run"];
};
type Source = {
  key: string;
  read(): Reading & { observedAt?: number };
  failed?: AbortSignal;
  subscribe(listener: (version: number) => void): () => void;
};
export interface GoalTask {
  id: string;
  resource?: string;
  signal?: AbortSignal;
  after?: { op: "AND" | "OR"; ids: readonly string[] };
  wait?: { source: Source; deadline: number };
  guard?: (ctx: Context) => Reading;
  run(ctx: Context): Result | ContinueAt | Promise<Result | ContinueAt>;
  reconcile?: (
    ctx: Context & { receipt: unknown },
  ) => Reading | Promise<Reading>;
}
export interface GoalOutcome {
  reason: string;
  observed?: Reading;
  result?: Result;
  error?: unknown;
  receipt?: unknown;
  generations: number;
}

export function recursiveStep<G, S, B, E, F, R, C>(
  request: unknown,
  deps: RecursiveGoalDependencies<G, S, B, E, F, R, C>,
): GoalTask["run"] {
  return async ({ effects, signal, sharedBudget }) => {
    const response = await runRecursiveGoal(request, {
      ...deps,
      sharedBudget,
      signal: deps.signal ? AbortSignal.any([signal, deps.signal]) : signal,
      grantedEffects: new Set(
        [...deps.grantedEffects].filter((e) => effects.has(e)),
      ),
    });
    if (response.kind !== "run_result") throw response;
    const report = response.report;
    if (
      report.effects.some(
        (e) => e.knowledge === "unknown" || e.knowledge === "mixed",
      )
    )
      return { kind: "uncertain", receipt: response };
    const root = report.rootEvaluation;
    const evidence = {
      version: report.states.length,
      evidence: response.requestId,
      report,
    };
    if (root.state !== "evaluated" || report.control.outcome !== "completed")
      return { ...evidence, kind: "missing" };
    return {
      ...evidence,
      kind: "fixed",
      value: root.result === "satisfied" ? 1 : 0,
    };
  };
}

const transitions = [
  { from: "ready", op: "start", to: "running" },
  { from: "running", op: "wait", to: "waiting" },
  { from: "running", op: "continue", to: "ready" },
  { from: "waiting", op: "wake", to: "ready" },
  { from: "running", op: "finish", to: "done" },
  { from: "waiting", op: "finish", to: "done" },
  { from: "ready", op: "finish", to: "done" },
] as const;
type Phase = (typeof transitions)[number]["from"] | "done";
interface Entry {
  task: GoalTask;
  phase: Phase;
  generation: number;
  observed?: Reading;
  close?: () => void;
  signal: AbortSignal;
  cancel: () => void;
}

function validateWait({ source, deadline }: NonNullable<GoalTask["wait"]>) {
  if (
    !source?.key?.trim() ||
    typeof source.subscribe !== "function" ||
    typeof source.read !== "function" ||
    !Number.isSafeInteger(deadline) ||
    deadline - Date.now() > 2147483647
  )
    throw new TypeError("invalid source or deadline");
}

function validate(tasks: readonly GoalTask[]) {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  if (byId.size !== tasks.length) throw new Error("duplicate task");
  const path = new Set<string>(),
    seen = new Set<string>();
  function visit(id: string) {
    if (seen.has(id)) return;
    if (path.has(id)) throw new Error("dependency cycle");
    const t = byId.get(id);
    if (
      !id?.trim() ||
      !t ||
      typeof t.run !== "function" ||
      (t.resource !== undefined && !t.resource.trim())
    )
      throw new TypeError("invalid task " + id);
    if (t.wait) validateWait(t.wait);
    if (t.after) {
      if (!["AND", "OR"].includes(t.after.op) || !t.after.ids.length)
        throw new TypeError("invalid join");
      path.add(id);
      t.after.ids.forEach(visit);
      path.delete(id);
    }
    seen.add(id);
  }
  tasks.forEach((t) => visit(t.id));
}

export async function scheduleGoals(
  tasks: readonly GoalTask[],
  options: {
    slots: number;
    budget: number;
    effects: readonly string[];
    signal?: AbortSignal;
  },
): Promise<Map<string, GoalOutcome>> {
  validate(tasks);
  const { slots } = options;
  let remaining = options.budget,
    active = 0;
  if (![slots, remaining].every((n) => Number.isSafeInteger(n) && n > 0))
    throw new TypeError("invalid limits");
  const effects = new Set(options.effects);
  const sharedBudget = Object.freeze({
    limit: options.budget,
    take() {
      if (remaining === 0) return false;
      remaining--;
      return true;
    },
  });
  const results = new Map<string, GoalOutcome>(),
    busy = new Set<string>(),
    uncertain = new Set<string>();
  const ready: Entry[] = [];
  const entries: Entry[] = tasks.map((task) => {
    const signal = AbortSignal.any(
      [options.signal, task.signal].filter((s): s is AbortSignal => !!s),
    );
    const entry: Entry = {
      task,
      signal,
      phase: "ready",
      generation: 0,
      cancel: () => {
        if (entry.phase !== "running" && entry.phase !== "done")
          finish(entry, { reason: "cancelled" });
      },
    };
    return entry;
  });
  let resolveAll!: () => void;
  const complete = new Promise<void>((resolve) => {
    resolveAll = resolve;
  });

  function move(e: Entry, op: (typeof transitions)[number]["op"]) {
    const next = evaluateTableTransition(transitions, e.phase, op, undefined);
    if (!next.ok) throw new Error(next.reason);
    e.phase = next.next;
  }

  function finish(e: Entry, outcome: Omit<GoalOutcome, "generations">) {
    move(e, "finish");
    e.signal.removeEventListener("abort", e.cancel);
    try {
      e.close?.();
    } catch (error) {
      outcome = { reason: "unsubscribe_failed", error };
    }
    results.set(e.task.id, {
      ...outcome,
      generations: e.generation,
      ...(e.observed ? { observed: e.observed } : {}),
    });
    queueMicrotask(pump);
  }

  function park(e: Entry, source: Source, deadline: number, version: number) {
    move(e, "wait");
    const generation = ++e.generation;
    const current = () => e.phase === "waiting" && e.generation === generation;
    const wake = () => {
      if (!current()) return;
      move(e, "wake");
      const close = e.close;
      delete e.close;
      try {
        close?.();
      } catch (error) {
        finish(e, { reason: "unsubscribe_failed", error });
        return;
      }
      ready.push(e);
      queueMicrotask(pump);
    };
    // A synchronous notification must not escape before the disposer is installed.
    const unsubscribe = source.subscribe((v) => {
      if (v > version) queueMicrotask(wake);
    });
    if (typeof unsubscribe !== "function")
      throw new TypeError("missing unsubscribe");
    if (!current()) {
      unsubscribe();
      return;
    }
    const timer = setTimeout(wake, Math.max(0, deadline - Date.now()));
    source.failed?.addEventListener("abort", wake, { once: true });
    e.close = () => {
      clearTimeout(timer);
      source.failed?.removeEventListener("abort", wake);
      unsubscribe();
    };
    const latest = source.read();
    readBit(latest);
    if (latest.version > version || source.failed?.aborted) wake();
  }

  async function execute(e: Entry) {
    const { task, signal } = e;
    const ctx: Context = { effects: new Set(effects), signal, sharedBudget };
    if (task.wait) {
      const { source, deadline } = task.wait;
      const fact = source.read();
      const value = readBit(fact);
      if (e.observed && fact.version < e.observed.version)
        throw new Error("regressed observation");
      e.observed = ctx.observed = fact;
      if (signal.aborted) return finish(e, { reason: "cancelled" });
      const at = fact.observedAt;
      if (
        at !== undefined &&
        (!Number.isSafeInteger(at) || at < 0 || at > Date.now())
      )
        throw new Error("invalid timestamp");
      if (
        Date.now() >= deadline &&
        (value !== 1 || at === undefined || at > deadline)
      )
        return finish(e, { reason: "deadline" });
      if (value !== 1) {
        if (source.failed?.aborted)
          return finish(e, {
            reason: "producer_failed",
            error: source.failed.reason,
          });
        if (!remaining) return finish(e, { reason: "budget" });
        return park(e, source, deadline, fact.version);
      }
    }
    if (task.guard && readBit(task.guard(ctx)) !== 1)
      return finish(e, { reason: "guard" });
    if (signal.aborted) return finish(e, { reason: "cancelled" });
    let result: Result | ContinueAt;
    try {
      result = await task.run(ctx);
    } catch (error) {
      if (task.resource) uncertain.add(task.resource);
      return finish(e, { reason: "error", error });
    }
    if (result.kind === "continue") {
      if (signal.aborted) return finish(e, { reason: "cancelled" });
      validateWait(result.wait);
      if (typeof result.resume !== "function")
        throw new Error("missing continuation");
      e.task = { ...task, wait: result.wait, run: result.resume };
      delete e.observed;
      move(e, "continue");
      ready.push(e);
      return;
    }
    const audit: { receipt?: unknown } = {};
    if (result.kind === "uncertain") {
      audit.receipt = result.receipt;
      if (task.resource) uncertain.add(task.resource);
      if (!task.reconcile || signal.aborted)
        return finish(e, { reason: "uncertain", result });
      try {
        result = await task.reconcile({
          ...ctx,
          effects: new Set(),
          receipt: result.receipt,
        });
        if (result.kind === "fixed" && readBit(result) !== null) {
          if (task.resource) uncertain.delete(task.resource);
          return finish(e, {
            reason: signal.aborted ? "cancelled" : "effect_reconciled",
            result,
            ...audit,
          });
        }
      } catch (error) {
        return finish(e, { reason: "reconciliation_failed", error, ...audit });
      }
    }
    const value = readBit(result);
    const reason =
      result.kind === "model" || result.kind === "combined"
        ? "unverified"
        : value === 1
          ? "verified"
          : value === 0
            ? "unsatisfied"
            : result.kind;
    finish(e, {
      reason: signal.aborted ? "cancelled" : reason,
      result,
      ...audit,
    });
  }

  function pump() {
    if (results.size === entries.length) {
      resolveAll();
      return;
    }
    for (const e of entries) {
      if (!remaining && e.phase === "waiting") {
        finish(e, { reason: "budget" });
        continue;
      }
      if (e.phase !== "ready" || ready.includes(e)) continue;
      if (e.signal.aborted) {
        finish(e, { reason: "cancelled" });
        continue;
      }
      const { after } = e.task;
      if (after) {
        const inputs = after.ids.map((id): Reading => {
          const r = results.get(id),
            ref = { version: 0, evidence: id };
          return r
            ? { ...ref, kind: "fixed", value: r.reason === "verified" ? 1 : 0 }
            : { ...ref, kind: "missing" };
        });
        const joined = readBit(check(after.op, inputs));
        if (joined === null) continue;
        if (!joined) {
          finish(e, { reason: "dependency" });
          continue;
        }
      }
      ready.push(e);
    }
    while (active < slots) {
      const index = ready.findIndex(
        (e) => !e.task.resource || !busy.has(e.task.resource),
      );
      if (index < 0) break;
      const e = ready.splice(index, 1)[0]!;
      if (e.phase !== "ready") continue;
      const key = e.task.resource;
      if (key && uncertain.has(key)) {
        finish(e, { reason: "uncertain_resource" });
        continue;
      }
      if (!sharedBudget.take()) {
        finish(e, { reason: "budget" });
        continue;
      }
      active++;
      if (key) busy.add(key);
      move(e, "start");
      execute(e)
        .catch((error) => finish(e, { reason: "error", error }))
        .finally(() => {
          if (key) busy.delete(key);
          active--;
          pump();
        });
    }
  }
  for (const e of entries)
    e.signal.addEventListener("abort", e.cancel, { once: true });
  pump();
  await complete;
  return results;
}
