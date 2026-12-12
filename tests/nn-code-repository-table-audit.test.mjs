import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const entry = fileURLToPath(new URL("../application/repository-table/cli.mjs", import.meta.url));
const installed = process.env.NN_CODE_TABLE_TEST_BIN ?? fileURLToPath(new URL("../dist/bin/nn-code", import.meta.url));
const ruleFile = "rules.json";
const languages = [
  { id: "ts", ext: "ts", body: "function effect() {}\nfunction facade() { effect(); }\n",
    entry: call => `export function entry() { ${call}(); }\n`,
    dynamic: "export function entry(hook: () => void) { hook(); }\n" },
  { id: "js", ext: "mjs", body: "function effect() {}\nfunction facade() { effect(); }\n",
    entry: call => `export function entry() { ${call}(); }\n`,
    dynamic: "export function entry(hook) { hook(); }\n" },
  { id: "rust", ext: "rs", body: "fn effect() {}\nfn facade() { effect(); }\n",
    entry: call => `pub fn entry() { ${call}(); }\n`,
    dynamic: "pub fn entry() { let indirect = effect; indirect(); }\n" },
  { id: "python", ext: "py", body: "def effect():\n    pass\ndef facade():\n    effect()\n",
    entry: call => `def entry():\n    ${call}()\n`,
    dynamic: "def entry():\n    indirect = effect\n    indirect()\n" },
  { id: "cpp", ext: "cpp", body: "void effect() {}\nvoid facade() { effect(); }\n",
    entry: call => `void entry() { ${call}(); }\n`,
    dynamic: "void entry() { auto indirect = &effect; indirect(); }\n" },
  { id: "swift", ext: "swift", body: "func effect() {}\nfunc facade() { effect() }\n",
    entry: call => `func entry() { ${call}() }\n`,
    dynamic: "func entry() { let indirect = effect; indirect() }\n" },
];

async function setup(t, files) {
  const root = await mkdtemp("/tmp/nn-table-audit-");
  t.after(() => rm(root, { recursive: true, force: true }));
  await run("git", ["init", "-q", root]);
  await writeFile(join(root, ruleFile), JSON.stringify({
    schema: "nnanything.nn-code.table-call-boundary.v1",
    boundaries: files.map(file => ({ id: file, file, effect: "effect", facades: ["facade"] })),
  }));
  const env = {
    ...process.env, NN_CODE_HOME: join(root, "log-home"),
    NN_CODE_LOG_DIR: join(root, "logs"), NN_CODE_TABLE_HOME: join(root, "store"),
  };
  const prefix = installed ? ["table"] : [entry];
  const args = [...prefix, "audit", "--repo", root, "--rules", ruleFile, "--strict"];
  async function audit(...options) {
    const result = await run(installed ?? process.execPath, [...args, ...options], { env, timeout: 45000 })
      .catch(error => {
        if (typeof error.code !== "number") throw error;
        return error;
      });
    return { exit: result.code ?? 0, body: JSON.parse(result.stdout) };
  }
  return { root, audit, env };
}

for (const language of languages) {
  test(`table audit verifies approved, bypass and unresolved paths in ${language.id}`, { timeout: 90000 }, async t => {
    const file = "module." + language.ext;
    const { root, audit } = await setup(t, [file]);
    const destination = join(root, file);
    await writeFile(destination, language.body + language.entry("facade"));
    const safe = await audit();
    assert.equal(safe.exit, 0, JSON.stringify(safe.body));
    assert.equal(safe.body.status, "passed");
    assert.equal(safe.body.results[0].language, language.id);
    assert.equal(safe.body.results[0].classification, "facade_only");
    assert.deepEqual(safe.body.results[0].permitted.map(call => call.caller), ["facade"]);

    await writeFile(destination, language.body + language.entry("effect"));
    const bypass = await audit();
    assert.equal(bypass.exit, 1, JSON.stringify(bypass.body));
    assert.equal(bypass.body.results[0].classification, "both");
    assert.deepEqual(bypass.body.results[0].violations.map(call => call.caller), ["entry"]);

    await writeFile(destination, language.body + language.dynamic);
    const uncertain = await audit();
    assert.equal(uncertain.exit, 2, JSON.stringify(uncertain.body));
    assert.equal(uncertain.body.results[0].classification, "unresolved");
    assert.ok(uncertain.body.results[0].gaps.length > 0);
    assert.deepEqual(uncertain.body.results[0].violations, []);
  });
}

test("one audit checks C syntax and the TS/JS source suffixes used by the index", async t => {
  const files = ["kernel.c", "types.cts", "caller.jsx", "script.cjs"];
  const { root, audit } = await setup(t, files);
  await writeFile(join(root, "kernel.c"),
    "static int new;\nstatic void effect(void) { new = 1; }\nvoid facade(void) { effect(); }\nvoid entry(void) { effect(); }\n");
  await writeFile(join(root, "types.cts"), "function effect(): void {}\nfunction facade() { effect(); }\n");
  await writeFile(join(root, "script.cjs"), "function effect() {}\nfunction facade() { effect(); }\n");
  await writeFile(join(root, "effects.mts"), "export function effect(): void {}\n");
  await writeFile(join(root, "caller.jsx"),
    "import { effect as apply } from './effects.mts';\nfunction facade() { apply(); return <section />; }\n");

  const policy = JSON.parse(await readFile(join(root, ruleFile), "utf8"));
  policy.boundaries.find(rule => rule.file === "caller.jsx").effectFile = "effects.mts";
  await writeFile(join(root, ruleFile), JSON.stringify(policy));
  await run("git", ["-C", root, "add", "."]);

  const checked = await audit("--staged");
  assert.equal(checked.exit, 1, JSON.stringify(checked.body));
  assert.deepEqual(checked.body.results.map(rule => [rule.file, rule.language, rule.classification]), [
    ["kernel.c", "cpp", "both"], ["types.cts", "ts", "facade_only"],
    ["caller.jsx", "js", "facade_only"], ["script.cjs", "js", "facade_only"],
  ]);
  assert.deepEqual(checked.body.results[0].violations.map(call => call.caller), ["entry"]);
  assert.equal(checked.body.results[2].permitted[0].calleeFile, "effects.mts");
  assert.ok(checked.body.coverage.blobs["effects.mts"]);

  await writeFile(join(root, "script.cjs"),
    "const { effect } = require('./effects.cjs');\nfunction facade() { effect(); }\n");
  await writeFile(join(root, "effects.cjs"), "exports.effect = function effect() {};\n");
  const unresolved = await audit();
  const dynamic = unresolved.body.results.find(rule => rule.file === "script.cjs");
  assert.equal(dynamic.classification, "unresolved");
  assert.equal(dynamic.violations.length, 0);
  assert.ok(dynamic.gaps.some(gap => gap.code === "AUDIT_CALL_TARGET_UNRESOLVED"));
});

test("table audit pins both its rules and source to the staged Git blobs", async t => {
  const { root, audit } = await setup(t, ["module.rs"]);
  const [lang] = languages.filter(language => language.id === "rust");
  await writeFile(join(root, "module.rs"), lang.body + lang.entry("facade"));
  await writeFile(join(root, "replacement.rs"), lang.body + lang.entry("effect"));
  await run("git", ["-C", root, "add", ruleFile, "module.rs", "replacement.rs"]);
  const getObject = file => run("git", ["-C", root, "rev-parse", ":" + file]).then(result => result.stdout.trim());
  const original = await getObject("module.rs");
  const replacement = await getObject("replacement.rs");
  await run("git", ["-C", root, "replace", original, replacement]);
  await writeFile(join(root, "module.rs"), lang.body + lang.entry("effect"));
  const worktree = await audit();
  assert.equal(worktree.exit, 1);
  const livePolicy = {
    schema: "nnanything.nn-code.table-call-boundary.v1",
    boundaries: [{ id: "different-owner", file: "module.rs", effect: "effect", facades: ["entry"] }],
  };
  await writeFile(join(root, ruleFile), JSON.stringify(livePolicy));
  const staged = await audit("--staged");
  assert.equal(staged.exit, 0);
  assert.equal(staged.body.results[0].id, "module.rs");
  assert.deepEqual(staged.body.results[0].facades, ["facade"]);
  assert.equal(staged.body.coverage.blobs["module.rs"], original);
  assert.deepEqual(Object.keys(staged.body.coverage.blobs).sort(), ["module.rs", "rules.json"]);
});

test("table audit binds relative ESM aliases and namespace imports from one source snapshot", async t => {
  const { root, audit } = await setup(t, ["caller.mjs"]);
  await writeFile(join(root, ruleFile), JSON.stringify({
    schema: "nnanything.nn-code.table-call-boundary.v1",
    boundaries: [{ id: "writes", file: "caller.mjs", effectFile: "effects.mjs", effect: "effect", facades: ["facade"] }],
  }));
  await writeFile(join(root, "effects.mjs"), "export function effect() {}\n");
  await writeFile(join(root, "barrel.mjs"), "export { effect as save } from './effects.mjs';\n");
  const caller = "import { save as write } from './barrel.mjs';\nimport * as api from './effects.mjs';\nfunction facade() { write(); }\n";
  await writeFile(join(root, "caller.mjs"), caller);
  const permitted = await audit();
  assert.equal(permitted.exit, 0, JSON.stringify(permitted.body));
  assert.deepEqual(permitted.body.results[0].permitted.map(call => [call.caller, call.calleeFile]), [["facade", "effects.mjs"]]);
  await run("git", ["-C", root, "add", "."]);
  await writeFile(join(root, "effects.mjs"), "export function other() {}\n");
  const staged = await audit("--staged");
  assert.equal(staged.exit, 0);
  assert.ok(staged.body.coverage.blobs["effects.mjs"]);
  assert.equal((await audit()).exit, 2);
  await writeFile(join(root, "effects.mjs"), "export function effect() {}\n");
  await writeFile(join(root, "caller.mjs"), caller + "function entry() { api.effect(); }\n");
  const bypass = await audit();
  assert.equal(bypass.exit, 1, JSON.stringify(bypass.body));
  assert.deepEqual(bypass.body.results[0].violations.map(call => call.caller), ["entry"]);
  await writeFile(join(root, "caller.mjs"), caller + "function entry(callback) { callback(); }\n");
  const dynamic = await audit();
  assert.equal(dynamic.exit, 2);
  assert.equal(dynamic.body.results[0].permitted.length, 1);
  assert.deepEqual(dynamic.body.results[0].violations, []);
});

test("table audit requires a unique runtime export and a value import for a cross-file edge", async t => {
  const { root, audit } = await setup(t, ["caller.mjs"]);
  await writeFile(join(root, ruleFile), JSON.stringify({
    schema: "nnanything.nn-code.table-call-boundary.v1",
    boundaries: [{ id: "writes", file: "caller.mjs", effectFile: "effect.mjs", effect: "effect", facades: ["facade"] }],
  }));
  const caller = join(root, "caller.mjs");
  const effect = join(root, "effect.mjs");
  const barrel = join(root, "barrel.mjs");
  await t.test("side-effect import supplies no callable binding", async () => {
    await writeFile(effect, "function effect() {}\n");
    await writeFile(caller, "import './effect.mjs';\nfunction facade() { effect(); }\n");
    const sideEffect = await audit();
    assert.equal(sideEffect.exit, 2, JSON.stringify(sideEffect.body));
    assert.ok(sideEffect.body.results[0].gaps.some(gap => gap.code === "AUDIT_CALL_TARGET_UNRESOLVED"));
    assert.deepEqual(sideEffect.body.results[0].permitted, []);
    assert.deepEqual(sideEffect.body.results[0].violations, []);
  });

  await writeFile(effect, "export function effect() {}\n");
  await writeFile(join(root, "other.mjs"), "export function effect() {}\n");
  await writeFile(caller, "import { effect } from './barrel.mjs';\nfunction facade() { effect(); }\n");
  const stars = "export * from './effect.mjs';\n// @ts-ignore\nexport * from './other.mjs';\n";
  await t.test("ambiguous star export supplies no callable binding", async () => {
    await writeFile(barrel, "// @ts-nocheck\n" + stars);
    const ambiguous = await audit();
    assert.equal(ambiguous.exit, 2, JSON.stringify(ambiguous.body));
    assert.ok(ambiguous.body.results[0].gaps.some(gap => gap.code === "AUDIT_EXPORT_AMBIGUOUS" && gap.file === "barrel.mjs"));
    assert.deepEqual(ambiguous.body.results[0].permitted, []);
    assert.deepEqual(ambiguous.body.results[0].violations, []);
  });

  await t.test("duplicate explicit export supplies no callable binding", async () => {
    await writeFile(barrel, "// @ts-nocheck\nexport { effect } from './effect.mjs';\n" +
      "// @ts-ignore\nexport { effect } from './other.mjs';\n");
    const duplicate = await audit();
    assert.equal(duplicate.exit, 2, JSON.stringify(duplicate.body));
    assert.ok(duplicate.body.results[0].gaps.some(gap => gap.code === "AUDIT_EXPORT_BINDING_UNRESOLVED"));
    assert.deepEqual(duplicate.body.results[0].permitted, []);
    assert.deepEqual(duplicate.body.results[0].violations, []);
  });

  await t.test("duplicate default exports fail for both default syntax forms", async () => {
    await writeFile(caller, "import effect from './barrel.mjs';\nfunction facade() { effect(); }\n");
    for (const duplicate of ["export default effect;", "export { effect as default };"]) {
      await writeFile(barrel, "import { effect } from './effect.mjs';\nexport default effect;\n" + duplicate);
      const conflict = await audit();
      assert.equal(conflict.exit, 2, JSON.stringify(conflict.body));
      assert.ok(conflict.body.results[0].gaps.some(gap => gap.code === "AUDIT_EXPORT_BINDING_UNRESOLVED"));
      assert.deepEqual(conflict.body.results[0].permitted, []);
      assert.deepEqual(conflict.body.results[0].violations, []);
    }
  });
  await writeFile(caller, "import { effect } from './barrel.mjs';\nfunction facade() { effect(); }\n");

  await t.test("unobserved star export cannot settle a competing value binding", async () => {
    await writeFile(barrel, "export * from './effect.mjs';\nexport * from './missing.mjs';\n");
    const open = await audit();
    assert.equal(open.exit, 2, JSON.stringify(open.body));
    assert.ok(open.body.results[0].gaps.some(gap => gap.code === "AUDIT_IMPORT_SCOPE_UNRESOLVED"));
    assert.deepEqual(open.body.results[0].permitted, []);
    assert.deepEqual(open.body.results[0].violations, []);
  });

  await t.test("an unsupported export attribute cannot reuse an unqualified module edge", async () => {
    await writeFile(barrel, "export * from './effect.mjs';\n" +
      "export * from './effect.mjs' with { type: 'json' };\n");
    const open = await audit();
    assert.equal(open.exit, 2, JSON.stringify(open.body));
    assert.ok(open.body.results[0].gaps.some(gap => gap.code === "AUDIT_IMPORT_SCOPE_UNRESOLVED"));
    assert.deepEqual(open.body.results[0].permitted, []);
    assert.deepEqual(open.body.results[0].violations, []);
  });

  await t.test("a default expression creates a binding separate from its imported value", async () => {
    await writeFile(join(root, "proxy.mjs"), "import { effect } from './effect.mjs';\nexport default effect;\n");
    await writeFile(join(root, "mirror.mjs"), "export { default as effect } from './proxy.mjs';\n");
    await writeFile(barrel, "export * from './effect.mjs';\nexport * from './mirror.mjs';\n");
    const conflict = await audit();
    assert.equal(conflict.exit, 2, JSON.stringify(conflict.body));
    assert.deepEqual(conflict.body.results[0].permitted, []);
    assert.deepEqual(conflict.body.results[0].violations, []);
    await writeFile(barrel, "export { default as effect } from './proxy.mjs';\n");
    const unique = await audit();
    assert.equal(unique.exit, 0, JSON.stringify(unique.body));
    assert.equal(unique.body.results[0].permitted.length, 1);
    await writeFile(join(root, "proxy.mjs"), "import { effect } from './effect.mjs';\nexport { effect };\n");
    await writeFile(barrel, "export * from './effect.mjs';\nexport * from './proxy.mjs';\n");
    const shared = await audit();
    assert.equal(shared.exit, 0, JSON.stringify(shared.body));
    assert.equal(shared.body.results[0].permitted.length, 1);
  });

  await t.test("an outer default expression cannot hide a conflict in its input binding", async () => {
    await writeFile(join(root, "proxy.mjs"), "import { effect } from './effect.mjs';\nexport default effect;\n");
    await writeFile(join(root, "mirror.mjs"), "export { default as effect } from './proxy.mjs';\n");
    await writeFile(barrel, "export * from './effect.mjs';\nexport * from './mirror.mjs';\n");
    await writeFile(join(root, "outer.mjs"), "import { effect } from './barrel.mjs';\nexport default effect;\n");
    await writeFile(caller, "import effect from './outer.mjs';\nfunction facade() { effect(); }\n");
    const conflict = await audit();
    assert.equal(conflict.exit, 2, JSON.stringify(conflict.body));
    assert.ok(conflict.body.results[0].gaps.some(gap => gap.code === "AUDIT_CALL_TARGET_UNRESOLVED"));
    assert.deepEqual(conflict.body.results[0].permitted, []);
    assert.deepEqual(conflict.body.results[0].violations, []);

    await writeFile(join(root, "mirror.mjs"), "export { effect } from './effect.mjs';\n");
    const shared = await audit();
    assert.equal(shared.exit, 0, JSON.stringify(shared.body));
    assert.equal(shared.body.results[0].permitted.length, 1);
    await writeFile(barrel, "export * from './effect.mjs';\n");
    const single = await audit();
    assert.equal(single.exit, 0, JSON.stringify(single.body));
    assert.equal(single.body.results[0].permitted.length, 1);

    await writeFile(join(root, "mirror.mjs"), "export * from './barrel.mjs';\n");
    await writeFile(barrel, "export * from './effect.mjs';\nexport * from './mirror.mjs';\n");
    const cyclic = await audit();
    assert.equal(cyclic.exit, 2, JSON.stringify(cyclic.body));
    assert.ok(cyclic.body.results[0].gaps.some(gap => gap.code === "AUDIT_CALL_TARGET_UNRESOLVED"));
    assert.deepEqual(cyclic.body.results[0].permitted, []);
    assert.deepEqual(cyclic.body.results[0].violations, []);
  });

  await t.test("an unrelated star-export conflict preserves a proven direct bypass", async () => {
    await writeFile(barrel, stars);
    await writeFile(caller, "import './barrel.mjs';\nimport { effect } from './effect.mjs';\n" +
      "function facade() { effect(); }\nfunction bypass() { effect(); }\n");
    const bypass = await audit();
    assert.equal(bypass.exit, 1, JSON.stringify(bypass.body));
    assert.ok(bypass.body.results[0].gaps.some(gap => gap.code === "AUDIT_EXPORT_AMBIGUOUS" && gap.file === "barrel.mjs"));
    assert.deepEqual(bypass.body.results[0].violations.map(call => call.caller), ["bypass"]);
  });

  await t.test("a distinct exported name binds through a barrel with a star-export conflict", async () => {
    await writeFile(effect, "export function effect() {}\nexport const overlap = 1;\n");
    await writeFile(join(root, "other.mjs"), "export const overlap = 2;\n");
    await writeFile(barrel, stars);
    await writeFile(caller, "import * as api from './barrel.mjs';\n" +
      "function facade() { api.effect(); }\nfunction bypass() { api.effect(); }\n");
    const bypass = await audit();
    assert.equal(bypass.exit, 1, JSON.stringify(bypass.body));
    assert.ok(bypass.body.results[0].gaps.some(gap => gap.code === "AUDIT_EXPORT_AMBIGUOUS" && gap.file === "barrel.mjs"));
    assert.deepEqual(bypass.body.results[0].violations.map(call => call.caller), ["bypass"]);
  });

  await writeFile(effect, "export function effect() {}\n");
  await writeFile(join(root, "other.mjs"), "export function effect() {}\n");
  await writeFile(caller, "import { effect } from './barrel.mjs';\nfunction facade() { effect(); }\n");
  await writeFile(barrel, stars + "export { effect } from './effect.mjs';\n");
  const explicit = await audit();
  assert.equal(explicit.exit, 0, JSON.stringify(explicit.body));
  assert.equal(explicit.body.results[0].permitted.length, 1);
});

test("table audit rejects a Rust effect and facade that bind to the same declaration", async t => {
  const { root, audit } = await setup(t, ["module.rs"]);
  await writeFile(join(root, ruleFile), JSON.stringify({
    schema: "nnanything.nn-code.table-call-boundary.v1",
    boundaries: [{ id: "writes", file: "module.rs", effect: "Owner::effect", facades: ["effect"] }],
  }));
  await writeFile(join(root, "module.rs"), "struct Owner; impl Owner { fn effect(&self) { Self::effect(self); } }\n");
  const collision = await audit();
  assert.equal(collision.exit, 2, JSON.stringify(collision.body));
  assert.ok(collision.body.results[0].gaps.some(gap => gap.code === "AUDIT_FACADE_EFFECT_IDENTITY_COLLISION"));
  assert.deepEqual(collision.body.results[0].permitted, []);
  assert.deepEqual(collision.body.results[0].violations, []);
});

test("one staged table audit keeps Rust violations and ESM gaps in the same receipt", async t => {
  const { root, audit } = await setup(t, ["module.rs", "caller.mjs"]);
  await writeFile(join(root, ruleFile), JSON.stringify({
    schema: "nnanything.nn-code.table-call-boundary.v1",
    boundaries: [
      { id: "rust-write", file: "module.rs", effect: "Owner::effect", facades: ["Owner::facade"] },
      { id: "js-write", file: "caller.mjs", effectFile: "effect.mjs", effect: "effect", facades: ["facade"] },
    ],
  }));
  await writeFile(join(root, "module.rs"), "struct Owner; impl Owner { " +
    "fn effect(&self) {} fn facade(&self) { self.effect(); } fn bypass(&self) { Self::effect(self); } }\n");
  await writeFile(join(root, "effect.mjs"), "export function effect() {}\n");
  await writeFile(join(root, "caller.mjs"), "import { effect } from './effect.mjs';\n" +
    "function facade() { effect(); }\nfunction entry(callback) { callback(); }\n");
  await run("git", ["-C", root, "add", "."]);
  const result = await audit("--staged");
  assert.equal(result.exit, 1, JSON.stringify(result.body));
  const [rust, js] = result.body.results;
  assert.equal(rust.classification, "both");
  assert.deepEqual(rust.violations.map(call => call.callerIdentity), ["Owner::bypass"]);
  assert.equal(js.classification, "unresolved");
  assert.equal(js.permitted[0].calleeFile, "effect.mjs");
  assert.ok(js.gaps.some(gap => gap.code === "AUDIT_CALL_TARGET_UNRESOLVED"));
  assert.ok(result.body.coverage.blobs["effect.mjs"]);
});

test("table audit checks inherent Rust methods across named imports and production items", async t => {
  const { root, audit } = await setup(t, ["module.rs"]);
  await writeFile(join(root, ruleFile), JSON.stringify({
    schema: "nnanything.nn-code.table-call-boundary.v1",
    boundaries: [{ id: "writes", file: "module.rs", effect: "Owner::effect", facades: ["Owner::facade"] }],
  }));
  const top = "use std::path::PathBuf;\nstruct Owner;\nconst FLAG: bool = true;\n";
  const methods = "impl Owner { fn effect(&self) {} fn facade(&self) { if FLAG { self.effect(); } } }\n";
  const testOnly = "#[cfg(test)] mod tests { use super::*; fn outside() { Owner.effect(); } }\n";
  await writeFile(join(root, "module.rs"), top + methods + testOnly);
  const permitted = await audit();
  assert.equal(permitted.exit, 0, JSON.stringify(permitted.body));
  assert.deepEqual(permitted.body.results[0].permitted.map(call => [call.callerIdentity, call.calleeIdentity]),
    [["Owner::facade", "Owner::effect"]]);

  await writeFile(join(root, "module.rs"), top + methods + testOnly + "impl Owner { fn bypass(&self) { Self::effect(self); } }\n");
  const bypass = await audit();
  assert.equal(bypass.exit, 1, JSON.stringify(bypass.body));
  assert.deepEqual(bypass.body.results[0].violations.map(call => call.callerIdentity), ["Owner::bypass"]);

  await writeFile(join(root, "module.rs"), top + methods + "fn relay(other: Owner) { other.effect(); }\n");
  const unknown = await audit();
  assert.equal(unknown.exit, 2);
  assert.equal(unknown.body.results[0].permitted.length, 1);
  assert.deepEqual(unknown.body.results[0].violations, []);

  await writeFile(join(root, "module.rs"), top + methods +
    "impl Owner { fn bypass(&self) { Self::effect(self); } fn unrelated(&self, raw: i32) { drop(&raw); } }\n");
  const recovered = await audit();
  assert.equal(recovered.exit, 1, JSON.stringify(recovered.body));
  assert.deepEqual(recovered.body.results[0].violations.map(call => call.callerIdentity), ["Owner::bypass"]);

  const competingTrait = "#[derive(Clone)] struct Owner; trait Other { fn effect(self); }\n" +
    "impl Other for &Owner { fn effect(self) {} }\n" +
    "impl Owner { fn effect(self) {} fn facade(self) { self.effect(); } fn unrelated(&self) { self.effect(); } }\n";
  await writeFile(join(root, "module.rs"), competingTrait);
  const trait = await audit();
  assert.equal(trait.exit, 2, JSON.stringify(trait.body));
  assert.deepEqual(trait.body.results[0].permitted.map(call => call.callerIdentity), ["Owner::facade"]);
  assert.deepEqual(trait.body.results[0].violations, []);
});

test("table audit keeps value-erased TypeScript imports and reexports unresolved", async t => {
  const { root, audit } = await setup(t, ["caller.ts"]);
  await writeFile(join(root, ruleFile), JSON.stringify({
    schema: "nnanything.nn-code.table-call-boundary.v1",
    boundaries: [{ id: "binding", file: "caller.ts", effectFile: "effect.ts", effect: "effect", facades: ["facade"] }],
  }));
  await writeFile(join(root, "effect.ts"), "export function effect() {}\n");
  await writeFile(join(root, "barrel.ts"), "export type * from './effect.ts';\n");
  for (const [imports, invocation] of [
    ["import type { effect } from './effect.ts';", "effect()"],
    ["import { effect } from './barrel.ts';", "effect()"],
    ["import type * as api from './effect.ts';", "api.effect()"],
  ]) {
    await writeFile(join(root, "caller.ts"), `${imports}\nfunction facade() { ${invocation}; }\n`);
    const result = await audit();
    assert.equal(result.exit, 2, JSON.stringify(result.body));
    assert.ok(result.body.results[0].gaps.some(gap => gap.code === "AUDIT_TYPE_ONLY_TARGET_UNRESOLVED"));
    assert.deepEqual(result.body.results[0].permitted, []);
  }
});

test("table audit does not report a shadowed Rust raw identifier as the protected function", async t => {
  const { root, audit } = await setup(t, ["module.rs"]);
  const rust = languages.find(language => language.id === "rust");
  await writeFile(join(root, "module.rs"), rust.body +
    "fn dummy() {}\npub fn entry() { let r#effect = dummy; effect(); }\n");
  const uncertain = await audit();
  assert.equal(uncertain.exit, 2);
  assert.deepEqual(uncertain.body.results[0].violations, []);

  await writeFile(join(root, "module.rs"), "fn effect() {}\nfn facade() {}\npub fn entry() { r#effect(); }\n");
  const bypass = await audit();
  assert.equal(bypass.exit, 1, JSON.stringify(bypass.body));
  assert.equal(bypass.body.results[0].classification, "bypass_only");
  assert.deepEqual(bypass.body.results[0].violations.map(call => call.caller), ["entry"]);

  await writeFile(join(root, ruleFile), JSON.stringify({
    schema: "nnanything.nn-code.table-call-boundary.v1",
    boundaries: [{ id: "nfc", file: "module.rs", effect: "effectK", facades: ["facade"] }],
  }));
  await writeFile(join(root, "module.rs"),
    "fn effectK() {}\nfn facade() { effectK(); }\nfn dummy() {}\npub fn entry() { let effectK = dummy; effectK(); }\n");
  const canonicallyShadowed = await audit();
  assert.equal(canonicallyShadowed.exit, 2);
  assert.deepEqual(canonicallyShadowed.body.results[0].violations, []);

  await writeFile(join(root, ruleFile), JSON.stringify({ schema: "nnanything.nn-code.table-call-boundary.v1",
    boundaries: [{ id: "shadow", file: "module.rs", effect: "effect", facades: ["facade"] }] }));
  await writeFile(join(root, "module.rs"), "struct Holder { effect: fn() }\nfn effect() {}\nfn facade() { effect(); }\n" +
    "fn dummy() {}\nfn unrelated() { let Holder { effect } = Holder { effect: dummy }; effect(); }\n");
  const destructured = await audit();
  assert.equal(destructured.exit, 2, JSON.stringify(destructured.body));
  assert.deepEqual(destructured.body.results[0].violations, []);
});

test("table audit returns explicit gaps for unsupported languages and linked source paths", async t => {
  const { root, audit } = await setup(t, ["unknown.lang", "module.rs"]);
  await writeFile(join(root, "unknown.lang"), "function effect() {}");
  await symlink("unknown.lang", join(root, "module.rs"));
  const result = await audit();
  assert.equal(result.exit, 2);
  assert.equal(result.body.status, "incomplete");
  assert.ok(result.body.results.find(rule => rule.file === "unknown.lang").gaps
    .some(gap => gap.code === "AUDIT_LANGUAGE_UNSUPPORTED"));
  assert.ok(result.body.results.find(rule => rule.file === "module.rs").gaps
    .some(gap => gap.code === "AUDIT_SOURCE_EVIDENCE_UNAVAILABLE"));
});

test("table audit refuses ambiguous C++ preprocessing before starting Clang", async t => {
  const { root, audit, env } = await setup(t, ["module.cpp"]);
  const bin = join(root, "bin");
  await mkdir(bin);
  env.PATH = bin + ":" + env.PATH;
  env.NN_AUDIT_COMPILER_MARKER = join(root, "compiler-ran");
  await writeFile(join(bin, "clang++"), "#!/bin/sh\ntouch \"$NN_AUDIT_COMPILER_MARKER\"\nexit 1\n", { mode: 0o700 });
  const continued = ["%\\", ":define FLAG 1"].join("\n");
  for (const directive of [continued, '_Pragma("message harmless")']) {
    await writeFile(join(root, "module.cpp"), directive + "\nvoid effect() {}\nvoid facade() { effect(); }\n");
    const result = await audit();
    assert.equal(result.exit, 2);
    assert.deepEqual(result.body.results[0].permitted, []);
    assert.ok(result.body.results[0].gaps.some(gap => gap.code === "CPP_PREPROCESSOR_UNASSESSED"));
  }
  await assert.rejects(access(env.NN_AUDIT_COMPILER_MARKER), { code: "ENOENT" });
});

test("table audit does not let Rust const macros read files during isolated confirmation", async t => {
  const { root, audit, env } = await setup(t, ["module.rs"]);
  const bin = join(root, "bin");
  await mkdir(bin);
  env.PATH = bin + ":" + env.PATH;
  env.NN_AUDIT_COMPILER_MARKER = join(root, "compiler-ran");
  await writeFile(join(bin, "rustc"), "#!/bin/sh\ntouch \"$NN_AUDIT_COMPILER_MARKER\"\nexit 1\n", { mode: 0o700 });
  await writeFile(join(root, "module.rs"), 'const META: &str = include_str!("sample.txt");\nfn effect() {}\nfn facade() { effect(); }\n');
  const result = await audit();
  assert.equal(result.exit, 2);
  assert.ok(result.body.results[0].gaps.some(gap => gap.code === "RUST_AUDIT_COMPILER_SCOPE_UNASSESSED"));
  await assert.rejects(access(env.NN_AUDIT_COMPILER_MARKER), { code: "ENOENT" });
});

test("table audit checks the bound workspace identity before reading a replaced root", async t => {
  const { root, audit, env } = await setup(t, ["module.rs"]);
  const replacement = await mkdtemp("/tmp/nn-table-replacement-");
  const displaced = root + "-displaced";
  const scripts = await mkdtemp("/tmp/nn-table-tools-");
  t.after(async () => {
    for (const path of [replacement, displaced, scripts]) await rm(path, { recursive: true, force: true });
  });
  await writeFile(join(replacement, ruleFile), "placeholder");
  const original = (await run("/usr/bin/which", ["python3"])).stdout.trim();
  await writeFile(join(scripts, "python3"), [
    "#!/bin/sh",
    'if [ "$3" = read-sources ] && [ -d "$NN_AUDIT_REPLACEMENT" ]; then',
    '  mv "$NN_AUDIT_ROOT" "$NN_AUDIT_DISPLACED" && mv "$NN_AUDIT_REPLACEMENT" "$NN_AUDIT_ROOT" || exit 1',
    "fi",
    'exec "$NN_AUDIT_REAL_PYTHON" "$@"',
    "",
  ].join("\n"), { mode: 0o700 });
  Object.assign(env, {
    PATH: scripts + ":" + env.PATH, NN_AUDIT_REAL_PYTHON: original,
    NN_AUDIT_ROOT: root, NN_AUDIT_REPLACEMENT: replacement, NN_AUDIT_DISPLACED: displaced,
  });
  const result = await audit();
  assert.equal(result.exit, 4);
  assert.match(result.body.message, /workspace root changed before source capture/);
});

test("the real Clang used by table audit cannot read an unmapped file through its VFS", async t => {
  const { root, audit, env } = await setup(t, ["module.cpp"]);
  const outside = await mkdtemp("/tmp/nn-table-clang-sentinel-");
  t.after(() => rm(outside, { recursive: true, force: true }));
  const bin = join(root, "bin");
  await mkdir(bin);
  await writeFile(join(root, "module.cpp"), "void effect() {}\nvoid facade() { effect(); }\n");
  await writeFile(join(outside, "sentinel.hpp"), "inline int harmless_value() { return 1; }\n");
  await writeFile(join(outside, "probe.cpp"), '#include "sentinel.hpp"\n');
  const compiler = (await run("/usr/bin/which", ["clang++"])).stdout.trim();
  const marker = join(root, "compiler-control.txt");
  Object.assign(env, {
    PATH: bin + ":" + env.PATH, AUDIT_REAL_CLANG: compiler, AUDIT_PROBE: join(outside, "probe.cpp"),
    AUDIT_CLANG_MARKER: marker, AUDIT_CLANG_DIAGNOSTIC: join(root, "compiler-control.stderr"),
  });
  await writeFile(join(bin, "clang++"), [
    "#!/bin/sh",
    "overlay=",
    "next=false",
    'for argument in "$@"; do',
    '  if "$next"; then overlay="$argument"; next=false; fi',
    '  if [ "$argument" = -ivfsoverlay ]; then next=true; fi',
    "done",
    'test -n "$overlay" || exit 65',
    '"$AUDIT_REAL_CLANG" -fsyntax-only -nostdinc -nostdinc++ "$AUDIT_PROBE" || exit 66',
    '"$AUDIT_REAL_CLANG" -fsyntax-only -nostdinc -nostdinc++ -ivfsoverlay "$overlay" "$AUDIT_PROBE" 2>"$AUDIT_CLANG_DIAGNOSTIC" && exit 67',
    'echo verified > "$AUDIT_CLANG_MARKER"',
    'exec "$AUDIT_REAL_CLANG" "$@"',
    "",
  ].join("\n"), { mode: 0o700 });
  const result = await audit();
  assert.equal(result.exit, 0, JSON.stringify(result.body));
  assert.equal((await readFile(marker, "utf8")).trim(), "verified");
  assert.match(await readFile(env.AUDIT_CLANG_DIAGNOSTIC, "utf8"), /no such file|file not found/i);
});
