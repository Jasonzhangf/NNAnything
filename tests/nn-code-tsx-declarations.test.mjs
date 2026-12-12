import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const binary = process.env.NN_CODE_TEST_BINARY ?? fileURLToPath(new URL("../dist/bin/nn-code", import.meta.url));
const model = existsSync(binary) ? join(dirname(realpathSync(binary)), "../../models/discover-verify/candidate.json") : null;

test("discover-verify reports TSX syntax diagnostics before confirming declarations", {
  skip: !model || !existsSync(model),
}, async () => {
  const repo = await mkdtemp(join(tmpdir(), "nn-code-tsx-"));
  const verify = (file, extra = []) => {
    const child = spawnSync(binary, [
      "discover-verify", "--no-log", "--repo", repo, "--scope", file, "--language", "ts",
      "--symbol", "target", "--declarations-only", "--full", ...extra,
    ], { encoding: "utf8", timeout: 15000 });
    assert.ifError(child.error);
    return { exit: child.status, body: JSON.parse(child.stdout) };
  };

  try {
    await writeFile(join(repo, "broken.tsx"), "export const target = <div>\n");
    await writeFile(join(repo, "good.tsx"), "export const target = <div />;\n");
    for (const extra of [[], ["--anchor-file", "broken.tsx"]]) {
      const { exit, body } = verify("broken.tsx", extra);
      assert.equal(exit, 2);
      assert.equal(body.status, "incomplete");
      assert.equal(body.verifiedEntities.length, 0);
      assert.ok(body.gaps.some(gap => gap.code === "TSX_SYNTAX_UNVERIFIED" &&
        gap.file === "broken.tsx" && /TS17008/.test(gap.reason)));
      assert.ok(body.actionChain.includes("DISPATCH_VERIFY"));
    }

    const good = verify("good.tsx");
    assert.equal(good.exit, 0);
    assert.equal(good.body.verifiedEntities[0].declarations[0].file, "good.tsx");
    const both = verify(".");
    assert.equal(both.exit, 2);
    assert.equal(both.body.status, "incomplete");
    assert.deepEqual(both.body.verifiedEntities.flatMap(entity => entity.declarations.map(item => item.file)), ["good.tsx"]);
    assert.ok(both.body.gaps.some(gap => gap.file === "broken.tsx" && gap.code === "TSX_SYNTAX_UNVERIFIED"));
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});
