import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const binary = process.env.NN_CODE_TEST_BINARY ?? fileURLToPath(new URL("../dist/bin/nn-code", import.meta.url));
const model = existsSync(binary) ? join(dirname(realpathSync(binary)), "../../models/discover-verify/candidate.json") : null;

test("discover-verify keeps unassessed Rust cfg declarations out of verified results", {
  skip: !model || !existsSync(model),
}, async t => {
  const repo = await mkdtemp(join(tmpdir(), "nn-rust-cfg-decl-"));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const cases = [
    { source: "#[cfg(any())]\npub mod cases { pub fn target() {} }", call: "cases::target", cfg: "#[cfg(any())]" },
    { source: "#[cfg(test)]\npub mod cases { pub fn target() {} }", call: "cases::target", cfg: "#[cfg(test)]" },
    { source: "pub struct Marker;\nimpl Marker { #[cfg(any())] pub fn target() {} }", call: "Marker::target", cfg: "#[cfg(any())]" },
    { source: "pub struct Marker;\nimpl Marker { pub fn target() {} }", call: "Marker::target" },
  ];
  const query = file => {
    const run = spawnSync(binary, [
      "discover-verify", "--no-log", "--repo", repo, "--scope", file, "--language", "rust",
      "--symbol", "target", "--declarations-only", "--full",
    ], { encoding: "utf8", timeout: 20000 });
    assert.ifError(run.error);
    assert.ok(run.stdout, run.stderr);
    return { exit: run.status, body: JSON.parse(run.stdout) };
  };
  const declarations = body => body.verifiedEntities.flatMap(entity => entity.declarations ?? []);

  for (const [index, { source, call, cfg }] of cases.entries()) {
    const file = `case_${index}.rs`;
    await writeFile(join(repo, file), source + "\n");
    await writeFile(join(repo, "consumer.rs"), source + `\nfn main() { ${call}(); }\n`);
    const rustc = spawnSync("rustc", ["--emit=metadata", "consumer.rs", "-o", "consumer.rmeta"], {
      cwd: repo, encoding: "utf8", timeout: 20000,
    });
    assert.ifError(rustc.error);
    assert.equal(rustc.status, cfg ? 1 : 0, rustc.stderr);

    const { exit, body } = query(file);
    assert.ok(body.modelSelections.some(step => step.selectedAction === "DISPATCH_VERIFY"));
    assert.equal(exit, cfg ? 2 : 0, JSON.stringify({ file, status: body.status, gaps: body.gaps }));
    if (cfg) {
      assert.equal(body.status, "incomplete");
      assert.equal(declarations(body).length, 0);
      assert.ok(body.gaps.some(gap => gap.file === file && gap.code === "RUST_CFG_ELIGIBILITY_UNRESOLVED"
        && gap.reason.includes(cfg)));
    } else {
      assert.equal(body.status, "achieved");
      assert.equal(declarations(body).length, 1);
    }
  }

  await writeFile(join(repo, "mixed.rs"),
    "#[cfg(any())]\npub mod excluded { pub fn target() {} }\npub mod included { pub fn target() {} }\n");
  const mixed = query("mixed.rs");
  assert.equal(mixed.exit, 2);
  assert.deepEqual(declarations(mixed.body).map(declaration => declaration.declSpan.startLine), [3]);
  assert.ok(mixed.body.gaps.some(gap => gap.code === "RUST_CFG_ELIGIBILITY_UNRESOLVED"));
});
