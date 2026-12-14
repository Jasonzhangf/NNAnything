import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const model = domain => readFileSync(resolve("dist/models", domain + "-policy.nnbin"));
function run(bin, args, input = "") {
  const res = spawnSync(resolve("dist/bin", bin), args, {
    input, encoding: "utf8", timeout: 15000, env: { ...process.env, NN_CODE_NO_AUTO_DAEMON: "1" }
  });
  assert.ifError(res.error);
  return res;
}
function sandbox(t) {
  const dir = mkdtempSync(join(tmpdir(), "nn-native-bind-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("nn-infer rejects invalid metadata and non-finite tensors", t => {
  const path = join(sandbox(t), "invalid.nnbin");
  for (const corrupt of [
    b => b.write("x", 28),
    b => b.write("X", 30),
    b => b.writeDoubleLE(NaN, b.length - 8)
  ]) {
    const bytes = model("nn-code");
    corrupt(bytes);
    writeFileSync(path, bytes);
    const result = run("nn-infer", ["--info", path]);
    assert.equal(result.status, 2, result.stdout);
    assert.equal(result.stdout, "");
  }
});

test("nn-code refuses a browser model before query execution", t => {
  const dir = sandbox(t);
  writeFileSync(join(dir, "sample.ts"), "export const seed = 1;\n");
  const res = run("nn-code", ["symbols", "--repo", dir, "--scope", "sample.ts",
    "--symbol", "seed", "--model", resolve("dist/models/nn-browser-policy.nnbin"),
    "--db-path", join(dir, "state.sqlite3")]);
  assert.equal(res.status, 4, res.stdout);
  assert.match(res.stdout + res.stderr, /MODEL_IDENTITY_MISMATCH/);
});

test("nn-browser refuses an existing CLI policy without overwriting it", t => {
  const dir = sandbox(t);
  const path = join(dir, "policy.nnbin");
  const bytes = model("nn-code");
  writeFileSync(path, bytes);
  const res = run("nn-browser", ["verify-features", "--model-path", path, "--db-path", join(dir, "state.sqlite3")]);
  assert.notEqual(res.status, 0);
  assert.match(res.stdout + res.stderr, /MODEL_IDENTITY_MISMATCH/);
  assert.deepEqual(readFileSync(path), bytes);
});
