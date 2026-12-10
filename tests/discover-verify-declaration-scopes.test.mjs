import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const binary = process.env.NN_CODE_TEST_BINARY ?? fileURLToPath(new URL("../dist/bin/nn-code", import.meta.url));
const model = existsSync(binary) ? join(dirname(realpathSync(binary)), "../../models/discover-verify/candidate.json") : null;

test("discover-verify confirms exact declarations across disjoint source scopes", {
  skip: !model || !existsSync(model),
}, async t => {
  const repo = await mkdtemp(join(tmpdir(), "nn-declaration-scopes-"));
  t.after(() => rm(repo, { recursive: true, force: true }));
  for (const dir of ["a", "b", "outside"]) {
    await mkdir(join(repo, dir));
    for (const extension of ["ts", "mjs"]) {
      await writeFile(join(repo, dir, `source.${extension}`), "export function target() {}\n");
    }
  }
  await writeFile(join(repo, "a", "tsconfig.json"), '{"compilerOptions":{"strict":true}}\n');

  function query(language, scope) {
    const r = spawnSync(binary, [
      "discover-verify", "--repo", repo, "--scope", scope, "--language", language, "--symbol", "target",
      "--result-mode", "all", "--declarations-only", "--full", "--no-log",
    ], { encoding: "utf8", timeout: 20000 });
    assert.ifError(r.error);
    assert.ok(r.stdout, r.stderr);
    return { exit: r.status, body: JSON.parse(r.stdout) };
  }
  const files = body => body.verifiedEntities.flatMap(entity => entity.declarations).map(decl => decl.file).sort();

  for (const [language, extension] of [["ts", "ts"], ["js", "mjs"]]) {
    for (const scope of ["a,b", `a/source.${extension},b/source.${extension}`]) {
      const { exit, body } = query(language, scope);
      assert.equal(exit, 0, JSON.stringify({ scope, status: body.status, gaps: body.gaps }));
      assert.equal(body.status, "achieved");
      assert.deepEqual(files(body), [`a/source.${extension}`, `b/source.${extension}`]);
      assert.deepEqual(body.gaps, []);
      assert.ok(body.modelSelections.some(step =>
        step.selectedAction === "DISPATCH_VERIFY" && step.scores.length > 1));
    }
  }
  const configured = query("ts", "a/source.ts");
  assert.equal(configured.exit, 0);
  assert.deepEqual(files(configured.body), ["a/source.ts"]);

  await writeFile(join(repo, "b", "broken.tsx"), "export const target = <div>\n");
  const mixed = query("ts", "a,b");
  assert.equal(mixed.exit, 2);
  assert.equal(mixed.body.status, "incomplete");
  assert.deepEqual(files(mixed.body), ["a/source.ts", "b/source.ts"]);
  assert.ok(mixed.body.gaps.some(gap => /TS17008/.test(gap.reason)));
  assert.ok(mixed.body.gaps.every(gap => gap.code === "TSX_SYNTAX_UNVERIFIED" && gap.file === "b/broken.tsx"));
});
