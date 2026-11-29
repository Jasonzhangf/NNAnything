import test from "node:test";
import assert from "node:assert/strict";
import { SANDBOX_SCENARIOS } from "../playground/browser/sandbox-host/scenarios.mjs";
import { startBrowserSandbox } from "../playground/browser/sandbox-host/server.mjs";

test("browser sandbox host serves all replicated scenarios and records receipts", async () => {
  const sandbox = await startBrowserSandbox({ port: 0 });
  try {
    const healthRes = await fetch(`${sandbox.baseUrl}/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.ok, true);
    assert.deepEqual(health.scenarios, SANDBOX_SCENARIOS);

    for (const route of SANDBOX_SCENARIOS) {
      const res = await fetch(`${sandbox.baseUrl}${route}`);
      assert.equal(res.status, 200, `Expected 200 for ${route}`);
      const html = await res.text();
      assert.ok(html.includes("<!doctype html>"), `Expected HTML for ${route}`);
    }

    const postRes = await fetch(`${sandbox.baseUrl}/api/receipt`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ scenario: "/login", email: "sandbox@example.com" }),
    });
    assert.equal(postRes.status, 200);
    const receipts = sandbox.getReceipts();
    assert.equal(receipts.length, 1);
    assert.equal(receipts[0].scenario, "/login");
    assert.equal(receipts[0].email, "sandbox@example.com");

    sandbox.clearReceipts();
    assert.equal(sandbox.getReceipts().length, 0);
  } finally {
    await sandbox.close();
  }
});
