import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtemp,
  readFile,
  writeFile,
  mkdir,
  rm,
  copyFile,
} from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { generateKeyPairSync, sign } from "node:crypto";

async function fixture(t) {
  const base = await mkdtemp(join(tmpdir(), "layered-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const samples = join(base, "samples"),
    dir = join(samples, "dual-sandbox", "run", "cli");
  const approvals = join(base, "approvals");
  await mkdir(join(dir, ".."), { recursive: true });
  await mkdir(approvals);
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  await mkdir(join(base, ".nn-node"));
  await writeFile(
    join(base, ".nn-node", "sample-review.pem"),
    publicKey.export({ type: "spki", format: "pem" }),
  );
  async function approve(path, refs) {
    const bytes = JSON.stringify(refs);
    await writeFile(path, bytes);
    await writeFile(path + ".sig", sign(null, Buffer.from(bytes), privateKey));
  }
  execFileSync(process.execPath, [
    "playground/sandbox/generate.mjs",
    "cli",
    dir,
  ]);
  const env = { ...process.env, HOME: base };
  const run = (...args) => {
    try {
      return JSON.parse(
        execFileSync(
          process.execPath,
          ["playground/sandbox/layered.mjs", ...args],
          { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
        ),
      );
    } catch (error) {
      throw new Error(error.stderr || error.message);
    }
  };
  async function review(split) {
    const file = join(dir, split + ".jsonl");
    const raw = JSON.parse((await readFile(file, "utf8")).split("\n")[0]);
    const sample = {
      id: raw.id,
      domain: raw.domain,
      layer: "L2",
      source: raw.source,
      parents: [],
      split,
      review: "test-review",
      trainingApproved: split === "train",
      input: raw.input,
      target: raw.expected,
    };
    const ref = { batch: "run/cli", raw, sample };
    const path = join(approvals, split + ".json");
    const save = () => approve(path, [ref]);
    await save();
    return { path, ref, save };
  }
  return { samples, dir, approvals, review, run, approve, env };
}

test("inventory keeps raw proposals separate, publish requires external review and rechecks it on read", async (t) => {
  const { run, samples, approvals, review } = await fixture(t);
  const inventory = run("inventory", samples);
  assert.equal(inventory.proposals.length, 9);
  assert.equal(
    inventory.proposals.filter((r) => r.split === "verification").length,
    3,
  );
  assert.equal(inventory.published, 0);
  const { ref, save } = await review("train");
  const publish = () => run("publish", samples, approvals, "train.json");
  const read = () => run("read", samples, approvals, "cli", "L2", "train");
  const original = ref.raw.evidence.runId;
  ref.raw.evidence.runId = "wrong";
  await save();
  assert.throws(publish, /receipt/);
  ref.raw.evidence.runId = original;
  await save();
  assert.equal(publish().count, 1);
  assert.deepEqual(read(), [ref.sample]);
  assert.equal(run("inventory", samples, approvals).published, 1);
  assert.throws(publish, /duplicate/);
  ref.sample.target = { status: "forged" };
  await save();
  assert.throws(read, /approval/);
});

test("public holdouts, mismatched partitions, incomplete captures and self-review fail closed", async (t) => {
  const { run, samples, approvals, review, dir } = await fixture(t);
  const { ref, save } = await review("verification");
  ref.sample.independentReview = "test";
  await save();
  assert.throws(
    () => run("publish", samples, approvals, "verification.json"),
    /public/,
  );
  const train = await review("train");
  train.ref.sample.split = "dev";
  await train.save();
  assert.throws(
    () => run("publish", samples, approvals, "train.json"),
    /split/,
  );
  const altered = await review("train");
  const trainFile = join(dir, "train.jsonl");
  const rows = (await readFile(trainFile, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  rows[0].source =
    altered.ref.raw.source =
    altered.ref.sample.source =
      "python-class";
  await altered.save();
  await writeFile(
    trainFile,
    rows.map((row) => JSON.stringify(row)).join("\n") + "\n",
  );
  assert.throws(
    () => run("publish", samples, approvals, "train.json"),
    /source split/,
  );
  await copyFile(train.path, join(dir, "self.json"));
  assert.throws(() => run("publish", samples, dir, "self.json"), /separate/);
  await writeFile(join(dir, "manifest.json"), "{}");
  assert.throws(
    () => run("publish", samples, approvals, "train.json"),
    /manifest/,
  );
});

test(
  "the same reader handles real offline Chrome captures as known regression only",
  { skip: !process.env.NN_TEST_PLAYWRIGHT },
  async (t) => {
    const { samples, run, approvals, approve } = await fixture(t);
    const capture = join(samples, "dual-sandbox", "run", "browser");
    execFileSync(
      process.execPath,
      ["playground/sandbox/generate.mjs", "browser", capture],
      { timeout: 180000 },
    );
    const raw = JSON.parse(
      (await readFile(join(capture, "verification.jsonl"), "utf8")).split(
        "\n",
      )[0],
    );
    const sample = {
      id: raw.id,
      source: raw.source,
      domain: "browser",
      layer: "L2",
      split: "regression",
      trainingApproved: false,
      parents: [],
      review: "fixture-review",
      input: raw.input,
      target: raw.expected,
    };
    await approve(join(approvals, "browser.json"), [
      { sample, raw, batch: "run/browser" },
    ]);
    assert.equal(run("publish", samples, approvals, "browser.json").count, 1);
    assert.deepEqual(
      run("read", samples, approvals, "browser", "L2", "regression"),
      [sample],
    );
    assert.throws(
      () => run("read", samples, approvals, "browser", "L2", "verification"),
      /empty/,
    );
  },
);

test("a partially published journal must not report success or accept another writer", async (t) => {
  const { samples, approvals, review, run, env } = await fixture(t);
  await review("train");
  const inject = join(approvals, "fail.cjs");
  await writeFile(
    inject,
    `const fs=require('node:fs/promises'), rename=fs.rename;
    fs.rename=async (a,b)=>{if(b.endsWith('/published.json'))throw Error('journal unavailable');return rename(a,b)};
    require('node:module').syncBuiltinESMExports();`,
  );
  env.NODE_OPTIONS = "--require=" + inject;
  assert.throws(
    () => run("publish", samples, approvals, "train.json"),
    /journal unavailable/,
  );
  delete env.NODE_OPTIONS;
  assert.throws(
    () => run("read", samples, approvals, "cli", "L2", "train"),
    /pending|approval/,
  );
  await review("dev");
  assert.throws(
    () => run("publish", samples, approvals, "dev.json"),
    /pending|EEXIST/,
  );
  assert.equal(run("recover", samples, approvals, "train.json").count, 1);
  assert.equal(run("read", samples, approvals, "cli", "L2", "train").length, 1);
});

test("inventory counts duplicates and legacy reviews without admitting them", async (t) => {
  const { samples, dir, run } = await fixture(t);
  const { cp } = await import("node:fs/promises");
  await cp(dir, join(samples, "dual-sandbox", "repeat", "cli"), {
    recursive: true,
  });
  const older = join(samples, "training-m1");
  await mkdir(older);
  await writeFile(
    join(older, "reviewed.json"),
    JSON.stringify({ rows: [{ review: { status: "verified" } }] }),
  );
  const report = run("inventory", samples);
  assert.equal(report.uniqueProposals, 9);
  assert.equal(report.proposals.length, 18);
  assert.equal(
    report.files.find((r) => r.path === "training-m1/reviewed.json").reviews
      .verified,
    1,
  );
  assert.equal(report.published, 0);
  assert.deepEqual(report.issues, []);
});

test("an unsigned sibling review and a truncated batch cannot be published", async (t) => {
  const { samples, dir, approvals, review, run } = await fixture(t);
  const { path, save } = await review("train");
  const publish = () => run("publish", samples, approvals, "train.json");
  await writeFile(path + ".sig", Buffer.alloc(64));
  assert.throws(publish, /signature/);
  await save();
  const other = join(dir, "dev.jsonl");
  const rows = (await readFile(other, "utf8")).trim().split("\n");
  await writeFile(other, rows.slice(1).join("\n") + "\n");
  const manifest = join(dir, "manifest.json"),
    data = JSON.parse(await readFile(manifest, "utf8"));
  data.counts.dev--;
  await writeFile(manifest, JSON.stringify(data));
  assert.throws(publish, /incomplete capture/);
});

test("a missing receipt in an unselected split blocks publication", async (t) => {
  const { samples, dir, approvals, review, run } = await fixture(t);
  await review("train");
  const path = join(dir, "dev.jsonl");
  const rows = (await readFile(path, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  delete rows[0].evidence;
  await writeFile(path, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  assert.throws(
    () => run("publish", samples, approvals, "train.json"),
    /incomplete receipt/,
  );
});
