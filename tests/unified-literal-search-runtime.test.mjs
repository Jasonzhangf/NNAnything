import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm, realpath, rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createXavierTensors, forwardUnifiedScore } from "../dist/training/unified-forward.js";
import { createUnifiedModelPackage } from "../dist/training/unified-model-package.js";
import { LITERAL_SEARCH_ENCODER_VERSION, LITERAL_SEARCH_RECHECK_ENCODER_VERSION,
  encodeLiteralSearchGroup } from "../dist/training/literal-search-encoder.js";
import { loadLiteralSearchModel, runUnifiedLiteralSearch } from "../dist/adapters/cli/unified-literal-search.js";
import { createReadOnlyCliFilesystemSandbox, DEFAULT_READ_ONLY_SESSION_ID } from "../dist/adapters/cli/filesystem-sandbox.js";
import { searchWithModel } from "../application/cli-runner/model-command-search.mjs";
import { literalSearchResources } from "../dist/training/literal-search-package.js";
import { createIncrementalStreamParser, resolveCapabilities, runDirectorySearchCommand } from "../dist/adapters/cli/directory-command-search.js";

// Untrained engineering tensors from the existing initializer, never a fitted candidate.
async function fixture(t, seed = 11, encoderVersion = LITERAL_SEARCH_ENCODER_VERSION) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "nn-literal-runtime-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "scope"));
  await writeFile(join(root, "scope", "a.ts"), "needle\r\nneedle");
  const resources = literalSearchResources(encoderVersion);
  await writeFile(join(root, "thresholds.json"), JSON.stringify(resources.thresholds));
  await writeFile(join(root, "missing.json"), JSON.stringify(resources.missingModeTable));
  await writeFile(join(root, "slots.json"), JSON.stringify(resources.slotMap));
  const tensors = createXavierTensors(seed);
  // Match the accepted initializer contract: reserved input columns stay zero.
  tensors.W1 = tensors.W1.map((value, index) => resources.slotMap.slots[index % 64] === "reserved" ? 0 : value);
  const pkg = createUnifiedModelPackage({ modelId: "engineering-only-no-fit", version: "1", route: { domain: "cli", decisionKind: "A" },
    encoderVersion, tensors, resources: {
      thresholdsRef: "thresholds.json", thresholdsSchema: resources.thresholds.schema,
      missingModeTableRef: "missing.json", missingModeSchema: resources.missingModeTable.schema,
      slotMapRef: "slots.json",
    } });
  const path = join(root, "package.json");
  await writeFile(path, JSON.stringify(pkg));
  const args = (pattern = "needle", options = {}) => {
    const values = { "--model-package": [path], "--pattern": [pattern], "--fixed-strings": [], ...options };
    return { one: k => values[k]?.[0], many: k => values[k] ?? [], has: k => Object.hasOwn(values, k), keys: () => Object.keys(values) };
  };
  return { root, path, pkg, args };
}

test("public runner consumes one real receipt and all three terminal scores for matches and absence", async t => {
  for (const [pattern, status, terminal] of [["needle", "matches", "STOP_MATCHES"], ["absent", "not_found", "STOP_NO_MATCH"]]) {
    const f = await fixture(t, status === "matches" ? 11 : 2);
    const result = await searchWithModel(f.root, ["scope"], f.args(pattern));
    assert.equal(result.status, status, JSON.stringify(result));
    assert.equal(result.terminalAction, terminal);
    assert.equal(result.trace.commands.filter(c => c.purpose === "search_command").length, 1);
    assert.deepEqual(result.trace.commands.find(c => c.purpose === "search_command").args,
      ["--no-config", "--json", "-n", "-F", "--no-follow", "-e", pattern, "--", "."]);
    const [pre, post] = result.trace.steps;
    assert.equal(pre.scores.length, 2);
    assert.equal(post.scores.length, 3);
    assert.equal(post.receiptRef, post.receipt.execution.runId);
    assert.equal(post.dispatch.requestId, pre.requestId);
    assert.deepEqual(post.call, post.receipt.call);
    for (const [i, c] of encodeLiteralSearchGroup(post.observation).entries()) {
      assert.equal(post.scores[i].score, forwardUnifiedScore(c.vector, f.pkg.tensors));
    }
    if (status === "matches") assert.deepEqual(result.matches.map(m => m.text), ["needle\r\n", "needle"]);
  }
});

test("native literal search passes the one authorized file to ripgrep", async t => {
  const f = await fixture(t);
  await mkdir(join(f.root, "scope", "nested"));
  await writeFile(join(f.root, "scope", "nested", "a.ts"), "needle\n");
  await writeFile(join(f.root, "scope", ".ignore"), "/a.ts\n");
  const run = promisify(execFile);
  const file = join(f.root, "scope", "a.ts");
  const argv = ["search", "--repo", f.root, "--scope", "scope/a.ts", "--pattern", "needle",
    "--fixed-strings", "--model-package", f.path, "--no-log", "--compact"];
  const receipt = JSON.parse((await run("./dist/bin/nn-code", argv)).stdout);
  const rg = ["--no-config", "--json", "-n", "-F", "--no-follow", "-e", "needle", "--", file];
  const direct = await run("rg", rg);
  const expected = direct.stdout.trim().split("\n").map(JSON.parse).filter(row => row.type === "match").map(row => row.data);
  assert.equal(receipt.status, "matches");
  assert.equal(expected.length, 2);
  assert.deepEqual(receipt.rgMatches, expected);
  assert.deepEqual(receipt.trace.commands[0].args, rg);
  assert.ok(receipt.matches.every(match => match.file === "scope/a.ts"));
  const [pre, post] = receipt.trace.steps;
  assert.deepEqual(post.receipt.execution.observation.exactFile, pre.call.parameters.exactFile);
});

test("exact-file results stay unresolved when the file changes during the read", async t => {
  const f = await fixture(t);
  const sandbox = await createReadOnlyCliFilesystemSandbox({ root: f.root, allowReadOnlySearch: true, ripgrepOnly: true });
  t.after(() => sandbox.cleanup());
  const session = sandbox.bindSession(DEFAULT_READ_ONLY_SESSION_ID);
  const directory = await sandbox.bindDirectory(session, "scope");
  const exactFile = await sandbox.bindFile(session, "scope/a.ts");
  const actual = await runUnifiedLiteralSearch({ model: await loadLiteralSearchModel(f.path), session, directory, exactFile,
    queryLiteral: "needle", sandbox: {
      ...sandbox,
      async execute(call) {
        const receipt = await sandbox.execute(call);
        await writeFile(join(f.root, "scope", "a.ts"), "changed after the rg read\n");
        return receipt;
      },
    } });
  assert.equal(actual.status, "incomplete");
  assert.equal(actual.rootFact, "unknown");
  assert.deepEqual(actual.matchedLines, []);
  assert.ok(actual.reasons.includes("SEARCH_OBSERVED_SCOPE_CHANGED"));
  assert.equal(actual.receipt.execution.observation.rgMatches.length, 2);
});

test("a stale file recheck keeps the capped receipt but withdraws its public matches", async t => {
  const f = await fixture(t, 28, LITERAL_SEARCH_RECHECK_ENCODER_VERSION);
  const file = join(f.root, "scope", "a.ts");
  await writeFile(file, "needle\n".repeat(102));
  const sandbox = await createReadOnlyCliFilesystemSandbox({ root: f.root, allowReadOnlySearch: true, ripgrepOnly: true });
  t.after(() => sandbox.cleanup());
  const session = sandbox.bindSession(DEFAULT_READ_ONLY_SESSION_ID);
  const directory = await sandbox.bindDirectory(session, "scope");
  const exactFile = await sandbox.bindFile(session, "scope/a.ts");
  let attempt = 0;
  const actual = await runUnifiedLiteralSearch({ model: await loadLiteralSearchModel(f.path), session, directory, exactFile,
    queryLiteral: "needle", stdoutByteGrant: [2048, 131072], sandbox: {
      ...sandbox,
      async execute(call) {
        attempt++;
        if (attempt === 2) {
          await writeFile(file + ".replacement", "fresh unrelated content\n");
          await rename(file + ".replacement", file);
        }
        return sandbox.execute(call);
      },
    } });
  assert.equal(attempt, 2);
  assert.equal(actual.status, "incomplete");
  assert.equal(actual.rootFact, "unknown");
  assert.deepEqual(actual.matchedLines, []);
  assert.equal(actual.rgMatches, undefined);
  assert.equal(actual.receipt.execution.error.code, "STALE_REFERENCE");
  assert.ok(actual.steps[1].receipt.execution.observation.rgMatches.length > 0);
});

test("the native search CLI preserves invalid-byte lines in directory and file matches", async t => {
  const f = await fixture(t);
  const bytes = Buffer.concat([Buffer.from("needle"), Buffer.from([255, 10])]);
  const file = "scope/invalid.ts";
  const absoluteFile = join(f.root, file);
  await writeFile(absoluteFile, bytes);
  const run = promisify(execFile);
  const binary = process.env.NN_CODE_TEST_BINARY ?? "./dist/bin/nn-code";
  const sortRecords = records => records.toSorted((a, b) =>
    a.path.text.localeCompare(b.path.text) || a.line_number - b.line_number);
  for (const [scope, rgTarget, count] of [["scope", ".", 3], [file, absoluteFile, 1]]) {
    const receipt = await run(binary, ["search", "--repo", f.root, "--scope", scope, "--pattern", "needle",
      "--fixed-strings", "--model-package", f.path, "--no-log"]);
    const result = JSON.parse(receipt.stdout);
    assert.equal(result.status, "matches");
    assert.equal(result.coverage, "complete");
    assert.equal(result.matches.length, count);
    assert.deepEqual(result.matches.find(match => match.file === file), {
      file, line: 1, text: null, textBytes: bytes.toString("base64"),
    });
    const direct = await run("rg", ["--no-config", "--json", "-n", "-F", "--no-follow", "-e", "needle", "--", rgTarget],
      { cwd: join(f.root, "scope") });
    const expected = direct.stdout.trimEnd().split("\n").map(JSON.parse).filter(row => row.type === "match").map(row => row.data);
    assert.deepEqual(sortRecords(result.rgMatches), sortRecords(expected));
    assert.equal(result.trace.steps[1].scores.length, 3);
    assert.equal(result.trace.commands.filter(c => c.purpose === "search_command").length, 1);
  }
});

test("one CLI request dispatches a capped recheck from an actual model score", async t => {
  const version = LITERAL_SEARCH_RECHECK_ENCODER_VERSION;
  const f = await fixture(t, 28, version);
  await writeFile(join(f.root, "scope", "dense.ts"), "needle\n".repeat(101));
  const run = promisify(execFile);
  const argv = ["search", "--repo", f.root, "--scope", "scope", "--pattern", "needle",
    "--fixed-strings", "--model-package", f.path, "--stdout-byte-grant", "2048,131072", "--no-log", "--compact"];
  const { stdout } = await run("./dist/bin/nn-code", argv);
  const actual = JSON.parse(stdout);
  const oracle = await run("rg", ["--no-config", "--json", "-n", "-F", "--no-follow", "-e", "needle", "--", "."],
    { cwd: join(f.root, "scope") });
  const matches = oracle.stdout.trim().split("\n").map(JSON.parse).filter(row => row.type === "match").map(row => row.data);
  const ordered = items => [...items].sort((a, b) => a.path.text.localeCompare(b.path.text) || a.line_number - b.line_number);
  assert.deepEqual(ordered(actual.rgMatches), ordered(matches));
  assert.equal(actual.status, "matches");
  assert.deepEqual(actual.trace.steps.map(step => step.selectedAction), ["SEARCH_RG", "RECHECK_RG", "STOP_MATCHES"]);
  const [first, second] = actual.trace.commands;
  assert.deepEqual([first.cmd, first.cwd, first.args], [second.cmd, second.cwd, second.args]);
  const [, partial, recovered] = actual.trace.steps;
  assert.deepEqual(partial.receipt.execution.observation.reasons, ["stdout_max_bytes_exceeded"]);
  assert.equal(recovered.dispatch.stateId, partial.stateId);
  assert.equal(recovered.previousStateId, partial.stateId);
  assert.equal(recovered.dispatch.priorReceiptRef, partial.receiptRef);
  assert.equal(recovered.dispatch.dispatchesRemaining, 0);
  assert.deepEqual(actual.reasons, ["stdout_max_bytes_exceeded"]);
  for (const step of actual.trace.steps) {
    assert.deepEqual(step.scores, encodeLiteralSearchGroup(step.observation, version).map(({ action, vector }) =>
      ({ action, score: forwardUnifiedScore(vector, f.pkg.tensors) })));
  }
});

test("no retry is added after model stop, absent grant, complete receipt or a second cap", async t => {
  const version = LITERAL_SEARCH_RECHECK_ENCODER_VERSION;
  for (const [seed, grant, rows, count, action] of [
    [25, "2048,131072", 101, 1, "STOP_INCOMPLETE"],
    [28, undefined, 101, 1, "STOP_MATCHES"],
    [28, "2048,131072", 1, 1, "STOP_MATCHES"],
    [28, "1024,2048", 101, 2, "STOP_MATCHES"],
  ]) {
    const f = await fixture(t, seed, version);
    await writeFile(join(f.root, "scope", "dense.ts"), "needle\n".repeat(rows));
    const result = await searchWithModel(f.root, ["scope"], f.args("needle",
      grant === undefined ? {} : { "--stdout-byte-grant": [grant] }));
    assert.equal(result.trace.commands.length, count, JSON.stringify(result));
    assert.equal(result.terminalAction, action);
    assert.equal(result.trace.steps.at(-1).scores.length, count === 1 && seed === 25 ? 4 : 3);
    if (seed === 25 || count === 2) {
      assert.equal(result.status, "incomplete");
      assert.equal(result.coverage, "partial");
    }
  }
});

test("a scope change after a real capped receipt prevents the second spawn", async t => {
  const version = LITERAL_SEARCH_RECHECK_ENCODER_VERSION;
  const f = await fixture(t, 28, version);
  await writeFile(join(f.root, "scope", "dense.ts"), "needle\n".repeat(101));
  const sandbox = await createReadOnlyCliFilesystemSandbox({ root: f.root, allowReadOnlySearch: true, ripgrepOnly: true });
  t.after(() => sandbox.cleanup());
  const session = sandbox.bindSession(DEFAULT_READ_ONLY_SESSION_ID);
  const directory = await sandbox.bindDirectory(session, "scope");
  let executions = 0;
  const result = await runUnifiedLiteralSearch({ model: await loadLiteralSearchModel(f.path), session, directory,
    queryLiteral: "needle", stdoutByteGrant: [2048, 131072], sandbox: {
      ...sandbox,
      async execute(call) {
        executions++;
        const returned = await sandbox.execute(call);
        await writeFile(join(f.root, "scope", ".ignore"), "dense.ts\n");
        return returned;
      },
    } });
  assert.equal(executions, 1);
  assert.equal(result.status, "incomplete");
  assert.deepEqual(result.commands.map(item => item.toolUsed), ["rg"]);
  assert.ok(result.reasons.includes("stdout_max_bytes_exceeded"));
  assert.ok(result.reasons.includes("SEARCH_OBSERVED_SCOPE_CHANGED"));
  assert.equal(result.steps.at(-1).scores.some(item => item.action === "RECHECK_RG"), false);
});

test("wrong terminal cannot publish complete receipt as completion", async t => {
  const complete = await fixture(t, 5);
  await writeFile(join(complete.root, "scope", "a.ts"), "not a match\n");
  const wrong = await searchWithModel(complete.root, ["scope"], complete.args("absent"));
  assert.equal(wrong.status, "incomplete");
  assert.equal(wrong.coverage, "complete");
  assert.equal(wrong.rootFact, "refuted");
  assert.ok(wrong.reasons.includes("MODEL_TERMINAL_CONTRADICTS_RECEIPT"));
});

test("a real stdout cap retains intact raw rg matches and leaves coverage partial", async t => {
  const f = await fixture(t);
  await writeFile(join(f.root, "scope", "dense.ts"), "needle\n".repeat(400));
  const result = await runDirectorySearchCommand({
    actionKind: "SEARCH_LITERAL", physicalDirectory: join(f.root, "scope"), queryLiteral: "needle",
    fileFilter: null, explicitLimits: { maxStdoutBytes: 1000 }, ignorePolicy: "ripgrep_default",
    capabilities: await resolveCapabilities(false), spawnLedger: [], losslessRgRecords: true,
  });
  assert.equal(result.coverage, "partial");
  assert.ok(result.reasons.includes("stdout_max_bytes_exceeded"));
  assert.ok(result.rgMatches.length > 0 && result.rgMatches.length < 402);
  assert.ok(result.rgMatches.every(match => match.submatches.length === 1));
});

test("raw rg match parser preserves byte filenames and rejects malformed base64", () => {
  const path = { bytes: Buffer.from([46, 47, 255, 46, 116, 115]).toString("base64") };
  const data = { path, lines: { text: "needle needle" }, line_number: 1, absolute_offset: 0,
    submatches: [{ match: { text: "needle" }, start: 0, end: 6 }, { match: { text: "needle" }, start: 7, end: 13 }] };
  const parser = createIncrementalStreamParser({ toolUsed: "rg", scopeRoot: "/repo", fileFilter: null, losslessRgRecords: true });
  parser.pushChunk(Buffer.from(`${JSON.stringify({ type: "match", data })}\n`));
  parser.pushChunk(Buffer.from(`${JSON.stringify({ type: "match", data: { ...data, path: { bytes: "!!!" } } })}\n`));
  const parsed = parser.finish();
  assert.deepEqual(parsed.rgMatches, [data]);
  assert.deepEqual(parsed.parseReasons, ["malformed_rg_json_record"]);
});

test("pre-stop, exact route checks, unsupported mode, missing rg do not dispatch", async t => {
  const f = await fixture(t, 1);
  const stop = await searchWithModel(f.root, ["scope"], f.args());
  assert.equal(stop.status, "incomplete");
  assert.equal(stop.trace.commands.length, 0);
  assert.equal(stop.trace.steps.length, 1);
  for (const [pattern, scopes, options] of [["bad\nline", ["scope"], {}], ["needle", ["scope", "scope"], {}], ["needle", ["scope"], { "--regex": [] }]]) {
    const result = await searchWithModel(f.root, scopes, f.args(pattern, options));
    assert.equal(result.status, "rejected");
    assert.equal(result.trace.commands.length, 0);
  }
  const oldPath = process.env.PATH;
  try {
    process.env.PATH = f.root;
    const result = await searchWithModel(f.root, ["scope"], f.args());
    assert.equal(result.reasonCode, "RG_REQUIRED");
    assert.equal(result.trace.steps.length, 0);
    assert.equal(result.trace.commands.length, 0);
  } finally { process.env.PATH = oldPath; }
  await writeFile(f.path, JSON.stringify({ ...f.pkg, encoderVersion: "nnanything.unified.encoder.v1" }));
  await assert.rejects(loadLiteralSearchModel(f.path), /encoder|route|contract/);
});

test("actual CLI maps complete matches, absence, and model incomplete to exit 0, 1, 2", async t => {
  for (const [seed, pattern, expected] of [[11, "needle", 0], [2, "absent", 1], [1, "needle", 2]]) {
    const f = await fixture(t, seed);
    let code = 0;
    let stdout;
    try {
      ({ stdout } = await promisify(execFile)(process.execPath, ["application/cli-runner/verified-tsjs.mjs", "search",
        "--repo", f.root, "--scope", "scope", "--model-package", f.path, "--pattern", pattern, "--fixed-strings", "--compact", "--no-log"]));
    } catch (error) { code = error.code; stdout = error.stdout; }
    assert.equal(code, expected, stdout);
    const result = JSON.parse(stdout);
    assert.equal(result.trace.backend, "cli.literal-search.unified-64");
    assert.equal(result.trace.commands.length, expected === 2 ? 0 : 1);
  }
});

test("issued binding from another sandbox is rejected before inference", async t => {
  const f = await fixture(t);
  const first = await createReadOnlyCliFilesystemSandbox({ root: f.root, scenarioId: "first", allowReadOnlySearch: true });
  const second = await createReadOnlyCliFilesystemSandbox({ root: f.root, scenarioId: "second", allowReadOnlySearch: true });
  try {
    const directory = await first.bindDirectory(first.bindSession(DEFAULT_READ_ONLY_SESSION_ID), "scope");
    await assert.rejects(runUnifiedLiteralSearch({ model: await loadLiteralSearchModel(f.path), sandbox: second,
      session: second.bindSession(DEFAULT_READ_ONLY_SESSION_ID), directory, queryLiteral: "needle" }));
  } finally { await first.cleanup(); await second.cleanup(); }
});
