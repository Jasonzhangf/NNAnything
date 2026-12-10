import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const binary = process.env.NN_CODE_TEST_BINARY ?? fileURLToPath(new URL("../dist/bin/nn-code", import.meta.url));
const model = existsSync(binary) ? join(dirname(realpathSync(binary)), "../../models/discover-verify/candidate.json") : null;

test("discover-verify handles --no-log in rejected and successful requests", {
  skip: !model || !existsSync(model),
}, async () => {
  const temp = await mkdtemp(join(tmpdir(), "nn-optout-"));
  try {
    await writeFile(join(temp, "source.ts"), "export function target() { return 1; }\n");
    const cases = [
      { label: "unknown flag before opt out", options: ["--compact", "--no-log"], message: "unknown option: --compact", writes: 0 },
      { label: "opt out before unknown flag", options: ["--no-log", "--compact"], message: "unknown option: --compact", writes: 0 },
      { label: "invalid value before opt out", options: ["--result-mode", "wrong", "--no-log"], message: "invalid --result-mode: wrong", writes: 0 },
      { label: "literal option value", options: ["--compact", "--scope", "--no-log"], message: "unknown option: --compact", writes: 1 },
      { label: "default rejection logs", options: ["--compact"], message: "unknown option: --compact", writes: 1 },
      { label: "successful opt out", options: ["--no-log"], message: null, writes: 0 },
    ];
    const common = [
      "discover-verify", "--repo", temp, "--scope", "source.ts", "--language", "ts", "--symbol", "target",
      "--declarations-only", "--anchor-file", "source.ts", "--model-package", model,
    ];
    for (const [index, scenario] of cases.entries()) {
      const home = join(temp, "home-" + index);
      const outcome = await exec(binary, [...common, ...scenario.options], {
        env: { ...process.env, NN_CODE_HOME: home }, timeout: 12000,
      }).then(({ stdout }) => ({ code: 0, body: JSON.parse(stdout) }), error => ({
        code: error.code, body: JSON.parse(error.stdout),
      }));
      if (scenario.message === null) {
        assert.equal(outcome.code, 0, scenario.label);
        assert.equal(outcome.body.status, "achieved");
      } else {
        assert.equal(outcome.code, 4, scenario.label);
        assert.equal(outcome.body.message, scenario.message);
      }
      const entries = await readdir(join(home, "logs")).catch(error => {
        if (error.code === "ENOENT") return [];
        throw error;
      });
      assert.equal(entries.length, scenario.writes, scenario.label);
    }
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});
