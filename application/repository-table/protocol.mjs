import { request } from "node:http";

export const requestLogTimeoutMs = 10000;
// Leave time for normal service work and the bounded audit write before returning.
export const replyTimeoutMs = 5000 + requestLogTimeoutMs;

export const endpoints = Object.freeze({
  ensure: { method: "POST", path: "/v1/ensure" },
  status: { method: "GET", path: "/v1/status" },
  query: { method: "GET", path: "/v1/query" },
  stop: { method: "POST", path: "/v1/stop" },
  forget: { method: "POST", path: "/v1/forget" },
});

export const queryOptions = Object.freeze({
  file: "string", object: "string", kind: "string", evidence: "string",
  from: "string", to: "string", depth: "string", current: "boolean", candidates: "boolean",
  version: "string", limit: "string", offset: "string",
});

export function call(socketPath, operation, parameters = {}, relatedRunId) {
  const route = endpoints[operation];
  const search = new URLSearchParams(parameters).toString();
  const path = route.path + (search ? "?" + search : "");
  return new Promise((resolve, reject) => {
    const headers = relatedRunId ? { "x-nn-code-request-id": relatedRunId } : undefined;
    const pending = request({ socketPath, method: route.method, path, headers, agent: false }, response => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", chunk => { body += chunk; });
      response.on("error", reject);
      response.on("end", () => {
        try {
          resolve({ status: response.statusCode, body: JSON.parse(body) });
        } catch (error) {
          reject(error);
        }
      });
    });
    pending.setTimeout(replyTimeoutMs, () => pending.destroy(new Error("Index API response timed out")));
    pending.on("error", reject);
    pending.end();
  });
}

export const isOffline = error => error.code === "ENOENT" || error.code === "ECONNREFUSED";

export const tableExitCode = status => status === 409 ? 2 : status >= 400 ? 4 : 0;
