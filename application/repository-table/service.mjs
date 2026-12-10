import { fork } from "node:child_process";
import { watch } from "node:fs";
import { lstat, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { evaluateTableTransition } from "../../dist/core/table-engine.js";
import { endpoints, replyTimeoutMs, tableExitCode } from "./protocol.mjs";
import { beginRequest, finishRequest, tableRunId } from "./request-log.mjs";
import { indexView, queryRequest } from "./query.mjs";

// @table:transitions object=RepositoryTable module=repository-table initial=offline terminal=stopped
const TRANSITIONS = Object.freeze([
  { from: "offline", op: "first", to: "building" },
  { from: "offline", op: "resume", to: "updating" },
  { from: "building", op: "check", to: "building" },
  { from: "updating", op: "check", to: "updating" },
  { from: "ready", op: "check", to: "ready" },
  { from: "first_failed", op: "check", to: "building" },
  { from: "update_failed", op: "check", to: "updating" },
  { from: "building", op: "changing", to: "building" },
  { from: "updating", op: "changing", to: "updating" },
  { from: "ready", op: "changing", to: "updating" },
  { from: "first_failed", op: "changing", to: "first_failed" },
  { from: "update_failed", op: "changing", to: "update_failed" },
  { from: "building", op: "settled", to: "ready" },
  { from: "updating", op: "settled", to: "ready" },
  { from: "ready", op: "settled", to: "ready" },
  { from: "building", op: "fault", to: "first_failed" },
  { from: "updating", op: "fault", to: "update_failed" },
  { from: "ready", op: "fault", to: "update_failed" },
  { from: "first_failed", op: "fault", to: "first_failed" },
  { from: "update_failed", op: "fault", to: "update_failed" },
  { from: "building", op: "stop", to: "stopped" },
  { from: "updating", op: "stop", to: "stopped" },
  { from: "ready", op: "stop", to: "stopped" },
  { from: "first_failed", op: "stop", to: "stopped" },
  { from: "update_failed", op: "stop", to: "stopped" },
]);

const publicState = { first_failed: "failed", update_failed: "failed" };
const reconcileMs = 5000;
const contentReconcileMs = 60000;
const batchDelayMs = 120;

async function loadSnapshot(path) {
  try {
    const value = JSON.parse(await readFile(path, "utf8"));
    if (value.schema !== 1) throw new Error("Unsupported repository-table snapshot version");
    return value;
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

export async function serve({ repo, identity, workspace, socket, store }) {
  const temp = store + ".pending";
  let snapshot = await loadSnapshot(store);
  let query = snapshot && indexView(snapshot);
  let state = "offline";
  let phase = "queued";
  let error = null;
  let pending = true;
  let full = false;
  let lastAudit = Date.now();
  let timer;
  let watcher;
  let window;
  let running = null;
  let sequence = snapshot?.inputVersion ?? 0;
  let observed = sequence;
  let active = sequence + 1;
  let stopping = false;
  let waiting = [];
  const unpublished = new Set();
  let workerFault = false;
  let closing;
  let unstableBatches = 0;
  let ignored = new Set();
  let invalidations = 0;
  let publishing;
  let closingListener;

  function transition(op) {
    const result = evaluateTableTransition(TRANSITIONS, state, op);
    if (!result.ok) throw new Error(result.reason);
    state = result.next;
  }
  transition(snapshot ? "resume" : "first");

  function status() {
    return {
      workspace, repo, socket, task: workspace + ":" + active, status: publicState[state] ?? state, phase,
      version: snapshot?.version ?? null, observedInputVersion: observed,
      publishedInputVersion: snapshot?.inputVersion ?? null,
      builtAt: snapshot?.builtAt ?? null, changes: snapshot?.changes ?? null,
      coverage: snapshot?.manifest ? { files: Object.keys(snapshot.manifest.files).length } : null,
      pendingPaths: [...unpublished].slice(0, 1000), pendingPathCount: unpublished.size,
      observedFileEvents: invalidations, error,
    };
  }

  const worker = fork(new URL("./build-worker.mjs", import.meta.url), {
    detached: true, serialization: "advanced", stdio: ["ignore", "ignore", "inherit", "ipc"],
  });
  function enqueue({ immediate = false, verifyContents = false } = {}) {
    if (stopping || workerFault) return;
    pending = true;
    full ||= verifyContents;
    if (running || (window && !immediate)) return;
    clearTimeout(window);
    window = setTimeout(start, immediate ? 0 : batchDelayMs);
  }
  function start() {
    window = undefined;
    if (stopping || workerFault || running || !pending) return;
    transition("check");
    phase = "checking";
    pending = false;
    const checkContents = full || Date.now() - lastAudit >= contentReconcileMs;
    full = false;
    if (checkContents) lastAudit = Date.now();
    const observers = waiting;
    waiting = [];
    running = { observers, input: ++sequence, invalidations };
    worker.send({ type: "check", full: checkContents });
  }
  function failure(code, message) {
    transition("fault");
    phase = "idle";
    error = { code, message };
  }

  async function finish(message) {
    if (message.type === "policy") {
      ignored = new Set(message.skip);
      return;
    }
    if (message.type === "changing") {
      if (stopping) return;
      transition("changing");
      phase = "rebuilding";
      active = running.input;
      return;
    }
    const job = running;
    let settled = false;
    try {
      if (stopping || !job) return;
      if (message.type === "failure") {
        failure("INDEX_BUILD_FAILED", message.message);
        return;
      }
      if (message.type === "superseded") {
        transition("changing");
        for (const path of message.paths) unpublished.add(path);
        if (++unstableBatches >= 5) {
          failure("INPUT_UNSTABLE", "Workspace changed repeatedly during capture; the last published version is retained");
        } else {
          phase = "queued";
          pending = true;
        }
        return;
      }
      unstableBatches = 0;
      observed = job.input;
      if (message.type === "candidate") {
        const candidate = { ...message.snapshot, inputVersion: job.input };
        const candidateQuery = indexView(candidate);
        await writeFile(temp, JSON.stringify(candidate), { mode: 0o600, flag: "wx" });
        try {
          if (stopping) return;
          await rename(temp, store);
          snapshot = candidate;
          query = candidateQuery;
          if (!stopping) worker.send({ type: "published" });
        } finally {
          await rm(temp, { force: true });
        }
      }
      if (stopping) return;
      if (job.invalidations !== invalidations) {
        transition("changing");
        pending = true;
        phase = "queued";
        return;
      }
      transition("settled");
      phase = "idle";
      active = job.input;
      unpublished.clear();
      error = null;
      settled = true;
    } catch (reason) {
      if (!stopping) failure("INDEX_PUBLISH_FAILED", reason.message);
    } finally {
      running = null;
      job?.observers.forEach(resolve => resolve(settled));
      if (pending) enqueue();
    }
  }

  function invalidate(path, verifyContents = false) {
    if (stopping || workerFault) return;
    if (path) unpublished.add(path);
    invalidations += 1;
    transition("changing");
    if (!running) phase = "queued";
    enqueue({ verifyContents });
  }

  function monitor() {
    if (watcher || stopping) return;
    try {
      watcher = watch(repo, { recursive: true }, (_event, path) => {
        if (!path || path.startsWith(".tables/") || !path.split("/").some(part => ignored.has(part))) invalidate(path);
      });
      watcher.on("error", () => {
        watcher.close();
        watcher = undefined;
        invalidate(undefined, true);
      });
    } catch {
      // Periodic reconciliation remains active and reports real input errors.
      watcher = undefined;
    }
  }

  function currentCheck() {
    if (workerFault || stopping) return Promise.resolve();
    return new Promise(resolve => {
      const timeout = setTimeout(() => resolve(false), 350);
      waiting.push(value => { clearTimeout(timeout); resolve(value); });
      enqueue({ immediate: true });
    });
  }

  const operations = {
    ensure: (_url, respond) => {
      enqueue({ immediate: true });
      return respond(200, status());
    },
    status: (_url, respond) => respond(200, { ...status(), monitoring: watcher ? "watching" : "reconciling" }),
    query: async (url, respond) => {
      let options;
      try {
        options = queryRequest(url.searchParams);
      } catch (reason) {
        return respond(400, { code: "QUERY_INVALID", message: reason.message });
      }
      let checked = false;
      if (options.current) {
        await currentCheck().then(value => { checked = value === true; });
      }
      const receipt = status();
      if (!query || (options.current && (receipt.status !== "ready" || !checked))) {
        return respond(409, { ...receipt, code: receipt.status === "failed" ? "INDEX_FAILED" : "CURRENT_PENDING" });
      }
      if (options.version !== null && options.version !== receipt.version) {
        return respond(409, { ...receipt, code: "VERSION_EXPIRED", requestedVersion: options.version });
      }
      return respond(200, { ...receipt, ...query(options) });
    },
    stop: (_url, respond) => shutdown(false, respond),
    forget: (_url, respond) => shutdown(true, respond),
  };
  const routes = new Map(Object.entries(endpoints).map(([op, route]) => [route.method + " " + route.path, operations[op]]));
  const connections = new Map();
  const server = createServer(async (req, res) => {
    const responses = connections.get(req.socket);
    responses.add(res);
    res.once("close", () => responses.delete(res));
    const relatedRunId = req.headers["x-nn-code-request-id"];
    const record = beginRequest("api", ["api", req.method ?? "", req.url ?? ""], {
      workspace, repo,
      ...(typeof relatedRunId === "string" && tableRunId.test(relatedRunId) ? { relatedRunId } : {}),
    });
    const respond = async (httpStatus, body) => {
      const receipt = await finishRequest({ ...record, httpStatus }, tableExitCode(httpStatus), body);
      if (res.destroyed) return;
      const headers = { "Content-Type": "application/json; charset=utf-8" };
      if (stopping) headers.Connection = "close";
      res.writeHead(httpStatus, headers);
      res.end(JSON.stringify(receipt) + "\n");
    };
    let url;
    try {
      if (!req.url?.startsWith("/")) throw new Error("Expected a local request path");
      url = new URL("http://local" + req.url);
    } catch {
      return respond(400, { code: "REQUEST_PATH_INVALID" });
    }
    const run = routes.get(req.method + " " + url.pathname);
    if (stopping || !run || (url.pathname !== endpoints.query.path && url.search)) {
      return respond(404, { code: "ROUTE_UNAVAILABLE" });
    }
    try {
      await run(url, respond);
    } catch (reason) {
      await respond(500, { code: "TABLE_API_FAILED", message: reason.message });
    }
  });
  server.on("connection", socket => {
    connections.set(socket, new Set());
    socket.once("close", () => connections.delete(socket));
  });

  function finalize(forget) {
    if (closing) return closing;
    stopping = true;
    transition("stop");
    clearInterval(timer);
    clearTimeout(window);
    watcher?.close();
    waiting.forEach(resolve => resolve());
    waiting = [];
    closing = (async () => {
      await Promise.all([stopBuildProcess(), publishing]);
      await rm(temp, { force: true });
      if (forget) await rm(store, { force: true });
      return null;
    })().catch(reason => ({ code: forget ? "INDEX_FORGET_FAILED" : "INDEX_STOP_FAILED", message: reason.message }));
    return closing;
  }

  function closeListener() {
    closingListener ??= new Promise(resolve => {
      const deadline = setTimeout(() => server.closeAllConnections(), replyTimeoutMs);
      server.close(() => {
        clearTimeout(deadline);
        resolve();
      });
      // Release idle and unfinished HTTP connections while admitted requests write their receipts.
      for (const [socket, responses] of connections) {
        if (responses.size === 0) socket.destroy();
      }
    });
    return closingListener;
  }

  async function shutdown(forget, respond) {
    const cleaned = finalize(forget);
    const closed = closeListener();
    const failure = await cleaned;
    if (respond) {
      const terminal = { workspace, status: "stopped" };
      await respond(failure ? 500 : 200, failure ? { ...terminal, ...failure }
        : { ...terminal, operation: forget ? "forgotten" : "stopped" });
    }
    await closed;
  }

  function signalBuildGroup(signal) {
    if (!worker.pid) return "gone";
    try {
      process.kill(-worker.pid, signal);
      return "present";
    } catch (reason) {
      if (reason.code === "ESRCH") return "gone";
      // Darwin can report EPERM for a zero-signal probe while reaping the group.
      if (signal === 0 && reason.code === "EPERM") return "unobservable";
      throw reason;
    }
  }
  async function stopBuildProcess() {
    let observed = "present";
    for (const [signal, grace] of [["SIGTERM", 600], ["SIGKILL", 1500]]) {
      if (observed === "unobservable") break;
      if (signalBuildGroup(signal) === "gone") return;
      const deadline = Date.now() + grace;
      for (;;) {
        observed = signalBuildGroup(0);
        if (observed === "gone") return;
        if (Date.now() >= deadline) break;
        await delay(25);
      }
    }
    throw new Error(observed === "unobservable"
      ? "Index build process group exit could not be verified"
      : "Index build process group did not close in time");
  }
  worker.on("message", message => {
    const result = finish(message);
    if (message.type !== "policy" && message.type !== "changing") publishing = result;
  });
  function workerFailed(reason) {
    if (workerFault) return;
    workerFault = true;
    if (stopping) return;
    failure("INDEX_WORKER_FAILED", reason);
    running?.observers.forEach(resolve => resolve());
    running = null;
  }
  worker.on("error", reason => workerFailed(reason.message));
  worker.on("exit", (code, signal) => workerFailed("Index build process exited: " + (signal ?? code)));

  try {
    worker.send({ type: "initialize", repo, identity, snapshot });
    await rm(temp, { force: true });
    const existing = await lstat(socket).catch(reason => {
      if (reason.code !== "ENOENT") throw reason;
      return null;
    });
    if (existing && !existing.isSocket()) throw new Error("Index socket path contains a non-socket file");
    if (existing) await rm(socket);
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(socket, resolve);
    });
    process.once("SIGTERM", () => { void shutdown(false); });
    process.once("SIGINT", () => { void shutdown(false); });
    monitor();
    timer = setInterval(() => { monitor(); enqueue(); }, reconcileMs);
    enqueue({ immediate: true, verifyContents: true });
  } catch (reason) {
    await shutdown(false);
    throw reason;
  }
}
