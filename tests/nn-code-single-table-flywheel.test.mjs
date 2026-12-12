import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const BIN = join(ROOT, "dist", "bin", process.platform === "win32" ? "nn-code.exe" : "nn-code");
const MODEL = join(ROOT, "dist", "models", "nn-code-policy.nnbin");

function run(args) {
  const res = spawnSync(BIN, args, { cwd: ROOT, encoding: "utf8", timeout: 20_000 });
  assert.ifError(res.error);
  const out = res.stdout.trim();
  return { status: res.status, stdout: out, stderr: res.stderr.trim(), json: out ? JSON.parse(out) : null };
}

function writeBrokenEarlyStopModel(outPath) {
  // Take real live 64-unit baseline model and corrupt weights feeding slot 14 (STOP_ACHIEVED)
  // so the model hallucinates premature STOP_ACHIEVED before verifying RG hits!
  const src = Buffer.from(readFileSync(MODEL));
  const metaLen = src.readUInt32LE(24);
  const off = 28 + metaLen;
  const get = i => src.readDoubleLE(off + i * 8);
  const set = (i, v) => src.writeDoubleLE(v, off + i * 8);
  const w3 = 4096 + 64 + 4096 + 64;
  for (let h = 0; h < 16; h += 1) {
    set(h * 64 + 14, Math.abs(get(h * 64 + 14)) + 4.5);
    const w2 = 4096 + 64;
    set(w2 + h * 64 + h, Math.abs(get(w2 + h * 64 + h)) + 2.5);
    set(w3 + h, Math.abs(get(w3 + h)) + 3.0);
  }
  writeFileSync(outPath, src);
}

test("version & Rust non-collateral macro verification + call edges + honest macro-interior gap", () => {
  assert.equal(run(["--version"]).status, 0);
  const dir = mkdtempSync(join(tmpdir(), "nn-rust-"));
  try {
    const db = join(dir, "s.sqlite3");
    const repo = join(dir, "repo");
    mkdirSync(join(repo, "src"), { recursive: true });
    writeFileSync(
      join(repo, "src", "engine.rs"),
      [
        "// compute_route in comment",
        'macro_rules! tag { ($x:ident) => { const $x: &str = "compute_route"; }; }',
        "tag!(T1);",
        "pub fn compute_route(v: i32) -> i32 { v + 1 }",
        "pub fn handle_req() -> i32 { compute_route(1) }",
        "opaque_mac! { inside_macro_sym }",
      ].join("\n") + "\n",
    );

    const sym = run(["discover-verify", "--repo", repo, "--scope", "src", "--language", "rust", "--symbol", "compute_route", "--model", MODEL, "--db-path", db]);
    assert.equal(sym.status, 0, sym.stdout);
    assert.equal(sym.json.status, "achieved");
    assert.equal(sym.json.verifiedCount, 2);
    assert.equal(sym.json.gaps.length, 0);
    assert.ok(sym.json.unrelatedGaps.length >= 1);
    assert.ok(sym.json.verifiedMatches.every(m => m.receiptId && m.fileBlake3));

    const calls = run(["calls", "--repo", repo, "--scope", "src", "--language", "rust", "--symbol", "compute_route", "--model", MODEL, "--db-path", db]);
    assert.equal(calls.status, 0);
    assert.equal(calls.json.verifiedMatches[0].caller, "handle_req");

    const gap = run(["discover-verify", "--repo", repo, "--scope", "src", "--language", "rust", "--symbol", "inside_macro_sym", "--model", MODEL, "--db-path", db]);
    assert.equal(gap.status, 2);
    assert.equal(gap.json.status, "incomplete");
    assert.ok(gap.json.gaps.some(g => g.code === "RUST_SITE_INSIDE_UNEXPANDED_MACRO"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("TS ESM re-export hop, shadow exclusion, comment not_found, trace DAG & unified table query", () => {
  const dir = mkdtempSync(join(tmpdir(), "nn-ts-"));
  try {
    const db = join(dir, "s.sqlite3");
    const repo = join(dir, "repo");
    mkdirSync(join(repo, "src"), { recursive: true });
    writeFileSync(join(repo, "package.json"), '{"name":"t","type":"module"}\n');
    writeFileSync(join(repo, "src", "core.ts"), "export function normTok(s: string) { return s.trim(); }\n");
    writeFileSync(join(repo, "src", "index.ts"), 'export { normTok } from "./core.js";\n');
    writeFileSync(join(repo, "src", "shadow.ts"), "// ghostSym\nexport function f(normTok: number) { return normTok + 1; }\n");

    const hop = run(["discover-verify", "--repo", repo, "--scope", "src/index.ts", "--language", "ts", "--symbol", "normTok", "--model", MODEL, "--db-path", db]);
    assert.equal(hop.status, 0);
    assert.deepEqual(hop.json.verifiedMatches.map(m => m.file).sort(), ["src/core.ts", "src/index.ts"]);

    const all = run(["symbols", "--repo", repo, "--scope", "src", "--language", "ts", "--symbol", "normTok", "--model", MODEL, "--db-path", db]);
    assert.equal(all.status, 0);
    assert.deepEqual(all.json.verifiedMatches.map(m => m.file).sort(), ["src/core.ts", "src/index.ts"]);

    const tr = run(["trace", "--run-id", all.json.runId, "--db-path", db]);
    assert.equal(tr.status, 0);
    assert.ok(tr.json.receipts.length >= 2 && tr.json.decisionPath.length >= 4);

    const tq = run(["table", "query", "--repo", repo, "--symbol", "normTok", "--db-path", db]);
    assert.equal(tq.status, 0);
    assert.ok(tq.json.verifiedFacts.length >= 2);

    const nf = run(["discover-verify", "--repo", repo, "--scope", "src", "--language", "ts", "--symbol", "ghostSym", "--model", MODEL, "--db-path", db]);
    assert.equal(nf.status, 1);
    assert.equal(nf.json.status, "not_found");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Self-Evolving Flywheel: Soundness Gate refuses premature stop -> Oracle labels (+ skips mutated) -> L_group retrain fixes failure with 0 regressions", () => {
  const dir = mkdtempSync(join(tmpdir(), "nn-fw-"));
  try {
    const db = join(dir, "fw.sqlite3");
    const broken = join(dir, "broken.nnbin");
    const cand = join(dir, "cand.nnbin");
    const candPkg = join(dir, "cand.package.json");
    writeBrokenEarlyStopModel(broken);

    const repo = join(dir, "repo");
    mkdirSync(join(repo, "src"), { recursive: true });
    writeFileSync(join(repo, "src", "svc.ts"), "export function dispatchJob(id: string) { return id; }\n");

    const failRun = run(["discover-verify", "--repo", repo, "--scope", "src", "--language", "ts", "--symbol", "dispatchJob", "--candidate-model", broken, "--db-path", db]);
    assert.ok(failRun.json.gateRefusals.length >= 1);
    assert.equal(failRun.json.flywheelQueued, true);

    const mutRepo = join(dir, "mut");
    mkdirSync(join(mutRepo, "src"), { recursive: true });
    const mf = join(mutRepo, "src", "m.ts");
    writeFileSync(mf, "export const v = 1;\n");
    run(["discover-verify", "--repo", mutRepo, "--scope", "src", "--language", "ts", "--symbol", "v", "--candidate-model", broken, "--db-path", db]);
    writeFileSync(mf, "export const v = 2;\n");

    const lbl = run(["flywheel", "label", "--db-path", db, "--force-train-bucket"]);
    assert.equal(lbl.status, 0);
    assert.equal(lbl.json.labeledEpisodes, 1);
    assert.equal(lbl.json.skippedSourceMutated, 1);

    const trn = run(["flywheel", "train", "--db-path", db, "--base-model", broken, "--out", cand, "--package-out", candPkg]);
    assert.equal(trn.status, 0, trn.stdout);
    assert.equal(trn.json.status, "READY_FOR_ADOPTION");
    assert.equal(trn.json.gatePassed, true);
    assert.equal(trn.json.regressions.anchor, 0);
    assert.equal(JSON.parse(readFileSync(candPkg, "utf8")).architecture.parameterCount, 8385);

    const fixed = run(["discover-verify", "--repo", repo, "--scope", "src", "--language", "ts", "--symbol", "dispatchJob", "--candidate-model", cand, "--db-path", db]);
    assert.equal(fixed.status, 0);
    assert.equal(fixed.json.status, "achieved");
    assert.equal(fixed.json.gateRefusals.length, 0);
    assert.equal(fixed.json.flywheelQueued, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
