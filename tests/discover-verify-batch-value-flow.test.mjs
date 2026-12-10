import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const binary = process.env.NN_CODE_TEST_BINARY ?? fileURLToPath(new URL("../dist/bin/nn-code", import.meta.url));
const model = existsSync(binary) ? join(dirname(realpathSync(binary)), "../../models/discover-verify/candidate.json") : null;

test("discover-verify binds each batched value-flow symbol to its own read point", {
  skip: !model || !existsSync(model),
}, async () => {
  const repo = await mkdtemp(join(tmpdir(), "nn-code-batch-flow-"));
  const searchBarrier = join(repo, "search-barrier.mjs");
  const query = (symbols, interleaveSearches = false) => {
    const child = spawnSync(binary, [
      "discover-verify", "--no-log", "--repo", repo, "--scope", "flow.ts", "--language", "ts",
      "--kind", "value-flow", "--direction", "origin", "--symbol", symbols.join(","), "--full",
    ], {
      encoding: "utf8", timeout: 20000,
      env: interleaveSearches
        ? { ...process.env, NODE_OPTIONS: `--import=${searchBarrier}` }
        : process.env,
    });
    assert.ifError(child.error);
    assert.ok(child.stdout, child.stderr);
    return { exit: child.status, body: JSON.parse(child.stdout) };
  };
  const modelSteps = (body, symbol) => body.modelSelections
    .filter(step => step.symbol === symbol)
    .map(({ receiptRef, ...step }) => step);

  try {
    // Deliver both real RG results before either per-symbol flow can verify.
    await writeFile(searchBarrier, `
      import childProcess from "node:child_process";
      import { syncBuiltinESMExports } from "node:module";
      import { promisify } from "node:util";
      const original = childProcess.execFile;
      const exec = promisify(original);
      const waiting = [];
      const execFile = (...args) => original(...args);
      execFile[promisify.custom] = async (file, ...args) => {
        const result = await exec(file, ...args);
        if (file === "rg") {
          await new Promise(resolve => {
            waiting.push(resolve);
            if (waiting.length === 2) waiting.splice(0).forEach(release => release());
          });
        }
        return result;
      };
      childProcess.execFile = execFile;
      syncBuiltinESMExports();
    `);
    await writeFile(join(repo, "flow.ts"), [
      "function inspect() {",
      "  const alpha = 1;",
      "  const beta = 2;",
      "  const first = alpha;",
      "  const second = beta;",
      "  return first + second;",
      "}",
      "",
    ].join("\n"));

    const singles = new Map();
    for (const [symbol, writeLine, readLine, readColumn] of [["alpha", 2, 4, 17], ["beta", 3, 5, 18]]) {
      const { exit, body } = query([symbol]);
      assert.equal(exit, 0, symbol);
      assert.equal(body.status, "achieved");
      const [edge] = body.verifiedEntities.flatMap(entity => entity.edges);
      assert.equal(edge.evidence.source.symbolName, symbol);
      assert.equal(edge.evidence.source.span.startLine, writeLine);
      assert.equal(edge.evidence.sink.symbolName, symbol);
      assert.equal(edge.evidence.sink.span.startLine, readLine);
      assert.equal(edge.evidence.sink.span.startColumn, readColumn);
      assert.ok(modelSteps(body, symbol).some(step => step.selectedAction === "DISPATCH_VERIFY"));
      singles.set(symbol, body);
    }

    for (const [symbols, interleaveSearches] of [[["alpha", "beta"], true], [["beta", "alpha"], false]]) {
      const { exit, body } = query(symbols, interleaveSearches);
      assert.equal(exit, 0, JSON.stringify(body.results.map(({ symbol, status, gaps }) => ({ symbol, status, gaps }))));
      assert.deepEqual(body.results.map(result => result.symbol), symbols);
      assert.deepEqual(body.verificationReceipts.map(receipt => receipt.symbol), symbols);
      for (const result of body.results) {
        const single = singles.get(result.symbol);
        assert.equal(result.status, single.status);
        assert.deepEqual(result.verifiedEntities, single.verifiedEntities);
        assert.deepEqual(result.gaps, single.gaps);
        assert.deepEqual(modelSteps(body, result.symbol), modelSteps(single, result.symbol));
        const receipt = body.verificationReceipts.find(entry => entry.symbol === result.symbol);
        const step = body.modelSelections.find(entry => entry.symbol === result.symbol && entry.stepIndex === receipt.stepIndex);
        assert.equal(receipt.receiptRef, step.receiptRef);
        const [invocation] = receipt.invocations;
        assert.equal(invocation.argv[invocation.argv.indexOf("--anchor-symbol") + 1], result.symbol);
        assert.ok(invocation.response.trace.candidateInputs.length > 0);
        assert.deepEqual(invocation.response.trace.candidateInputs, single.verificationReceipts[0].invocations[0].response.trace.candidateInputs);
      }
    }
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});
