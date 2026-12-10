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

test("discover-verify distinguishes exact absence from successful semantic matches", {
  skip: !model || !existsSync(model),
}, async t => {
  const repo = await mkdtemp(join(tmpdir(), "nn-exact-absence-"));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const run = (language, scope, symbol, mode, ...extra) => {
    const child = spawnSync(binary, [
      "discover-verify", "--repo", repo, "--language", language, "--scope", scope, "--symbol", symbol,
      "--result-mode", mode, "--declarations-only", "--no-log", "--full", ...extra,
    ], { encoding: "utf8", timeout: 15000 });
    assert.ifError(child.error);
    assert.ok(child.stdout, child.stderr);
    return { exit: child.status, body: JSON.parse(child.stdout) };
  };
  for (const [language, extension, source] of [
    ["ts", "ts", "export function longer_target() {}\n"],
    ["rust", "rs", "pub fn longer_target() {}\n"],
  ]) {
    const file = `single.${extension}`;
    await writeFile(join(repo, file), source);
    for (const mode of ["one", "all"]) {
      const missing = run(language, file, "target", mode);
      assert.equal(missing.exit, 1, `${language} ${mode} returned ${missing.body.status}`);
      assert.equal(missing.body.status, "not_found");
      assert.deepEqual(missing.body.verifiedEntities, []);
      assert.deepEqual(missing.body.gaps, []);
      assert.equal(missing.body.terminalAction, "STOP_ACHIEVED");
      assert.ok(missing.body.modelSelections.some(step =>
        step.selectedAction === "DISPATCH_VERIFY" && step.scores.length > 1));

      const found = run(language, file, "longer_target", mode);
      assert.equal(found.exit, 0);
      assert.equal(found.body.status, "achieved");
      assert.equal(found.body.verifiedEntities[0].declarations[0].name, "longer_target");
    }
    const noCandidates = run(language, file, "absent", "all");
    assert.equal(noCandidates.exit, 1);
    assert.equal(noCandidates.body.terminalAction, "STOP_NO_MATCH");
  }

  await writeFile(join(repo, "broken.tsx"), "export const longer_target = <div>\n");
  const broken = run("ts", "broken.tsx", "target", "all");
  assert.equal(broken.exit, 2);
  assert.equal(broken.body.status, "incomplete");
  assert.ok(broken.body.gaps.some(gap => gap.code === "TSX_SYNTAX_UNVERIFIED"));

  await mkdir(join(repo, "multiple"));
  await writeFile(join(repo, "multiple", "a.ts"), "export function longer_target() {}\n");
  await writeFile(join(repo, "multiple", "b.ts"), "export function target() {}\n");
  const anchored = run("ts", "multiple", "target", "one", "--anchor-file", "multiple/a.ts");
  assert.ok(["achieved", "incomplete"].includes(anchored.body.status));
});
