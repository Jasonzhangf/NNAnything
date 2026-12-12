import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const binary = fileURLToPath(new URL("../dist/bin/nn-code", import.meta.url));

async function fixture(t, files) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "nn-python-observation-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [file, source] of Object.entries(files)) await writeFile(join(root, file), source);
  return root;
}

test("Python value-flow requires a model at the native query entry", async t => {
  const root = await fixture(t, { "entry.py": "def run():\n    value = 1\n    return value\n" });
  const args = ["value-flow", "--repo", root, "--language", "python",
    "--scope", "entry.py", "--anchor-file", "entry.py", "--anchor-symbol", "value",
    "--anchor-line", "3", "--anchor-column", "12", "--direction", "origin", "--max-depth", "1",
    "--result-mode", "all", "--no-log"];
  const result = spawnSync(binary, args, { encoding: "utf8", timeout: 20000 });
  assert.ifError(result.error);
  assert.equal(result.status, 2);
  const report = JSON.parse(result.stdout);
  assert.equal(report.reasonCode, "MODEL_PACKAGE_REQUIRED");
  assert.equal(report.trace.stoppedAt, "model_load");
  assert.deepEqual(report.modelSelections, []);
  for (const [mode, reason, stage] of [
    [["--candidate-view", "--no-model"], "PYTHON_VALUE_REQUEST_INVALID", "request"],
    [["--evidence-only"], "PYTHON_VALUE_REQUEST_INVALID", "request"],
    [["--candidate-view", "--no-model", "--staged", "--language", "rust"], "ARGUMENTS_INVALID", "arguments"],
  ]) {
    const diagnostic = spawnSync(binary, [...args, ...mode], { encoding: "utf8", timeout: 20000 });
    assert.ifError(diagnostic.error);
    assert.equal(diagnostic.status, 4);
    const rejected = JSON.parse(diagnostic.stdout);
    assert.equal(rejected.reasonCode, reason);
    assert.equal(rejected.trace.stoppedAt, stage);
    assert.equal(rejected.nodes, undefined);
    assert.equal(rejected.trace.reads, undefined);
  }
  for (const language of [["--language", ""], ["--language", "pythno"], ["--language=python", "--staged", "--language", "rust"]]) {
    const malformed = [...args.slice(0, 3), ...language, ...args.slice(5), "--candidate-view", "--no-model"];
    const diagnostic = spawnSync(binary, malformed, { encoding: "utf8", timeout: 20000 });
    assert.ifError(diagnostic.error);
    assert.equal(diagnostic.status, 4);
    const rejected = JSON.parse(diagnostic.stdout);
    assert.equal(rejected.reasonCode, "ARGUMENTS_INVALID");
    assert.equal(rejected.trace.stoppedAt, "arguments");
    assert.equal(rejected.nodes, undefined);
  }
});

function cli(root, ...args) {
  const child = spawnSync(binary, ["symbols", "--repo", root, "--language", "python", "--evidence-only", "--no-log", ...args],
    { encoding: "utf8", timeout: 20000 });
  assert.ifError(child.error);
  return { ...child, report: JSON.parse(child.stdout) };
}

test("Python evidence retains competing declarations and keeps an authorized unread import separate", async t => {
  const repo = await fixture(t, {
    "entry.py": "from first import pick as selected\ndef run():\n    return selected(3)\n",
    "first.py": "def pick(value):\n    return value + 100\n",
    "second.py": "def pick(value):\n    return value + 200\n",
  });
  const result = cli(repo, "--scope", "entry.py,first.py,second.py", "--read-file", "entry.py",
    "--read-file", "first.py", "--read-file", "second.py", "--symbol", "pick");
  assert.equal(result.status, 0);
  assert.equal(result.report.status, "observed");
  assert.equal(result.report.trace.semanticBinding, false);
  assert.deepEqual(result.report.candidates.map(row => row.declaration.file), ["first.py", "second.py"]);
  const [imported] = result.report.imports;
  assert.deepEqual([imported.importedName, imported.localName, imported.importedSpelling, imported.localSpelling],
    ["pick", "selected", "pick", "selected"]);
  assert.equal(imported.sourceHint.state, "observed_source");
  assert.equal(imported.sourceHint.receiptRef, result.report.trace.reads[1].ref);
  assert.equal(result.report.candidates[0].declaration.occurrence.span.start.codePointColumn, 5);
  const partial = cli(repo, "--scope", "entry.py,first.py,second.py", "--read-file", "entry.py", "--symbol", "selected");
  assert.equal(partial.status, 2);
  assert.deepEqual(partial.report.coverage.unread, ["first.py", "second.py"]);
  assert.deepEqual(partial.report.imports[0].sourceHint, { state: "authorized_unread", file: "first.py" });
  const external = cli(repo, "--scope", "entry.py", "--read-file", "entry.py", "--symbol", "selected");
  assert.equal(external.report.imports[0].sourceHint.state, "source_unresolved");
  const followed = cli(repo, "--scope", "entry.py,first.py,second.py", "--read-file", "entry.py",
    "--read-file", "first.py", "--read-file", "second.py", "--anchor-file", "entry.py",
    "--anchor-line", "3", "--anchor-column", "12");
  const [local, importedTarget] = followed.report.candidates;
  assert.equal(local.kind, "lexical_binding");
  assert.equal(importedTarget.kind, "static_import_binding");
  assert.equal(importedTarget.declaration.file, "first.py");
  assert.equal(importedTarget.declaration.occurrence.spelling, "pick");
  assert.equal(importedTarget.via.occurrence.spelling, "selected");
  assert.deepEqual(importedTarget.evidenceRefs, [local.declaration.receiptRef, importedTarget.declaration.receiptRef]);
});

test("Python positional evidence preserves Unicode coordinates and keeps the shadowing alternatives", async t => {
  const repo = await fixture(t, {
    "entry.py": "from source import pick as selected\n"
      + 'def outer():\n    marker = "🧭"; result = selected(3)\n'
      + "def inner():\n    selected = 7\n    return selected\n",
  });
  const args = ["--scope", "entry.py", "--read-file", "entry.py", "--anchor-file", "entry.py"];
  const outer = cli(repo, ...args, "--anchor-line", "3", "--anchor-column", "28");
  assert.equal(outer.status, 0);
  assert.deepEqual(outer.report.anchor.occurrence.span.start,
    { line: 3, utf8ByteColumn: 30, codePointColumn: 28, utf16Column: 29 });
  assert.deepEqual(outer.report.candidates.map(row => row.declaration.occurrence.kind), ["import"]);
  const inner = cli(repo, ...args, "--anchor-line", "6", "--anchor-column", "12");
  assert.equal(inner.status, 0);
  assert.deepEqual(inner.report.candidates.map(row => row.declaration.occurrence.kind), ["import", "assignment"]);
  assert.ok(inner.report.candidates.every(row => row.reference.receiptRef === row.declaration.receiptRef));
  const invalidColumn = cli(repo, ...args, "--anchor-line", "3", "--anchor-column", "31");
  assert.equal(invalidColumn.status, 2);
  assert.ok(invalidColumn.report.reasons.includes("reference_at_position_unobserved"));
});

test("Python observation distinguishes encoding, compiler failure, and physical scope denial", async t => {
  const repo = await fixture(t, {
    "latin.py": Buffer.from("# coding: latin-1\r\ndef café():\r\n    return 1\r\n", "latin1"),
    "invalid.py": "return 1\n",
  });
  await symlink(join(repo, "latin.py"), join(repo, "alias.py"));
  const args = ["--scope", "latin.py,invalid.py,missing.py,alias.py", "--symbol", "café"];
  const result = cli(repo, ...args, "--read-file", "latin.py", "--read-file", "invalid.py",
    "--read-file", "missing.py", "--read-file", "alias.py");
  assert.equal(result.status, 2);
  const reads = result.report.trace.reads;
  assert.deepEqual(reads.map(row => row.status), ["observed", "parse_failed", "read_failed", "read_failed"]);
  assert.equal(reads[0].encoding, "iso-8859-1");
  assert.equal(result.report.candidates[0].declaration.occurrence.spelling, "café");
  assert.match(reads[1].reason, /outside function/);
  assert.equal(reads[2].reason, "ENOENT");
  assert.equal(reads[3].reason, "source_not_regular_physical_file");
  const unauthorized = cli(repo, "--scope", "latin.py", "--read-file", "missing.py", "--symbol", "café");
  assert.equal(unauthorized.status, 4);
  assert.equal(unauthorized.report.reasonCode, "PYTHON_OBSERVATION_REQUEST_INVALID");
});

test("Python reference proposals stay unresolved for relevant lexical directives and pattern captures", async t => {
  const repo = await fixture(t, {
    "global.py": "x = 0\ndef run():\n    global x\n    x = 1\n    return x\n",
    "nonlocal.py": "def outer():\n    x = 0\n    def run():\n        nonlocal x\n        x = 1\n        return x\n",
    "capture.py": "x = 0\ndef run():\n    match 3:\n        case x:\n            return x\n",
  });
  for (const [file, line, column, gap] of [
    ["global.py", 5, 12, "global_directive_unadmitted"],
    ["nonlocal.py", 6, 16, "nonlocal_directive_unadmitted"],
    ["capture.py", 5, 20, "pattern_binding_unadmitted"],
  ]) {
    const result = cli(repo, "--scope", file, "--read-file", file, "--anchor-file", file,
      "--anchor-line", String(line), "--anchor-column", String(column));
    assert.equal(result.status, 2);
    assert.deepEqual(result.report.reasons, ["lexical_scope_unresolved"]);
    assert.equal(result.report.anchor.occurrence.name, "x");
    assert.deepEqual(result.report.candidates, []);
    assert.equal(result.report.lexicalGaps[0].kind, gap);
    assert.deepEqual(result.report.lexicalGaps[0].names, ["x"]);
  }
});

test("Python import receipts preserve source spelling of a normalized module name", async t => {
  const repo = await fixture(t, {
    "entry.py": "from K import café as selected\nprint(selected())\n",
    "K.py": "def café():\n    return 7\n",
  });
  const result = cli(repo, "--scope", "entry.py,K.py", "--read-file", "entry.py", "--read-file", "K.py",
    "--anchor-file", "entry.py", "--anchor-line", "2", "--anchor-column", "7");
  assert.equal(result.status, 0);
  const [imp] = result.report.imports;
  assert.equal(imp.module, "K");
  assert.equal(imp.moduleSpelling, "K");
  assert.deepEqual(imp.moduleSpan, {
    start: { line: 1, utf8ByteColumn: 5, codePointColumn: 6, utf16Column: 6 },
    end: { line: 1, utf8ByteColumn: 8, codePointColumn: 7, utf16Column: 7 },
  });
  assert.equal(result.report.candidates.find(item => item.kind === "static_import_binding").declaration.file, "K.py");
});

test("Python continued import receipts preserve physical line endings within the module span", async t => {
  const endings = ["\n", "\r\n", "\r"];
  const spellings = endings.map(ending => "pkg.\\" + ending + "    mod");
  const files = Object.fromEntries(spellings.map((moduleSpelling, index) =>
    [`source-${index}.py`, `from ${moduleSpelling} import item as selected${endings[index]}`]));
  const repo = await fixture(t, files);
  for (const [index, file] of Object.keys(files).entries()) {
    const result = cli(repo, "--scope", file, "--read-file", file, "--symbol", "selected");
    assert.equal(result.status, 0);
    const [imp] = result.report.imports;
    assert.equal(imp.module, "pkg.mod");
    assert.equal(imp.moduleSpelling, spellings[index]);
    assert.deepEqual(imp.moduleSpan, {
      start: { line: 1, utf8ByteColumn: 5, codePointColumn: 6, utf16Column: 6 },
      end: { line: 2, utf8ByteColumn: 7, codePointColumn: 8, utf16Column: 8 },
    });
  }
});

test("Python symbols requires an explicit model outside evidence-only mode", async t => {
  const repo = await fixture(t, { "entry.py": "def existing():\n    return 1\n" });
  const args = ["symbols", "--repo", repo, "--scope", "entry.py", "--language", "python", "--symbol", "existing", "--no-log"];
  const result = spawnSync(binary, args, { encoding: "utf8", timeout: 20000 });
  assert.ifError(result.error);
  assert.equal(result.status, 2);
  const report = JSON.parse(result.stdout);
  assert.equal(report.reasonCode, "MODEL_PACKAGE_REQUIRED");
  assert.deepEqual(report.modelSelections, []);
  assert.equal(report.trace.stoppedAt, "model_load");
});

test("Python static-import queries require a dedicated alias package in either option order", async t => {
  const repo = await fixture(t, {
    "entry.py": "from target import item as selected\nprint(selected())\n",
    "target.py": "def item(): return 1\n",
  });
  const options = ["--repo", repo, "--scope", "entry.py,target.py", "--language", "python",
    "--module-root", ".", "--anchor-file", "entry.py", "--anchor-line", "2", "--anchor-column", "7",
    "--model-package", "explicit-local-candidate.json", "--no-log"];
  for (const flags of [["--follow-static-import", ...options], [...options, "--follow-static-import"]]) {
    const result = spawnSync(binary, ["symbols", ...flags], { encoding: "utf8", timeout: 20000 });
    assert.ifError(result.error);
    assert.equal(result.status, 2);
    const report = JSON.parse(result.stdout);
    assert.equal(report.reasonCode, "ALIAS_MODEL_PACKAGE_REQUIRED");
    assert.deepEqual(report.modelSelections, []);
  }
});
