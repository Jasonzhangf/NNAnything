// Only authored offline fixtures are executable. Captures supply comparison data.
import { readFileSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { casesFor, caseId } from "./cases.mjs";
import { cli } from "./cli.mjs";
import { browser } from "./browser.mjs";
import { measure } from "./measurement.mjs";

const capture = JSON.parse(readFileSync(0, "utf8"));
const { domain, id, split, source } = capture;
const run = { cli, browser }[domain];
const { cases, variants } = casesFor(domain, true);
const variant = variants.find((v) => id.endsWith("/" + v));
const scene = cases.find(
  (s) =>
    s.source === source &&
    s.split === split &&
    caseId(domain, s, variant) === id,
);
if (!scene || !variant || variant === "barrier")
  throw Error("UNREGISTERED_FIXTURE");
function verifyFixture(sample) {
  for (const field of ["input", "expected"]) {
    // Compare the persisted JSON representation, which omits undefined fields.
    if (
      !isDeepStrictEqual(
        JSON.parse(JSON.stringify(sample[field])),
        capture[field],
      )
    )
      throw Error("FIXTURE_CHANGED");
  }
}
const cwd = realpathSync(mkdtempSync(join(tmpdir(), "nn-reproduce-")));
try {
  const sample = await run(cwd, scene, variant, verifyFixture);
  const { runId, status, stopReason } = sample.evidence;
  console.log(
    JSON.stringify({
      runId,
      status,
      stopReason,
      matchesExpected: sample.matchesExpected,
      ...measure(domain, cwd, sample),
    }),
  );
} finally {
  rmSync(cwd, { recursive: true, force: true });
}
