import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const binary = process.env.NN_CODE_TEST_BINARY
  ?? fileURLToPath(new URL("../dist/bin/nn-code", import.meta.url));
const modelPackage = process.env.NN_CODE_TEST_RUST_INNER_DOC_PACKAGE;

test("Rust declarations resolve under inner documentation and defer under inner configuration", {
  skip: !modelPackage && "requires the explicit Rust declaration package",
}, async t => {
  const repo = await mkdtemp(join(tmpdir(), "nn-rust-inner-doc-"));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const declaration = "pub fn visible() -> u32 { 9 }\n";
  await writeFile(join(repo, "doc.rs"), "//! Module documentation.\n/*! More documentation. */\n" + declaration);
  await writeFile(join(repo, "combined.rs"), "//! Module documentation.\n/// Function documentation.\n" + declaration);
  await writeFile(join(repo, "disabled.rs"), "//! Module documentation.\n#![cfg(any())]\n" + declaration);
  await writeFile(join(repo, "attribute.rs"), "#![doc = \"Module documentation.\"]\n" + declaration);
  await writeFile(join(repo, "macro.rs"),
    "macro_rules! duplicate { () => { pub fn visible() -> u32 { 5 } }; }\nduplicate!();\n/// Function documentation.\n"
    + declaration);

  function query(file, name) {
    const result = spawnSync(binary, ["symbols", "--language", "rust", "--repo", repo, "--scope", file,
      "--symbol", name, "--result-mode", "all", "--model-package", modelPackage, "--no-log"], { encoding: "utf8" });
    assert.ifError(result.error);
    return { exit: result.status, body: JSON.parse(result.stdout) };
  }

  for (const file of ["doc.rs", "combined.rs"]) {
    const found = query(file, "visible");
    assert.equal(found.exit, 0, found.body.reasonCode);
    assert.equal(found.body.outcome, "witnessed_match");
    assert.equal(found.body.declarations.length, 1);
    assert.equal(found.body.declarations[0].name, "visible");
    assert.equal(found.body.declarations[0].declSpan.startLine, 3);
    assert.deepEqual(found.body.modelSelections.map(step => step.selected), ["observe", "judge=true", "RETURN"]);
  }

  const absent = query("doc.rs", "missing");
  assert.equal(absent.exit, 0, absent.body.reasonCode);
  assert.equal(absent.body.outcome, "scope_exhausted_no_match");
  assert.deepEqual(absent.body.modelSelections.map(step => step.selected), ["observe", "RETURN"]);

  for (const file of ["disabled.rs", "attribute.rs", "macro.rs"]) {
    const unresolved = query(file, "visible");
    assert.equal(unresolved.exit, 2);
    assert.equal(unresolved.body.reasonCode, "RUST_ATTRIBUTE_ELIGIBILITY_UNRESOLVED");
    assert.deepEqual(unresolved.body.declarations, []);
    assert.deepEqual(unresolved.body.modelSelections.map(step => step.selected), ["observe", "judge=unknown", "DEFER"]);
  }
});
