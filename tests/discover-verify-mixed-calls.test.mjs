import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const binary = process.env.NN_CODE_TEST_BINARY ?? fileURLToPath(new URL("../dist/bin/nn-code", import.meta.url));
const models = existsSync(binary) ? join(dirname(realpathSync(binary)), "../../models") : null;

test("discover-verify expands a known TypeScript anchor to its authorized .mjs target", {
  skip: !models || !existsSync(join(models, "discover-verify/candidate.json")),
}, async t => {
  const repo = await mkdtemp(join(tmpdir(), "nn-code-mixed-anchor-"));
  t.after(() => rm(repo, { recursive: true, force: true }));
  await writeFile(join(repo, "entry.ts"), "import { leaf } from './leaf.mjs';\nexport function entry() { return leaf(); }\n");
  await writeFile(join(repo, "leaf.mjs"), "export function leaf() { return 7; }\n");
  await writeFile(join(repo, "package.json"), '{"type":"module"}');
  const compilerOptions = { allowJs: true, module: "NodeNext", moduleResolution: "NodeNext", noEmit: true };
  const config = files => writeFile(join(repo, "tsconfig.json"), JSON.stringify({ compilerOptions, files }));
  await config(["entry.ts", "leaf.mjs"]);

  const run = (command, scopes, ...options) => {
    const result = spawnSync(binary, [command, "--no-log", "--repo", repo, "--language", "ts", "--max-depth", "1", "--full",
      ...scopes.flatMap(scope => ["--scope", scope]), ...options], { encoding: "utf8", timeout: 25000 });
    assert.ifError(result.error);
    return { exit: result.status, body: JSON.parse(result.stdout) };
  };
  const combined = (scope, ...anchor) => run("discover-verify", scope, "--kind", "calls", "--symbol", "entry",
    "--config-file", "tsconfig.json", "--config-file", "package.json", ...anchor);
  const scopes = ["entry.ts", "leaf.mjs"];
  const direct = run("calls", [...scopes, "tsconfig.json", "package.json"], "--entry-file", "entry.ts", "--entry-symbol", "entry",
    "--model-package", join(models, "tsjs/calls/candidate.json"));
  assert.equal(direct.exit, 0);
  assert.equal(direct.body.edges[0].calleeDeclarationRef, "decl:leaf.mjs#top:leaf");

  const unanchored = combined(["."]);
  assert.equal(unanchored.exit, 0);
  for (const scope of [scopes, ["."]]) {
    const anchored = combined(scope, "--anchor-file", "entry.ts");
    assert.equal(anchored.exit, 0, JSON.stringify(anchored.body.reasons));
    assert.deepEqual(anchored.body.actionChain, ["SEARCH_RG", "EXPAND_SCOPE", "DISPATCH_VERIFY", "STOP_ACHIEVED"]);
    assert.deepEqual(anchored.body.observedFiles, scopes);
    assert.ok(anchored.body.unverifiedCandidates.every(hit => hit.file === "entry.ts"));
    const response = anchored.body.verificationReceipts.at(-1).invocations[0].response;
    assert.equal(response.edges[0].calleeDeclarationRef, direct.body.edges[0].calleeDeclarationRef);
    assert.deepEqual(response.trace.selections[0].candidateScores.map(candidate => candidate.score),
      direct.body.trace.selections[0].candidateScores.map(candidate => candidate.score));
  }

  const unapproved = combined(["entry.ts", "tsconfig.json"], "--anchor-file", "entry.ts");
  assert.equal(unapproved.exit, 2);
  assert.deepEqual(unapproved.body.observedFiles, ["entry.ts"]);
  assert.deepEqual(unapproved.body.verifiedEntities, []);

  await config(undefined);
  const noFiles = combined(scopes, "--anchor-file", "entry.ts");
  assert.equal(noFiles.exit, 2);
  assert.deepEqual(noFiles.body.verifiedEntities, []);
  const failed = noFiles.body.verificationReceipts.at(-1).invocations[0].response;
  assert.match(JSON.stringify(failed), /outside the observed NodeNext project contract/);
});
