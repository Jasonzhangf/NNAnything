import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { evaluateRelationOracle } from "../dist/training/relation-oracle-evaluator.js";

const BIN = process.env.NN_CODE_TEST_BIN ?? fileURLToPath(new URL("../dist/bin/nn-code", import.meta.url));
const MODEL = fileURLToPath(new URL("../dist/models/nn-code-policy.nnbin", import.meta.url));

// Same public CLI harness contract as nn-code-single-table-flywheel.test.mjs.
function run(args) {
  const result = spawnSync(BIN, args, {
    encoding: "utf8", timeout: 25_000,
    env: { ...process.env, NN_CODE_NO_AUTO_DAEMON: "1" },
  });
  assert.ifError(result.error);
  assert.ok(result.stdout.trim(), result.stderr);
  return { status: result.status, json: JSON.parse(result.stdout) };
}

test("JS and TS object method heads are declarations, not calls", () => {
  const repo=mkdtempSync(join(tmpdir(),"nn-method-site-"));
  try {
    for(const language of ["js","ts"]){
      const file="methods."+language;
      writeFileSync(join(repo,file),[
        "const handlers = {",
        "  form(x = Math.abs(-1)) { return x; },",
        "  idle() {}",
        "};",
        "handlers.form();",
        "function ready() {}",
        "ready()",
        "{ const separateBlock = true; }",
        language==="ts" ? "const obj = { hidden(): void {} };" : "const obj = { hidden()\n{} };",
        "0, ready()",
        "{ const separateBlock = true; }",
        "const more = { first() {}, async later()" + (language==="ts"?": Promise<void>":""),
        "{} };",
        "label: {",
        "  ready()",
        "  { const separateBlock = true; }",
        "}"
      ].join("\n"));
      const inspect=(op,symbol)=>run([op,"--repo",repo,"--scope",file,"--language",language,
        "--symbol",symbol,"--db-path",join(repo,"trace.db")]).json.verifiedMatches;
      assert.deepEqual(inspect("calls","form").map(x=>x.line),[5]);
      assert.deepEqual(inspect("calls","idle"),[]);
      assert.deepEqual(inspect("symbols","form").map(x=>x.kind),["declaration","call_reference"]);
      assert.deepEqual(inspect("calls","ready").map(x=>x.line),language==="ts"?[7,10,15]:[7,11,16]);
      assert.deepEqual(inspect("calls","hidden"),[]);
      assert.deepEqual(inspect("calls","later"),[]);
      assert.deepEqual(inspect("symbols","later").map(x=>x.kind),["declaration"]);
    }
  } finally { rmSync(repo,{recursive:true,force:true}); }
});

test("trace restores declaration filtering, anchor identity and query limits across processes", () => {
  const repo = mkdtempSync(join(tmpdir(), "nn-query-proof-"));
  try {
    const db = join(repo, "state.db");
    const file = "source.ts";
    writeFileSync(join(repo, file), "export function seed() {}\nseed();\n");
    const queries = [true, false].map(only => run(["symbols", "--repo", repo, "--scope", file,
      "--language", "ts", "--symbol", "seed", "--db-path", db, "--full",
      "--anchor-file", file, "--anchor-line", "1", "--anchor-column", "17",
      "--max-depth", "1", "--max-steps", "23", ...(only ? ["--declarations-only"] : [])]));
    for (const [i, result] of queries.entries()) {
      assert.equal(result.status, 0, JSON.stringify(result.json));
      assert.deepEqual(result.json.verifiedMatches.map(m => m.line), i === 0 ? [1] : [1, 2]);
      const replay = run(["trace", "--db-path", db, "--run-id", result.json.runId]);
      assert.equal(replay.status, 0);
      assert.deepEqual(replay.json, result.json);
      const {declarationsOnly, anchorFile, anchorLine, anchorColumn, maxDepth, maxSteps} = replay.json;
      assert.deepEqual([declarationsOnly, anchorFile, anchorLine, anchorColumn, maxDepth, maxSteps],
        [i === 0, file, 1, 17, 1, 23]);
    }
  } finally {
    rmSync(repo, {recursive: true, force: true});
  }
});

test("legacy traces keep an unknown filter when the database is upgraded", t => {
  const repo = mkdtempSync(join(tmpdir(), "nn-legacy-trace-"));
  try {
    const db = join(repo, "state.db");
    writeFileSync(join(repo, "source.ts"), "export function seed() {}\nseed();\n");
    const args = ["symbols", "--repo", repo, "--scope", "source.ts", "--language", "ts",
      "--symbol", "seed", "--db-path", db];
    const original = run(args);
    assert.equal(original.status, 0);
    const legacy = spawnSync("sqlite3", [db, "DROP TABLE policy_states; ALTER TABLE episodes DROP COLUMN declarations_only;"],
      {encoding: "utf8"});
    if (legacy.error?.code === "ENOENT") return t.skip("sqlite3 CLI unavailable");
    assert.equal(legacy.status, 0, legacy.stderr);
    const replay = run(["trace", "--db-path", db, "--run-id", original.json.runId]);
    assert.equal(replay.status, 0);
    assert.equal(replay.json.declarationsOnly, null);
    assert.deepEqual(replay.json.policyStates, []);
    for (const choice of replay.json.decisionPath.filter(d => d.selected)) {
      assert.equal(choice.preStateRef, null);
      assert.equal(choice.postStateRef, null);
    }
    assert.deepEqual(replay.json.verifiedMatches, original.json.verifiedMatches);
    assert.equal(run([...args, "--full"]).json.declarationsOnly, false);
  } finally {
    rmSync(repo, {recursive: true, force: true});
  }
});

test("Swift protocol requirements stop before the next type and executable function", () => {
  const repo = mkdtempSync(join(tmpdir(), "nn-swift-requirement-"));
  try {
    const file = "Proof.swift";
    const db = join(repo, "state.sqlite3");
    writeFileSync(join(repo, file), [
      "protocol Store {",
      "    func exportCSV() throws",
      "}",
      "struct MirrorFrame {}",
      "func show() -> MirrorFrame {",
      "    MirrorFrame()",
      "}",
    ].join("\n") + "\n");
    const query = ["--repo", repo, "--scope", file, "--language", "swift", "--symbol", "MirrorFrame", "--db-path", db];
    const declarations = run(["symbols", ...query, "--declarations-only"]);
    assert.equal(declarations.status, 0, JSON.stringify(declarations.json));
    assert.deepEqual(declarations.json.verifiedMatches.map(m => [m.line, m.kind, m.caller]), [[4, "declaration", null]]);

    const symbols = run(["discover-verify", ...query]);
    assert.equal(symbols.status, 0, JSON.stringify(symbols.json));
    assert.deepEqual(symbols.json.verifiedMatches.map(m => [m.line, m.kind, m.caller]), [
      [4, "declaration", null], [5, "reference", "show"], [6, "call_reference", "show"],
    ]);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("Swift enum cases are declarations while same-named switch patterns are references", () => {
  const repo = mkdtempSync(join(tmpdir(), "nn-swift-enum-case-"));
  try {
    const file = "Proof.swift";
    const db = join(repo, "state.sqlite3");
    writeFileSync(join(repo, file), [
      "enum Operation {",
      "    case idle, record(Int)",
      "    func isRecord() -> Bool {",
      "        switch self {",
      "        case .record: return true",
      "        case .idle: return false",
      "        }",
      "    }",
      "}",
    ].join("\n") + "\n");
    const query = ["--repo", repo, "--scope", file, "--language", "swift", "--symbol", "record", "--db-path", db];
    const declarations = run(["symbols", ...query, "--declarations-only"]);
    assert.equal(declarations.status, 0, JSON.stringify(declarations.json));
    assert.deepEqual(declarations.json.verifiedMatches.map(m => [m.line, m.kind]), [[2, "declaration"]]);

    const symbols = run(["discover-verify", ...query]);
    assert.equal(symbols.status, 0, JSON.stringify(symbols.json));
    assert.deepEqual(symbols.json.verifiedMatches.map(m => [m.line, m.kind]), [[2, "declaration"], [5, "reference"]]);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

for (const language of ["ts", "js"]) {
  for (const command of ["calls", "discover-verify"]) {
    test(`${language} ${command}: anchored re-export traversal preserves lexical bindings`, () => {
      const repo = mkdtempSync(join(tmpdir(), "nn-binding-export-"));
      try {
        const file = `core.${language}`;
        writeFileSync(join(repo, file), "export function seed() { return 1; }\nseed();\n");
        writeFileSync(join(repo, `index.${language}`), 'export { seed } from "./core.js";\n');
        const result = run([command, "--repo", repo, "--scope", `index.${language}`, "--language", language,
          "--symbol", "seed", "--anchor-file", file, "--anchor-line", "1", "--model", MODEL,
          "--db-path", join(repo, "state.sqlite3")]);
        assert.equal(result.status, 0, JSON.stringify(result.json));
        assert.ok(result.json.verifiedMatches.some(m => m.file === file && m.line === 2));
        if (command === "discover-verify") {
          assert.ok(result.json.verifiedMatches.some(m => m.kind === "reexport_binding"));
        }
      } finally {
        rmSync(repo, { recursive: true, force: true });
      }
    });

    test(`${language} ${command}: anchored lexical seed excludes an independent object member`, () => {
      const repo = mkdtempSync(join(tmpdir(), "nn-binding-"));
      try {
        const file = `entry.${language}`;
        const db = join(repo, "state.sqlite3");
        writeFileSync(join(repo, file), [
          "export function seed() { return 1; }",
          "const other = { seed: () => 2 };",
          "other.seed();",
          "seed();",
          "function shadow(seed) { return seed(); }",
        ].join("\n") + "\n");
        const result = run([command, "--repo", repo, "--scope", file, "--language", language,
          "--symbol", "seed", "--anchor-file", file, "--anchor-line", "1", "--model", MODEL, "--db-path", db]);
        assert.equal(result.status, 0, JSON.stringify(result.json));
        assert.deepEqual(result.json.verifiedMatches.map(m => m.line), command === "calls" ? [4] : [1, 4]);
        assert.deepEqual(result.json.gaps, []);
        const trace = run(["trace", "--run-id", result.json.runId, "--db-path", db]);
        const receipts = trace.json.receipts.flatMap(r => r.payload.sites ?? []);
        for (const line of [2, 3]) {
          assert.ok(receipts.some(p => p.file === file && p.symbol === "seed" && p.line === line && p.factState === "verified_non_match"
            && p.entityKind === "independent_property_binding"), JSON.stringify(receipts));
        }
      } finally {
        rmSync(repo, { recursive: true, force: true });
      }
    });

    for (const expression of ["holder.other.seed()", "holder?.other.seed()", "holder.other?.seed()", "other?.seed()"]) {
      test(`${language} ${command}: ${expression} retains its exact member gap`, () => {
        const repo = mkdtempSync(join(tmpdir(), "nn-binding-chain-"));
        try {
          const file = `entry.${language}`;
          const db = join(repo, "state.sqlite3");
          const sourceLine = `${expression};`;
          const col = sourceLine.indexOf("seed") + 1;
          writeFileSync(join(repo, file), [
            "export function seed() { return 1; }",
            "const other = { seed: () => 2 };",
            "const holder = { ['other']: { seed } };",
            sourceLine,
            "seed();",
          ].join("\n") + "\n");
          const result = run([command, "--repo", repo, "--scope", file, "--language", language,
            "--symbol", "seed", "--anchor-file", file, "--anchor-line", "1", "--model", MODEL, "--db-path", db]);
          assert.equal(result.status, 2, JSON.stringify(result.json));
          assert.ok(result.json.verifiedMatches.some(m => m.file === file && m.line === 5 && m.col === 1));
          assert.ok(!result.json.verifiedMatches.some(m => m.file === file && m.line === 4 && m.col === col));
          assert.ok(result.json.gaps.some(g => g.file === file && g.line === 4 && g.col === col
            && g.code === "TSJS_MEMBER_BINDING_UNRESOLVED"), JSON.stringify(result.json));
          const trace = run(["trace", "--run-id", result.json.runId, "--db-path", db]);
          const sites = trace.json.receipts.flatMap(r => (r.payload.sites ?? []).map(p => ({ ...p, receiptId: r.receiptId })));
          const site = sites.find(p => p.file === file && p.symbol === "seed" && p.line === 4 && p.col === col);
          assert.ok(site, JSON.stringify(trace.json));
          assert.equal(site.factState, "blocking_gap");
          assert.equal(site.entityKind, "unresolved_member_binding");
          assert.equal(site.gapCode, "TSJS_MEMBER_BINDING_UNRESOLVED");
          assert.ok(result.json.gaps.some(g => g.receiptId === site.receiptId), JSON.stringify({ site, gaps: result.json.gaps }));
        } finally {
          rmSync(repo, { recursive: true, force: true });
        }
      });
    }

    test(`${language} ${command}: uncertain members retain gaps and direct calls remain verified`, () => {
      const repo = mkdtempSync(join(tmpdir(), "nn-binding-gap-"));
      try {
        const file = `entry.${language}`;
        writeFileSync(join(repo, file), [
          "export function seed() { return 1; }",
          "function dynamic(other) { return other.seed(); }",
          "const alias = { seed };",
          "alias.seed();",
          "const changed = { seed: () => 2 };",
          "changed.seed = seed;",
          "changed.seed();",
          "seed();",
        ].join("\n") + "\n");
        const result = run([command, "--repo", repo, "--scope", file, "--language", language,
          "--symbol", "seed", "--anchor-file", file, "--anchor-line", "1", "--model", MODEL,
          "--db-path", join(repo, "state.sqlite3")]);
        assert.equal(result.status, 2, JSON.stringify(result.json));
        assert.ok(result.json.verifiedMatches.some(m => m.line === 8));
        assert.ok(!result.json.verifiedMatches.some(m => [2, 4, 7].includes(m.line)));
        assert.ok(result.json.gaps.some(g => g.code === "TSJS_MEMBER_BINDING_UNRESOLVED"));
      } finally {
        rmSync(repo, { recursive: true, force: true });
      }
    });
  }
}

// The checker sees only fixture source. No query receipt or model decision
// contributes to the expected sites.
function compilerBindings(repo, source, entry) {
  const program = ts.createProgram([source, entry].map(f => join(repo, f)), {
    allowJs: true, checkJs: true, allowImportingTsExtensions: true, noEmit: true,
    module: ts.ModuleKind.NodeNext, types: [], skipLibCheck: true,
  });
  const errors = ts.getPreEmitDiagnostics(program).filter(d => d.category === ts.DiagnosticCategory.Error);
  assert.deepEqual(errors.map(e => ts.flattenDiagnosticMessageText(e.messageText, "\n")), []);
  const checker = program.getTypeChecker();
  const file = program.getSourceFile(join(repo, entry));
  const sites = [];
  function visit(node) {
    if (ts.isIdentifier(node) && (["bump", "amount"].includes(node.text)
        || (node.text === "run" && ts.isCallExpression(node.parent))) && !ts.isImportSpecifier(node.parent)) {
      const sym = checker.getSymbolAtLocation(node);
      assert.ok(sym);
      const target = sym.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(sym) : sym;
      assert.ok(target.valueDeclaration);
      const pos = file.getLineAndCharacterOfPosition(node.getStart(file));
      sites.push({name: node.text, line: pos.line + 1, col: pos.character + 1,
        imported: target.valueDeclaration.getSourceFile() === program.getSourceFile(join(repo, source))});
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  return sites;
}

// Engineering fixture only. Native tool observations do not supply a relation
// judgement or root evaluation for a holdout sample.
function checkRelationEvidence(trace, source, anchor, entry, imported) {
  assert.deepEqual([trace.anchorFile, trace.anchorLine], [source, Number(anchor)]);
  const actions = trace.decisionPath.filter(d => d.selected && d.gateRefused === null);
  const executed = actions.filter(d => d.receiptId !== null);
  assert.equal(executed.length, trace.stepsExecuted);
  const identity = ({receiptId, stepIdx, op, targetArg}) => [receiptId, stepIdx, op, targetArg];
  assert.deepEqual(executed.map(identity), trace.receipts.map(identity));
  const states = new Map(trace.policyStates.map(s => [s.stateRef, s.stats]));
  for (const [i, d] of executed.entries()) {
    assert.equal(states.get(d.preStateRef).stepsExecuted, i);
    assert.equal(states.get(d.postStateRef).stepsExecuted, i + 1);
  }
  const sampleId = trace.runId;
  const report = evaluateRelationOracle([{
    sampleId, targetRef: source + "#" + anchor + ":bump", goldSource: "tsc",
    gold: "true", labelMissing: false,
    goldEvidence: imported.map(s => ({typeStep: "binding", evidenceRef: entry + ":" + s.line + ":" + s.col})),
  }], [{
    sampleId, rootConditionStates: [], rootGaps: [], rootSatisfied: null,
    rootEvaluationState: "not_evaluated", predictedJudgement: null, queryCompletion: "incomplete",
    steps: actions.map(d => ({
      stepId: sampleId + ":" + d.stepIdx, optionSemantics: d.op,
      executionReceiptRef: d.receiptId, postStateRef: d.postStateRef, evidenceRefs: d.receiptId ? [d.receiptId] : [],
    })),
  }]);
  assert.equal(report.studentPrediction.missing, 1);
  assert.equal(report.rootEvaluation.unknown, 1);
  assert.equal(report.incompleteCompletions, 1);
  assert.equal(report.overall, "incomplete");
}

for (const language of ["js", "ts"]) {
  test(language + " compiler checks block shadow boundaries for calls and value flow", () => {
    const repo = mkdtempSync(join(tmpdir(), "nn-block-proof-"));
    try {
      const source = "source." + language;
      const entry = "entry." + language;
      const db = join(repo, "state.db");
      writeFileSync(join(repo, "package.json"), '{"type":"module"}');
      writeFileSync(join(repo, source), "export const amount = 41;\nexport function bump(n) { return n + 1; }\n");
      writeFileSync(join(repo, entry), [
        "import { amount, bump } from './" + source + "';",
        "function run() {",
        "  const first = bump(amount);",
        "  let middle;",
        "  { const bump = n => n - 1; let amount = 900; middle = bump(amount); }",
        "  for (const amount of [middle]) { if (amount !== 899) throw Error(); } return [first, middle, bump(amount)];",
        "}",
        "if (run().join(',') !== '42,899,42') throw Error('runtime binding mismatch');",
      ].join("\n"));
      const execution = spawnSync(process.execPath, [join(repo,entry)], {encoding:"utf8", timeout:5000});
      assert.equal(execution.status, 0, execution.stderr);
      const sites = compilerBindings(repo, source, entry);
      const observed = [], expected = [];
      for (const [symbol, anchor, command, kind] of [
        ["amount", "1", ["value-flow", "--direction", "sink"], "flow_sink_read"],
        ["bump", "2", ["calls"], "call_edge"],
      ]) {
        const args = ["--repo",repo,"--db-path",db];
        const occurrences = sites.filter(s => s.name === symbol);
        const found = run(["search",...args,"--scope",entry,"--pattern",symbol]);
        assert.equal(found.status,0);
        assert.deepEqual(found.json.matches.filter(m=>m.line>1).map(m=>[m.line,m.col]),
          occurrences.map(s=>[s.line,s.col]));
        const imported = occurrences.filter(s=>s.imported);
        assert.equal(imported.length,2);
        expected.push(...imported.map(s=>[entry,s.line,s.col,kind]));
        // The default two-hop calls query also includes the call to run().
        if (kind === "call_edge") {
          const callers = sites.filter(s=>s.name === "run");
          assert.equal(callers.length, 1);
          expected.push(...callers.map(s=>[entry,s.line,s.col,kind]));
        }
        const result = run([...command,...args,"--language",language,"--scope",".","--symbol",symbol,
          "--anchor-file",source,"--anchor-line",anchor,"--full"]);
        assert.ok([0,2].includes(result.status));
        assert.equal(result.json.status, result.status === 0 ? "achieved" : "incomplete");
        if (result.status === 2) assert.equal(result.json.flywheelQueued, true);
        observed.push(...result.json.verifiedMatches.map(m=>[m.file,m.line,m.col,m.kind]));
        assert.deepEqual(result.json.gaps,[]);
        const replay = run(["trace","--db-path",db,"--run-id",result.json.runId]);
        assert.equal(replay.status, 0);
        const trace = replay.json;
        if (kind === "call_edge") checkRelationEvidence(trace, source, anchor, entry, imported);
        assert.deepEqual(trace.verifiedMatches,result.json.verifiedMatches);
        for (const match of trace.verifiedMatches) assert.ok(trace.receipts.some(r=>r.receiptId===match.receiptId));
        const evidence = trace.receipts.flatMap(r=>r.payload.sites ?? []);
        for (const local of occurrences.filter(s=>!s.imported)) {
          assert.ok(evidence.some(s=>s.file===entry && s.line===local.line && s.col===local.col
            && s.factState==="verified_non_match" && s.entityKind==="local_shadow"));
        }
      }
      assert.deepEqual(observed, expected);
    } finally { rmSync(repo,{recursive:true,force:true}); }
  });
}

test("direct imports cannot bind to a same-line private block declaration", () => {
  const repo = mkdtempSync(join(tmpdir(),"nn-import-column-"));
  try {
    const db = join(repo,"state.db");
    const source = "export function bump() { { const bump = () => 99; if (bump() !== 99) throw Error(); } return 42; }\n";
    writeFileSync(join(repo,"package.json"),'{"type":"module"}');
    writeFileSync(join(repo,"source.js"),source);
    writeFileSync(join(repo,"entry.js"),"import { bump } from './source.js';\nconsole.log(bump());\n");
    const actual = spawnSync(process.execPath,[join(repo,"entry.js")],{encoding:"utf8",timeout:5000});
    assert.equal(actual.status,0,actual.stderr);
    assert.equal(actual.stdout.trim(),"42");
    const query = (...extra) => run(["calls","--repo",repo,"--scope","entry.js","--language","js",
      "--symbol","bump","--anchor-file","source.js","--anchor-line","1","--max-depth","1","--db-path",db,"--full",...extra]);
    const inner = query("--anchor-column","34");
    assert.ok(!inner.json.verifiedMatches.some(m=>m.file==="entry.js"),JSON.stringify(inner.json.verifiedMatches));
    const outer = query("--anchor-column","17");
    assert.deepEqual(outer.json.verifiedMatches.map(m=>[m.file,m.line]),[["entry.js",2]]);
    const unclear = query();
    assert.equal(unclear.status,2);
    assert.ok(unclear.json.gaps.some(g=>g.file==="entry.js" && g.code==="TSJS_LEXICAL_BINDING_UNRESOLVED"));
    writeFileSync(join(repo,"source.js"),source.replace("99","19"));
    const stale = run(["flywheel","label","--run-id",outer.json.runId,"--db-path",db]);
    assert.equal(stale.status,4);
    assert.match(stale.json.message,/LABEL_EVIDENCE_VERSION_CHANGED/);
  } finally { rmSync(repo,{recursive:true,force:true}); }
});

test("same-line block declarations need an unambiguous declaration column", () => {
  const repo = mkdtempSync(join(tmpdir(),"nn-binding-column-"));
  try {
    const code = "const tick = () => 1; tick(); { const tick = () => 2; tick(); } tick();";
    writeFileSync(join(repo,"entry.js"),code);
    const db = join(repo,"state.db");
    const query = (...extra) => run(["calls","--repo",repo,"--scope","entry.js","--language","js",
      "--symbol","tick","--anchor-file","entry.js","--anchor-line","1","--db-path",db,"--full",...extra]);
    for (const [col, expected] of [[7,[23,65]],[39,[55]]]) {
      const result = query("--anchor-column",String(col));
      assert.deepEqual(result.json.verifiedMatches.map(m=>m.col),expected);
      assert.deepEqual(result.json.gaps,[]);
    }
    for (const args of [[],["--anchor-column","1"]]) {
      const unclear = query(...args);
      assert.equal(unclear.status,2);
      assert.deepEqual(unclear.json.verifiedMatches,[]);
      assert.ok(unclear.json.gaps.some(g=>g.code==="TSJS_LEXICAL_BINDING_UNRESOLVED"));
      const label = run(["flywheel","label","--run-id",unclear.json.runId,"--db-path",db]);
      assert.equal(label.status,0,JSON.stringify(label.json));
    }
  } finally { rmSync(repo,{recursive:true,force:true}); }
});

// Run both independent modules. A shared spelling does not create a binding.
for (const language of ["js", "ts"]) {
  test(`${language} anchored calls and value flow follow the imported binding, not its namesake`, () => {
    const repo = mkdtempSync(join(tmpdir(), "nn-module-proof-"));
    try {
      const db = join(repo, "state.sqlite3");
      const source = "source." + language;
      const entry = "entry." + language;
      const other = "other." + language;
      writeFileSync(join(repo,"package.json"), '{"type":"module"}');
      writeFileSync(join(repo,source), "export const amount = 41;\nexport function bump(n) { return n + 1; }\n");
      writeFileSync(join(repo,entry), `import { amount, bump } from\n './${source}';\nconsole.log(bump(amount));\n`);
      writeFileSync(join(repo,other), "export const amount = 900;\nexport function bump(n) { return n - 1; }\nconsole.log(bump(amount));\n");
      for (const [file, value] of [[entry, "42"], [other, "899"]]) {
        const actual = spawnSync(process.execPath, [join(repo,file)], {encoding:"utf8",timeout:5000});
        assert.equal(actual.status,0,actual.stderr);
        assert.equal(actual.stdout.trim(),value);
      }
      const cases = [
        [["value-flow","--direction","origin"],"amount",1,source,1,"flow_origin_write"],
        [["value-flow","--direction","sink"],"amount",1,entry,3,"flow_sink_read"],
        [["calls"],"bump",2,entry,3,"call_edge"],
      ];
      for (const [command,symbol,anchor,file,line,kind] of cases) {
        const result = run([...command,"--repo",repo,"--scope",".","--language",language,
          "--symbol",symbol,"--anchor-file",source,"--anchor-line",String(anchor),"--db-path",db,"--full"]);
        const {verifiedMatches,runId,gaps} = result.json;
        assert.deepEqual(verifiedMatches.map(m=>[m.file,m.line,m.kind]),[[file,line,kind]]);
        assert.deepEqual(gaps,[]);
        const trace=run(["trace","--run-id",runId,"--db-path",db]);
        assert.deepEqual(trace.json.verifiedMatches,verifiedMatches);
        const sites=trace.json.receipts.flatMap(r=>r.payload.sites ?? []);
        assert.ok(sites.some(s=>s.file===other && s.line===3 && s.factState==="verified_non_match"));
        assert.ok(trace.json.receipts.some(r=>r.receiptId===verifiedMatches[0].receiptId));
      }
    } finally { rmSync(repo,{recursive:true,force:true}); }
  });
}

test("an indirect module binding stays unknown beside a verified direct call and survives replay", () => {
  const repo=mkdtempSync(join(tmpdir(),"nn-binding-indirect-"));
  try {
    const db=join(repo,"state.sqlite3");
    writeFileSync(join(repo,"package.json"),'{"type":"module"}');
    writeFileSync(join(repo,"source.js"),"export function seed() { return 7; }\nseed();\n");
    writeFileSync(join(repo,"bridge.js"),"export { seed } from './source.js';\n");
    writeFileSync(join(repo,"entry.js"),"import { seed } from './bridge.js';\nconsole.log(seed());\n");
    const actual=spawnSync(process.execPath,[join(repo,"entry.js")],{encoding:"utf8",timeout:5000});
    assert.equal(actual.status,0,actual.stderr);
    assert.equal(actual.stdout.trim(),"7");
    const result=run(["calls","--repo",repo,"--scope",".","--language","js","--symbol","seed",
      "--anchor-file","source.js","--anchor-line","1","--db-path",db,"--full"]);
    assert.equal(result.status,2,JSON.stringify(result.json));
    assert.deepEqual(result.json.verifiedMatches.map(m=>[m.file,m.line]),[["source.js",2]]);
    assert.deepEqual(result.json.gaps.map(g=>[g.file,g.line,g.code]),[["entry.js",2,"TSJS_MODULE_BINDING_UNRESOLVED"]]);
    assert.equal(result.json.flywheelQueued,true);
    const label=run(["flywheel","label","--db-path",db]);
    assert.equal(label.status,0,JSON.stringify(label.json));
    assert.equal(label.json.labeledEpisodes,1);
    assert.equal(label.json.independentEvidence,false);
    const trace=run(["trace","--run-id",result.json.runId,"--db-path",db]);
    assert.deepEqual(trace.json.gaps,result.json.gaps);
    assert.deepEqual(trace.json.verifiedMatches,result.json.verifiedMatches);
  } finally {rmSync(repo,{recursive:true,force:true});}
});

for (const [name,body,line,expected] of [
  ["multiline", "import {\n  seed,\n} from './source.js';\nconsole.log(seed());", 4, "call_edge"],
  ["split module URL", "import { seed } from\n /* path */ './source.js';\nconsole.log(seed());", 3, "call_edge"],
  ["same line", "import {seed} from './source.js'; console.log(seed());", 1, "call_edge"],
  ["forwarded alias", "import {seed as orig} from './source.js';\nexport const seed = orig;\nconsole.log(seed());", 3, "TSJS_MODULE_BINDING_UNRESOLVED"],
  ["explicit JS extension", "import {seed} from './source.js';\nconsole.log(seed());", 2, "call_edge"],
]) {
  test("anchored module evidence: "+name,()=>{
    const repo=mkdtempSync(join(tmpdir(),"nn-module-edge-"));
    try {
      const db=join(repo,"state.sqlite3");
      writeFileSync(join(repo,"package.json"),'{"type":"module"}');
      writeFileSync(join(repo,"source.js"),"export function seed() { return 7; }\n");
      writeFileSync(join(repo,"entry.js"),body+"\n");
      const actual=spawnSync(process.execPath,[join(repo,"entry.js")],{encoding:"utf8",timeout:5000});
      assert.equal(actual.status,0,actual.stderr);
      assert.equal(actual.stdout.trim(),"7");
      const query=["calls","--repo",repo,"--scope",".","--language","js","--symbol","seed",
        "--anchor-file","source.js","--anchor-line","1","--db-path",db,"--full"];
      const first=run(query);
      if(name==="explicit JS extension"){
        writeFileSync(join(repo,"source.mts"),"export function seed() { return 9; }\n");
        const label=run(["flywheel","label","--run-id",first.json.runId,"--db-path",db]);
        assert.equal(label.status,0,JSON.stringify(label.json));
      }
      const result=run(query);
      if(expected==="call_edge"){
        assert.deepEqual(result.json.verifiedMatches.map(m=>[m.file,m.line,m.kind]),[["entry.js",line,expected]]);
        assert.deepEqual(result.json.gaps,[]);
      } else {
        assert.equal(result.status,2);
        assert.deepEqual(result.json.verifiedMatches,[]);
        assert.ok(result.json.gaps.some(g=>g.file==="entry.js" && g.line===line && g.code===expected));
      }
    } finally {rmSync(repo,{recursive:true,force:true});}
  });
}
test("a keyword property before a line break does not declare the next call", () => {
  const repo = mkdtempSync(join(tmpdir(),"nn-binding-property-"));
  try {
    writeFileSync(join(repo,"package.json"),'{"type":"module"}');
    writeFileSync(join(repo,"source.js"),"export function seed() { console.log(7); }\n");
    writeFileSync(join(repo,"entry.js"),"import { seed } from './source.js';\n{ const obj = { const: 0 }; obj.const\nseed();\nseed(); }\n");
    const actual = spawnSync(process.execPath,[join(repo,"entry.js")],{encoding:"utf8",timeout:5000});
    assert.equal(actual.status,0,actual.stderr);
    assert.equal(actual.stdout.trim(),"7\n7");
    const result=run(["calls","--repo",repo,"--scope",".","--language","js","--symbol","seed",
      "--anchor-file","source.js","--anchor-line","1","--db-path",join(repo,"state.db"),"--full"]);
    assert.deepEqual(result.json.verifiedMatches.map(m=>[m.file,m.line]),[["entry.js",3],["entry.js",4]]);
  } finally { rmSync(repo,{recursive:true,force:true}); }
});

test("second hop keeps the member binding guard",()=>{
  const repo=mkdtempSync(join(tmpdir(),"nn-hop-binding-"));
  try {
    writeFileSync(join(repo,"entry.js"),"export function seed() {return 1;}\nfunction wrap(){return seed();}\nwrap();\nobj.wrap();\n");
    const result=run(["calls","--repo",repo,"--scope","entry.js","--language","js","--symbol","seed",
      "--max-depth","2","--anchor-file","entry.js","--anchor-line","1","--db-path",join(repo,"state.sqlite3"),"--full"]);
    assert.ok(result.json.verifiedMatches.some(m=>m.line===2));
    assert.ok(!result.json.verifiedMatches.some(m=>m.line===4));
    assert.ok(result.json.gaps.some(g=>g.line===4 && g.code==="TSJS_MEMBER_BINDING_UNRESOLVED"),JSON.stringify(result.json));
  } finally {rmSync(repo,{recursive:true,force:true});}
});
