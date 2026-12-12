import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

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
