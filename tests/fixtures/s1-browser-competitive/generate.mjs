// Materializes the deterministic manifest + HTML fixtures from dataset.mjs.
// Usage: node tests/fixtures/s1-browser-competitive/generate.mjs [--check]
//   --check  : fail if the files on disk differ from the rebuilt dataset.
import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildDataset, SCHEMA } from "./dataset.mjs";

const here = dirname(fileURLToPath(import.meta.url));

export function serializeManifest(manifest) {
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

export async function materialize({ check = false } = {}) {
  const dataset = buildDataset({ scale: 1 });
  const manifestText = serializeManifest(dataset.manifest);
  const targets = [{ path: "manifest.json", text: manifestText }];
  for (const file of dataset.htmlFiles) {
    targets.push({ path: file.path, text: file.content });
  }

  const mismatches = [];
  for (const target of targets) {
    const fullPath = join(here, target.path);
    let existing = null;
    try {
      existing = await readFile(fullPath, "utf8");
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    if (existing === target.text) continue;
    if (check) {
      mismatches.push(target.path);
    } else {
      await writeFile(fullPath, target.text, "utf8");
    }
  }
  if (check && mismatches.length > 0) {
    throw new Error(`fixtures out of date: ${mismatches.join(", ")}`);
  }
  return { dataset, files: targets.map(target => target.path) };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const check = process.argv.includes("--check");
  const { dataset, files } = await materialize({ check });
  console.log(
    JSON.stringify(
      {
        schema: SCHEMA,
        check,
        stats: dataset.stats,
        partitions: Object.fromEntries(
          Object.entries(dataset.manifest.partitions).map(([name, info]) => [
            name,
            {
              family_count: info.family_count,
              group_count: info.group_count,
              candidate_count: info.candidate_count,
              state_count: info.state_count,
              counterfactual_pair_count: info.counterfactual_pair_count,
              categories_present: info.categories_present,
            },
          ]),
        ),
        files: files.length,
      },
      null,
      2,
    ),
  );
}
