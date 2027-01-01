import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..");
const NN_CODE_BIN =
  process.env.NN_CODE_TEST_BIN ||
  process.env.NN_CODE_BIN ||
  join(REPO_ROOT, "dist", "bin", "nn-code");
const INSTALLED_CHIPS_DIR = "/Users/fanzhang/.nn-node/models/chips";

const TEST_ENV = {
  ...process.env,
  NN_CODE_NO_AUTO_DAEMON: "1",
  PATH: `/Users/fanzhang/.nn-node/bin:/opt/homebrew/bin:/usr/local/bin:/Users/fanzhang/.cargo/bin:${process.env.PATH ?? ""}`,
};

function runNnCode(args, opts = {}) {
  const res = spawnSync(NN_CODE_BIN, args, {
    cwd: opts.cwd ?? REPO_ROOT,
    input: opts.input,
    encoding: "utf8",
    env: { ...TEST_ENV, ...(opts.env ?? {}) },
  });
  let json = null;
  const trimmed = (res.stdout ?? "").trim();
  if (trimmed.startsWith("{")) {
    const firstLine = trimmed.split("\n")[0];
    json = JSON.parse(firstLine);
  }
  return { status: res.status, stdout: res.stdout, stderr: res.stderr, json };
}

function initGitRepo(dir) {
  for (const args of [
    ["init", "-q"],
    ["config", "user.email", "test@example.com"],
    ["config", "user.name", "Test"],
  ]) {
    const r = spawnSync("git", args, { cwd: dir, encoding: "utf8" });
    assert.equal(r.status, 0, `git ${args.join(" ")} failed: ${r.stderr}`);
  }
}

test("Part A.1: Rust transparent expression macros close blocking gaps while opaque/redefined macros fail closed", () => {
  const work = mkdtempSync(join(tmpdir(), "nncode-alpha-rust-macro-"));
  try {
    const dbPath = join(work, "state.sqlite3");
    const repo = join(work, "repo");
    mkdirSync(join(repo, "src"), { recursive: true });

    // Replays real HumanAgent serde_json::json! + assert_eq! + format! + vec! patterns
    writeFileSync(
      join(repo, "src", "transparent.rs"),
      [
        "pub fn compute_seed(x: i32) -> i32 {",
        "    x + 1",
        "}",
        "",
        "pub fn build_payload(outcome: i32) -> String {",
        "    let items = vec![compute_seed(outcome)];",
        "    assert_eq!(compute_seed(outcome), items[0]);",
        "    let body = serde_json::json!({",
        '        "ok": outcome,',
        '        "seed": compute_seed(outcome),',
        "    });",
        '    format!("{}:{}", body, outcome)',
        "}",
        "",
      ].join("\n"),
    );

    const callsRes = runNnCode([
      "calls",
      "--repo",
      repo,
      "--scope",
      "src/transparent.rs",
      "--language",
      "rust",
      "--symbol",
      "compute_seed",
      "--db-path",
      dbPath,
    ]);
    assert.equal(callsRes.status, 0, `expected RC=0 on transparent macro calls, got ${callsRes.stdout}`);
    assert.equal(callsRes.json.status, "achieved");
    assert.equal(callsRes.json.gaps.length, 0);
    assert.equal(callsRes.json.verifiedCount, 3);
    assert.ok(callsRes.json.verifiedMatches.every((m) => m.caller === "build_payload"));

    const flowRes = runNnCode([
      "value-flow",
      "--repo",
      repo,
      "--scope",
      "src/transparent.rs",
      "--language",
      "rust",
      "--symbol",
      "outcome",
      "--direction",
      "sink",
      "--auto-anchor",
      "--db-path",
      dbPath,
    ]);
    assert.equal(flowRes.status, 0, `expected RC=0 on transparent macro value-flow, got ${flowRes.stdout}`);
    assert.equal(flowRes.json.status, "achieved");
    assert.equal(flowRes.json.gaps.length, 0);
    assert.equal(flowRes.json.verifiedCount, 6);

    // Opaque macro, nested opaque!(vec![...]), and locally redefined macro_rules! json MUST stay RC=2 fail-closed
    writeFileSync(
      join(repo, "src", "opaque.rs"),
      [
        "macro_rules! json {",
        "    ($x:ident) => { stringify!($x) };",
        "}",
        "pub fn target_fn() -> i32 { 7 }",
        "pub fn caller(val: i32) {",
        "    custom_dsl!(vec![target_fn()]);",
        "    let _ = json!(val);",
        "}",
        "",
      ].join("\n"),
    );

    const opaqueVerify = runNnCode([
      "discover-verify",
      "--repo",
      repo,
      "--scope",
      "src/opaque.rs",
      "--language",
      "rust",
      "--symbol",
      "target_fn",
      "--db-path",
      dbPath,
    ]);
    assert.equal(opaqueVerify.status, 2, "nested opaque!(vec![...]) must remain RC=2 incomplete");
    assert.equal(opaqueVerify.json.status, "incomplete");
    assert.ok(
      opaqueVerify.json.gaps.some((g) => g.code === "RUST_SITE_INSIDE_UNEXPANDED_MACRO"),
      "expected RUST_SITE_INSIDE_UNEXPANDED_MACRO gap",
    );

    const redefinedFlow = runNnCode([
      "value-flow",
      "--repo",
      repo,
      "--scope",
      "src/opaque.rs",
      "--language",
      "rust",
      "--symbol",
      "val",
      "--direction",
      "sink",
      "--auto-anchor",
      "--db-path",
      dbPath,
    ]);
    assert.equal(redefinedFlow.status, 2, "locally redefined macro_rules! json must remain RC=2 incomplete");
    assert.ok(
      redefinedFlow.json.gaps.some((g) => g.code === "RUST_SITE_INSIDE_UNEXPANDED_MACRO"),
    );
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("Part A.2: TS/JS catch(error) lexical anchor & non-escaping member exclusion unblock value-flow and nn-code check", () => {
  const work = mkdtempSync(join(tmpdir(), "nncode-alpha-tsjs-catch-"));
  try {
    const dbPath = join(work, "state.sqlite3");
    const repo = join(work, "repo");
    mkdirSync(join(repo, "src"), { recursive: true });
    mkdirSync(join(repo, ".nncode"), { recursive: true });
    initGitRepo(repo);
    writeFileSync(
      join(repo, ".nncode", "checks.toml"),
      [
        "use_defaults = true",
        "",
        "[[rules]]",
        'id = "catch-unconsumed-error"',
        'severity = "error"',
        'message = "Caught error must be logged or propagated"',
        'verify_flow_capture = "ERR"',
        "patterns = [",
        '  { lang = "javascript", ast = "try { $$$BODY } catch ($ERR) { $$$HANDLER }" },',
        "]",
        "",
      ].join("\n"),
    );

    // Replays real RouteCodex routes.js pattern: cached?.error + { error: ... } + catch (error) { console.error(error.message); }
    writeFileSync(
      join(repo, "src", "routes.js"),
      [
        "export function loadRoutes(cached, work) {",
        "  if (cached?.error) {",
        "    return { error: cached.error };",
        "  }",
        "  try {",
        "    return work();",
        "  } catch (error) {",
        "    console.error(error.message);",
        "    return { error: String(error) };",
        "  }",
        "}",
        "",
      ].join("\n"),
    );

    const flowRes = runNnCode([
      "value-flow",
      "--repo",
      repo,
      "--scope",
      "src/routes.js",
      "--language",
      "js",
      "--symbol",
      "error",
      "--direction",
      "sink",
      "--auto-anchor",
      "--db-path",
      dbPath,
    ]);
    assert.equal(flowRes.status, 0, `expected RC=0 zero-gap catch(error) sink flow, got ${flowRes.stdout}`);
    assert.equal(flowRes.json.status, "achieved");
    assert.equal(flowRes.json.gaps.length, 0);
    assert.deepEqual(flowRes.json.resolvedAnchor, {
      file: "src/routes.js",
      line: 7,
      col: 12,
      autoResolved: true,
    });
    assert.equal(flowRes.json.verifiedCount, 2);

    // Stage routes.js and verify `nn-code check --staged` dismisses handled catch(error) with RC=0 and 0 gaps
    spawnSync("git", ["add", "src/routes.js"], { cwd: repo });
    const cleanCheck = runNnCode([
      "check",
      "--repo",
      repo,
      "--staged",
      "--db-path",
      dbPath,
    ]);
    assert.equal(cleanCheck.status, 0, `handled catch(error) must pass nn-code check with RC=0: ${cleanCheck.stdout}`);
    assert.equal(cleanCheck.json.violationCount, 0);
    assert.equal(cleanCheck.json.gaps.length, 0);

    // Add a second file that silently swallows catch(error) even though cached?.error appears elsewhere in the file
    writeFileSync(
      join(repo, "src", "swallow.js"),
      [
        "export function loadBad(cached, work) {",
        "  if (cached?.error) return null;",
        "  try {",
        "    return work();",
        "  } catch (error) {",
        "    return null;",
        "  }",
        "}",
        "",
      ].join("\n"),
    );
    spawnSync("git", ["add", "src/swallow.js"], { cwd: repo });
    const badCheck = runNnCode([
      "check",
      "--repo",
      repo,
      "--staged",
      "--db-path",
      dbPath,
    ]);
    assert.equal(badCheck.status, 1, `unhandled catch(error) must return RC=1: ${badCheck.stdout}`);
    assert.equal(badCheck.json.violationCount, 1);
    assert.equal(badCheck.json.violations[0].file, "src/swallow.js");
    assert.equal(badCheck.json.gaps.length, 0);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("Part B: nn-code unused proves zero-consumer ablation, 1-step witness early-stop, --ignore-tests, config bindings, and honest RC=2 gaps", () => {
  const work = mkdtempSync(join(tmpdir(), "nncode-alpha-unused-"));
  try {
    const dbPath = join(work, "state.sqlite3");
    const foundryDir = join(work, "foundry");
    const repo = join(work, "repo");
    mkdirSync(join(repo, "src"), { recursive: true });
    mkdirSync(join(repo, "tests"), { recursive: true });
    mkdirSync(join(repo, "workflows"), { recursive: true });

    // 1. Rust: pure dead function, self-recursive dead function, live consumed function, test-only function, config-bound function, and opaque-macro candidate
    writeFileSync(
      join(repo, "src", "lib.rs"),
      [
        "pub fn truly_dead_helper(x: i32) -> i32 {",
        "    x * 2",
        "}",
        "",
        "pub fn self_recursive_dead(n: u32) -> u32 {",
        "    if n == 0 { 1 } else { self_recursive_dead(n - 1) }",
        "}",
        "",
        "pub fn active_operator(v: i32) -> i32 {",
        "    v + 10",
        "}",
        "",
        "pub fn test_only_helper() -> i32 {",
        "    42",
        "}",
        "",
        "pub fn config_wired_entry() -> i32 {",
        "    99",
        "}",
        "",
        "pub fn macro_hidden_fn() -> i32 {",
        "    7",
        "}",
        "",
      ].join("\n"),
    );
    writeFileSync(
      join(repo, "src", "consumer_a.rs"),
      [
        "// Mention active_operator in a comment only",
        "pub fn unrelated() -> i32 { 0 }",
        "",
      ].join("\n"),
    );
    writeFileSync(
      join(repo, "src", "consumer_b.rs"),
      [
        "use crate::active_operator;",
        "pub fn run_live() -> i32 {",
        "    active_operator(5)",
        "}",
        "",
      ].join("\n"),
    );
    writeFileSync(
      join(repo, "src", "macro_user.rs"),
      [
        "pub fn invoke_opaque() {",
        "    opaque_dsl!(macro_hidden_fn());",
        "}",
        "",
      ].join("\n"),
    );
    writeFileSync(
      join(repo, "tests", "helper_test.rs"),
      [
        "#[test]",
        "fn checks_test_only() {",
        "    assert_eq!(crate::test_only_helper(), 42);",
        "}",
        "",
      ].join("\n"),
    );
    writeFileSync(
      join(repo, "workflows", "pipeline.json"),
      JSON.stringify({ entryOperator: "config_wired_entry" }, null, 2),
    );

    // Proven unused + self-recursive dead -> RC=0, allUnused: true
    const deadRes = runNnCode([
      "unused",
      "--repo",
      repo,
      "--symbol",
      "truly_dead_helper,self_recursive_dead",
      "--db-path",
      dbPath,
    ]);
    assert.equal(deadRes.status, 0, `expected RC=0 for proven dead symbols: ${deadRes.stdout}`);
    assert.equal(deadRes.json.status, "achieved");
    assert.equal(deadRes.json.verdictAuthority, "deterministic_symbolic_receipts");
    assert.equal(deadRes.json.allUnused, true);
    assert.equal(deadRes.json.unusedCount, 2);
    assert.equal(deadRes.json.results[0].verdict, "proven_unused");
    assert.equal(deadRes.json.results[1].verdict, "proven_unused");
    assert.equal(deadRes.json.results[1].selfRecursiveCount, 1);

    // Live consumer across multiple candidate files -> RC=1, earlyStoppedOnWitness: true, microChipUsed when chips exist
    const chipsArgs = existsSync(INSTALLED_CHIPS_DIR)
      ? ["--chips-dir", INSTALLED_CHIPS_DIR]
      : [];
    const liveRes = runNnCode([
      "unused",
      "--repo",
      repo,
      "--symbol",
      "active_operator",
      "--foundry-dir",
      foundryDir,
      "--db-path",
      dbPath,
      ...chipsArgs,
    ]);
    assert.equal(liveRes.status, 1, `expected RC=1 for active_operator: ${liveRes.stdout}`);
    assert.equal(liveRes.json.allUnused, false);
    assert.equal(liveRes.json.inUseCount, 1);
    assert.equal(liveRes.json.results[0].verdict, "in_use_code");
    assert.equal(liveRes.json.results[0].earlyStoppedOnWitness, true);
    if (existsSync(join(INSTALLED_CHIPS_DIR, "op-symbol-disambig.nnbin"))) {
      assert.equal(liveRes.json.microChipUsed, true);
    }

    // Verify trace replay works for `unused`
    const traceRes = runNnCode([
      "trace",
      "--run-id",
      liveRes.json.runId,
      "--db-path",
      dbPath,
    ]);
    assert.equal(traceRes.status, 0);
    assert.equal(traceRes.json.queryKind, "unused");
    assert.ok(Array.isArray(traceRes.json.decisionPath));
    assert.ok(traceRes.json.decisionPath.length >= 2);

    // --ignore-tests separates test-only consumers from production consumers
    const withTests = runNnCode([
      "unused",
      "--repo",
      repo,
      "--symbol",
      "test_only_helper",
      "--db-path",
      dbPath,
    ]);
    assert.equal(withTests.status, 1);
    assert.equal(withTests.json.results[0].unused, false);

    const ignoreTests = runNnCode([
      "unused",
      "--repo",
      repo,
      "--symbol",
      "test_only_helper",
      "--ignore-tests",
      "--db-path",
      dbPath,
    ]);
    assert.equal(ignoreTests.status, 0, `expected RC=0 with --ignore-tests: ${ignoreTests.stdout}`);
    assert.equal(ignoreTests.json.results[0].unused, true);
    assert.equal(ignoreTests.json.results[0].verdict, "proven_unused");
    assert.equal(ignoreTests.json.results[0].ignoredTestConsumerCount, 1);

    // Config reference in workflows/pipeline.json -> RC=1, verdict: "in_use_config"
    const cfgRes = runNnCode([
      "unused",
      "--repo",
      repo,
      "--symbol",
      "config_wired_entry",
      "--db-path",
      dbPath,
    ]);
    assert.equal(cfgRes.status, 1);
    assert.equal(cfgRes.json.results[0].unused, false);
    assert.equal(cfgRes.json.results[0].verdict, "in_use_config");
    assert.equal(cfgRes.json.results[0].configReferences[0].file, "workflows/pipeline.json");

    // Opaque macro call -> honest RC=2 incomplete_gap, unused: false (never guessed unused!)
    const macroGapRes = runNnCode([
      "unused",
      "--repo",
      repo,
      "--symbol",
      "macro_hidden_fn",
      "--db-path",
      dbPath,
    ]);
    assert.equal(macroGapRes.status, 2, `opaque macro must return RC=2: ${macroGapRes.stdout}`);
    assert.equal(macroGapRes.json.status, "incomplete");
    assert.equal(macroGapRes.json.results[0].unused, false);
    assert.equal(macroGapRes.json.results[0].verdict, "incomplete_gap");
    assert.ok(
      macroGapRes.json.results[0].gaps.some((g) => g.code === "RUST_SITE_INSIDE_UNEXPANDED_MACRO"),
    );

    // 2. TS cross-file module shadow vs barrel `export *` soundness + batch --stdin
    const tsDir = join(repo, "tspkg");
    mkdirSync(tsDir, { recursive: true });
    writeFileSync(
      join(tsDir, "decl.ts"),
      "export function shadowedUnused() { return 1; }\n",
    );
    writeFileSync(
      join(tsDir, "other.ts"),
      [
        "function shadowedUnused() { return 2; }",
        "export function runOther() { return shadowedUnused(); }",
        "",
      ].join("\n"),
    );

    const shadowRes = runNnCode([
      "unused",
      "--repo",
      repo,
      "--scope",
      "tspkg",
      "--symbol",
      "shadowedUnused",
      "--anchor-file",
      "tspkg/decl.ts",
      "--anchor-line",
      "1",
      "--db-path",
      dbPath,
    ]);
    assert.equal(shadowRes.status, 0, `module_shadow in other.ts must prove decl.ts unused: ${shadowRes.stdout}`);
    assert.equal(shadowRes.json.results[0].unused, true);
    assert.equal(shadowRes.json.results[0].verdict, "proven_unused");

    // Add barrel `export * from './decl'` -> must turn fail-closed RC=2 TSJS_WILDCARD_REEXPORT_UNRESOLVED
    writeFileSync(join(tsDir, "index.ts"), "export * from './decl';\n");
    const barrelBatch = runNnCode(
      ["batch", "--stdin", "--repo", repo, "--continue-on-error", "--db-path", dbPath],
      {
        input: JSON.stringify([
          {
            id: "u-barrel",
            cmd: "unused",
            args: {
              scope: "tspkg",
              symbol: "shadowedUnused",
              anchor_file: "tspkg/decl.ts",
              anchor_line: 1,
              compact: true,
            },
          },
        ]),
      },
    );
    assert.equal(barrelBatch.json.results.length, 1);
    const bItem = barrelBatch.json.results[0];
    assert.equal(bItem.ok, false);
    assert.equal(bItem.result.status, "incomplete");
    assert.equal(bItem.result.results[0].unused, false);
    assert.ok(
      bItem.result.gaps.some((g) => g.code === "TSJS_WILDCARD_REEXPORT_UNRESOLVED"),
    );

    // 3. Rust leaf-private confinement & cross-file same-named shadow (replays real domain_encoders.rs vs browser_memory.rs `fn number`)
    const rsPkg = join(repo, "rspkg");
    mkdirSync(rsPkg, { recursive: true });
    writeFileSync(
      join(rsPkg, "enc.rs"),
      [
        "fn number(x: i32) -> i32 { x + 1 }",
        "pub fn shared_shadow(x: i32) -> i32 { x + 2 }",
        "",
      ].join("\n"),
    );
    writeFileSync(
      join(rsPkg, "mem.rs"),
      [
        "#[cfg(unix)]",
        "fn number(x: i32) -> i32 { x * 10 }",
        "fn shared_shadow(x: i32) -> i32 { x * 20 }",
        "pub fn run_mem() -> i32 { number(3) + shared_shadow(4) }",
        "",
      ].join("\n"),
    );

    const privRustRes = runNnCode([
      "unused",
      "--repo",
      repo,
      "--scope",
      "rspkg",
      "--language",
      "rust",
      "--anchor-file",
      "rspkg/enc.rs",
      "--anchor-line",
      "1",
      "--symbol",
      "number",
      "--db-path",
      dbPath,
    ]);
    assert.equal(privRustRes.status, 0, `private leaf Rust fn must prove unused: ${privRustRes.stdout}`);
    assert.equal(privRustRes.json.results[0].unused, true);
    assert.equal(privRustRes.json.results[0].verdict, "proven_unused");
    assert.equal(privRustRes.json.results[0].gaps.length, 0);

    const shadowRustRes = runNnCode([
      "unused",
      "--repo",
      repo,
      "--scope",
      "rspkg",
      "--language",
      "rust",
      "--anchor-file",
      "rspkg/enc.rs",
      "--anchor-line",
      "2",
      "--symbol",
      "shared_shadow",
      "--db-path",
      dbPath,
    ]);
    assert.equal(shadowRustRes.status, 0, `cross-file shadowed Rust fn must prove unused: ${shadowRustRes.stdout}`);
    assert.equal(shadowRustRes.json.results[0].unused, true);
    assert.equal(shadowRustRes.json.results[0].verdict, "proven_unused");
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("Part C: Adversarial P0/P1/P2 closures (large diff O(1) headers, repo-wide unused --scope, library public API guard, RC=2 not_found, RFC 2795 {err})", () => {
  const work = mkdtempSync(join(tmpdir(), "nncode-adversarial-closures-"));
  try {
    const dbPath = join(work, "state.sqlite3");

    // 1. P0 #1 + RFC 2795 {err}: 715 KiB leading file `src/aaa_big.txt` MUST NOT starve `src/zzz_bad.rs`
    const diffRepo = join(work, "diff-repo");
    mkdirSync(join(diffRepo, "src"), { recursive: true });
    mkdirSync(join(diffRepo, ".nncode"), { recursive: true });
    initGitRepo(diffRepo);
    writeFileSync(
      join(diffRepo, ".nncode", "checks.toml"),
      [
        "use_defaults = true",
        "",
        "[[rules]]",
        'id = "unhandled-error-binding"',
        'severity = "error"',
        'message = "Error binding must be consumed"',
        'verify_flow_capture = "ERR"',
        "patterns = [",
        '  { lang = "rust", ast = "if let Err($ERR) = $EXPR { $$$BODY }" },',
        "]",
        "",
      ].join("\n"),
    );
    writeFileSync(join(diffRepo, "README.md"), "seed\n");
    spawnSync("git", ["add", "README.md", ".nncode/checks.toml"], { cwd: diffRepo });
    spawnSync("git", ["commit", "-q", "-m", "seed"], { cwd: diffRepo });

    const bigLine = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\n";
    writeFileSync(join(diffRepo, "src", "aaa_big.txt"), bigLine.repeat(11000)); // ~715 KiB
    writeFileSync(
      join(diffRepo, "src", "mmm_handled.rs"),
      [
        "pub fn run_clean(op: Result<i32, String>) {",
        "    if let Err(err) = op {",
        '        eprintln!("failed: {err}");',
        "    }",
        "}",
        "",
      ].join("\n"),
    );
    writeFileSync(
      join(diffRepo, "src", "zzz_bad.rs"),
      [
        "pub fn crash_prod(x: Option<i32>) -> i32 {",
        "    x.unwrap()",
        "}",
        "",
      ].join("\n"),
    );
    spawnSync("git", ["add", "src/aaa_big.txt", "src/mmm_handled.rs", "src/zzz_bad.rs"], {
      cwd: diffRepo,
    });

    const bigStagedCheck = runNnCode([
      "check",
      "--repo",
      diffRepo,
      "--staged",
      "--compact",
      "--db-path",
      dbPath,
    ]);
    assert.equal(
      bigStagedCheck.status,
      1,
      `715 KiB leading file must NOT mask trailing zzz_bad.rs violation: ${bigStagedCheck.stdout}`,
    );
    assert.equal(bigStagedCheck.json.violationCount, 1);
    assert.equal(bigStagedCheck.json.violations[0].f, "src/zzz_bad.rs");
    assert.equal(bigStagedCheck.json.dismissedCount, 1, "RFC 2795 eprintln!(\"{err}\") must dismiss unhandled-error-binding");
    assert.equal(bigStagedCheck.json.gaps.length, 0);

    // Fix zzz_bad.rs, then force header cap truncation via NN_CODE_MAX_DIFF_HEADER_BYTES=128 -> fail-closed RC=2 GIT_DIFF_TRUNCATED
    writeFileSync(
      join(diffRepo, "src", "zzz_bad.rs"),
      "pub fn safe_prod(x: Option<i32>) -> i32 { x.unwrap_or_default() }\n",
    );
    for (let idx = 0; idx < 8; idx += 1) {
      writeFileSync(join(diffRepo, "src", `extra_${idx}.rs`), `pub fn f_${idx}() -> i32 { ${idx} }\n`);
    }
    spawnSync("git", ["add", "src"], { cwd: diffRepo });

    const cleanBigCheck = runNnCode([
      "check",
      "--repo",
      diffRepo,
      "--staged",
      "--compact",
      "--db-path",
      dbPath,
    ]);
    assert.equal(cleanBigCheck.status, 0, `clean big diff must pass RC=0: ${cleanBigCheck.stdout}`);

    const truncHeaderCheck = runNnCode(
      ["check", "--repo", diffRepo, "--staged", "--compact", "--db-path", dbPath],
      { env: { NN_CODE_MAX_DIFF_HEADER_BYTES: "128" } },
    );
    assert.equal(
      truncHeaderCheck.status,
      2,
      `header truncation with 0 violations must fail closed with RC=2: ${truncHeaderCheck.stdout}`,
    );
    assert.equal(truncHeaderCheck.json.status, "incomplete");
    assert.ok(
      truncHeaderCheck.json.gaps.some((g) => g.code === "GIT_DIFF_TRUNCATED"),
      `expected GIT_DIFF_TRUNCATED gap, got ${truncHeaderCheck.stdout}`,
    );

    // 2. P0 #2A & #2B + P1 #3 + P2 #4: Workspace repo with library crate (`sublib`) + sibling consumer (`app/src/tables.rs`)
    const wsRepo = join(work, "ws-repo");
    mkdirSync(join(wsRepo, "sublib", "src", "ontology"), { recursive: true });
    mkdirSync(join(wsRepo, "sublib", "src", "priv_mod"), { recursive: true });
    mkdirSync(join(wsRepo, "app", "src"), { recursive: true });

    writeFileSync(
      join(wsRepo, "sublib", "Cargo.toml"),
      ['[package]', 'name = "sublib"', 'version = "0.1.0"', 'edition = "2021"', ""].join("\n"),
    );
    writeFileSync(
      join(wsRepo, "sublib", "src", "lib.rs"),
      [
        "pub mod ontology;",
        "mod priv_mod;",
        "pub use priv_mod::exported_only;",
        "",
      ].join("\n"),
    );
    writeFileSync(
      join(wsRepo, "sublib", "src", "ontology", "mod.rs"),
      "pub mod operators;\n",
    );
    writeFileSync(
      join(wsRepo, "sublib", "src", "ontology", "operators.rs"),
      [
        "pub fn pla_unique(x: i32) -> i32 { x + 1 }",
        "pub fn lookup_unique(x: i32) -> i32 { x + 2 }",
        "pub(crate) fn internal_dead(x: i32) -> i32 { x + 3 }",
        "",
      ].join("\n"),
    );
    writeFileSync(
      join(wsRepo, "sublib", "src", "priv_mod", "mod.rs"),
      [
        "pub fn exported_only() -> i32 { 1 }",
        "pub fn unexported_in_priv_mod() -> i32 { 2 }",
        "",
      ].join("\n"),
    );
    writeFileSync(
      join(wsRepo, "app", "src", "tables.rs"),
      [
        "pub fn run_table() -> i32 {",
        "    sublib::ontology::operators::pla_unique(41)",
        "}",
        "",
      ].join("\n"),
    );

    // P0 #2A: `--scope sublib/src` narrows declaration lookup ONLY; cross-dir consumer in `app/src/tables.rs` MUST return RC=1!
    const scopedInUse = runNnCode([
      "unused",
      "--repo",
      wsRepo,
      "--scope",
      "sublib/src",
      "--symbol",
      "pla_unique",
      "--ignore-tests",
      "--compact",
      "--db-path",
      dbPath,
    ]);
    assert.equal(
      scopedInUse.status,
      1,
      `unused --scope sublib/src must still find consumer in app/src/tables.rs: ${scopedInUse.stdout}`,
    );
    assert.equal(scopedInUse.json.allUnused, false);
    assert.equal(scopedInUse.json.results[0].verdict, "in_use_code");
    assert.equal(scopedInUse.json.results[0].firstWitness.f, "app/src/tables.rs");

    // P0 #2B: Single-file `--scope sublib/src/priv_mod/mod.rs` MUST NOT count `.rs` declaration file as `firstConfigRef`!
    const singleFileScope = runNnCode([
      "unused",
      "--repo",
      wsRepo,
      "--scope",
      "sublib/src/priv_mod/mod.rs",
      "--symbol",
      "unexported_in_priv_mod",
      "--compact",
      "--db-path",
      dbPath,
    ]);
    assert.equal(
      singleFileScope.status,
      0,
      `single-file --scope on unexported private-mod fn must return RC=0 without self config ref: ${singleFileScope.stdout}`,
    );
    assert.equal(singleFileScope.json.results[0].configRefCount, 0);
    assert.equal(singleFileScope.json.results[0].verdict, "proven_unused");

    // P1 #3: Library public API export `lookup_unique` -> RC=2 `PUBLIC_LIBRARY_API_EXPORT` by default, RC=0 with `--include-public-api`, while `pub(crate) fn internal_dead` -> RC=0 directly!
    const libPubDefault = runNnCode([
      "unused",
      "--repo",
      wsRepo,
      "--symbol",
      "lookup_unique",
      "--compact",
      "--db-path",
      dbPath,
    ]);
    assert.equal(
      libPubDefault.status,
      2,
      `library public API export must return RC=2 by default: ${libPubDefault.stdout}`,
    );
    assert.equal(libPubDefault.json.results[0].unused, false);
    assert.equal(libPubDefault.json.results[0].publicApiExport, true);
    assert.equal(libPubDefault.json.results[0].verdict, "incomplete_gap");
    assert.ok(
      libPubDefault.json.gaps.some((g) => g.code === "PUBLIC_LIBRARY_API_EXPORT"),
    );

    const libPubOptIn = runNnCode([
      "unused",
      "--repo",
      wsRepo,
      "--symbol",
      "lookup_unique",
      "--include-public-api",
      "--compact",
      "--db-path",
      dbPath,
    ]);
    assert.equal(
      libPubOptIn.status,
      0,
      `--include-public-api must allow proving 0 internal consumers: ${libPubOptIn.stdout}`,
    );
    assert.equal(libPubOptIn.json.results[0].unused, true);
    assert.equal(libPubOptIn.json.results[0].publicApiExport, true);
    assert.equal(libPubOptIn.json.results[0].verdict, "proven_unused");

    const crateInternal = runNnCode([
      "unused",
      "--repo",
      wsRepo,
      "--symbol",
      "internal_dead",
      "--compact",
      "--db-path",
      dbPath,
    ]);
    assert.equal(crateInternal.status, 0, `pub(crate) fn must return RC=0 directly: ${crateInternal.stdout}`);
    assert.equal(crateInternal.json.results[0].unused, true);

    // P2 #4: `declaration_not_found` returns RC=2 (`DECLARATION_NOT_FOUND`), distinct from RC=1 (`in_use_*`)
    const notFoundRes = runNnCode([
      "unused",
      "--repo",
      wsRepo,
      "--symbol",
      "nonexistent_symbol_xyz",
      "--compact",
      "--db-path",
      dbPath,
    ]);
    assert.equal(
      notFoundRes.status,
      2,
      `declaration_not_found must return RC=2 instead of RC=1: ${notFoundRes.stdout}`,
    );
    assert.equal(notFoundRes.json.status, "not_found");
    assert.equal(notFoundRes.json.allUnused, false);
    assert.equal(notFoundRes.json.notFoundCount, 1);
    assert.equal(notFoundRes.json.results[0].verdict, "declaration_not_found");
    assert.ok(
      notFoundRes.json.gaps.some((g) => g.code === "DECLARATION_NOT_FOUND"),
    );
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
