import { randomUUID } from "node:crypto";
import { databasePath, recordRequest } from "./storage.mjs";

export const tableRunId = /^nn-code-[\w-]+$/;

export function serviceLogEnvironment() {
  return { ...process.env, NN_CODE_DB_PATH: databasePath() };
}

export function beginRequest(transport, args, context = {}) {
  return {
    schema: "nnanything.nn-code.repository-request.v1",
    runId: "nn-code-" + randomUUID(), timestampMs: Date.now(), cwd: process.cwd(),
    argv: ["table", ...args], transport, ...context,
  };
}

export async function finishRequest(request, exitCode, body) {
  const response = { ...body, runId: request.runId };
  try {
    recordRequest(databasePath(), { ...request, exitCode, durationMs: Date.now() - request.timestampMs }, response);
    return response;
  } catch (error) {
    const logError = { code: "LOG_WRITE_FAILED", message: error.message };
    process.stderr.write(`nn-code: LOG_WRITE_FAILED ${request.runId}: ${error.message}\n`);
    return { ...response, logError };
  }
}
