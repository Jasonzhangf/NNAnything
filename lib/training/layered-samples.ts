import {
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";

const purposes = {
  train: true,
  dev: false,
  verification: false,
  regression: false,
} as const;
export interface SamplePartition {
  domain: "cli" | "browser" | "vision";
  layer: "L1" | "L2" | "L3";
  split: keyof typeof purposes;
}
interface Origin extends SamplePartition {
  id: string;
  source: string;
  parents: string[];
  review: string;
  trainingApproved: boolean;
  independentReview?: string;
}
export interface LayeredSample extends Origin {
  input: unknown;
  target: unknown;
}

function location(p: SamplePartition) {
  if (
    !["cli", "browser", "vision"].includes(p.domain) ||
    !["L1", "L2", "L3"].includes(p.layer) ||
    typeof p.split !== "string" ||
    !Object.hasOwn(purposes, p.split)
  )
    throw new TypeError("invalid partition");
  return [p.domain, p.layer, p.split, "samples.jsonl"].join("/");
}
const text = (s: unknown) =>
  typeof s === "string" && s.length > 0 && s === s.trim();
function origin({ input, target, ...meta }: LayeredSample) {
  if (input == null || target == null) throw new Error("missing data");
  return meta;
}

// Both source group keys and sample IDs belong to the same global namespace.
function ledger() {
  const assigned = new Map<string, string>(),
    ids = new Set<string>();
  return (m: Origin) => {
    location(m);
    if (
      Object.keys(m).some(
        (k) =>
          ![
            "domain",
            "layer",
            "split",
            "id",
            "source",
            "parents",
            "review",
            "trainingApproved",
            "independentReview",
          ].includes(k),
      ) ||
      !text(m.id) ||
      !text(m.source) ||
      !text(m.review) ||
      !Array.isArray(m.parents) ||
      m.trainingApproved !== purposes[m.split] ||
      (m.split === "verification"
        ? !text(m.independentReview)
        : m.independentReview !== undefined)
    )
      throw new Error("invalid approval or provenance");
    if (ids.has(m.id)) throw new Error("duplicate sample");
    for (const parent of m.parents)
      if (!ids.has(parent)) throw new Error("unknown parent");
    for (const key of [m.id, m.source, ...m.parents]) {
      if (assigned.has(key) && assigned.get(key) !== m.split)
        throw new Error("source split conflict");
      assigned.set(key, m.split);
    }
    ids.add(m.id);
  };
}

async function files(dir: string, prefix = ""): Promise<string[]> {
  const paths: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const key = prefix + entry.name;
    if (entry.isDirectory())
      paths.push(...(await files(join(dir, entry.name), key + "/")));
    else if (entry.isFile()) paths.push(key);
    else throw new Error("invalid layout");
  }
  return paths.sort();
}

async function catalog(
  root: string,
  lookup: ApprovedSampleLookup,
  selected?: string,
) {
  const register = ledger(),
    rows: LayeredSample[] = [];
  const batches = await readdir(root, { withFileTypes: true });
  const entries = batches
    .filter((b) => b.name !== ".publishing")
    .sort((a, b) => a.name.localeCompare(b.name));
  if (
    !Array.isArray(lookup.published) ||
    entries.length !== lookup.published.length
  )
    throw new Error("batch approval mismatch");
  for (const [i, batch] of entries.entries()) {
    if (!batch.isDirectory() || batch.name !== batchName(i))
      throw new Error("invalid batch layout");
    const dir = join(root, batch.name);
    const manifest: Origin[] = JSON.parse(
      await readFile(join(dir, "inventory.json"), "utf8"),
    );
    if (!Array.isArray(manifest) || !manifest.length)
      throw new Error("invalid inventory");
    if (!isDeepStrictEqual(manifest, lookup.published[i]))
      throw new Error("inventory approval mismatch");
    manifest.forEach(register);
    const expected = [
      "inventory.json",
      ...new Set(manifest.map(location)),
    ].sort();
    if (!isDeepStrictEqual(expected, await files(dir)))
      throw new Error("invalid sample layout");
    // Inspect metadata globally; only open labels in the requested partition.
    if (!selected || !expected.includes(selected)) continue;
    const content = await readFile(join(dir, selected), "utf8");
    const data: LayeredSample[] = content
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line));
    if (
      !isDeepStrictEqual(
        data.map(origin),
        manifest.filter((m) => location(m) === selected),
      )
    )
      throw new Error("sample inventory mismatch");
    rows.push(...data);
  }
  return { register, rows, next: batchName(entries.length) };
}
const batchName = (index: number) => "batch-" + String(index).padStart(10, "0");

// The review authority is injected by the consumer, never read from sample files.
export interface ApprovedSampleLookup {
  readonly published: readonly (readonly Origin[])[];
  sample(id: string, partition: SamplePartition): LayeredSample | undefined;
}
/** Metadata-only audit. No student inputs or labels are opened. */
export async function inspectSampleCatalog(root:string,lookup:ApprovedSampleLookup){
  await catalog(root,lookup);
  return lookup.published.flat();
}
function confirm(rows: LayeredSample[], lookup: ApprovedSampleLookup) {
  for (const row of rows) {
    const { id, domain, layer, split } = row;
    if (
      typeof lookup.sample !== "function" ||
      !isDeepStrictEqual(row, lookup.sample(id, { domain, layer, split }))
    )
      throw new Error("sample approval mismatch");
  }
}

export async function appendSamples(
  root: string,
  samples: readonly LayeredSample[],
  lookup: ApprovedSampleLookup,
) {
  if (!samples.length) throw new Error("empty batch");
  const copy: LayeredSample[] = JSON.parse(JSON.stringify(samples));
  if (!isDeepStrictEqual(copy, samples)) throw new Error("expected JSON data");
  const inventory = copy.map(origin);
  await mkdir(root, { recursive: true });
  const staging = join(root, ".publishing");
  await mkdir(staging);
  try {
    const { register, next } = await catalog(root, lookup);
    inventory.forEach(register);
    confirm(copy, lookup);
    for (const file of new Set(inventory.map(location))) {
      const data = copy
        .filter((s) => location(s) === file)
        .map((s) => JSON.stringify(s));
      await mkdir(join(staging, file, ".."), { recursive: true });
      await writeFile(join(staging, file), data.join("\n") + "\n");
    }
    await writeFile(join(staging, "inventory.json"), JSON.stringify(inventory));
    await rename(staging, join(root, next));
    return next;
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw error;
  }
}

export async function readSamples(
  root: string,
  partition: SamplePartition,
  lookup: ApprovedSampleLookup,
) {
  const { rows } = await catalog(root, lookup, location(partition));
  if (!rows.length) throw new Error("empty partition");
  confirm(rows, lookup);
  return rows;
}
