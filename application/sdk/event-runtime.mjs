/**
 * Event-driven node/operator & comparison-trigger runtime for `application/` apps.
 * Keeps goal-oriented nodes decoupled: events drive operators asynchronously,
 * operators report structured status, and watchers emit events on DOM/control/time transitions.
 */

function matchesTrigger(on, event) {
  if (typeof on === "function") return Boolean(on(event));
  if (Array.isArray(on)) return on.includes(event.type);
  return on === event.type;
}

/**
 * Creates an async event-driven app runner with guaranteed cleanup on completion or error.
 */
export function createEventDrivenApp(config = {}) {
  const operators = Array.isArray(config.operators) ? config.operators : [];
  const onStatus = typeof config.onStatus === "function" ? config.onStatus : null;
  const cleanup = typeof config.cleanup === "function" ? config.cleanup : null;
  const maxSteps = Number.isFinite(config.maxSteps) ? config.maxSteps : 200;

  const queue = [];
  const statusHistory = [];
  const outputs = {};
  let stopped = false;

  function report(entry) {
    const record = { ...entry, timestamp: new Date().toISOString() };
    statusHistory.push(record);
    if (onStatus) onStatus(record);
  }

  function emit(event) {
    if (!event || !event.type) {
      throw new Error("event.type is required");
    }
    queue.push({
      type: event.type,
      payload: event.payload ?? {},
      source: event.source ?? "app",
      timestamp: event.timestamp ?? new Date().toISOString(),
    });
  }

  function stop(reason = "stopped") {
    stopped = true;
    report({ operatorId: "runtime", eventType: "runtime.stop", status: "stopped", detail: reason });
  }

  async function run(initialEvents = []) {
    for (const ev of initialEvents) emit(ev);
    let steps = 0;

    try {
      while (!stopped && queue.length > 0 && steps < maxSteps) {
        const event = queue.shift();
        steps += 1;
        const matched = operators.filter((op) => matchesTrigger(op.on, event));
        if (matched.length === 0) {
          report({ operatorId: "runtime", eventType: event.type, status: "unhandled" });
          continue;
        }

        for (const op of matched) {
          if (stopped) break;
          report({ operatorId: op.id, eventType: event.type, status: "running" });
          try {
            const res = await op.run(event, {
              emit,
              stop,
              inferClient: config.inferClient ?? null,
              outputs,
            });
            if (res && res.output !== undefined) {
              outputs[op.id] = res.output;
            }
            if (Array.isArray(res?.nextEvents)) {
              for (const nextEv of res.nextEvents) emit(nextEv);
            }
            const opStatus = res?.status || "completed";
            report({
              operatorId: op.id,
              eventType: event.type,
              status: opStatus,
              detail: res?.detail,
            });
            if (opStatus === "stopped") {
              stopped = true;
              break;
            }
          } catch (err) {
            report({
              operatorId: op.id,
              eventType: event.type,
              status: "failed",
              detail: err?.message ?? String(err),
            });
            throw err;
          }
        }
      }
      return {
        stopped,
        steps,
        outputs,
        statusHistory,
      };
    } finally {
      if (cleanup) {
        await cleanup();
      }
    }
  }

  return { emit, stop, run, statusHistory, outputs };
}

// ---------------------------------------------------------------------------
// Comparison & Condition Watchers (对比触发器)
// ---------------------------------------------------------------------------

/**
 * Fires when page text/evidence matches `pattern` (optionally only on transition).
 */
export function createTextMatchWatcher({ id, pattern, eventType, field = "evidenceText", once = true }) {
  let fired = false;
  const rx = pattern instanceof RegExp ? pattern : new RegExp(String(pattern), "i");
  return {
    id,
    evaluate(prevSnap, currSnap) {
      if (once && fired) return null;
      const currText = String(currSnap?.[field] ?? "");
      const prevText = String(prevSnap?.[field] ?? "");
      const currHit = rx.test(currText);
      const prevHit = prevSnap ? rx.test(prevText) : false;
      if (currHit && (!once || !prevHit)) {
        fired = true;
        return {
          type: eventType,
          source: `watcher:${id}`,
          payload: { field, matchedText: currText.match(rx)?.[0] ?? "" },
        };
      }
      return null;
    },
  };
}

/**
 * Fires when a snapshot field changes compared to the previous observation.
 */
export function createSnapshotDiffWatcher({ id, field = "evidenceText", eventType }) {
  return {
    id,
    evaluate(prevSnap, currSnap) {
      if (!prevSnap) return null;
      if (prevSnap[field] !== currSnap?.[field]) {
        return {
          type: eventType,
          source: `watcher:${id}`,
          payload: { field, previous: prevSnap[field], current: currSnap?.[field] },
        };
      }
      return null;
    },
  };
}

/**
 * Fires when a target control kind (classified by `nn-infer` or pre-classified)
 * becomes visible/ready compared to the previous snapshot.
 */
export function createControlReadyWatcher({
  id,
  controlKind,
  eventType,
  modelName = "l2-auth-control",
  inferClient = null,
  once = true,
}) {
  let fired = false;
  return {
    id,
    async evaluate(prevSnap, currSnap, ctx = {}) {
      if (once && fired) return null;
      const client = ctx.inferClient || inferClient;
      let classified = Array.isArray(currSnap?.classifiedControls) ? currSnap.classifiedControls : null;
      if (!classified && client && Array.isArray(currSnap?.controls) && currSnap.controls.length > 0) {
        const res = await client.decide(modelName, { controls: currSnap.controls });
        classified = Array.isArray(res?.controls) ? res.controls : [];
      }
      const match = (classified || []).find((c) => c.kind === controlKind);
      if (!match) return null;
      const prevMatch = Array.isArray(prevSnap?.classifiedControls)
        ? prevSnap.classifiedControls.find((c) => c.kind === controlKind)
        : null;
      if (once && prevMatch) return null;
      fired = true;
      return {
        type: eventType,
        source: `watcher:${id}`,
        payload: { controlKind, control: match, classifiedControls: classified },
      };
    },
  };
}

/**
 * Fires when wall-clock time (`nowMs`) reaches `targetAtMs`.
 */
export function createTimeReachedWatcher({ id, targetAtMs, eventType, once = true }) {
  let fired = false;
  return {
    id,
    evaluate(_prevSnap, _currSnap, ctx = {}) {
      if (once && fired) return null;
      const nowMs = Number.isFinite(ctx.nowMs) ? ctx.nowMs : Date.now();
      if (nowMs >= targetAtMs) {
        fired = true;
        return {
          type: eventType,
          source: `watcher:${id}`,
          payload: { targetAtMs, triggeredAtMs: nowMs },
        };
      }
      return null;
    },
  };
}

/**
 * Evaluates all watchers against `(prevSnap, currSnap)` and returns emitted events.
 */
export async function evaluateWatchers(watchers, prevSnap, currSnap, ctx = {}) {
  const events = [];
  for (const w of watchers) {
    const ev = await w.evaluate(prevSnap, currSnap, ctx);
    if (ev) events.push(ev);
  }
  return events;
}

/**
 * State-machine barrier watcher for unordered parallel steps within a state:
 * Fires `transitionEvent` once every key in `requiredCompleted` is true AND
 * every anchor in `mustKeepPresent` is still present (appeared and not disappeared).
 */
export function createStateBarrierWatcher({
  id,
  requiredCompleted = [],
  mustKeepPresent = [],
  transitionEvent,
  once = true,
}) {
  let fired = false;
  return {
    id,
    evaluate(_prevSnap, currSnap) {
      if (once && fired) return null;
      const completed = currSnap?.completedSteps || {};
      const present = currSnap?.presentAnchors || {};
      const allDone = requiredCompleted.every((k) => Boolean(completed[k]));
      const anchorsValid = mustKeepPresent.every((k) => Boolean(present[k]));
      if (allDone && anchorsValid) {
        fired = true;
        return {
          type: transitionEvent,
          source: `barrier:${id}`,
          payload: { completedSteps: [...requiredCompleted], validAnchors: [...mustKeepPresent] },
        };
      }
      return null;
    },
  };
}

/**
 * Computes a randomized polling interval with a hard minimum floor
 * to avoid robotic fixed-interval bursts against servers.
 */
export function computeJitteredIntervalMs({
  baseMs = 5000,
  jitterRatio = 0.35,
  minMs = 2500,
  randomFn = Math.random,
} = {}) {
  const safeBase = Number.isFinite(baseMs) && baseMs >= 0 ? baseMs : 5000;
  const safeMin = Number.isFinite(minMs) && minMs >= 0 ? minMs : 2500;
  if (safeBase === 0 && safeMin === 0) return 0;
  const ratio = Math.min(0.8, Math.max(0, Number.isFinite(jitterRatio) ? jitterRatio : 0.35));
  const offset = (randomFn() * 2 - 1) * ratio;
  return Math.max(safeMin, Math.round(safeBase * (1 + offset)));
}
