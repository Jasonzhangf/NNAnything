#!/usr/bin/env node
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdir, open, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { runCallBoundaryAudit } from "./audit.mjs";
import { bridge, worktreeBinding } from "./inputs.mjs";
import { call, endpoints, isOffline, queryOptions, replyTimeoutMs, tableExitCode } from "./protocol.mjs";
import { beginRequest, finishRequest, serviceLogEnvironment } from "./request-log.mjs";
import { databasePath, loadSnapshot } from "./storage.mjs";
import { indexView, queryRequest } from "./query.mjs";

const entry = fileURLToPath(import.meta.url);
const home = resolve(process.env.NN_CODE_TABLE_HOME ?? join(homedir(), ".nn-node/tables"));
const selectors = Object.fromEntries(Object.entries(queryOptions).map(([name, type]) => [name, { type }]));
const localOperations = new Map([
  ["audit", {
    options: { repo: { type: "string" }, rules: { type: "string" }, staged: { type: "boolean" }, strict: { type: "boolean" } },
    required: ["repo", "rules"],
    execute: runCallBoundaryAudit,
    error: "TABLE_AUDIT_INPUT_INVALID",
  }],
]);
const hasOperation = operation => localOperations.has(operation) || Object.hasOwn(endpoints, operation);
const help = [
  "Usage: nn-code table index <build|status|query|stop> --repo <git-worktree> [--db-path <sqlite>] [options]",
  "       nn-code table index <status|query|stop> --workspace <id> [options]",
  "       nn-code table audit --repo <git-worktree> --rules <repo-relative-json> [--staged] [--strict]",
  "",
  "All operations: --db-path <sqlite> (default: shared nn_code_state.sqlite3)",
  "query: --file <path> --object <name> --kind <type> --evidence <source>",
  "       --from <node> --to <node> --depth <1-20> --candidates",
  "       --limit <1-1000> --offset <index> --version <published-version>",
  "       --path <path> is accepted as an alias for --file",
  "stop preserves the last published version in the shared SQLite database.",
].join("\n");

async function privateDirectory(path) {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const info = await lstat(path);
  if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077)) {
    throw new Error("Index state must be an owner-only directory: " + path);
  }
}

async function connection(values) {
  let binding;
  if (values.repo) {
    binding = worktreeBinding(values.repo);
    const local = relative(binding.repo, home);
    if (!isAbsolute(local) && local !== ".." && !local.startsWith("../")) {
      throw new Error("NN_CODE_TABLE_HOME must be outside the indexed worktree");
    }
    binding.workspace = createHash("sha256").update(binding.identity).digest("hex").slice(0, 24);
  } else {
    binding = { workspace: values.workspace };
  }
  const dir = join(home, binding.workspace);
  const socket = join(dir, "server.sock");
  if (Buffer.byteLength(socket) > 100) throw new Error("Index socket path is too long; set a shorter NN_CODE_TABLE_HOME");
  const store = databasePath();
  return { ...binding, dir, socket, store, lock: join(store + ".index-locks", binding.workspace + ".lock") };
}

async function ensureService(binding, runId) {
  if (!binding.repo) throw new Error("build requires --repo");
  await privateDirectory(home);
  await privateDirectory(binding.dir);
  await privateDirectory(binding.store + ".index-locks");
  const logfile = join(binding.dir, "startup.log");
  let child;
  let exit;
  let spawnError;
  const startupDeadline = Date.now() + replyTimeoutMs;
  while (Date.now() < startupDeadline) {
    try {
      return await call(binding.socket, "build", {}, runId, binding.store);
    } catch (error) {
      if (!isOffline(error)) throw error;
    }
    if (spawnError) throw spawnError;
    if (exit === 73) {
      const owner = JSON.parse(await readFile(binding.lock, "utf8"));
      if (owner.socket !== binding.socket) {
        throw new Error("Repository index writer is already active for this database and workspace");
      }
    }
    // Endpoint contention (74) waits for the same API to identify its store;
    // a matching store reuses it, a different store is rejected before routing.
    if (exit !== undefined && exit !== 73 && exit !== 74) {
      const log = await readFile(logfile, "utf8");
      throw new Error("Index service exited (" + exit + "): " + log.slice(-2000).trim());
    }
    if (!child) {
      const log = await open(logfile, "a", 0o600);
      try {
        exit = undefined;
        child = spawn("python3", ["-B", bridge, "serve", binding.lock, process.execPath, entry, "__serve", JSON.stringify(binding)], {
          cwd: binding.dir, env: serviceLogEnvironment(), detached: true, stdio: ["ignore", log.fd, log.fd],
        });
        child.on("error", reason => { spawnError = reason; });
        child.on("exit", code => { exit = code; });
        child.unref();
      } finally {
        await log.close();
      }
    }
    await setTimeout(35);
  }
  throw new Error("Timed out waiting for the index API to listen");
}

async function waitForStop(socket, store) {
  const deadline = Date.now() + 50000;
  while (Date.now() < deadline) {
    try {
      await call(socket, "status", {}, undefined, store);
    } catch (error) {
      if (isOffline(error)) return;
      if (error.code !== "ECONNRESET" && error.code !== "EPIPE") throw error;
    }
    await setTimeout(70);
  }
  throw new Error("Timed out waiting for the index service to stop");
}

function output(body) {
  return new Promise((resolve, reject) => {
    process.stdout.write(JSON.stringify(body) + "\n", error => error ? reject(error) : resolve());
  });
}

function parseCommand(operation, args) {
  if (!hasOperation(operation)) throw new Error("Unknown table operation: " + operation);
  const local = localOperations.get(operation);
  const options = { "db-path": { type: "string" }, ...(local?.options ?? {
    repo: { type: "string" }, workspace: { type: "string" },
    ...(operation === "query" ? { ...selectors, path: { type: "string" } } : {}),
  }) };
  const parsed = parseArgs({ args, options, tokens: true });
  const seen = new Set();
  for (const token of parsed.tokens) {
    if (token.kind !== "option") continue;
    if (seen.has(token.name)) throw new Error("Duplicate option: --" + token.name);
    seen.add(token.name);
  }
  const { "db-path": dbPath, ...values } = parsed.values;
  if (dbPath !== undefined && !dbPath.trim()) throw new Error("--db-path must be nonempty");
  if (dbPath !== undefined) process.env.NN_CODE_DB_PATH = databasePath(dbPath);
  if (local) {
    const missing = local.required.filter(name => !values[name]);
    if (missing.length) throw new Error(operation + " requires " + missing.map(name => "--" + name).join(" and "));
    return values;
  }
  const { repo, workspace, path, ...parameters } = values;
  if (Boolean(repo) === Boolean(workspace)) throw new Error("Choose --repo or --workspace");
  if (operation === "build" && !repo) throw new Error("build requires --repo");
  if (workspace && !/^[0-9a-f]{24}$/.test(workspace)) throw new Error("Invalid workspace identifier");
  if (path !== undefined) {
    if (parameters.file !== undefined) throw new Error("Choose --file or --path");
    parameters.file = path;
  }
  return { repo, workspace, parameters };
}

const permissionErrors = new Set(["EPERM", "EACCES"]);
function operationFailure(error, operation, binding) {
  if (error.syscall === "connect" && permissionErrors.has(error.code)) {
    return { exit: 4, body: { code: "TABLE_SOCKET_ACCESS_DENIED", status: "denied",
      workspace: binding?.workspace, socket: binding?.socket, errno: error.code, syscall: error.syscall,
      message: error.message } };
  }
  if (binding && error.syscall === "connect" && isOffline(error)) {
    return { exit: operation === "stop" ? 0 : 2,
      body: { code: "TABLE_SERVICE_OFFLINE", workspace: binding.workspace, status: "offline" } };
  }
  const code = permissionErrors.has(error.code) ? "TABLE_STATE_ACCESS_DENIED"
    : operation === "build" && binding ? "TABLE_SERVICE_START_FAILED" : "TABLE_REQUEST_FAILED";
  return { exit: 4, body: { code, message: error.message,
    ...(error.code ? { errno: error.code } : {}), ...(error.path ? { path: error.path } : {}) } };
}

async function execute(operation, args, runId) {
  let command;
  try {
    command = parseCommand(operation, args);
  } catch (error) {
    return { exit: 4, body: { code: "TABLE_ARGUMENTS_INVALID", message: error.message } };
  }
  const local = localOperations.get(operation);
  if (local) {
    try {
      return await local.execute(command);
    } catch (error) {
      return { exit: 4, body: { code: local.error, status: "rejected", message: error.message } };
    }
  }
  let binding;
  try {
    binding = await connection(command);
    const reply = operation === "build"
      ? await ensureService(binding, runId) : await call(binding.socket, operation, command.parameters, runId, binding.store);
    if (operation === "stop" && reply.body.status === "stopped") {
      await waitForStop(binding.socket, binding.store);
    }
    const { runId: apiRunId, logError: apiLogError, ...body } = reply.body;
    return { exit: tableExitCode(reply.status), body: {
      ...body, ...(apiRunId ? { apiRunId } : {}), ...(apiLogError ? { apiLogError } : {}),
    } };
  } catch (error) {
    if (binding && error.syscall === "connect" && isOffline(error) && ["query", "status"].includes(operation)) {
      try {
        const snapshot = loadSnapshot(binding.store, binding.workspace);
        const receipt = {
          workspace: binding.workspace, repo: binding.repo, dbPath: binding.store, status: "offline",
          code: "TABLE_SERVICE_OFFLINE", version: snapshot?.version ?? null,
          builtAt: snapshot?.builtAt ?? null, publishedInputVersion: snapshot?.inputVersion ?? null,
        };
        if (snapshot && operation === "query") {
          const options = queryRequest(new URLSearchParams(command.parameters));
          if (options.version !== null && options.version !== snapshot.version) {
            return { exit: 2, body: { ...receipt, code: "VERSION_EXPIRED", requestedVersion: options.version } };
          }
          return { exit: 0, body: { ...receipt, ...indexView(snapshot)(options) } };
        }
        return { exit: 2, body: receipt };
      } catch (reason) {
        return operationFailure(reason, operation, binding);
      }
    }
    return operationFailure(error, operation, binding);
  }
}

async function main([operation, ...args]) {
  if (operation === "__serve") {
    process.umask(0o077);
    const { serve } = await import("./service.mjs");
    await serve(JSON.parse(args[0]));
    return 0;
  }
  if (operation === "index") [operation, ...args] = args;
  if (!operation || (operation === "--help" && args.length === 0)
    || (hasOperation(operation) && args.length === 1 && args[0] === "--help")) {
    process.stdout.write(help + "\n");
    return 0;
  }
  const request = beginRequest("cli", [operation, ...args]);
  const result = await execute(operation, args, request.runId);
  await output(await finishRequest(request, result.exit, result.body));
  return result.exit;
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  if (process.argv[2] === "__serve") console.error(error);
  else await output({ code: "TABLE_REQUEST_FAILED", message: error.message });
  process.exitCode = 4;
}
