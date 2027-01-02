import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const driver = readFileSync(new URL("../application/browser-runner/driver.mjs", import.meta.url), "utf8");
// Scope-only regression: execute the actual serialized callback parameter and
// detail predicate. No browser, DOM fixture, network, profile or model is used.
const parameters = driver.match(/const snapshot = await page\.evaluate\(async \((\{[^\n]+\})\) => \{/)[1];
const predicate = driver.match(/const inDetailNow = ([^;]+);/)[1];
const classify = Function(parameters, "inModalNow", `return ${predicate};`);

test("RW3 serialized snapshot binds the supplied window-stack depth", () => {
  assert.match(driver, /stackDepthArg:windowStack\.length/);
  assert.equal(classify({ stackDepthArg: 1 }, false), false);
  assert.equal(classify({ stackDepthArg: 2 }, false), true);
  assert.equal(classify({ stackDepthArg: 1 }, true), true);
});

test("RW3 negative control reproduces the omitted-binding ReferenceError", () => {
  const unbound = Function(parameters.replace(/,\s*stackDepthArg(?=\})/, ""), "inModalNow", `return ${predicate};`);
  assert.throws(() => unbound({ stackDepthArg: 1 }, false), {
    name: "ReferenceError", message: "stackDepthArg is not defined",
  });
});
