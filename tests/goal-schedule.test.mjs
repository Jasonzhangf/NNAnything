import { test } from "node:test";
import assert from "node:assert/strict";
import { check, branch, scheduleGoals, recursiveStep } from "nnanything";
import { completionAdapter } from "./recursive-goal-fixtures.mjs";

const bit = (value, version = 0) => ({
  kind: "fixed",
  value,
  version,
  evidence: "observation",
});
const missing = { kind: "missing", version: 0, evidence: "no observation" };
const done = () => bit(1);
const schedule = (tasks, options = {}) =>
  scheduleGoals(tasks, { slots: 1, budget: 20, effects: [], ...options });
function source() {
  const listeners = new Set();
  let current = bit(0);
  return {
    key: "result",
    read: () => current,
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    publish(reading) {
      current = reading;
      for (const fn of [...listeners]) fn(reading.version);
    },
    listeners,
  };
}
const wait = (s, ms = 2000) => ({ source: s, deadline: Date.now() + ms });

test("CHECK and BRANCH keep raw prediction, invalid evidence and numeric zero distinct", () => {
  const model = { ...bit(1), kind: "model", prediction: 0.82 };
  const routes = { then: "take", else: "skip", unknown: "stop" };
  assert.equal(branch(check("AND", [model, bit(1)]), routes), "take");
  assert.equal(check("AND", [model, bit(1)]).inputs[0].prediction, 0.82);
  for (const kind of ["missing", "conflict", "expired"]) {
    const invalid = { ...missing, kind };
    assert.equal(branch(check("NOT", [invalid]), routes), "stop");
    assert.equal(branch(check("AND", [invalid, bit(0)]), routes), "skip");
    assert.equal(branch(check("OR", [invalid, model]), routes), "take");
  }
  assert.equal(branch(bit(0), routes), "skip");
  assert.throws(() => branch(bit(0.5), routes));
  assert.throws(() => check("AND", []));
  assert.throws(() => branch(missing, { then: 1, else: 0 }));
});

test("one slot: waiting releases resource, OR proceeds, AND requires actual recursive completion", async () => {
  const s = source(),
    order = [];
  const { request, deps, fixture } = completionAdapter();
  const run = recursiveStep(request, deps);
  const result = await schedule(
    [
      {
        id: "A",
        resource: "tab",
        wait: wait(s),
        run() {
          order.push("A");
          return done();
        },
      },
      {
        id: "B",
        resource: "tab",
        run(ctx) {
          order.push("B");
          return run(ctx);
        },
      },
      {
        id: "C",
        after: { op: "AND", ids: ["A", "B"] },
        run() {
          order.push("C");
          return done();
        },
      },
      {
        id: "D",
        after: { op: "OR", ids: ["A", "B"] },
        run() {
          order.push("D");
          s.publish(bit(1, 1));
          s.publish(bit(1, 1));
          return done();
        },
      },
    ],
    { effects: [...deps.grantedEffects] },
  );
  assert.deepEqual(order, ["B", "D", "A", "C"]);
  assert.equal(result.get("C").reason, "verified");
  assert.equal(fixture.calls.executeAtomic, 1);
  assert.equal(s.listeners.size, 0);
});

test("subscribe gap, stale wake and withdrawal require another observation", async () => {
  const s = source(),
    subscribe = s.subscribe;
  let n = 0,
    old;
  s.subscribe = (fn) => {
    if (++n === 1) {
      old = fn;
      s.publish(bit(1, 1));
    } else {
      old(10);
      queueMicrotask(() => s.publish(bit(1, 3)));
    }
    return subscribe(fn);
  };
  const result = await schedule([
    { id: "A", wait: wait(s), run: done },
    {
      id: "B",
      run() {
        s.publish(bit(0, 2));
        return done();
      },
    },
  ]);
  assert.equal(result.get("A").observed.version, 3);
  assert.equal(n, 2);
  assert.equal(s.listeners.size, 0);
});

test("deadline, cancellation, impossible join and invalid graph", async () => {
  const s = source(),
    controller = new AbortController();
  const r = await schedule([
    { id: "A", wait: wait(s, 20), run: done },
    { id: "B", signal: controller.signal, wait: wait(s), run: done },
    { id: "C", after: { op: "AND", ids: ["B"] }, run: done },
    {
      id: "D",
      run() {
        controller.abort();
        return done();
      },
    },
  ]);
  assert.deepEqual(
    ["A", "B", "C"].map((k) => r.get(k).reason),
    ["deadline", "cancelled", "dependency"],
  );
  assert.equal(s.listeners.size, 0);
  await assert.rejects(
    schedule([{ id: "a", after: { op: "OR", ids: ["a"] }, run: done }]),
    /cycle/,
  );
  await assert.rejects(
    schedule([{ id: "a", wait: { deadline: 1 }, run: done }]),
    /source/,
  );
});

test("parallel work, shared resource exclusion and uncertain effects never replay", async () => {
  const gate = Promise.withResolvers(),
    order = [];
  const result = await schedule(
    [
      {
        id: "a",
        resource: "tab",
        async run() {
          order.push("a");
          await gate.promise;
          order.push("released");
          return done();
        },
      },
      {
        id: "b",
        resource: "tab",
        run() {
          order.push("b");
          return done();
        },
      },
      {
        id: "c",
        run() {
          order.push("c");
          gate.resolve();
          return { kind: "uncertain", receipt: "sent" };
        },
        reconcile({ effects, receipt }) {
          assert.equal(effects.size, 0);
          assert.equal(receipt, "sent");
          order.push("read");
          return missing;
        },
      },
    ],
    { slots: 2 },
  );
  assert.equal(order[0], "a");
  assert.ok(order.indexOf("c") < order.indexOf("released"));
  assert.ok(order.indexOf("released") < order.indexOf("b"));
  assert.equal(order.filter((k) => k === "c").length, 1);
  assert.equal(order.filter((k) => k === "read").length, 1);
  assert.equal(result.get("c").reason, "missing");
});

test("only timestamped pre-deadline success survives a delayed check", async () => {
  const s = source(),
    deadline = Date.now() - 5;
  for (const [observedAt, expected] of [
    [deadline - 1, "verified"],
    [deadline + 1, "deadline"],
    [undefined, "deadline"],
  ]) {
    s.publish({ ...bit(1, 1), observedAt });
    const r = await schedule([
      { id: "one", wait: { source: s, deadline }, run: done },
    ]);
    assert.equal(r.get("one").reason, expected);
  }
});

test("producer failure, unknown resource and exhausted budget are terminal", async () => {
  const s = source(),
    failure = new AbortController();
  s.failed = failure.signal;
  const r = await schedule([
    { id: "wait", wait: wait(s), run: done },
    {
      id: "fail",
      resource: "tab",
      run() {
        failure.abort("closed");
        return { kind: "uncertain", receipt: "sent" };
      },
    },
    { id: "again", resource: "tab", run: done },
    { id: "denied", guard: () => missing, run: done },
    { id: "join", after: { op: "OR", ids: ["wait", "denied"] }, run: done },
  ]);
  assert.equal(r.get("wait").reason, "producer_failed");
  assert.equal(r.get("again").reason, "uncertain_resource");
  assert.equal(r.get("denied").reason, "guard");
  assert.equal(r.get("join").reason, "dependency");
  assert.equal(s.listeners.size, 0);
  const reduced = await schedule(
    [
      { id: "one", run: done },
      { id: "two", run: done },
    ],
    { budget: 1 },
  );
  assert.equal(reduced.get("two").reason, "budget");
  const { request, deps, fixture } = completionAdapter();
  deps.grantedEffects.add("fixture.write");
  deps.enabledSkills[0].requiredEffects = ["fixture.write"];
  deps.enabledSkills[0].allowedEffects = ["fixture.write"];
  const denied = await schedule([
    { id: "recursive", run: recursiveStep(request, deps) },
  ]);
  assert.notEqual(denied.get("recursive").reason, "verified");
  assert.equal(fixture.calls.executeAtomic, 0);
  const allowed = await schedule(
    [{ id: "recursive", run: recursiveStep(request, deps) }],
    { effects: ["fixture.write"] },
  );
  assert.equal(allowed.get("recursive").reason, "verified");
  assert.equal(fixture.calls.executeAtomic, 1);
});

test("a continuation releases the same tab and rechecks its binding without repeating the first action", async () => {
  const s = source(),
    actions = [];
  let valid = 1;
  const r = await schedule([
    {
      id: "post",
      resource: "page",
      guard: () => bit(valid),
      run() {
        actions.push("sent");
        return {
          kind: "continue",
          wait: wait(s),
          resume() {
            actions.push("unexpected");
            return done();
          },
        };
      },
    },
    {
      id: "other",
      resource: "page",
      run() {
        valid = 0;
        s.publish(bit(1, 2));
        return done();
      },
    },
  ]);
  assert.equal(r.get("post").reason, "guard");
  assert.deepEqual(actions, ["sent"]);
});

test("model decisions never verify a task or resolve an uncertain write", async () => {
  const predict = () => ({ ...bit(1), kind: "model", prediction: 0.99 });
  const r = await schedule([
    { id: "a", run: predict },
    { id: "b", after: { op: "AND", ids: ["a"] }, run: done },
    {
      id: "c",
      resource: "page",
      run: () => ({ kind: "uncertain", receipt: "post" }),
      reconcile: predict,
    },
    { id: "d", resource: "page", run: done },
  ]);
  assert.equal(r.get("b").reason, "dependency");
  assert.equal(r.get("d").reason, "uncertain_resource");
});
test("recursive goals charge transitions to the same root budget", async () => {
  const tasks = ["a", "b"].map((id) => {
    const { request, deps } = completionAdapter();
    return { id, run: recursiveStep(request, deps) };
  });
  const r = await schedule(tasks, { slots: 2, budget: 4 });
  const used = [...r.values()].reduce(
    (n, o) => n + (o.result?.report?.budgetUsed.transitionsUsed ?? 0),
    0,
  );
  assert.equal(used, 2);
  assert.ok([...r.values()].every((o) => o.reason !== "verified"));
});

test("reconciling a confirmed effect does not verify the task goal", async () => {
  const r = await schedule([
    {
      id: "write",
      resource: "tab",
      run: () => ({ kind: "uncertain", receipt: "sent" }),
      reconcile: done,
    },
    { id: "dependent", after: { op: "AND", ids: ["write"] }, run: done },
    { id: "independent", resource: "tab", run: done },
  ]);
  assert.equal(r.get("dependent").reason, "dependency");
  assert.equal(r.get("independent").reason, "verified");
  assert.equal(r.get("write").receipt, "sent");
});

test("combined evidence cannot be forged or changed after CHECK", async () => {
  const input = bit(0);
  const condition = check("AND", [input, bit(1)]);
  const forged = { ...condition, value: 1 };
  let calls = 0;
  const r = await schedule([{ id: "write", guard: () => forged, run() { calls++; return done(); } }]);
  assert.equal(calls, 0);
  assert.equal(r.get("write").reason, "error");
  input.value = 1;
  assert.equal(condition.inputs[0].value, 0);
  assert.throws(() => branch({ ...condition, inputs: [] }, {then:1,else:0,unknown:null}));
});

test("a reused source object cannot rewrite a parked observation without a new version", async () => {
  const s = source();
  const shared = s.read();
  let writes = 0;
  const r = await schedule([
    {id:"waiting",wait:wait(s,1000),run(){ writes++; return done(); }},
    {id:"publisher",run(){
      shared.value = 1;
      for (const notify of s.listeners) notify(1);
      return done();
    }},
  ]);
  assert.equal(writes,0);
  assert.equal(r.get("waiting").reason,"error");
  assert.equal(r.get("waiting").observed.value,0);
  assert.equal(s.listeners.size,0);
});

test("a failed producer cannot release a write with a cached positive observation", async () => {
  const s = source(), failed = new AbortController();
  s.failed = failed.signal;
  s.publish(bit(1,1));
  failed.abort("closed");
  let writes = 0;
  const r = await schedule([{id:"write",wait:wait(s),run(){ writes++; return done(); }}]);
  assert.equal(writes,0);
  assert.equal(r.get("write").reason,"producer_failed");
  assert.equal(r.get("write").error,"closed");
});

test("a malformed result after dispatch leaves the resource uncertain", async () => {
  let writes = 0;
  const r = await schedule([
    {id:"write",resource:"tab",run:()=>bit(0.5)},
    {id:"again",resource:"tab",run(){ writes++; return done(); }},
    {id:"other",resource:"other",run:done},
  ]);
  assert.equal(writes,0);
  assert.equal(r.get("write").reason,"error");
  assert.equal(r.get("again").reason,"uncertain_resource");
  assert.equal(r.get("other").reason,"verified");
});

test("replayed nested evidence keeps unknown and rejects cycles", () => {
  const routes = {then:1,else:0,unknown:null};
  const nested = check("OR",[bit(0),check("NOT",[missing])]);
  assert.equal(branch(structuredClone(nested),routes),null);
  const forged = structuredClone(nested);
  forged.inputs[1].value = 1;
  assert.throws(() => branch(forged,routes),/inconsistent/);
  const cycle = {...nested,inputs:[]};
  cycle.inputs.push(cycle);
  assert.throws(() => branch(cycle,routes),/cyclic/);
});

test("a subscription-gap read advances the version floor before a queued wake", async () => {
  const s = source();
  const subscribe = s.subscribe;
  s.subscribe = fn => {
    s.publish(bit(1,3));
    return subscribe(fn);
  };
  let writes = 0;
  const r = await schedule([
    {id:"read",wait:wait(s),run(){ writes++; return done(); }},
    {id:"other",run(){s.publish(bit(1,2));return done();}},
  ]);
  assert.equal(writes,0);
  assert.match(r.get("read").error.message,/regressed observation/);
  assert.equal(r.get("read").observed.version,3);
  assert.equal(s.listeners.size,0);
});

test("synchronous results are captured before another slot mutates the producer's object", async () => {
  const shared = bit(0);
  let writes = 0;
  const r = await schedule([
    {id:"first",run:()=>shared},
    {id:"other",run(){shared.value=1;return done();}},
    {id:"write",after:{op:"AND",ids:["first"]},run(){writes++;return done();}},
  ],{slots:2});
  assert.equal(writes,0);
  assert.equal(r.get("first").reason,"unsatisfied");
  assert.equal(r.get("first").result.value,0);
  assert.equal(r.get("write").reason,"dependency");
});
