import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const binary = process.env.NN_CODE_TEST_BINARY
  ?? fileURLToPath(new URL("../dist/bin/nn-code", import.meta.url));
const modelsDir = existsSync(binary) ? join(dirname(realpathSync(binary)), "../../models") : null;
const haveModels = modelsDir !== null && ["discover-verify", "rust/call"].every(kind =>
  existsSync(join(modelsDir, kind, "candidate.json")));

const helpers = "fn picked() -> bool { true }\nfn dormant() -> bool { false }\n";
const cases = [
  {
    name: "a local assert that discards its argument shadows the known macro",
    source: 'macro_rules! assert { ($e:expr) => {{}}; }\npub fn run() { assert!(dormant()); }',
    observed: [],
  },
  {
    name: "the standard assert still evaluates its argument",
    source: "pub fn run() { assert!(picked()); }",
    observed: ["picked"],
  },
  {
    name: "a local assert can use its argument as an expression",
    source: 'macro_rules! assert { ($e:expr) => {{ let _ = $e; }}; }\npub fn run() { assert!(picked()); }',
    observed: ["picked"],
  },
  {
    name: "only the matching literal arm contributes calls",
    source: 'macro_rules! choose { (yes) => { picked() }; (no) => { dormant() }; }\npub fn run() { choose!(yes); }',
    observed: ["picked"],
  },
  {
    name: "a discarded expression contributes no call",
    source: 'macro_rules! discard { ($e:expr) => { 0 }; }\npub fn run() -> i32 { discard!(dormant()) }',
    observed: [],
  },
  {
    name: "a concrete zero-argument rule contributes its call",
    source: 'macro_rules! choose { () => { picked() }; }\npub fn run() { choose!(); }',
    observed: ["picked"],
  },
  {
    name: "a metavariable callee stays unresolved",
    source: 'macro_rules! dispatch { ($f:ident) => { $f() }; }\npub fn run() { dispatch!(picked); }',
    observed: ["picked"],
    incomplete: true,
  },
  {
    name: "tokens passed to stringify are never evaluated",
    source: 'macro_rules! inert { ($e:expr) => { stringify!($e) }; }\npub fn run() { inert!(dormant()); }',
    observed: [],
  },
  {
    name: "a block import can shadow a known macro alias",
    source: 'use std::assert as check;\npub fn run() { use std::stringify as check; check!(dormant()); }',
    observed: [],
    incomplete: true,
  },
  {
    name: "macro_use can extend a definition beyond its module",
    source: 'macro_rules! m { () => { dormant() }; }\n#[macro_use] mod other { macro_rules! m { () => { () }; } }\npub fn run() { m!(); }',
    observed: [],
    incomplete: true,
  },
  {
    name: "an edition-dependent fragment stays unresolved",
    source: 'macro_rules! m { ($e:expr) => { dormant() }; (_) => { () }; }\npub fn run() { m!(_); }',
    observed: [],
    incomplete: true,
  },
  {
    name: "a conditional capture use stays unresolved",
    source: 'macro_rules! m { ($e:expr) => {{ #[cfg(any())] let _ = $e; }}; }\npub fn run() { m!(dormant()); }',
    observed: [],
    incomplete: true,
  },
  {
    name: "an expansion-local function pointer is not a same-name function",
    source: 'macro_rules! m { ($e:expr) => {{ let dormant: fn() -> bool = $e; dormant(); }}; }\npub fn run() { m!(picked); }',
    observed: [],
    indirect: /picked as fn/,
    incomplete: true,
  },
  {
    name: "a nonempty invocation skips the empty matcher",
    source: 'macro_rules! m { () => { () }; ($e:expr) => { $e }; }\npub fn run() { m!(picked()); }',
    observed: ["picked"],
  },
  {
    name: "an unrelated function-local macro does not shadow standard assert",
    source: 'fn other() { macro_rules! assert { ($e:expr) => {{}}; } }\npub fn run() { assert!(picked()); }',
    observed: ["picked"],
  },
  {
    name: "a raw identifier names the same macro import",
    source: 'pub fn run() { use std::stringify as r#assert; assert!(dormant()); }',
    observed: [],
  },
  {
    name: "nested macro arguments preserve conditional expansion uncertainty",
    source: 'macro_rules! m { ($e:expr) => { assert!({ #[cfg(any())] let _ = $e; true }); }; }\npub fn run() { m!(dormant()); }',
    observed: [],
    incomplete: true,
  },
];

for (const row of cases) {
  test(`Rust macro calls: ${row.name}`, {
    skip: !haveModels && !process.env.NN_CODE_TEST_BINARY && "requires explicit discover-verify and Rust call model packages",
  }, async t => {
    const repo = await mkdtemp(join(tmpdir(), "nn-rust-call-macro-"));
    t.after(() => rm(repo, { recursive: true, force: true }));
    await writeFile(join(repo, "lib.rs"), helpers + row.source + "\n");

    const compile = spawnSync("rustc", ["--crate-type=lib", "--emit=mir", "lib.rs", "-o", "lib.mir"], {
      cwd: repo, encoding: "utf8", timeout: 15_000,
    });
    assert.ifError(compile.error);
    assert.equal(compile.status, 0, compile.stderr);
    const mir = await readFile(join(repo, "lib.mir"), "utf8");
    const body = mir.match(/^fn run\([^]*?^}/m)?.[0];
    assert.ok(body);
    const realCalls = Array.from(body.matchAll(/= (picked|dormant)\(\) ->/g), match => match[1]);
    assert.deepEqual(realCalls, row.observed);
    if (row.indirect) assert.match(body, row.indirect);

    const command = spawnSync(binary, ["discover-verify", "--repo", repo, "--scope", "lib.rs",
      "--language", "rust", "--kind", "calls", "--symbol", "run", "--max-depth", "2", "--full"], {
      cwd: repo, encoding: "utf8", timeout: 30_000,
      env: { ...process.env, NN_CODE_HOME: join(repo, "logs") },
    });
    assert.ifError(command.error);
    const receipt = JSON.parse(command.stdout);
    assert.deepEqual(receipt.verifiedEntities.flatMap(entity =>
      entity.edges.map(edge => edge.callee)), row.incomplete ? [] : realCalls.map(name => `lib.rs#${name}`));
    assert.equal(command.status, row.incomplete ? 2 : 0, command.stdout);
    assert.equal(receipt.status, row.incomplete ? "incomplete" : "achieved");
    if (row.incomplete) assert.ok(receipt.gaps.some(gap => gap.code === "RUST_MACRO_INVOCATION_UNEXPANDED"));
    assert.ok(receipt.modelSelections.some(step => step.selectedAction === "DISPATCH_VERIFY"));
  });
}
