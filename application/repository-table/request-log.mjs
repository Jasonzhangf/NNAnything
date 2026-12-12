import { execFile } from "node:child_process";
import { randomInt } from "node:crypto";
import { isAbsolute, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { requestLogTimeoutMs } from "./protocol.mjs";

const binary = process.env.NN_CODE_TABLE_LOG_BIN
  ?? fileURLToPath(new URL("../../dist/bin/nn-code", import.meta.url));
export const tableRunId = /^nn-code-\d+-\d+$/;

const logDirectories = ["NN_CODE_HOME", "NN_CODE_LOG_DIR", "NN_CODE_SAMPLE_DIR"];
export function serviceLogEnvironment() {
  const cwd = process.cwd();
  const prefix = cwd.endsWith(sep) ? cwd : cwd + sep;
  // The filesystem resolves parent components after following any symbolic links.
  const bindings = logDirectories
    .filter(name => process.env[name] !== undefined)
    .map(name => {
      const value = process.env[name];
      return [name, isAbsolute(value) ? value : prefix + value];
    });
  return { ...process.env, ...Object.fromEntries(bindings) };
}

export function beginRequest(transport, args, context = {}) {
  const timestampMs = Date.now();
  const suffix = String(randomInt(2 ** 32)).padStart(10, "0");
  return {
    schema: "nnanything.nn-code.request-log.v1",
    runId: `nn-code-${timestampMs}-${process.pid}${suffix}`,
    timestampMs,
    cwd: process.cwd(),
    argv: ["table", ...args],
    transport,
    ...context,
  };
}

export async function finishRequest(request, exitCode, body) {
  const response = { ...body, runId: request.runId };
  const record = { ...request, exitCode, durationMs: Math.max(0, Date.now() - request.timestampMs) };
  const error = await new Promise(resolve => {
    const child = execFile(binary, ["__store-table-log"], { timeout: requestLogTimeoutMs }, (error, _stdout, stderr) => {
      resolve(error ? stderr.trim() || error.message : null);
    });
    child.stdin.on("error", () => { /* Child exit reports the write failure. */ });
    child.stdin.end(JSON.stringify({ request: record, response }));
  });
  if (!error) return response;
  const logError = { code: "LOG_WRITE_FAILED", message: error };
  process.stderr.write(`nn-code: LOG_WRITE_FAILED ${request.runId}: ${error}\n`);
  return { ...response, logError };
}
