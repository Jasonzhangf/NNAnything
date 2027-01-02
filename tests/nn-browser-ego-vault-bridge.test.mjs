import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const driver = readFileSync(new URL("../application/browser-runner/driver.mjs", import.meta.url), "utf8");

test("Ego bridge forwards the vault environment the SDK would drop", () => {
  // The Ego SDK child does not inherit custom environment variables, so the
  // parent must hand both vault inputs to the child through the bindings line.
  assert.match(
    driver,
    /stream\.write\(JSON\.stringify\(\{bindings,dedicated,vaultJson:process\.env\.NN_BROWSER_VAULT_JSON \?\? null,vaultFile:process\.env\.NN_BROWSER_VAULT_FILE \?\? null\}\)/,
  );
  assert.match(driver, /injectedVaultJson=bindings\.vaultJson \?\? null/);
  assert.match(driver, /injectedVaultFile=bindings\.vaultFile \?\? null/);
});

test("vault lookup prefers the process environment and falls back to the injected value", () => {
  const body = driver.match(/async function loadVaultMap\(\) \{[\s\S]*?\n\}/)[0];
  // Process environment stays authoritative when the driver runs without a bridge.
  assert.match(body, /const envJson = process\.env\.NN_BROWSER_VAULT_JSON \?\? injectedVaultJson;/);
  assert.match(body, /process\.env\.NN_BROWSER_VAULT_FILE \|\|/);
  assert.match(body, /injectedVaultFile \|\|/);
  // Missing vault material must stay empty rather than throw.
  assert.match(body, /rawObj = null;/);
});
