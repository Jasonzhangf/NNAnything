import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

test("public symbols follows the stop table and rejects duplicate terminal bindings before writes", t => {
  const dir = mkdtempSync(join(tmpdir(), "nn-code-policy-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const src = join(dir, "scripts", "native");
  cpSync(resolve("scripts/native"), src, { recursive: true, filter: p => !p.endsWith("/target") });
  cpSync(resolve("lib/adapters/computer-use"), join(dir, "lib", "adapters", "computer-use"), { recursive: true });
  mkdirSync(join(dir, "workflows"));
  cpSync(resolve("workflows/code-adaptive-check.graph.json"), join(dir, "workflows", "code-adaptive-check.graph.json"));
  cpSync(resolve("workflows/code-unused-verify.graph.json"), join(dir, "workflows", "code-unused-verify.graph.json"));
  cpSync(resolve("workflows/code-diff-impact.graph.json"), join(dir, "workflows", "code-diff-impact.graph.json"));
  cpSync(resolve("workflows/code-locate-read.graph.json"), join(dir, "workflows", "code-locate-read.graph.json"));
  const path = join(src, "table_policy.rs");
  const source = readFileSync(path, "utf8");
  writeFileSync(join(dir, "sample.ts"), "export const seed = 1;\n");
  const model = resolve("dist/models/nn-code-policy.nnbin");
  function run(bin, db) {
    const result = spawnSync(bin, ["symbols", "--repo", dir, "--scope", "sample.ts",
      "--symbol", "seed", "--model", model, "--db-path", db, "--full"],
      { encoding:"utf8", timeout:15000, env:{...process.env, NN_CODE_NO_AUTO_DAEMON:"1"} });
    assert.ifError(result.error);
    return {code:result.status, ...JSON.parse(result.stdout)};
  }
  function variant(before, after) {
    assert.ok(source.includes(before));
    writeFileSync(path, source.replace(before, after));
    const build = spawnSync("cargo", ["build","--locked","--bin","nn-code","--target-dir",join(dir,"target")],
      { cwd:src, encoding:"utf8", timeout:600000 });
    assert.ifError(build.error);
    assert.equal(build.status,0,build.stderr);
    return join(dir,"target","debug","nn-code");
  }
  const base = run(resolve("dist/bin/nn-code"),join(dir,"base.db"));
  assert.equal(base.code,0);
  assert.equal(base.verifiedCount,1);
  assert.equal(existsSync(join(dir,"base.db")),true);
  const changed = run(variant("g.verified_matches == 0,", "g.verified_matches < 2,"), join(dir,"changed.db"));
  assert.equal(changed.code,2);
  assert.equal(changed.verifiedCount,1);
  assert.ok(changed.decisionPath.every(d => d.op !== "STOP_ACHIEVED"));
  const state = join(dir,"rejected");
  const db = join(state,"conflict.db");
  const denied = run(variant("op: AtomicOp::StopNotFound,", "op: AtomicOp::StopAchieved,"),db);
  assert.equal(denied.code,4);
  assert.equal(denied.message,"TABLE_RULE_AMBIGUOUS");
  assert.equal(existsSync(db),false);
  assert.equal(existsSync(state),false);
});

test("non-finite inference rejects the episode before any action or supervision", t => {
  const dir = mkdtempSync(join(tmpdir(), "nn-code-score-"));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const model = join(dir,"overflow.nnbin");
  const bytes = readFileSync(resolve("dist/models/nn-code-policy.nnbin"));
  // Finite parameters can still overflow the output layer.
  bytes.writeDoubleLE(Number.MAX_VALUE, bytes.length - 8);
  bytes.writeDoubleLE(Number.MAX_VALUE, bytes.length - 65 * 8);
  bytes.writeDoubleLE(Number.MAX_VALUE, bytes.length - 129 * 8);
  writeFileSync(model, bytes);
  writeFileSync(join(dir,"sample.ts"), "export const seed = 1;\n");
  const db = join(dir,"state.db");
  const run = (...args) => {
    const result = spawnSync(resolve("dist/bin/nn-code"), [...args, "--db-path", db],
      { encoding:"utf8", timeout:15000, env:{...process.env, NN_CODE_NO_AUTO_DAEMON:"1"} });
    assert.ifError(result.error);
    return {code:result.status, ...JSON.parse(result.stdout)};
  };
  const denied = run("symbols","--repo",dir,"--scope","sample.ts","--symbol","seed","--model",model);
  assert.equal(denied.code,4);
  assert.equal(denied.message,"NON_FINITE_MODEL_SCORE");
  const trace = run("trace","--run-id",denied.runId);
  assert.equal(trace.status,"rejected");
  assert.equal(trace.terminalReason,"EPISODE_EXECUTION_FAILED");
  assert.equal(trace.flywheelQueued,false);
  assert.deepEqual(trace.receipts,[]);
  assert.deepEqual(trace.decisionPath,[]);
});

test("CLI replay rejects a selected target different from the recorded action", t => {
  const dir = mkdtempSync(join(tmpdir(),"nn-bind-target-"));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  writeFileSync(join(dir,"sample.ts"),"export function seed() {}\n");
  const db = join(dir,"state.db");
  const cli = (...args) => {
    const r = spawnSync(resolve("dist/bin/nn-code"),[...args,"--db-path",db],
      {encoding:"utf8",env:{...process.env,NN_CODE_NO_AUTO_DAEMON:"1"}});
    assert.ifError(r.error);
    return {code:r.status,...JSON.parse(r.stdout)};
  };
  const q = cli("symbols","--repo",dir,"--scope","sample.ts","--symbol","seed","--max-steps","1",
    "--model",resolve("dist/models/nn-code-policy.nnbin"));
  assert.equal(q.code,2);
  const change = spawnSync("sqlite3",[db,"UPDATE decision_steps SET target_arg='{}' WHERE is_selected=1; SELECT changes();"],{encoding:"utf8"});
  assert.equal(change.stdout.trim(),"1");
  const replay = cli("flywheel","label","--run-id",q.runId);
  assert.equal(replay.code,4);
  assert.match(replay.message,/LABEL_EVIDENCE_ACTION_MISMATCH/);
  assert.equal(cli("flywheel","status").labeledCandidateRows,0);
});

test("a clean nn-code install includes the Skill and its linked query reference", t => {
  const home = mkdtempSync(join(tmpdir(), "nn-skill-home-"));
  t.after(() => rmSync(home, {recursive: true, force: true}));
  const result = spawnSync(process.execPath, ["application/cli-runner/install-global.mjs",
    "--skip-build", "--no-daemon", "--bin-dir", join(home, "bin"), "--nn-node-home", join(home, ".nn-node")],
    {encoding: "utf8", env: {...process.env, HOME: home, USERPROFILE: home,
      NN_CODE_USER_HOME: home, NN_CODE_NO_AUTO_DAEMON: "1"}});
  assert.equal(result.status, 0, result.stderr);
  const roots = [".agents", ".codex", ".gemini/config"];
  for (const root of roots) {
    for (const file of ["SKILL.md", "repository-table.md"]) {
      assert.equal(readFileSync(join(home, root, "skills/nn-code", file), "utf8"),
        readFileSync(join("docs/skills/nn-code", file), "utf8"));
    }
  }
});
