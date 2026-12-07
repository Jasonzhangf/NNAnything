import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const binary = process.env.NN_CODE_TEST_BINARY
  ?? fileURLToPath(new URL("../dist/bin/nn-code", import.meta.url));
const modelPackage = process.env.NN_CODE_TEST_RUST_MACRO_DECLARATION_PACKAGE;

test("Rust declaration model defers a declaration in a root with an unexpanded macro call", {
  skip: !modelPackage && "requires the explicit Rust declaration macro candidate",
}, async t => {
  const repo = await mkdtemp(join(tmpdir(), "nn-rust-declaration-macro-"));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const declaration = "pub fn default_scale(value: u32) -> u32 { value + 1 }\n";
  await writeFile(join(repo, "ordinary.rs"), declaration);
  await writeFile(join(repo, "with-macro.rs"),
    "macro_rules! install_defaults { () => { const DEFAULT_LEVEL: u32 = 8; }; }\ninstall_defaults!();\n" + declaration);

  function query(file) {
    const result = spawnSync(binary, ["symbols", "--language", "rust", "--repo", repo, "--scope", file,
      "--symbol", "default_scale", "--result-mode", "all", "--model-package", modelPackage, "--no-log"],
    { encoding: "utf8" });
    assert.ifError(result.error);
    return { exit: result.status, body: JSON.parse(result.stdout) };
  }

  const ordinary = query("ordinary.rs");
  assert.equal(ordinary.exit, 0);
  assert.equal(ordinary.body.outcome, "witnessed_match");
  assert.equal(ordinary.body.modelSelections[1].selected, "judge=true");
  assert.equal(ordinary.body.modelSelections.at(-1).selected, "RETURN");

  const unresolved = query("with-macro.rs");
  assert.equal(unresolved.exit, 2);
  assert.equal(unresolved.body.reasonCode, "RUST_DECLARATION_ELIGIBILITY_UNRESOLVED");
  assert.deepEqual(unresolved.body.declarations, []);
  assert.equal(unresolved.body.coverage.complete, false);
  assert.equal(unresolved.body.modelSelections[1].selected, "judge=unknown");
  assert.equal(unresolved.body.modelSelections.at(-1).selected, "DEFER");
});
