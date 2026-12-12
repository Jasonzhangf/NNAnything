import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const binary = fileURLToPath(new URL("../dist/bin/nn-code", import.meta.url));

for (const language of ["ts", "js"]) {
  test(`${language} query attributes a call by source span and records empty and bounded searches`, async () => {
    const repo = await mkdtemp(join(tmpdir(), "nn-code-tsjs-evidence-"));
    try {
      const file = `two.${language}`;
      const firstLine = "export function first(){ return target(); } export function second(){ return 0; }";
      await writeFile(join(repo, file), `${firstLine}\nexport function target(){ return 9; }\n`);
      const args = ["query", "--evidence-only", "--repo", repo, "--language", language, "--scope", file, "--no-model", "--no-log"];
      const read = async (flags) => JSON.parse((await run(binary, [...args, ...flags])).stdout);
      const result = await read(["--symbol", "first,second,missing"]);
      const [first, second, missing] = result.results;
      assert.deepEqual(second.callees, []);
      assert.deepEqual(missing.declarations, []);
      assert.equal(first.callees.length, 1);
      const [edge] = first.callees;
      const col = firstLine.indexOf("target(") + 1;
      assert.equal(edge.callee, "target");
      assert.equal(edge.col, col);
      assert.equal(edge.callSiteRef, `call:${file}@1:${col}`);
      assert.equal(edge.callerDeclarationId, first.declarations[0].symbolId);
      assert.equal(edge.judgment, "known");
      assert.equal(edge.evidence.basis, "compiler_static_binding");

      const calls = async (entry) => JSON.parse((await run(binary, [
        "calls", ...args.slice(1), "--entry-symbol", entry,
      ])).stdout);
      const [directEdge] = (await calls("first")).edges;
      assert.equal(directEdge.callSiteRef, edge.callSiteRef);
      assert.equal(directEdge.callerDeclarationId, edge.callerDeclarationId);
      assert.deepEqual((await calls("second")).edges, []);

      const empty = await read(["--symbol", "missing"]);
      assert.equal(empty.status, "not_found");
      assert.deepEqual(empty.trace.scopes, [file]);
      assert.deepEqual(empty.trace.reads, [{ file, outcome: "read" }]);
      assert.equal(empty.results[0].depthLimited, false);

      const cutoff = await read(["--symbol", "first", "--max-depth", "0"]);
      assert.equal(cutoff.status, "bounded_unknown");
      assert.equal(cutoff.results[0].depthLimited, true);
      assert.deepEqual(cutoff.results[0].callees, []);

      const imported = "imported." + language;
      await writeFile(join(repo, imported), "export function separate() {}\n");
      await writeFile(join(repo, file), 'import { separate } from "./imported.js";\n');
      const importCutoff = await read(["--symbol", "separate", "--max-depth", "0"]);
      assert.equal(importCutoff.status, "achieved");
      assert.ok(importCutoff.trace.reads.some(row => row.file === imported && row.outcome === "read"));

      await writeFile(join(repo, file), Buffer.from([0xff]));
      const failed = await read(["--symbol", "missing"]);
      assert.equal(failed.status, "bounded_unknown");
      assert.equal(failed.trace.reads[0].outcome, "failed");
      assert.deepEqual(failed.trace.reads[0].diagnostics, ["SOURCE_UNREADABLE"]);
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });
}
