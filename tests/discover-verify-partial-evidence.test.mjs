import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const binary = process.env.NN_CODE_TEST_BINARY ?? fileURLToPath(new URL("../dist/bin/nn-code", import.meta.url));
const model = existsSync(binary) ? join(dirname(realpathSync(binary)), "../../models/discover-verify/candidate.json") : null;

test("a capped wider declaration check keeps the earlier independently verified witness", {
  skip: !model || !existsSync(model),
}, async t => {
  const repo = await mkdtemp(join(tmpdir(), "nn-partial-declarations-"));
  t.after(() => rm(repo, { recursive: true, force: true }));
  await writeFile(join(repo, "a.ts"), "export function target() {}\n");
  await writeFile(join(repo, "b.ts"), "export const other = 0;\n");
  await writeFile(join(repo, "z.ts"), "export function target() {}\n");
  const preload = join(repo, "defer.mjs");
  // Force the observed expansion order while retaining real source, inference and verification.
  await writeFile(preload, `
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
if (process.argv[1]?.endsWith("/discover-verify.mjs")) {
  const access = fs.access;
  let deferred = false;
  fs.access = (file, ...args) => {
    if (!deferred && String(file).endsWith("/a.ts")) {
      deferred = true;
      return Promise.reject(Object.assign(new Error("defer first candidate"), { code: "ENOENT" }));
    }
    return access(file, ...args);
  };
  syncBuiltinESMExports();
}
`);
  const result = spawnSync(binary, [
    "discover-verify", "--repo", repo, "--scope", ".", "--symbol", "target", "--language", "ts",
    "--result-mode", "all", "--declarations-only", "--full", "--no-log",
  ], { encoding: "utf8", timeout: 20000, env: { ...process.env, NODE_OPTIONS: "--import=" + pathToFileURL(preload) } });
  assert.ifError(result.error);
  assert.ok(result.stdout, result.stderr);
  const body = JSON.parse(result.stdout);
  assert.equal(result.status, 2);
  assert.equal(body.status, "incomplete");
  assert.deepEqual(body.observedFiles, ["z.ts", "a.ts"]);
  assert.equal(body.modelSelections.filter(step => step.selectedAction === "DISPATCH_VERIFY").length, 2);
  assert.deepEqual(body.verifiedEntities.flatMap(entity => entity.declarations.map(decl => decl.file)).sort(), ["a.ts", "z.ts"]);
  assert.ok(body.gaps.some(gap => gap.code === "source_page_limit_reached"));
});
