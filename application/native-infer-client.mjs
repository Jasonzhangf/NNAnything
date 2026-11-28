import { execFileSync, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { resolve } from "node:path";

const DEFAULT_BIN_PATH = resolve(
  import.meta.dirname,
  "../dist/bin",
  process.platform === "win32" ? "nn-infer.exe" : "nn-infer",
);

/** Inspect metadata of a compiled .nnbin release model using the standalone native engine. */
export function inspectBinaryModel(modelBinPath, binPath = DEFAULT_BIN_PATH) {
  const out = execFileSync(binPath, ["--info", resolve(modelBinPath)], { encoding: "utf8" });
  return JSON.parse(out.trim());
}

/**
 * Connect to a running `nn-infer --http` REST API server via HTTP fetch.
 */
export function connectNativeInferHttpClient(baseUrl) {
  const base = baseUrl.replace(/\/+$/, "");

  async function requestJson(method, path, body) {
    const resp = await fetch(`${base}${path}`, {
      method,
      headers: body !== undefined ? { "content-type": "application/json" } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await resp.text();
    const parsed = JSON.parse(text);
    if (!resp.ok) {
      throw new Error(parsed.error || `HTTP ${resp.status} on ${path}`);
    }
    return parsed;
  }

  return {
    baseUrl: base,
    health() {
      return requestJson("GET", "/health");
    },
    listModels() {
      return requestJson("GET", "/v1/models");
    },
    async scoreOne(modelName, vector64) {
      const res = await requestJson("POST", `/v1/models/${encodeURIComponent(modelName)}/infer`, {
        input: vector64,
      });
      return res.score;
    },
    async scoreBatch(modelName, vectors64) {
      const res = await requestJson("POST", `/v1/models/${encodeURIComponent(modelName)}/infer`, {
        inputs: vectors64,
      });
      return res.scores;
    },
    decide(modelName, payload) {
      return requestJson("POST", `/v1/models/${encodeURIComponent(modelName)}/decide`, payload);
    },
  };
}

/**
 * Start a standalone Rust `nn-infer --http <host>:<port> <modelsDirOrFile>` REST API server.
 */
export async function startNativeInferHttpServer(modelsDirOrFile, options = {}) {
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 0;
  const binPath = options.binPath ?? DEFAULT_BIN_PATH;
  const target = resolve(modelsDirOrFile);

  const child = spawn(binPath, ["--http", `${host}:${port}`, target], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  const rl = createInterface({ input: child.stdout });
  let stderr = "";
  child.stderr.on("data", (c) => {
    stderr += c.toString("utf8");
  });

  const baseUrl = await new Promise((resolveUrl, rejectUrl) => {
    const onLine = (line) => {
      if (line.startsWith("LISTENING ")) {
        cleanup();
        resolveUrl(line.slice("LISTENING ".length).trim());
      }
    };
    const onExit = (code) => {
      cleanup();
      rejectUrl(new Error(`nn-infer --http exited early (${code}): ${stderr}`));
    };
    const cleanup = () => {
      rl.off("line", onLine);
      child.off("exit", onExit);
    };
    rl.on("line", onLine);
    child.on("exit", onExit);
  });

  const client = connectNativeInferHttpClient(baseUrl);
  return {
    ...client,
    close() {
      rl.close();
      child.kill();
    },
  };
}
