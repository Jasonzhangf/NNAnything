import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { modelSearchCompletion } from "../application/cli-runner/model-command-search.mjs";

const binary = process.env.NN_CODE_TEST_BINARY
  ?? fileURLToPath(new URL("../dist/bin/nn-code", import.meta.url));
const relationPackage = process.env.NN_CODE_TEST_TSJS_PACKAGE;
const searchPackage = process.env.NN_CODE_TEST_SEARCH_PACKAGE;

async function fixture(t, files) {
  const root = await mkdtemp(join(tmpdir(), "nn-model-cli-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [file, content] of Object.entries(files)) {
    const path = join(root, file);
    await mkdir(join(path, ".."), { recursive: true });
    await writeFile(path, content);
  }
  return root;
}

function cli(root, ...args) {
  const run = spawnSync(binary, [...args, "--repo", root, "--no-log"], { encoding: "utf8" });
  assert.ifError(run.error);
  return { exit: run.status, body: JSON.parse(run.stdout) };
}

test("model mode cannot turn into the old compiler path when no model was supplied", async t => {
  const root = await fixture(t, { "entry.ts": "export const hit = 1;" });
  const result = cli(root, "query", "--symbol", "hit");
  assert.equal(result.exit, 2);
  assert.equal(result.body.reasonCode, "MODEL_PACKAGE_REQUIRED");
  assert.deepEqual(result.body.trace.selections, []);
  const caseAlias = cli(root, "query", "--language", "TS", "--symbol", "hit");
  assert.equal(caseAlias.exit, 2);
  assert.equal(caseAlias.body.reasonCode, "MODEL_PACKAGE_REQUIRED");
  const noModel = cli(root, "search", "--fixed-strings", "--pattern", "hit", "--no-model");
  assert.equal(noModel.exit, 2);
  assert.equal(noModel.body.reasonCode, "MODEL_PACKAGE_REQUIRED");
  assert.deepEqual(noModel.body.trace.commands, []);
  const legacyShape = cli(root, "search", "--tool", "rg");
  assert.equal(legacyShape.exit, 2);
  assert.equal(legacyShape.body.reasonCode, "MODEL_PACKAGE_REQUIRED");
  assert.deepEqual(legacyShape.body.trace.commands, []);
  const flow = cli(root, "value-flow", "--anchor-file", "entry.ts", "--anchor-symbol", "hit");
  assert.equal(flow.exit, 4);
  assert.equal(flow.body.reasonCode, "MODEL_OPERATION_UNAVAILABLE");
  for (const scope of ["", ","]) {
    const invalid = cli(root, "search", "--scope", scope, "--fixed-strings", "--pattern", "hit");
    assert.equal(invalid.exit, 4);
    assert.equal(invalid.body.reasonCode, "INVALID_SCOPE");
    assert.equal(invalid.body.trace.stoppedAt, "arguments");
  }
  const ignored = cli(root, "query", "--evidence-only", "--language", "ts", "--symbol", "hit",
    "--call-site", "call:entry.ts@1:1-1:2", "--target-file", "entry.ts", "--read-file", "entry.ts");
  assert.equal(ignored.exit, 4);
  assert.equal(ignored.body.reasonCode, "CONFLICTING_QUERY_MODE");
  for (const sub of ["query", "search"]) {
    const diagnostic = cli(root, sub, "--candidate-view", "--model", "missing", "--no-model");
    assert.equal(diagnostic.exit, 4);
    assert.equal(diagnostic.body.reasonCode, "CONFLICTING_QUERY_MODE");
    const modes = cli(root, sub, "--evidence-only", "--candidate-view", "--no-model", "--target-file", "entry.ts");
    assert.equal(modes.exit, 4);
    assert.equal(modes.body.reasonCode, "CONFLICTING_QUERY_MODE");
  }
});

for (const ext of ["ts", "js"]) {
  test(`${ext} applies a trained relation model to fresh renamed-import calls`, {
    skip: !relationPackage && "requires a saved nn-code TS/JS model package",
  }, async t => {
    const caller = `entry.${ext}`;
    const target = `primary.${ext}`;
    const other = `secondary.${ext}`;
    const root = await fixture(t, {
      [caller]: `import { mapRecord as readRecord } from "./primary${ext === "js" ? ".js" : ""}";\n`
        + "export function run() { return readRecord(5); }\n",
      [target]: "export function mapRecord(x) { return x; }\n",
      [other]: "export function mapRecord(x) { return x + 1; }\n",
      ["elsewhere/stub." + ext]: "export const unrelated = 0;",
    });
    const args = [
      "query", "--language", ext, "--call-site", `call:${caller}@2:32-2:45`,
      "--symbol", "mapRecord", "--read-file", target,
    ];
    for (const [file, expected] of [[target, true], [other, false]]) {
      const result = cli(root, ...args, "--target-file", file, "--model-package", relationPackage);
      assert.equal(result.exit, 0, JSON.stringify(result.body));
      assert.equal(result.body.judgement, expected);
      assert.equal(result.body.model.modelId, "nn-code.tsjs.symbols.r");
      assert.ok(result.body.trace.reads.length > 0);
      assert.equal(result.body.trace.selections[0].candidateRef, `c:judge:${expected}`);
      assert.equal(result.body.steps[0].execution.action, "submit_terminal_judgement");
      assert.ok(result.body.completion.evidenceRefs.length > 0);
    }
    const missing = cli(root, ...args, "--target-file", target, "--model-package", join(root, "missing.json"));
    assert.equal(missing.exit, 2);
    assert.equal(missing.body.reasonCode, "MODEL_NOT_FOUND");
    assert.deepEqual(missing.body.trace.selections, []);
    const outside = cli(root, ...args, "--target-file", target, "--model-package", relationPackage, "--scope", "elsewhere");
    assert.equal(outside.exit, 2);
    assert.equal(outside.body.reasonCode, "SOURCE_OUTSIDE_SCOPE");
    assert.deepEqual(outside.body.trace.reads, []);
  });
}

test("the relation model observes a TS declaration through an explicit JS specifier", {
  skip: !relationPackage && "requires a saved nn-code TS/JS model package",
}, async t => {
  const root = await fixture(t, {
    "entry.ts": 'import { mapRecord as readRecord } from "./primary.js";\n'
      + "export function run() { return readRecord(5); }\n",
    "primary.ts": "export function mapRecord(x: number) { return x; }\n",
  });
  const result = cli(root, "query", "--language", "ts", "--model-package", relationPackage,
    "--symbol", "mapRecord", "--target-file", "primary.ts", "--call-site", "call:entry.ts@2:32-2:45");
  assert.equal(result.exit, 0, JSON.stringify(result.body));
  assert.equal(result.body.judgement, true);
  assert.equal(result.body.trace.selections[0].candidateRef, "c:judge:true");
  assert.equal(result.body.steps[0].execution.action, "submit_terminal_judgement");
  assert.equal(result.body.trace.confirmation.target.file, "primary.ts");
});

test("an observed model choice cannot confirm a private export or a different module resolved outside the read set", {
  skip: !relationPackage && "requires a saved nn-code TS/JS model package",
}, async t => {
  const root = await fixture(t, {
    "entry.ts": 'import { mapRecord as readRecord } from "./primary";\n'
      + "export function run() { return readRecord(5); }\n",
    "primary.ts": "function mapRecord(x) { return x; } export const other = 1;\n",
    "primary/index.ts": "export function mapRecord(x) { return x + 1; }\n",
  });
  const args = ["query", "--model-package", relationPackage, "--symbol", "mapRecord",
    "--call-site", "call:entry.ts@2:32-2:45"];
  for (const target of ["primary.ts", "primary/index.ts"]) {
    if (target === "primary/index.ts") {
      await writeFile(join(root, "primary.ts"), "export function mapRecord(x) { return x; }\n");
    }
    const result = cli(root, ...args, "--target-file", target);
    assert.equal(result.exit, 2, JSON.stringify(result.body));
    assert.equal(result.body.status, "incomplete");
    assert.equal(result.body.judgement, null);
    assert.ok(result.body.trace.selections.length > 0);
    assert.ok(result.body.completion.positiveRootGaps.some(gap => gap.code === "CALL_BINDING_NOT_CONFIRMED"));
  }
  await writeFile(join(root, "primary.ts"), "function mapRecord(x: number) { return x; } export type { mapRecord };\n");
  const typeOnly = cli(root, ...args, "--target-file", "primary.ts");
  assert.equal(typeOnly.exit, 2, JSON.stringify(typeOnly.body));
  assert.equal(typeOnly.body.judgement, null);
  assert.ok(typeOnly.body.trace.confirmation.reads.some(read => read.diagnostics?.some(message => message.startsWith("TS1362:"))));
  const entry = 'import { mapRecord as readRecord } from "./primary";\n'
    + "export function run() {\nreturn readRecord(5); }\n";
  for (const [source, line] of [
    ["// @ts-nocheck\n" + entry, 4],
    [entry.replace("return", "// @ts-expect-error\nreturn"), 4],
    [entry, 3],
  ]) {
    if (line === 3) await writeFile(join(root, "tsconfig.json"), '{"compilerOptions":{"noCheck":true,"module":"NodeNext"}}');
    await writeFile(join(root, "entry.ts"), source);
    const suppressed = cli(root, "query", "--model-package", relationPackage, "--symbol", "mapRecord",
      "--call-site", `call:entry.ts@${line}:8-${line}:21`, "--target-file", "primary.ts");
    assert.equal(suppressed.exit, 2, JSON.stringify(suppressed.body));
    assert.ok(suppressed.body.trace.selections.length > 0);
    assert.equal(suppressed.body.trace.confirmation.target, null);
  }
});

test("a re-export projection failure retains the first blocked stage", {
  skip: !relationPackage && "requires a saved nn-code TS/JS model package",
}, async t => {
  const root = await fixture(t, {
    "entry.ts": 'import { exposed as readRecord } from "./barrel";\n'
      + "export function run() { return readRecord(5); }\n",
    "barrel.ts": 'export { mapRecord as exposed } from "./origin";\n',
    "origin.ts": "export function mapRecord(x: number) { return x; }\n",
  });
  const result = cli(root, "query", "--model-package", relationPackage, "--symbol", "mapRecord",
    "--target-file", "origin.ts", "--read-file", "barrel.ts", "--call-site", "call:entry.ts@2:32-2:45");
  assert.equal(result.exit, 2);
  assert.equal(result.body.reasonCode, "DATA_INVALID");
  assert.equal(result.body.trace.stoppedAt, "source_observation");
  assert.deepEqual(result.body.trace.requestedFiles, ["entry.ts", "origin.ts", "barrel.ts"]);
  assert.deepEqual(result.body.trace.selections, []);
});

test("model search follows ripgrep ignore rules inside and outside a Git repository", {
  skip: !searchPackage && "requires a saved cli hybrid search package and NN_HANDWIRED_ROOT",
}, async t => {
  const root = await fixture(t, {
    "plain/.gitignore": "ignored.ts\n",
    "plain/src/ignored.ts": "const stamp = 'parity';\n",
  });
  const scope = join(root, "plain");
  const args = ["search", "--model-package", searchPackage, "--fixed-strings", "--scope", "src", "--pattern", "parity"];
  for (const gitRepository of [false, true]) {
    if (gitRepository) {
      const initialized = spawnSync("git", ["init", "--quiet"], { cwd: scope, encoding: "utf8" });
      assert.equal(initialized.status, 0, initialized.stderr);
    }
    const direct = spawnSync("rg", ["--no-config", "--json", "-F", "-e", "parity", "--", "src"],
      { cwd: scope, encoding: "utf8" });
    const result = cli(scope, ...args);
    assert.equal(direct.status, gitRepository ? 1 : 0);
    assert.equal(result.exit, direct.status, JSON.stringify(result.body));
    const matches = direct.stdout.trim().split("\n").map(line => JSON.parse(line))
      .filter(line => line.type === "match").map(({ data }) => ({ file: data.path.text, line: data.line_number, text: data.lines.text }));
    assert.deepEqual(result.body.matches, matches);
    assert.equal(result.body.trace.steps[0].A.predictedLabel, "SEARCH_LITERAL");
    assert.equal(result.body.trace.commands.find(command => command.purpose === "search_command").exitCode, direct.status);
  }
});

test("the search model selects a real rg call and reports matches and no match", {
  skip: !searchPackage && "requires a saved cli hybrid search package and NN_HANDWIRED_ROOT",
}, async t => {
  const root = await fixture(t, {
    "src/entry.ts": "const value = 'needle';\nconst other = 0;\n",
    "src/long.txt": "x".repeat(4500) + " needle\n",
    "rg.conf": "--ignore-case\n",
  });
  const args = ["search", "--model-package", searchPackage, "--fixed-strings", "--scope", "src"];
  const hit = cli(root, ...args, "--pattern", "needle");
  assert.equal(hit.exit, 0, JSON.stringify(hit.body));
  assert.equal(hit.body.trace.steps[0].A.predictedLabel, "SEARCH_LITERAL");
  assert.equal(hit.body.trace.commands.filter(command => command.purpose === "search_command").length, 1);
  const receipt = hit.body.trace.commands.find(command => command.purpose === "search_command");
  assert.equal(receipt.toolUsed, "rg");
  const comparison = spawnSync("rg", ["--no-config", "--json", "-F", "needle", "src"], { cwd: root, encoding: "utf8" });
  assert.equal(comparison.status, 0);
  const lines = comparison.stdout.trim().split("\n").map(line => JSON.parse(line))
    .filter(line => line.type === "match").map(({ data }) => ({ file: data.path.text, line: data.line_number, text: data.lines.text }));
  const bySource = (left, right) => left.file.localeCompare(right.file) || left.line - right.line;
  assert.deepEqual([...hit.body.matches].sort(bySource), lines.sort(bySource));
  assert.ok(hit.body.matches.some(row => row.text.length > 4500 && row.text.endsWith("needle\n")));
  const domain = {
    coverage: hit.body.coverage, resolution: "matched", stepTrace: hit.body.trace.steps, spawnLedger: hit.body.trace.commands,
  };
  assert.equal(modelSearchCompletion(domain), true);
  assert.equal(modelSearchCompletion({ ...domain, stepTrace: domain.stepTrace.slice(0, -1) }), false);
  assert.equal(modelSearchCompletion({ ...domain, resolution: "not_found" }), false);
  const absent = cli(root, ...args, "--pattern", "absent");
  assert.equal(absent.exit, 1, JSON.stringify(absent.body));
  assert.equal(absent.body.status, "not_found");
  assert.equal(absent.body.trace.steps[0].A.predictedLabel, "SEARCH_LITERAL");
  assert.deepEqual(absent.body.matches, []);
  const configControlled = spawnSync(binary, [...args, "--repo", root, "--pattern", "NEEDLE"], {
    encoding: "utf8", env: { ...process.env, RIPGREP_CONFIG_PATH: join(root, "rg.conf") },
  });
  assert.equal(configControlled.status, 1, configControlled.stdout);
  assert.equal(JSON.parse(configControlled.stdout).status, "not_found");
  const missing = cli(root, "search", "--model-package", join(root, "missing.json"), "--fixed-strings", "--pattern", "needle");
  assert.equal(missing.exit, 2);
  assert.equal(missing.body.trace.stoppedAt, "model_load");
  assert.deepEqual(missing.body.trace.commands, []);
});
