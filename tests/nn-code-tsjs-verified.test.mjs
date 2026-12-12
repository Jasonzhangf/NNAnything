import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const binary = process.env.NN_CODE_TEST_BINARY ?? fileURLToPath(new URL("../dist/bin/nn-code", import.meta.url));

async function fixture(t, files) {
  const repo = await mkdtemp(join(tmpdir(), "nn-code-verified-"));
  t.after(() => rm(repo, { recursive: true, force: true }));
  for (const [file, source] of Object.entries(files)) {
    const target = join(repo, file);
    await mkdir(join(target, ".."), { recursive: true });
    await writeFile(target, source);
  }
  return repo;
}

function cli(repo, command, ...args) {
  const result = spawnSync(binary, [command, "--evidence-only", "--repo", repo, ...args], { encoding: "utf8" });
  assert.ifError(result.error);
  return { exit: result.status, body: JSON.parse(result.stdout || result.stderr) };
}

function git(repo, ...args) {
  const result = spawnSync("git", args, { cwd: repo, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
}

for (const lang of ["ts", "js"]) {
  test(`${lang} confirms static alias and call ownership while retaining dynamic gaps`, async (t) => {
    const repo = await fixture(t, {
      ["entry." + lang]: 'import { run } from "./barrel.js";\nexport function start(){ return run(); } export function other(){ return 0; }\nexport function dynamic(o, k){ return o[k](); }\n',
      ["barrel." + lang]: 'export { leaf as run } from "./leaf.js";\n',
      ["leaf." + lang]: 'export function leaf(){ return 42; }\n',
      ["unrelated." + lang]: 'function shadow(){ const run = () => 0; return run(); }\n',
    });
    const { body } = cli(repo, "query", "--language", lang, "--symbol", "start,other,leaf,dynamic", "--no-log");
    assert.equal(body.trace.backend, "typescript_compiler");
    const [start, other, leaf, dynamic] = body.results;
    assert.equal(start.callees[0].callee, "leaf");
    assert.equal(start.callees[0].judgment, "known");
    assert.equal(start.callees[0].evidence.target.file, "leaf." + lang);
    assert.deepEqual(start.callees[0].evidence.aliasPath.map(site => site.file), ["entry." + lang, "barrel." + lang]);
    assert.deepEqual(other.callees, []);
    assert.ok(leaf.references.some(ref => ref.file === "entry." + lang && ref.role === "call"));
    assert.ok(!leaf.references.some(ref => ref.file === "unrelated." + lang));
    assert.equal(dynamic.callees[0].judgment, "unknown");
    assert.equal(dynamic.callees[0].calleeFile, null);
    const combined = cli(repo, "query", "--language", lang, "--scope", "entry." + lang,
      "--pattern", "run(", "--fixed-strings", "--no-log").body;
    assert.equal(combined.matches[0].file, "entry." + lang);
    assert.equal(combined.results[0].symbol, "leaf");
    assert.equal(combined.results[0].declarations[0].file, "leaf." + lang);
    const alias = cli(repo, "query", "--language", lang, "--scope", "entry." + lang,
      "--symbol", "run", "--file", "entry." + lang).body.results[0];
    assert.equal(alias.declarations[0].file, "leaf." + lang);
    assert.equal(alias.aliases[0].source.file, "entry." + lang);
  });

  test(lang + " value-flow follows actual declarations and compound writes", async (t) => {
    const file = "values." + lang;
    const repo = await fixture(t, {
      [file]: "export function example(flag) {\n  let value = 1;\n  if (flag) value = 5;\n  value++;\n  const alias = value;\n  return alias;\n}\n",
    });
    const result = cli(repo, "value-flow", "--language", lang, "--anchor-file", file,
      "--anchor-symbol", "alias", "--direction", "origin", "--max-depth", "3", "--no-log");
    assert.equal(result.body.trace.backend, "typescript_value_flow");
    assert.ok(result.body.sites.some(site => site.symbolName === "value" && site.pointSpan.startLine === 4));
    assert.ok(result.body.edges.length > 0);
    const { body } = cli(repo, "query", "--language", lang, "--symbol", "value", "--no-log");
    assert.ok(body.results[0].references.some(ref => ref.line === 4 && ref.role === "read_write"));
  });
}

test("value-flow reports an incomplete origin when the depth bound cuts a path", async t => {
  const repo = await fixture(t, {
    "chain.ts": "const initial = 7;\nconst next = initial;\nconst result = next;\n",
  });
  const args = ["--anchor-file", "chain.ts", "--anchor-symbol", "result", "--direction", "origin"];
  const shallow = cli(repo, "value-flow", ...args, "--max-depth", "1");
  assert.equal(shallow.exit, 2, JSON.stringify(shallow.body));
  assert.equal(shallow.body.status, "unknown");
  assert.equal(shallow.body.resolution, "depth_limit");
  assert.ok(shallow.body.edges.length > 0);
  const deep = cli(repo, "value-flow", ...args, "--max-depth", "3");
  assert.equal(deep.exit, 0, JSON.stringify(deep.body));
  assert.equal(deep.body.resolution, "complete");
  assert.ok(deep.body.edges.length > shallow.body.edges.length);
});

test("value-flow preserves block-local declaration identity", async (t) => {
  const repo = await fixture(t, {
    "block.ts": "export function f() {\n  let value = 1;\n  { let value = 2; value += 3; }\n  const result = value;\n  return result;\n}\n",
  });
  const { body } = cli(repo, "value-flow", "--language", "ts", "--anchor-file", "block.ts",
    "--anchor-symbol", "result", "--max-depth", "3", "--no-log");
  assert.equal(body.status, "achieved");
  const literals = body.sites.filter(site => site.pointRole === "expr_leaf").map(site => site.symbolName);
  assert.deepEqual(literals, ["1"]);
});

test("value-flow follows compiler-confirmed callees and leaves shadowed function arguments unresolved", async (t) => {
  const repo = await fixture(t, {
    "callee.ts": "export function transform(input: number) { return input; }\n",
    "entry.ts": 'import { transform as apply } from "./callee.js";\n'
      + "export function good() { const result = apply(42); return result; }\n"
      + "export function bad(apply: (x: number) => number) { const shadowed = apply(99); return shadowed; }\n",
  });
  const options = ["--anchor-file", "entry.ts", "--direction", "origin", "--max-depth", "3", "--no-log"];
  const verified = cli(repo, "value-flow", ...options, "--anchor-symbol", "result", "--anchor-lexical-path", "good");
  assert.ok(verified.body.sites.some(site => site.filePath === "callee.ts" && site.pointRole === "def_param"));
  assert.ok(verified.body.edges.some(edge => edge.edgeKind === "arg_to_param"));
  const unresolved = cli(repo, "value-flow", ...options, "--anchor-symbol", "shadowed", "--anchor-lexical-path", "bad");
  assert.equal(unresolved.body.status, "unknown");
  assert.ok(unresolved.body.unresolvedSites.some(site => site.reasonCode === "STATIC_CALLEE_UNPROVEN"));
  assert.ok(!unresolved.body.sites.some(site => site.filePath === "callee.ts"));
});

test("a static reference to a reassigned function leaves the call target unknown", async (t) => {
  const repo = await fixture(t, {
    "entry.js": "export function target() { return 1; }\nexport function start() { return target(); }\ntarget = () => 2;\n",
  });
  const { body } = cli(repo, "query", "--language", "js", "--symbol", "start,target");
  assert.equal(body.results[0].callees[0].judgment, "unknown");
  assert.ok(body.results[1].references.some(ref => ref.line === 3 && ref.role === "write"));
});

test("the default query and calls path expose dynamic lexical lookup", async (t) => {
  const repo = await fixture(t, {
    "script.js": "function leaf() { return 1; }\nfunction go(obj) { with (obj) return leaf(); }\n",
  });
  const query = cli(repo, "query", "--symbol", "go");
  assert.equal(query.body.trace.backend, "typescript_compiler");
  assert.equal(query.body.trace.dynamicScopes.length, 1);
  const graph = cli(repo, "calls", "--entry-symbol", "go");
  assert.equal(graph.body.edges[0].judgment, "unknown");
  assert.equal(graph.body.edges[0].evidence.target, null);
});

test("each project resolves an identically named alias against its own configuration", async (t) => {
  const config = '{"compilerOptions":{"baseUrl":".","paths":{"@target":["target.ts"]}}}';
  const repo = await fixture(t, {
    "a/tsconfig.json": config, "b/tsconfig.json": config,
    "a/target.ts": "export function leaf() { return 'a'; }\n",
    "b/target.ts": "export function leaf() { return 'b'; }\n",
    "a/entry.ts": 'import { leaf } from "@target"; export function runA() { return leaf(); }\n',
    "b/entry.ts": 'import { leaf } from "@target"; export function runB() { return leaf(); }\n',
  });
  const { body } = cli(repo, "query", "--symbol", "runA,runB");
  assert.deepEqual(body.results.map(row => row.callees[0].evidence.target.file), ["a/target.ts", "b/target.ts"]);
  assert.deepEqual(body.trace.projectContexts.map(row => row.config), ["a/tsconfig.json", "b/tsconfig.json"]);
});

test("a foreign re-export cannot confirm a target using the importer's alias configuration", async (t) => {
  const config = '{"compilerOptions":{"baseUrl":".","paths":{"@target":["target.ts"]}}}';
  const repo = await fixture(t, {
    "a/tsconfig.json": config, "b/tsconfig.json": config,
    "a/target.ts": "export function leaf() { return 'a'; }\n",
    "b/target.ts": "export function leaf() { return 'b'; }\n",
    "b/barrel.ts": 'export { leaf } from "@target";\n',
    "a/entry.ts": 'import { leaf } from "../b/barrel.js"; export function run() { return leaf(); }\n',
  });
  const { body } = cli(repo, "query", "--symbol", "run,leaf");
  assert.equal(body.status, "bounded_unknown");
  assert.ok(body.trace.deferredProjectFiles.includes("b/barrel.ts"));
  assert.equal(body.results[0].callees[0].judgment, "unknown");
  assert.equal(body.results[0].callees[0].evidence.target, null);
  assert.ok(!body.results[1].references.some(ref => ref.file === "a/entry.ts"));
});

test("an unreadable imported source prevents an unsupported absence claim", async (t) => {
  const repo = await fixture(t, {
    "entry.ts": 'import { leaf } from "./dep.js"; export function read() { return leaf(); }\n',
    "dep.ts": Buffer.from([0xff]),
  });
  const { body } = cli(repo, "query", "--scope", "entry.ts", "--symbol", "missing");
  assert.equal(body.status, "bounded_unknown");
  assert.ok(body.trace.reads.some(row => row.file === "dep.ts" && row.outcome === "failed"));
});

test("the call graph retains the body of a wrapped function initializer", async (t) => {
  const repo = await fixture(t, {
    "entry.ts": "function leaf() { return 1; }\nexport const run = ((): number => leaf()) as () => number;\n",
  });
  const { body } = cli(repo, "calls", "--entry-symbol", "run");
  assert.equal(body.edges[0].callee, "leaf");
  assert.equal(body.edges[0].judgment, "known");
});

test("a destructured formal does not shift the next positional argument", async (t) => {
  const repo = await fixture(t, {
    "entry.ts": "function read({a,b}: {a: number,b: number}, c: number) { return c; }\n"
      + "export function f() { const result = read({a: 1,b: 2}, 42); return result; }\n",
  });
  const { body } = cli(repo, "value-flow", "--anchor-file", "entry.ts", "--anchor-symbol", "result", "--max-depth", "3");
  const literals = body.sites.filter(site => site.pointRole === "expr_leaf").map(site => site.symbolName);
  assert.deepEqual(literals, ["42"]);
  assert.ok(body.unresolvedSites.some(site => site.reasonCode === "FORMAL_BINDING_UNPROVEN"));
});

test("same-function invocations never supply another invocation's values", async (t) => {
  const repo = await fixture(t, {
    "entry.ts": "function id(value: number) { return value; }\n"
      + "export function f() { id(99); const result = id(42); return result; }\n",
  });
  const { body } = cli(repo, "value-flow", "--anchor-file", "entry.ts", "--anchor-symbol", "result", "--max-depth", "3");
  assert.equal(body.status, "unknown");
  assert.ok(!body.sites.some(site => site.symbolName === "99"));
  assert.equal(body.trace.multipleInvocations[0].sites.length, 2);
});

test("rest parameter collection does not report the first argument as the entire value", async (t) => {
  const repo = await fixture(t, {
    "entry.ts": "function second(...values: number[]) { return values[1]; }\n"
      + "export function f() { const result = second(5, 42); return result; }\n",
  });
  const { body } = cli(repo, "value-flow", "--anchor-file", "entry.ts", "--anchor-symbol", "result");
  assert.equal(body.status, "unknown");
  assert.ok(body.unresolvedSites.some(site => site.reasonCode === "STATIC_CALLEE_UNPROVEN"));
  assert.ok(!body.sites.some(site => site.symbolName === "5" && site.pointRole === "expr_leaf"));
});

test("value-flow retains the outer variable after a shadowed try block", async (t) => {
  const repo = await fixture(t, {
    "entry.ts": "export function f() {\n  let value = 1;\n  try { let value = 2; value = 3; } finally {}\n"
      + "  const result = value;\n  return result;\n}\n",
  });
  const { body } = cli(repo, "value-flow", "--anchor-file", "entry.ts", "--anchor-symbol", "result");
  assert.equal(body.status, "achieved");
  assert.deepEqual(body.sites.filter(site => site.pointRole === "expr_leaf").map(site => site.symbolName), ["1"]);
});

test("value-flow cannot confirm an unreachable assignment before finally", async (t) => {
  const repo = await fixture(t, {
    "entry.js": "export function f() {\n  let value = 1;\n  try { throw 0; value = 3; }\n"
      + "  finally { const result = value; return result; }\n}\n",
  });
  const { body } = cli(repo, "value-flow", "--anchor-file", "entry.js", "--anchor-symbol", "result");
  assert.equal(body.status, "unknown");
  assert.ok(!body.sites.some(site => site.symbolName === "3"));
  assert.ok(body.unresolvedSites.some(site => site.reasonCode === "ABRUPT_CONTROL_FLOW_UNPROVEN" && site.siteSpan.startLine === 3));
});

test("literal control conditions exclude unreachable or overwritten origins", async (t) => {
  const repo = await fixture(t, {
    "choose.js": "export function f() { let x = 1; if (false) x = 3; const result = x; return result; }",
    "skip.js": "export function f() { let x = 1; while (false) x = 3; const result = x; return result; }",
    "once.js": "export function f() { let x = 1; do { x = 3; } while (false); const result = x; return result; }",
    "ternary.js": "export function f() { const result = false ? 3 : 1; return result; }",
    "logical.js": "export function f() { let x = 1; false && (x = 3); const result = x; return result; }",
  });
  for (const [file, leaf] of [["choose.js", "1"], ["skip.js", "1"], ["once.js", "3"], ["ternary.js", "1"], ["logical.js", "1"]]) {
    const { body } = cli(repo, "value-flow", "--scope", file, "--anchor-file", file, "--anchor-symbol", "result");
    assert.equal(body.status, "achieved", file);
    assert.deepEqual(body.sites.filter(site => site.pointRole === "expr_leaf").map(site => site.symbolName), [leaf], file);
  }
});

test("value-flow preserves the evidence gap for field and captured binding writes", async (t) => {
  const repo = await fixture(t, {
    "field.mjs": "export function f() { let box = { value: 1 }; box.value = 3; const result = box.value; return result; }",
    "capture.mjs": "export function f() { let x = 1; function set() { x = 3; } set(); const result = x; return result; }",
  });
  const field = cli(repo, "value-flow", "--scope", "field.mjs", "--anchor-file", "field.mjs", "--anchor-symbol", "result").body;
  assert.equal(field.status, "unknown");
  assert.ok(field.unresolvedSites.some(site => site.reasonCode === "PROPERTY_VALUE_UNPROVEN"));
  assert.deepEqual(field.edges, []);
  const captured = cli(repo, "value-flow", "--scope", "capture.mjs", "--anchor-file", "capture.mjs", "--anchor-symbol", "result").body;
  assert.equal(captured.status, "unknown");
  assert.equal(captured.trace.capturedWrites[0].file, "capture.mjs");
  assert.deepEqual(captured.edges, []);
});

test("value-flow retains the span of an unproven loop-condition effect", async (t) => {
  const repo = await fixture(t, { "effect.mjs": "export function f() { let x = 1;\n"
    + "  while ((x = 3, false)) {}\n  const result = x; return result; }\n" });
  const { body } = cli(repo, "value-flow", "--anchor-file", "effect.mjs", "--anchor-symbol", "result");
  assert.equal(body.status, "unknown");
  assert.deepEqual(body.edges, []);
  assert.ok(body.unresolvedSites.some(site => site.reasonCode === "LOOP_CONDITION_EFFECT_UNPROVEN" && site.siteSpan.startLine === 2));
});

test("search reports text matches and no match with the same exit convention as rg", async (t) => {
  const repo = await fixture(t, { "README.md": "alpha beta\n", "a.ts": "// alpha --help\n" });
  const match = cli(repo, "search", "--fixed-strings", "--pattern", "alpha");
  assert.equal(match.exit, 0);
  assert.deepEqual(match.body.matches.map(row => row.file).sort(), ["README.md", "a.ts"]);
  const empty = cli(repo, "search", "--fixed-strings", "--pattern", "absent");
  assert.equal(empty.exit, 1);
  assert.equal(empty.body.status, "not_found");
  const regex = cli(repo, "search", "--regex", "--pattern", "alpha\\s+beta");
  assert.deepEqual(regex.body.matches.map(row => row.file), ["README.md"]);
  const flagShaped = cli(repo, "search", "--fixed-strings", "--pattern", "--help");
  assert.equal(flagShaped.exit, 0);
  assert.deepEqual(flagShaped.body.matches.map(row => row.file), ["a.ts"]);
});

test("dependency audit compares Git index edges, including aliases and type-only imports", async (t) => {
  const repo = await fixture(t, {
    "tsconfig.json": '{"compilerOptions":{"baseUrl":".","paths":{"@app/*":["app/*"]}}}',
    "core/main.ts": "export const allowed = true;\n",
    "app/types.ts": "export interface Shape { value: number }\n",
    "policy.json": '{"forbid":[{"id":"core-to-app","from":"core/","to":"app/"}]}',
  });
  git(repo, "init", "-q");
  git(repo, "add", ".");
  git(repo, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "base");
  await writeFile(join(repo, "core/main.ts"), 'import type { Shape } from "@app/types";\nexport const added: Shape = { value: 1 };\n');
  git(repo, "add", "core/main.ts");
  await writeFile(join(repo, "core/main.ts"), "export const allowed = true;\n");
  const { exit, body } = cli(repo, "audit", "--staged", "--rules", "policy.json");
  assert.equal(exit, 1);
  assert.equal(body.status, "violations");
  assert.equal(body.violations[0].rule, "core-to-app");
  assert.equal(body.violations[0].edge.target, "app/types.ts");
  assert.equal(body.violations[0].edge.kind, "type_import");
  const hooks = join(repo, ".git", "fixture-hooks");
  await mkdir(hooks);
  await writeFile(join(hooks, "pre-commit"),
    "#!/bin/sh\nexec \"$NN_CODE_TEST_BINARY\" audit --evidence-only --repo . --staged --rules policy.json\n", { mode: 0o755 });
  const commitWithHook = message => spawnSync("git", [
    "-c", "core.hooksPath=" + hooks, "-c", "user.name=Fixture",
    "-c", "user.email=fixture@example.invalid", "commit", "-qm", message,
  ], { cwd: repo, encoding: "utf8", env: { ...process.env, NN_CODE_TEST_BINARY: binary } });
  const refused = commitWithHook("invalid result");
  assert.equal(refused.status, 1);
  assert.match(refused.stdout + refused.stderr, /"status":"violations"/);

  await writeFile(join(repo, "core/main.ts"), "export const allowed = false;\n");
  git(repo, "add", "core/main.ts");
  const admitted = commitWithHook("allowed result");
  assert.equal(admitted.status, 0, admitted.stderr);
});

test("TS/JS dependency audit refuses a Rust policy before certifying an indirect write", async (t) => {
  const forbid = [{ id: "write", from: "src/", to: "protected_write" }];
  const repo = await fixture(t, {
    "src/main.rs": "fn protected_write() {}\nfn main() { let apply = protected_write; apply(); }\n",
    "rust-policy.json": JSON.stringify({ language: "rust", forbid }),
    "implicit-policy.json": JSON.stringify({ forbid }),
  });
  git(repo, "init", "-q");
  git(repo, "add", ".");
  for (const args of [["--rules", "rust-policy.json"],
    ["--rules", "implicit-policy.json", "--language", "rust"],
    ["--rules", "rust-policy.json", "--language", "ts"]]) {
    const { exit, body } = cli(repo, "audit", "--no-log", "--staged", ...args);
    assert.equal(exit, 4, JSON.stringify(body));
    assert.equal(body.reasonCode, "AUDIT_LANGUAGE_UNSUPPORTED");
    assert.match(body.message, /nn-code table audit/);
  }
});

test("dependency audit follows staged resolution changes for an unchanged importer", async (t) => {
  const normalConfig = '{"compilerOptions":{"baseUrl":".","paths":{"@target":["core/local.ts"]}}}';
  const repo = await fixture(t, {
    "tsconfig.json": normalConfig,
    "core/main.ts": 'import { item } from "@target";\nexport const read = item;\n',
    "core/local.ts": "export const item = 1;\n",
    "app/remote.ts": "export const item = 2;\n",
    "policy.json": '{"forbid":[{"id":"core-to-app","from":"core/","to":"app/"}]}',
  });
  git(repo, "init", "-q");
  git(repo, "add", ".");
  git(repo, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "base");
  await writeFile(join(repo, "tsconfig.json"), '{"compilerOptions":{"baseUrl":".","paths":{"@target":["app/remote.ts"]}}}');
  git(repo, "add", "tsconfig.json");
  await writeFile(join(repo, "tsconfig.json"), normalConfig);
  const { body } = cli(repo, "audit", "--staged", "--rules", "policy.json");
  assert.equal(body.status, "violations");
  assert.equal(body.violations[0].edge.file, "core/main.ts");
  assert.equal(body.violations[0].edge.target, "app/remote.ts");
});

test("dependency audit proves literal CommonJS imports and retains changed computed imports", async (t) => {
  const repo = await fixture(t, {
    "core/entry.cjs": "module.exports = 0;\n",
    "app/helper.cjs": "module.exports = 1;\n",
    "policy.json": '{"forbid":[{"id":"core-to-app","from":"core/","to":"app/"}]}',
  });
  git(repo, "init", "-q");
  git(repo, "add", ".");
  git(repo, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "base");
  await writeFile(join(repo, "core/entry.cjs"), 'module.exports = module.require("../app/helper.cjs");\n');
  git(repo, "add", "core/entry.cjs");
  const known = cli(repo, "audit", "--staged", "--rules", "policy.json");
  assert.equal(known.exit, 1);
  assert.equal(known.body.violations[0].edge.kind, "require");

  await writeFile(join(repo, "core/entry.cjs"), 'module.exports = module["require"]("../app/helper.cjs");\n');
  git(repo, "add", "core/entry.cjs");
  const bracket = cli(repo, "audit", "--staged", "--rules", "policy.json");
  assert.equal(bracket.exit, 1);
  assert.equal(bracket.body.violations[0].edge.target, "app/helper.cjs");

  await writeFile(join(repo, "core/entry.cjs"), 'module.exports = (require)("../app/helper.cjs");\n');
  git(repo, "add", "core/entry.cjs");
  const wrapped = cli(repo, "audit", "--staged", "--rules", "policy.json");
  assert.equal(wrapped.exit, 1);
  assert.equal(wrapped.body.violations[0].edge.target, "app/helper.cjs");

  await writeFile(join(repo, "core/entry.cjs"), 'module["require"] = () => 1; module.exports = module.require("../app/helper.cjs");\n');
  git(repo, "add", "core/entry.cjs");
  const rebound = cli(repo, "audit", "--staged", "--rules", "policy.json");
  assert.equal(rebound.exit, 2);
  assert.deepEqual(rebound.body.violations, []);
  assert.equal(rebound.body.unresolved[0].kind, "require");

  await writeFile(join(repo, "core/entry.cjs"), 'Object.defineProperty(module, "require", { value: () => 1 }); module.exports = module.require("../app/helper.cjs");\n');
  git(repo, "add", "core/entry.cjs");
  const defined = cli(repo, "audit", "--staged", "--rules", "policy.json");
  assert.equal(defined.exit, 2);
  assert.deepEqual(defined.body.violations, []);
  assert.equal(defined.body.unresolved[0].kind, "require");

  await writeFile(join(repo, "core/entry.cjs"), 'Object.defineProperty(module, "require", { value: () => 1 }); module.exports = (require)("../app/helper.cjs");\n');
  git(repo, "add", "core/entry.cjs");
  const delegated = cli(repo, "audit", "--staged", "--rules", "policy.json");
  assert.equal(delegated.exit, 2);
  assert.deepEqual(delegated.body.violations, []);
  assert.equal(delegated.body.unresolved[0].kind, "require");

  await writeFile(join(repo, "core/entry.cjs"), "module.exports = name => import(name);\n");
  git(repo, "add", "core/entry.cjs");
  const dynamic = cli(repo, "audit", "--staged", "--rules", "policy.json");
  assert.equal(dynamic.exit, 2);
  assert.equal(dynamic.body.unresolved[0].resolution, "dynamic");
  assert.equal(dynamic.body.unresolved[0].expression, "name");
});

test("dependency audit cannot clear a computed import when only its input changes", async (t) => {
  const repo = await fixture(t, {
    "core/entry.mts": 'const name = "./local.mjs";\nexport const load = () => import(name);\n',
    "core/local.mts": "export const local = true;\n",
    "app/remote.mts": "export const local = false;\n",
    "policy.json": '{"forbid":[{"id":"core-to-app","from":"core/","to":"app/"}]}',
  });
  git(repo, "init", "-q");
  git(repo, "add", ".");
  git(repo, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "base");
  await writeFile(join(repo, "core/entry.mts"), 'const name = "../app/remote.mjs";\nexport const load = () => import(name);\n');
  git(repo, "add", "core/entry.mts");
  const { body, exit } = cli(repo, "audit", "--staged", "--rules", "policy.json");
  assert.equal(exit, 2);
  assert.equal(body.status, "incomplete");
  assert.deepEqual(body.added, []);
  assert.equal(body.unresolved[0].expression, "name");
  assert.equal(body.unresolved[0].file, "core/entry.mts");
});

test("a failed compiler setup preserves the attempted request and stop stage", async (t) => {
  const repo = await fixture(t, {
    "entry.ts": "export const value = 1;\n",
    "tsconfig.json": '{"compilerOptions":{"module":"invalid-module-kind"}}',
  });
  const { body, exit } = cli(repo, "query", "--scope", "entry.ts", "--symbol", "value");
  assert.equal(exit, 2);
  assert.equal(body.status, "rejected");
  assert.match(body.message, /module/);
  assert.deepEqual(body.trace, {
    command: "query", scopes: ["entry.ts"], backend: "typescript_compiler", stoppedAt: "analysis",
  });
  const missingNode = spawnSync(binary, ["query", "--repo", repo, "--symbol", "value"], {
    encoding: "utf8", env: { ...process.env, PATH: repo },
  });
  assert.equal(missingNode.status, 2);
  const launch = JSON.parse(missingNode.stdout);
  assert.equal(launch.reasonCode, "COMPILER_BACKEND_UNAVAILABLE");
  assert.deepEqual(launch.trace, { command: "query", stoppedAt: "backend_launch" });
  const badOption = spawnSync(binary, ["query", "--repo", repo, "--symbol", "value"], {
    encoding: "utf8", env: { ...process.env, NODE_OPTIONS: "--nnanything-unknown-option" },
  });
  assert.equal(badOption.status, 2);
  const startup = JSON.parse(badOption.stdout);
  assert.equal(startup.reasonCode, "COMPILER_BACKEND_UNAVAILABLE");
  assert.match(startup.message, /nnanything-unknown-option/);
  assert.deepEqual(startup.trace, { command: "query", stoppedAt: "backend_launch" });

  const preload = join(repo, "startup.cjs");
  await writeFile(preload, 'process.stdout.write("startup diagnostic\\n"); process.exit(7);\n');
  const preempted = spawnSync(binary, ["query", "--repo", repo, "--symbol", "value"], {
    encoding: "utf8", env: { ...process.env, NODE_OPTIONS: "--require=" + preload },
  });
  assert.equal(preempted.status, 2);
  const stopped = JSON.parse(preempted.stdout);
  assert.equal(stopped.reasonCode, "COMPILER_BACKEND_UNAVAILABLE");
  assert.match(stopped.message, /startup diagnostic/);
  assert.deepEqual(stopped.trace, { command: "query", stoppedAt: "backend_launch" });
});

test("dependency audit checks the package import condition of each staged reference", async (t) => {
  const repo = await fixture(t, {
    "package.json": '{"name":"scope-fixture","type":"module","imports":{"#target":{"import":"./app/leaf.mts","require":"./core/fallback.cts"}}}',
    "core/importer.mts": 'export const phase = "baseline";\n',
    "core/loader.cts": "module.exports = 0;\n",
    "core/fallback.cts": "export const value = 1;\n",
    "app/leaf.mts": "export const value = 42;\n",
    "policy.json": '{"forbid":[{"id":"core-to-app","from":"core/","to":"app/"}]}',
  });
  git(repo, "init", "-q");
  git(repo, "add", ".");
  git(repo, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "base");
  await writeFile(join(repo, "core/importer.mts"), 'import { value } from "#target";\nexport const phase = value;\n');
  await writeFile(join(repo, "core/loader.cts"), 'module.exports = require("#target");\n');
  git(repo, "add", "core/importer.mts", "core/loader.cts");
  const result = cli(repo, "audit", "--staged", "--rules", "policy.json");
  assert.equal(result.exit, 1);
  assert.deepEqual(result.body.added.map(edge => [edge.file, edge.target]), [
    ["core/importer.mts", "app/leaf.mts"], ["core/loader.cts", "core/fallback.cts"],
  ]);
  assert.deepEqual(result.body.violations.map(row => row.edge.file), ["core/importer.mts"]);
});
