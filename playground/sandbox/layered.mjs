import {
  readFile,
  readdir,
  realpath,
  writeFile,
  rename,
  unlink,
  lstat,
} from "node:fs/promises";
import { join, sep } from "node:path";
import { isDeepStrictEqual as same } from "node:util";
import { appendSamples, readSamples, inspectSampleCatalog } from "nnanything";
import { inventory, layer } from "./sample-inventory.mjs";
import { caseId, casesFor } from "./cases.mjs";
import { verify, createPublicKey } from "node:crypto";
import { homedir } from "node:os";

const json = async (path) => JSON.parse(await readFile(path, "utf8"));
const within = (root, path) => path === root || path.startsWith(root + sep);
async function file(root, name) {
  if (
    !/^[\w.-]+\.json$/.test(name) ||
    name.startsWith(".") ||
    name.toLowerCase() === "published.json"
  )
    throw Error("invalid approval filename");
  const path = join(root, name);
  if (!(await lstat(path)).isFile()) throw Error("approval must be a file");
  const key = createPublicKey(
    await readFile(join(homedir(), ".nn-node", "sample-review.pem")),
  );
  const bytes = await readFile(path);
  if (
    key.asymmetricKeyType !== "ed25519" ||
    !verify(null, bytes, key, await readFile(path + ".sig"))
  )
    throw Error("invalid review signature");
  return JSON.parse(bytes.toString("utf8"));
}
const matches = (s, p) =>
  s.domain === p.domain && s.layer === p.layer && s.split === p.split;
async function authority(dir, partition, recovering = false) {
  const journal = join(dir, "published.json");
  const entries = await readdir(dir);
  if (!recovering && entries.includes(".pending"))
    throw Error("pending publication needs reconciliation");
  const batches = entries.includes("published.json") ? await json(journal) : [];
  const reviewed = new Map();
  if (partition) {
    for (const { name, records } of batches) {
      if (!records.some((m) => matches(m, partition))) continue;
      const refs = await file(dir, name);
      if (
        !same(
          refs.map((r) => metadata(r.sample)),
          records,
        )
      )
        throw Error("approval changed");
      for (const { sample } of refs) reviewed.set(sample.id, sample);
    }
  }
  return {
    journal,
    batches,
    lookup: {
      published: batches.map((b) => b.records),
      sample: (id) => reviewed.get(id),
    },
  };
}
function metadata({ input, target, ...record }) {
  return record;
}

const receiptChecks = {
  cli: ({ input, evidence, expected }) =>
    Array.isArray(expected.hits) &&
    Array.isArray(evidence.gaps) &&
    Array.isArray(
      input.command === "symbols" ? evidence.verifiedMatches : evidence.matches,
    ),
  browser: ({ id, evidence, source, split, steps, receipts, elements, witness }) =>
    evidence.sourceFamily === source + ":" + split &&
    evidence.splitBucket === split &&
    Array.isArray(steps) &&
    steps.length > 0 &&
    steps.length === evidence.stepCount &&
    Array.isArray(receipts) &&
    (id.endsWith("/recovery")
      ? Array.isArray(witness?.frames) && witness.frames.length > 0
      : Array.isArray(elements)),
};
function requireReceipt(row) {
  const { evidence, input, expected } = row;
  if (
    row.status !== "rule_proposed" ||
    typeof row.matchesExpected !== "boolean" ||
    !Number.isInteger(row.exit) ||
    !input ||
    typeof input !== "object" ||
    typeof expected?.status !== "string" ||
    typeof evidence?.status !== "string" ||
    typeof evidence.runId !== "string" ||
    !evidence.runId.trim() ||
    !receiptChecks[row.domain](row)
  )
    throw Error("incomplete receipt: " + row.id);
}
async function checkBatch(samples, batch, split) {
  if (!/^[\w-]+\/(cli|browser)$/.test(batch))
    throw Error("invalid capture path");
  const dir = join(samples, "dual-sandbox", batch);
  if ((await realpath(dir)) !== dir) throw Error("invalid capture location");
  for (const filename of ["manifest.json", split + ".jsonl"]) {
    if (!(await lstat(join(dir, filename))).isFile())
      throw Error("invalid capture file");
  }
  const manifest = await json(join(dir, "manifest.json"));
  if (
    manifest.domain !== batch.split("/")[1] ||
    manifest.trainingApproved !== false ||
    !Array.isArray(manifest.failures) ||
    manifest.failures.length !== 0 ||
    !Array.isArray(manifest.mismatches) ||
    !Number.isSafeInteger(manifest.counts?.[split])
  )
    throw Error("incomplete manifest");
  if (Boolean(manifest.trigger) !== (manifest.suite !== undefined))
    throw Error("incomplete capture suite");
  const { domain, matrix, suite } = manifest;
  const { cases, variants } = casesFor(domain, matrix, suite);
  const selected = new Map(),
    mismatches = [];
  for (const purpose of new Set(cases.map((c) => c.split))) {
    const expected = new Map(
      cases
        .filter((c) => c.split === purpose)
        .flatMap((c) => variants.map((v) => [caseId(domain, c, v), c.source])),
    );
    const path = join(dir, purpose + ".jsonl");
    if (
      manifest.counts[purpose] !== expected.size ||
      !(await lstat(path)).isFile()
    )
      throw Error("incomplete capture");
    const rows = (await readFile(path, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    for (const r of rows) {
      if (
        r.domain !== domain ||
        r.split !== purpose ||
        !expected.has(r.id) ||
        expected.get(r.id) !== r.source
      )
        throw Error("unauthorized source split");
      requireReceipt(r);
      expected.delete(r.id);
      if (!r.matchesExpected) mismatches.push(r.id);
      if (purpose === split) selected.set(r.id, r);
    }
    if (expected.size) throw Error("incomplete capture");
  }
  if (!same(mismatches.sort(), manifest.mismatches.sort()))
    throw Error("manifest mismatch");
  return selected;
}

async function publish(samples, root, dir, name, recover = false) {
  const refs = await file(dir, name);
  if (!Array.isArray(refs) || !refs.length) throw Error("empty review");
  const validated = new Map(),
    approved = new Map();
  for (const { sample, raw, batch } of refs) {
    if (sample.split === "verification")
      throw Error("public sandbox cannot establish independent verification");
    if (
      !(raw.split === sample.split && ["train", "dev"].includes(raw.split)) &&
      !(
        sample.split === "regression" &&
        ["train", "dev", "verification"].includes(raw.split)
      )
    )
      throw Error("split mismatch");
    if (!matches(sample, refs[0].sample))
      throw Error("one partition per approval");
    if (!validated.has(batch + "#" + raw.split))
      validated.set(
        batch + "#" + raw.split,
        await checkBatch(samples, batch, raw.split),
      );
    const actual = validated.get(batch + "#" + raw.split).get(sample.id);
    if (
      !same(actual, raw) ||
      raw.source !== sample.source ||
      raw.domain !== sample.domain ||
      layer(raw) !== sample.layer ||
      !same(raw.input, sample.input) ||
      !same(raw.expected, sample.target) ||
      sample.parents.length !== 0
    )
      throw Error("receipt or approval mismatch");
    approved.set(sample.id, sample);
  }
  const { journal, batches, lookup } = await authority(
    dir,
    recover ? refs[0].sample : undefined,
    recover,
  );
  if (batches.some((b) => b.name === name)) throw Error("duplicate approval");
  const rows = refs.map((r) => r.sample);
  const pending = join(dir, ".pending");
  const updated = [...batches, { name, records: rows.map(metadata) }];
  if (recover) {
    if (!same(await json(pending), updated))
      throw Error("pending approval mismatch");
    const stored = await readSamples(root, rows[0], {
      published: updated.map((b) => b.records),
      sample: (id) => approved.get(id) ?? lookup.sample(id),
    });
    if (!same(stored.slice(-rows.length), rows))
      throw Error("pending records mismatch");
    await rename(pending, journal);
    return { count: rows.length };
  }
  await writeFile(pending, JSON.stringify(updated), {
    flag: "wx",
    mode: 0o600,
  });
  let batch;
  try {
    batch = await appendSamples(root, rows, {
      ...lookup,
      sample: (id) => approved.get(id),
    });
  } catch (error) {
    await unlink(pending);
    throw error;
  }
  await rename(pending, journal);
  return { batch, count: rows.length };
}

async function main([op, samplePath, reviewPath, ...args]) {
  const samples = await realpath(samplePath);
  const root = join(samples, "layered", "v1");
  for (const path of [join(samples, "layered"), root]) {
    const info = await lstat(path).catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (info && !info.isDirectory()) throw Error("invalid sample root");
  }
  const dir = reviewPath && (await realpath(reviewPath));
  if (dir && (within(samples, dir) || within(dir, samples)))
    throw Error("approvals must be separate");
  if (op === "inventory" && !args.length) {
    const result = await inventory(samples);
    const exists = (await readdir(samples)).includes("layered");
    if (!exists && !dir) return { ...result, published: 0 };
    if (!dir) throw Error("missing independent approvals");
    const { lookup } = await authority(dir);
    if (!exists && lookup.published.length === 0)
      return { ...result, published: 0 };
    const catalog = await inspectSampleCatalog(root, lookup);
    return { ...result, published: catalog.length, catalog };
  }
  if (!dir) throw Error("missing independent approvals");
  if (op === "recover" && args.length === 1)
    return publish(samples, root, dir, args[0], true);
  if (op === "publish" && args.length === 1)
    return publish(samples, root, dir, args[0]);
  if (op === "read" && args.length === 3) {
    const [domain, layer, split] = args,
      partition = { domain, layer, split };
    const { lookup } = await authority(dir, partition);
    return readSamples(root, partition, lookup);
  }
  throw Error(
    "expected inventory SAMPLES [REVIEWS], publish|recover SAMPLES REVIEWS FILE or read SAMPLES REVIEWS DOMAIN LAYER SPLIT",
  );
}
try {
  console.log(JSON.stringify(await main(process.argv.slice(2))));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
