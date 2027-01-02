import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..");
const NN_CODE_BIN = join(REPO_ROOT, "dist", "bin", "nn-code");
const INSTALLED_CHIPS_DIR = "/Users/fanzhang/.nn-node/models/chips";

const TEST_ENV = {
  ...process.env,
  NN_CODE_NO_AUTO_DAEMON: "1",
  PATH: `/Users/fanzhang/.nn-node/bin:/opt/homebrew/bin:/usr/local/bin:/Users/fanzhang/.cargo/bin:${process.env.PATH ?? ""}`,
};

function makeV2CartridgeBytes(operatorId, encoderVersion, l1WeightSlot20 = 1.15, goal0GammaDelta = 0.35) {
  const COND_DIM = 16;
  const INPUT_DIM = 64;
  const HIDDEN = 64;
  const OUTPUT_DIM = 1;
  const FLOAT_COUNT =
    INPUT_DIM * HIDDEN +
    HIDDEN +
    HIDDEN * HIDDEN +
    HIDDEN +
    HIDDEN * OUTPUT_DIM +
    OUTPUT_DIM +
    4 * (COND_DIM * HIDDEN + HIDDEN);

  const metaJson = Buffer.from(
    JSON.stringify({
      modelId: operatorId,
      version: "0.1.0-auto-foundry-test",
      encoderVersion,
      status: "calibrated",
      adoption: "blessed",
      parentDigest: null,
    }),
    "utf8",
  );

  const headerSize = 40;
  const buf = Buffer.alloc(headerSize + metaJson.length + FLOAT_COUNT * 8);
  buf.write("NNBIN001", 0, "ascii");
  buf.writeUInt32LE(2, 8);
  buf.writeUInt32LE(INPUT_DIM, 12);
  buf.writeUInt32LE(HIDDEN, 16);
  buf.writeUInt32LE(OUTPUT_DIM, 20);
  buf.writeUInt32LE(metaJson.length, 24);
  buf.writeUInt32LE(COND_DIM, 28);
  buf.writeUInt32LE(0, 32);
  buf.writeUInt32LE(3, 36); // film_flags = 3
  metaJson.copy(buf, headerSize);

  const weightsOffset = headerSize + metaJson.length;
  const f64 = new Float64Array(FLOAT_COUNT);
  f64[0 * INPUT_DIM + 20] = l1WeightSlot20;
  f64[0 * INPUT_DIM + 24] = 0.85;
  f64[0 * INPUT_DIM + 62] = 0.95;
  f64[0 * INPUT_DIM + 63] = 0.2;
  const l2Offset = INPUT_DIM * HIDDEN + HIDDEN;
  f64[l2Offset + 0 * HIDDEN + 0] = 1.0;
  const l3Offset = l2Offset + HIDDEN * HIDDEN + HIDDEN;
  f64[l3Offset + 0] = 1.0;
  const filmOffset = l3Offset + HIDDEN * OUTPUT_DIM + OUTPUT_DIM;
  f64[filmOffset + 0 * COND_DIM + 0] = goal0GammaDelta;

  Buffer.from(f64.buffer).copy(buf, weightsOffset);
  return buf;
}

function writeBlessedFoundryRelease(foundryDir, operatorId, bytes) {
  const digest = createHash("sha256").update(bytes).digest("hex");
  const relDir = join(foundryDir, "operators", operatorId, "releases");
  mkdirSync(relDir, { recursive: true });
  writeFileSync(join(relDir, `${operatorId}.blessed.nnbin`), bytes);
  writeFileSync(
    join(relDir, "receipt_calibrator.json"),
    JSON.stringify(
      {
        contract: "s1-train-entry-v1",
        candidate_digest: digest,
        independent: true,
        temperature: 0.05,
        ece_before: 0.35,
        ece_after: 0.08,
        argmax_preserved: 20,
        total: 20,
      },
      null,
      2,
    ),
  );
  writeFileSync(
    join(relDir, "receipt_evaluator.json"),
    JSON.stringify(
      {
        contract: "s1-train-entry-v1",
        allowed: true,
        candidate_digest: digest,
        groups: Array.from({ length: 24 }, (_, idx) => ({
          id: `${operatorId}-verify-${idx}`,
          partition: "verification",
        })),
      },
      null,
      2,
    ),
  );
  return digest;
}

function runNnCode(args, extraEnv = {}, stdinText = undefined) {
  const res = spawnSync(NN_CODE_BIN, args, {
    cwd: REPO_ROOT,
    encoding: "utf8",
    input: stdinText,
    env: { ...TEST_ENV, ...extraEnv },
  });
  let json = null;
  const trimmed = (res.stdout ?? "").trim();
  if (trimmed.startsWith("{")) {
    json = JSON.parse(trimmed);
  }
  return { status: res.status, stdout: res.stdout, stderr: res.stderr, json };
}

function runGit(cwd, args) {
  const res = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: TEST_ENV,
  });
  assert.equal(res.status, 0, `git ${args.join(" ")} failed: ${res.stderr}`);
  return res.stdout;
}

test("nn-code ast performs read-only Tree-Sitter structural matching, ignores strings/comments, supports batch & trace", () => {
  assert.ok(existsSync(NN_CODE_BIN), `missing binary at ${NN_CODE_BIN}`);
  const work = mkdtempSync(join(tmpdir(), "nncode-ast-e2e-"));
  try {
    const repo = join(work, "repo");
    const dbPath = join(work, "state.sqlite3");
    mkdirSync(join(repo, "src"), { recursive: true });

    writeFileSync(
      join(repo, "src", "lib.rs"),
      [
        "// fake.unwrap() inside comment must be ignored",
        "pub fn clean_parse(input: &str) -> Option<usize> {",
        '    let literal = "fake.unwrap() inside string must be ignored";',
        "    let _ = literal.len();",
        "    Some(input.trim().parse().unwrap())",
        "}",
        "",
      ].join("\n"),
    );

    const astRes = runNnCode([
      "ast",
      "--repo",
      repo,
      "--scope",
      "src",
      "--language",
      "rust",
      "--pattern",
      "$EXPR.unwrap()",
      "--db-path",
      dbPath,
    ]);
    assert.equal(astRes.status, 0, astRes.stdout);
    assert.equal(astRes.json.schema, "nnanything.nn-code.ast.v1");
    assert.equal(astRes.json.queryKind, "ast");
    assert.equal(astRes.json.matchCount, 1, "comments and string literals must not match AST pattern");
    const hit = astRes.json.matches[0];
    assert.equal(hit.file, "src/lib.rs");
    assert.equal(hit.line, 5);
    assert.equal(hit.captures.EXPR, "input.trim().parse()");
    assert.match(hit.fileBlake3, /^[0-9a-f]{64}$/);

    // Trace replay must reproduce the AST receipt cleanly
    const traceRes = runNnCode(["trace", "--run-id", astRes.json.runId, "--db-path", dbPath]);
    assert.equal(traceRes.status, 0, traceRes.stdout);
    assert.equal(traceRes.json.queryKind, "ast");
    assert.equal(traceRes.json.matchCount, 1);
    assert.equal(traceRes.json.matches[0].captures.EXPR, "input.trim().parse()");

    // Episode ledger keeps deterministic L0/L1 ast queries out of flywheel training queue
    const epRes = runNnCode(["table", "episodes", "--db-path", dbPath]);
    assert.equal(epRes.status, 0);
    const astEp = epRes.json.episodes.find((e) => e.runId === astRes.json.runId);
    assert.ok(astEp);
    assert.equal(astEp.queryKind, "ast");
    assert.equal(astEp.flywheelQueued, false);

    // Batch --stdin support
    const batchPayload = JSON.stringify([
      {
        id: "ast-1",
        cmd: "ast",
        args: { repo, scope: "src", language: "rust", pattern: "let _ = $VAL;" },
      },
    ]);
    const batchRes = runNnCode(["batch", "--stdin", "--db-path", dbPath], {}, batchPayload);
    assert.equal(batchRes.status, 0, batchRes.stdout);
    assert.equal(batchRes.json.results.length, 1);
    assert.equal(batchRes.json.results[0].ok, true);
    assert.equal(batchRes.json.results[0].result.matchCount, 1);
    assert.equal(batchRes.json.results[0].result.matches[0].captures.VAL, "literal.len()");

    // Path escape confinement must reject with exit 4
    const escapeRes = runNnCode([
      "ast",
      "--repo",
      repo,
      "--scope",
      "../outside",
      "--pattern",
      "$X.unwrap()",
      "--db-path",
      dbPath,
    ]);
    assert.equal(escapeRes.status, 4);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("nn-code check runs config-driven multi-step AST + slice + value-flow + callers verification and 2h foundry auto-harvest", () => {
  const work = mkdtempSync(join(tmpdir(), "nncode-adaptive-check-e2e-"));
  try {
    const repo = join(work, "repo");
    const dbPath = join(work, "state.sqlite3");
    const baselineModel = join(work, "baseline-policy.nnbin");
    const chipsDir = join(work, "chips");
    const foundryDir = join(work, "foundry");
    mkdirSync(join(repo, "src"), { recursive: true });
    mkdirSync(join(repo, ".nncode"), { recursive: true });
    mkdirSync(chipsDir, { recursive: true });

    // Bootstrap baseline single-table policy & seed initial diagnose micro-chip
    const boot = runNnCode(["flywheel", "bootstrap", "--out", baselineModel]);
    assert.equal(boot.status, 0, boot.stdout);

    if (existsSync(join(INSTALLED_CHIPS_DIR, "op-diagnose-rank.nnbin"))) {
      writeFileSync(
        join(chipsDir, "op-diagnose-rank.nnbin"),
        readFileSync(join(INSTALLED_CHIPS_DIR, "op-diagnose-rank.nnbin")),
      );
    } else {
      const initChip = makeV2CartridgeBytes(
        "op-diagnose-rank",
        "nnanything.nn-code.op-diagnose-rank.encoder.v1",
      );
      writeFileSync(join(chipsDir, "op-diagnose-rank.nnbin"), initChip);
    }

    // Initialize git baseline commit
    runGit(repo, ["init"]);
    runGit(repo, ["config", "user.email", "test@nnanything.local"]);
    runGit(repo, ["config", "user.name", "NNAnything Test"]);

    writeFileSync(
      join(repo, ".nncode", "checks.toml"),
      [
        "use_defaults = true",
        "",
        "[[rules]]",
        'id = "unhandled-catch-binding"',
        'severity = "error"',
        'message = "Caught error binding is never logged, returned, or forwarded to a sink"',
        'hint = "Forward the caught error to a logger/reporter or rethrow it."',
        "exclude_tests = true",
        'verify_flow_capture = "ERR"',
        "patterns = [",
        '  { lang = "typescript", ast = "try { $$$BODY } catch ($ERR) { $$$HANDLER }" },',
        "]",
        "",
      ].join("\n"),
    );

    writeFileSync(
      join(repo, "src", "git_readonly.rs"),
      [
        "use std::process::Command;",
        "pub fn safe_git_status() -> Command {",
        '    Command::new("git")',
        "}",
        "",
      ].join("\n"),
    );
    writeFileSync(
      join(repo, "src", "lib.rs"),
      "pub fn baseline_ok(x: i32) -> i32 { x + 1 }\n",
    );
    runGit(repo, ["add", "."]);
    runGit(repo, ["commit", "-m", "chore: baseline"]);

    // Modify working tree with:
    // 1) Rust production .unwrap() (MUST flag) + #[cfg(test)] .unwrap() (MUST dismiss via READ_SLICE scope check)
    // 2) Rust direct Command::new("git") in allowed_scopes git_readonly.rs (MUST exempt) vs rogue.rs called by service.rs (MUST flag + attach caller `sync_repo`)
    // 3) TypeScript catch(err) swallowed vs catch(forwardedErr) consumed by sink reportError(forwardedErr) (MUST dismiss forwardedErr via value-flow sink & flag swallowedErr!)
    writeFileSync(
      join(repo, "src", "git_readonly.rs"),
      [
        "use std::process::Command;",
        "pub fn safe_git_status() -> Command {",
        '    let mut c = Command::new("git");',
        '    c.arg("status");',
        "    c",
        "}",
        "",
      ].join("\n"),
    );

    writeFileSync(
      join(repo, "src", "lib.rs"),
      [
        "pub fn baseline_ok(x: i32) -> i32 { x + 1 }",
        "",
        "pub fn prod_parse(raw: &str) -> i32 {",
        "    raw.parse::<i32>().unwrap()",
        "}",
        "",
        "#[cfg(test)]",
        "mod tests {",
        "    use super::*;",
        "    #[test]",
        "    fn test_only_unwrap_is_allowed() {",
        '        let v = "42".parse::<i32>().unwrap();',
        "        assert_eq!(baseline_ok(v), 43);",
        "    }",
        "}",
        "",
      ].join("\n"),
    );

    writeFileSync(
      join(repo, "src", "rogue.rs"),
      [
        "use std::process::Command;",
        "pub fn spawn_raw_git() -> bool {",
        '    Command::new("git").status().is_ok()',
        "}",
        "",
      ].join("\n"),
    );

    writeFileSync(
      join(repo, "src", "service.rs"),
      [
        "use crate::rogue::spawn_raw_git;",
        "pub fn sync_repo() -> bool {",
        "    spawn_raw_git()",
        "}",
        "",
      ].join("\n"),
    );

    writeFileSync(
      join(repo, "src", "handler.ts"),
      [
        "function reportError(e: unknown): void {",
        "  console.error(e);",
        "}",
        "",
        "export function runSwallowed(task: () => void): number {",
        "  try {",
        "    task();",
        "    return 1;",
        "  } catch (swallowedErr) {",
        "    const fallback = 0;",
        "    return fallback;",
        "  }",
        "}",
        "",
        "export function runHandled(task: () => void): number {",
        "  try {",
        "    task();",
        "    return 1;",
        "  } catch (forwardedErr) {",
        "    reportError(forwardedErr);",
        "    return 0;",
        "  }",
        "}",
        "",
      ].join("\n"),
    );

    // Run adaptive pre-commit check across working diff (including new untracked files!)
    const checkRes = runNnCode([
      "check",
      "--repo",
      repo,
      "--chips-dir",
      chipsDir,
      "--db-path",
      dbPath,
    ]);
    assert.equal(checkRes.status, 1, `expected violation exit 1, got: ${checkRes.stdout}`);
    const rep = checkRes.json;
    assert.equal(rep.schema, "nnanything.nn-code.check.v1");
    assert.equal(rep.microChipUsed, true, "op-diagnose-rank FiLM micro-chip must score adaptive steps");
    assert.ok(rep.configSource.endsWith(".nncode/checks.toml"));

    // Verify dismissals:
    // 1. #[cfg(test)] unwrap in src/lib.rs dismissed as exempt_test_context
    // 2. forwardedErr in src/handler.ts dismissed as flow_consumed_by_sink via value-flow!
    const testDismissed = rep.dismissed.find(
      (d) => d.file === "src/lib.rs" && d.ruleId === "panic-unwrap" && d.reason === "exempt_test_context",
    );
    assert.ok(testDismissed, `expected test unwrap to be dismissed: ${JSON.stringify(rep.dismissed)}`);

    const flowDismissed = rep.dismissed.find(
      (d) =>
        d.file === "src/handler.ts" &&
        d.ruleId === "unhandled-catch-binding" &&
        d.reason === "consumed_by_value_flow_sink",
    );
    assert.ok(flowDismissed, `expected forwardedErr to be dismissed via value-flow sink: ${JSON.stringify(rep.dismissed)}`);

    // Verify confirmed violations:
    // 1. prod_parse unwrap in src/lib.rs
    // 2. raw-git-exec in src/rogue.rs (NOT src/git_readonly.rs!) with verified caller `sync_repo`
    // 3. swallowedErr in src/handler.ts
    assert.ok(
      !rep.violations.some((v) => v.file === "src/git_readonly.rs"),
      "allowed_scopes must exempt src/git_readonly.rs",
    );
    const prodUnwrap = rep.violations.find(
      (v) => v.file === "src/lib.rs" && v.ruleId === "panic-unwrap",
    );
    assert.ok(prodUnwrap, "production unwrap must be flagged");
    assert.equal(prodUnwrap.enclosingSymbol, "prod_parse");

    const rogueGit = rep.violations.find(
      (v) => v.file === "src/rogue.rs" && v.ruleId === "raw-git-exec",
    );
    assert.ok(rogueGit, "rogue Command::new(\"git\") must be flagged");
    assert.ok(
      rogueGit.verificationSteps.includes("TRACE_CALLER_BOUNDARY"),
      `expected adaptive TRACE_CALLER_BOUNDARY step: ${JSON.stringify(rogueGit.verificationSteps)}`,
    );
    assert.ok(
      rogueGit.callers.some((c) => c.file === "src/service.rs" && c.caller === "sync_repo"),
      `expected caller sync_repo in callers: ${JSON.stringify(rogueGit.callers)}`,
    );

    const swallowedCatch = rep.violations.find(
      (v) => v.file === "src/handler.ts" && v.ruleId === "unhandled-catch-binding",
    );
    assert.ok(swallowedCatch, "swallowed catch binding must be flagged after value-flow sink check returns 0");
    assert.ok(swallowedCatch.verificationSteps.some((s) => s.startsWith("VALUE_FLOW_SINK(")));

    // Verify `nn-code trace --run-id` replays full decisionPath and receipts
    const traceCheck = runNnCode(["trace", "--run-id", rep.runId, "--db-path", dbPath]);
    assert.equal(traceCheck.status, 0, traceCheck.stdout);
    assert.ok(Array.isArray(traceCheck.json.decisionPath) && traceCheck.json.decisionPath.length >= 4);
    assert.ok(Array.isArray(traceCheck.json.receipts) && traceCheck.json.receipts.length >= 4);

    // Verify `--staged` strictly checks staged index: stage ONLY clean `src/git_readonly.rs` -> exit 0!
    runGit(repo, ["add", "src/git_readonly.rs"]);
    const stagedClean = runNnCode([
      "check",
      "--repo",
      repo,
      "--staged",
      "--chips-dir",
      chipsDir,
      "--db-path",
      dbPath,
    ]);
    assert.equal(stagedClean.status, 0, `staged clean diff must pass exit 0: ${stagedClean.stdout}`);
    assert.equal(stagedClean.json.passed, true);
    assert.equal(stagedClean.json.violationCount, 0);

    // Verify unattended 2h flywheel tick graceful fallback when external foundry volume is unmounted
    const unmountedPath = join(work, "unmounted-intel-volume", "nn-code-foundry");
    const tickUnmounted = runNnCode(
      [
        "flywheel",
        "tick",
        "--db-path",
        dbPath,
        "--base-model",
        baselineModel,
        "--chips-dir",
        chipsDir,
      ],
      { NN_CODE_AUTO_FOUNDRY_DIR: unmountedPath },
    );
    assert.equal(tickUnmounted.status, 0, tickUnmounted.stdout);
    assert.equal(tickUnmounted.json.foundryHarvest.status, "skipped_unmounted");

    // Mount foundry with a fresh 5-gate blessed op-diagnose-rank release and verify unattended tick
    // BOTH harvests the multi-step `check` episode into op-diagnose-rank daily shards AND hot-syncs the updated chip!
    const updatedChipBytes = makeV2CartridgeBytes(
      "op-diagnose-rank",
      "nnanything.nn-code.op-diagnose-rank.encoder.v1",
      1.42,
      0.66,
    );
    const updatedDigest = writeBlessedFoundryRelease(foundryDir, "op-diagnose-rank", updatedChipBytes);

    const tickMounted = runNnCode(
      [
        "flywheel",
        "tick",
        "--db-path",
        dbPath,
        "--base-model",
        baselineModel,
        "--chips-dir",
        chipsDir,
      ],
      { NN_CODE_AUTO_FOUNDRY_DIR: foundryDir },
    );
    assert.equal(tickMounted.status, 0, tickMounted.stdout);
    assert.equal(tickMounted.json.foundryHarvest.status, "ok");
    assert.ok(
      tickMounted.json.foundryHarvest.episodesScanned >= 1 &&
        tickMounted.json.foundryHarvest.shardsWritten >= 4,
      `expected check episode harvested: ${JSON.stringify(tickMounted.json.foundryHarvest)}`,
    );
    assert.equal(tickMounted.json.foundryHarvest.chipsAutoSynced, true);

    // Verify daily shard file & immutable git blob snapshot exist on disk
    const shardDir = join(foundryDir, "operators", "op-diagnose-rank", "02_daily_shards");
    const shardFiles = readdirSync(shardDir).filter((f) => f.endsWith("-live.jsonl"));
    assert.equal(shardFiles.length, 1);
    const shardLines = readFileSync(join(shardDir, shardFiles[0]), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    assert.ok(shardLines.some((r) => r.run_id === rep.runId && r.query_kind === "check"));

    const blobsDir = join(foundryDir, "blobs");
    assert.ok(existsSync(blobsDir) && readdirSync(blobsDir).length >= 3);

    // Verify hot-synced chip digest matches blessed foundry release
    const chipsStatus = runNnCode(["flywheel", "chips-status", "--chips-dir", chipsDir]);
    assert.equal(chipsStatus.status, 0);
    const diagStatus = chipsStatus.json.chips.find((c) => c.operatorId === "op-diagnose-rank");
    assert.equal(diagStatus.digest, updatedDigest);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("nn-code check filters diff ranges before candidate cap, exempts large test commits from step budget, and prioritizes RC=1 over RC=2", () => {
  const work = mkdtempSync(join(tmpdir(), "nncode-prediff-cap-e2e-"));
  try {
    const repo = join(work, "repo");
    const dbPath = join(work, "state.sqlite3");
    mkdirSync(join(repo, "src"), { recursive: true });
    mkdirSync(join(repo, "tests"), { recursive: true });

    runGit(repo, ["init"]);
    runGit(repo, ["config", "user.email", "test@nnanything.local"]);
    runGit(repo, ["config", "user.name", "NNAnything Test"]);

    // Baseline file with 120 pre-existing untouched `.unwrap()` sites (> old 64 cap!)
    const legacyLines = ["pub fn legacy_helper(xs: &[&str]) -> i32 {", "    let mut acc = 0;"];
    for (let i = 0; i < 120; i += 1) {
      legacyLines.push(`    acc += xs[${i} % xs.len()].parse::<i32>().unwrap();`);
    }
    legacyLines.push("    acc", "}", "");
    writeFileSync(join(repo, "src", "big_module.rs"), legacyLines.join("\n"));
    runGit(repo, ["add", "."]);
    runGit(repo, ["commit", "-m", "chore: legacy baseline with 120 unwraps"]);

    // Append 35 new `.unwrap()` assertions inside `#[cfg(test)] mod tests` + 40 in `tests/integration.rs`
    const appendedTests = [
      ...legacyLines.slice(0, -1),
      "#[cfg(test)]",
      "mod tests {",
      "    #[test]",
      "    fn bulk_unit_assertions() {",
      "        let mut total = 0;",
    ];
    for (let i = 0; i < 35; i += 1) {
      appendedTests.push(`        total += "${i}".parse::<i32>().unwrap();`);
    }
    appendedTests.push("        assert!(total > 0);", "    }", "}", "");
    writeFileSync(join(repo, "src", "big_module.rs"), appendedTests.join("\n"));

    const integLines = ["#[test]", "fn bulk_integration() {"];
    for (let i = 0; i < 40; i += 1) {
      integLines.push(`    let _v${i} = "${i}".parse::<i32>().unwrap();`);
    }
    integLines.push("}", "");
    writeFileSync(join(repo, "tests", "integration.rs"), integLines.join("\n"));

    // Must return RC=0 (zero CHECK_AST_CANDIDATE_LIMIT, zero budget exhaustion!) even with --max-steps 8
    const cleanLargeTestDiff = runNnCode([
      "check",
      "--repo",
      repo,
      "--max-steps",
      "8",
      "--db-path",
      dbPath,
    ]);
    assert.equal(cleanLargeTestDiff.status, 0, cleanLargeTestDiff.stdout);
    assert.equal(cleanLargeTestDiff.json.verdictAuthority, "deterministic_symbolic_receipts");
    assert.equal(cleanLargeTestDiff.json.violationCount, 0);
    assert.equal(cleanLargeTestDiff.json.dismissedCount, 35);
    assert.equal(cleanLargeTestDiff.json.gaps.length, 0);

    // Now add 3 real production violations at the bottom of `src/prod_violations.rs` and run with `--max-steps 2`
    // (enough to confirm violation #1, then hit CHECK_STEP_BUDGET_EXHAUSTED on violation #2).
    // Exit code MUST be 1 (confirmed violation blocks commit), NEVER 2!
    writeFileSync(
      join(repo, "src", "prod_violations.rs"),
      [
        "pub fn bad_one(s: &str) -> i32 { s.parse::<i32>().unwrap() }",
        "pub fn bad_two(s: &str) -> i32 { s.parse::<i32>().unwrap() }",
        "pub fn bad_three(s: &str) -> i32 { s.parse::<i32>().unwrap() }",
        "",
      ].join("\n"),
    );
    const partialViolation = runNnCode([
      "check",
      "--repo",
      repo,
      "--max-steps",
      "2",
      "--db-path",
      dbPath,
    ]);
    assert.equal(partialViolation.status, 1, `confirmed violation must return RC=1 even when incomplete: ${partialViolation.stdout}`);
    assert.ok(partialViolation.json.violationCount >= 1);
    assert.ok(partialViolation.json.gaps.some((g) => g.code === "CHECK_STEP_BUDGET_EXHAUSTED"));
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
