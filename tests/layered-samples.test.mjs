import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readdir, copyFile, appendFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendSamples as publish, readSamples as load } from "nnanything";

const fixtures = new Map();
const reviewed = (id) => fixtures.get(id);
const journals = new Map();
const appendSamples = async (root, rows, lookup = reviewed) => {
  const published = journals.get(root);
  const batch = await publish(root, rows, { published, sample: lookup });
  published.push(
    rows.map(({ id }) => {
      const { input, target, ...origin } = lookup(id);
      return origin;
    }),
  );
  return batch;
};
const readSamples = (root, partition, lookup = reviewed) =>
  load(root, partition, { published: journals.get(root), sample: lookup });

const train = { domain: "browser", layer: "L1", split: "train" };
const verify = { domain: "cli", layer: "L3", split: "verification" };
const row = (id, partition, source = id, parents = []) => ({
  ...partition,
  id,
  source,
  parents,
  review: "fixture-review",
  trainingApproved: partition.split === "train",
  ...(partition.split === "verification"
    ? { independentReview: "fixture-independent" }
    : {}),
  input: { visible: true },
  target: 1,
});

async function storage(t) {
  const root = await mkdtemp(join(tmpdir(), "nn-samples-"));
  journals.set(root, []);
  t.after(() => journals.delete(root));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
test("layer and purpose are separate, provenance is global across batches and domains", async (t) => {
  const root = await storage(t);
  const a = row("a", train),
    v = row("v", verify);
  fixtures.set(a.id, a);
  fixtures.set(v.id, v);
  await appendSamples(root, [a, v]);
  const b = row("b", { ...train, layer: "L2" }, "second", ["a"]);
  fixtures.set(b.id, b);
  await appendSamples(root, [b]);
  assert.deepEqual(await readSamples(root, train), [a]);
  assert.deepEqual(await readSamples(root, verify), [v]);
  await assert.rejects(appendSamples(root, [row("z", verify, "a")]), /split/);
  await assert.rejects(
    appendSamples(root, [row("z", verify, "third", ["b"])]),
    /split/,
  );
  await assert.rejects(
    appendSamples(root, [row("z", verify, "third", ["absent"])]),
    /parent/,
  );
  await assert.rejects(appendSamples(root, [row("a", train)]), /duplicate/);
  await assert.rejects(
    appendSamples(root, [row("x", train, "y"), row("y", verify)]),
    /split/,
  );
  await assert.rejects(readSamples(root, { ...train, layer: "L3" }), /empty/);
  assert.deepEqual(await readSamples(root, train), [a]);
});
test("no developer proposal, missing approval or unreviewed verification in eligible data", async (t) => {
  const root = await storage(t);
  for (const bad of [
    { ...row("a", train), trainingApproved: false },
    { ...row("v", verify), independentReview: "" },
    { ...row("a", train), status: "rule_proposed" },
    { ...row("a", train), review: "" },
    { ...row("a", train), domain: "../escape" },
    { ...row("a", train), target: undefined },
  ]) {
    await assert.rejects(appendSamples(root, [bad]));
  }
});
test("concurrent publishers cannot split one source, and extra files or rows fail closed", async (t) => {
  const root = await storage(t);
  const settled = await Promise.allSettled([
    appendSamples(root, [row("a", train, "shared")], () =>
      row("a", train, "shared"),
    ),
    appendSamples(root, [row("b", verify, "shared")], () =>
      row("b", verify, "shared"),
    ),
  ]);
  assert.equal(settled.filter((r) => r.status === "fulfilled").length, 1);
  const partition = settled[0].status === "fulfilled" ? train : verify;
  const approved = () =>
    row(partition === train ? "a" : "b", partition, "shared");
  const [batch] = await readdir(root);
  const dir = join(
    root,
    batch,
    partition.domain,
    partition.layer,
    partition.split,
  );
  const file = join(dir, "samples.jsonl");
  const extra = join(dir, "extra.jsonl");
  await copyFile(file, extra);
  await assert.rejects(readSamples(root, partition, approved), /layout/);
  await rm(extra);
  await appendFile(file, JSON.stringify(row("rogue", partition)) + "\n");
  await assert.rejects(readSamples(root, partition, approved), /inventory/);
});

test("review must bind the entire row at admission and at consumption", async (t) => {
  const root = await storage(t);
  const a = row("approved", train),
    v = { ...row("independent", verify), input: { visible: false }, target: 0 };
  const approved = new Map([
    [a.id, a],
    [v.id, v],
  ]);
  const resolve = (id) => approved.get(id);
  await assert.rejects(
    appendSamples(root, [{ ...a, review: "invented" }], resolve),
    /approval/,
  );
  await assert.rejects(
    appendSamples(root, [{ ...v, independentReview: "unrelated" }], resolve),
    /approval/,
  );
  const batch = await appendSamples(root, [a, v], resolve);
  const { writeFile } = await import("node:fs/promises");
  await writeFile(
    join(root, batch, "browser/L1/train/samples.jsonl"),
    JSON.stringify({ ...a, input: v.input, target: v.target }) + "\n",
  );
  await assert.rejects(readSamples(root, train, resolve), /approval/);
});

test("unselected verification provenance is checked before training admission", async (t) => {
  const root = await storage(t);
  const a = row("old", train),
    v = row("held", verify, "shared"),
    b = row("new", train, "shared");
  const lookup = (id) => [a, b, v].find((x) => x.id === id);
  const batch = await appendSamples(root, [a, v], lookup);
  const { writeFile, readFile } = await import("node:fs/promises");
  const file = join(root, batch, "inventory.json");
  const metadata = JSON.parse(await readFile(file, "utf8"));
  metadata[1].source = "changed";
  await writeFile(file, JSON.stringify(metadata));
  await assert.rejects(appendSamples(root, [b], lookup), /approval/);
  await assert.rejects(readSamples(root, train, lookup), /approval/);
});

test("a missing verification row blocks the whole catalog even if its file still exists", async (t) => {
  const root = await storage(t);
  const a = row("a", train),
    v = row("v", verify, "shared"),
    keep = row("keep", verify),
    b = row("b", train, "shared");
  const lookup = (id) => [a, v, keep, b].find((x) => x.id === id);
  const batch = await appendSamples(root, [a, v, keep], lookup);
  const { writeFile, readFile } = await import("node:fs/promises");
  const file = join(root, batch, "inventory.json");
  const metadata = JSON.parse(await readFile(file, "utf8"));
  metadata.splice(1, 1);
  await writeFile(file, JSON.stringify(metadata));
  await assert.rejects(appendSamples(root, [b], lookup), /approval/);
  await assert.rejects(readSamples(root, train, lookup), /approval/);
});
