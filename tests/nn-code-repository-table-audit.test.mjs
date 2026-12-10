import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const entry = fileURLToPath(new URL("../application/repository-table/cli.mjs", import.meta.url));
const installed = process.env.NN_CODE_TABLE_TEST_BIN;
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
