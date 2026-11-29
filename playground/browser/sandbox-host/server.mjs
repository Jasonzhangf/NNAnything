#!/usr/bin/env node
import http from "node:http";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { SANDBOX_SCENARIOS, renderScenarioHtml } from "./scenarios.mjs";

/**
 * Starts a local HTTP Browser Sandbox serving replicated interactive scenarios
 * on `127.0.0.1` for deterministic `ego-browser` sampling and offline training.
 */
export async function startBrowserSandbox(options = {}) {
  const host = options.host || "127.0.0.1";
  const port = Number.isInteger(options.port) ? options.port : 0;
  const receipts = [];

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", `http://${host}`);

    if (req.method === "GET" && url.pathname === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, scenarios: SANDBOX_SCENARIOS }));
      return;
    }

    if (url.pathname === "/api/receipt") {
      if (req.method === "GET") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ receipts }));
        return;
      }
      if (req.method === "POST") {
        const chunks = [];
        for await (const ch of req) chunks.push(ch);
        let parsed = {};
        try {
          parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        } catch {
          parsed = { raw: Buffer.concat(chunks).toString("utf8") };
        }
        receipts.push({ ...parsed, receivedAt: new Date().toISOString() });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, count: receipts.length }));
        return;
      }
    }

    const html = renderScenarioHtml(url.pathname, url.searchParams);
    if (html) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(html);
      return;
    }

    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    res.end("Not found");
  });

  await new Promise((resolveReady, rejectReady) => {
    server.once("error", rejectReady);
    server.listen(port, host, () => resolveReady());
  });

  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : port;
  const baseUrl = `http://${host}:${actualPort}`;

  return {
    host,
    port: actualPort,
    baseUrl,
    scenarios: SANDBOX_SCENARIOS,
    getReceipts() {
      return [...receipts];
    },
    clearReceipts() {
      receipts.length = 0;
    },
    close() {
      if (typeof server.closeAllConnections === "function") server.closeAllConnections();
      return new Promise((resolveClose) => server.close(() => resolveClose()));
    },
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let port = 4173;
  const idx = process.argv.indexOf("--port");
  if (idx !== -1 && process.argv[idx + 1]) {
    port = Number(process.argv[idx + 1]);
  }
  const sandbox = await startBrowserSandbox({ port });
  console.log(JSON.stringify({ baseUrl: sandbox.baseUrl, scenarios: sandbox.scenarios }, null, 2));
  const shutdown = async () => {
    await sandbox.close();
    process.exit(0);
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}
