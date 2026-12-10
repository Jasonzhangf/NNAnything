import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const binary = process.env.NN_CODE_TEST_BINARY ?? fileURLToPath(new URL("../dist/bin/nn-code", import.meta.url));
const models = existsSync(binary) ? join(dirname(realpathSync(binary)), "../../models") : null;

test("directory discovery verifies static re-exports whose consumer lacks the original name", {
  skip: !models || !existsSync(join(models, "discover-verify/candidate.json")),
}, async t => {
  const repo = await mkdtemp(join(tmpdir(), "nn-code-reexport-"));
  t.after(() => rm(repo, { recursive: true, force: true }));
  await mkdir(join(repo, "src"));
  const files = ["src/declaration.mjs", "src/bridge.mjs", "src/consumer.mjs"];
  await Promise.all([
    writeFile(join(repo, files[0]), "export function leaf() { return 7; }\n"),
    writeFile(join(repo, files[1]), "export { leaf as via } from './declaration.mjs';\n"),
    writeFile(join(repo, files[2]), "import { via as chosen } from './bridge.mjs';\nexport function entry() { return chosen(); }\n"),
  ]);
  const run = (command, argv) => {
    const result = spawnSync(binary, [command, "--no-log", "--repo", repo, "--language", "js", "--symbol", "leaf", ...argv], {
      encoding: "utf8", timeout: 20000,
    });
    assert.ifError(result.error);
    return { exit: result.status, body: JSON.parse(result.stdout) };
  };
  const direct = run("symbols", ["--include-references", "--model-package", join(models, "tsjs/references/candidate.json"),
    ...files.flatMap(file => ["--scope", file])]);
  assert.equal(direct.exit, 0);
  assert.equal(direct.body.references.length, 1);
  assert.equal(direct.body.references[0].file, files[2]);

  const directory = run("discover-verify", ["--scope", "src", "--full"]);
  assert.equal(directory.exit, 0, JSON.stringify({ gaps: directory.body.gaps, reasons: directory.body.reasons }));
  assert.equal(directory.body.status, "achieved");
  assert.deepEqual(directory.body.observedFiles.toSorted(), files.toSorted());
  assert.equal(directory.body.unverifiedCandidates.some(hit => hit.file === files[2]), false);
  const combined = directory.body.verifiedEntities.flatMap(entity => entity.references);
  assert.deepEqual(combined.map(ref => ref.ref), direct.body.references.map(ref => ref.ref));
  assert.equal(combined[0].file, files[2]);
  assert.ok(directory.body.modelSelections.some(step => step.selectedAction === "EXPAND_SCOPE"));
  const child = directory.body.verificationReceipts.at(-1).invocations[0].response;
  assert.equal(child.model.modelId, direct.body.model.modelId);

  const incomplete = run("discover-verify", ["--scope", files.slice(0, 2).join(",")]);
  assert.equal(incomplete.exit, 2);
  assert.equal(incomplete.body.observedFiles.includes(files[2]), false);

  await Promise.all([
    writeFile(join(repo, "src/extra-a.mjs"), "export function extraA() {}\n"),
    writeFile(join(repo, "src/extra-b.mjs"), "export function extraB() {}\n"),
  ]);
  const wide = run("discover-verify", ["--scope", "src"]);
  assert.equal(wide.exit, 2);
  assert.ok(wide.body.gaps.some(gap => gap.code === "REFERENCE_SCOPE_SOURCE_LIMIT"));
});
