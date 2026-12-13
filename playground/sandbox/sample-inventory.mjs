import { readdir, readFile, stat } from "node:fs/promises";
import { join, extname } from "node:path";

// Classify the observed task, never the network topology or eligibility.
const variants = {
  properties: "L1",
  symbols: "L2",
  search: "L2",
  absent: "L2",
  status: "L2",
  relations: "L2",
  wait: "L3",
  logic: "L3",
  recovery: "L3",
  barrier: "L2",
};
const lessons = {
  T01: "L3",
  T02: "L3",
  T03: "L3",
  T05: "L2",
  T07: "L2",
  T09: "L2",
  T18: "L3",
  T19: "L2",
};
export function layer(row) {
  const key = row.id?.split("/").at(-1);
  if (Object.hasOwn(variants, key)) return variants[key];
  if (Object.hasOwn(lessons, row.lesson)) return lessons[row.lesson];
  return "unclassified";
}
const collections = [
  [
    /^(training-m1|sample-recheck|dom-basic-kinds|feature-upgrade|ignore-correction|input-audit|priority-classifier|unknown-recheck|weibo-unknown|browser-unknown|post-reload|three-site-zero)/,
    "browser",
    "L1",
  ],
  [/^sampling-/, "browser", "unclassified"],
  [/^browser-conditions\//, "browser", "unclassified"],
  [/^filesystem\/command\//, "cli", "L2"],
  [/^(filesystem|observe-cwd|path-resolve)/, "cli", "L1"],
  [/^(nn-code-usage|neural-cli)/, "cli", "L2"],
];
const count = (table, key) => (table[key] = (table[key] ?? 0) + 1);
function purpose(value) {
  if (typeof value !== "string") return "unclassified";
  return value.toLowerCase() === "development" ? "dev" : value.toLowerCase();
}

export async function inventory(root) {
  const files = [],
    proposals = [],
    issues = [],
    summary = Object.create(null);
  const seen = new Map(),
    sources = new Map();
  async function walk(dir) {
    for (const entry of (
      await readdir(join(root, dir), { withFileTypes: true })
    ).sort((a, b) => a.name.localeCompare(b.name))) {
      const path = join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        issues.push({ path, reason: "symlink" });
        continue;
      }
      if (entry.isDirectory()) {
        await walk(path);
        continue;
      }
      if (!entry.isFile()) {
        issues.push({ path, reason: "unsupported" });
        continue;
      }
      const [, domain = "unclassified", level = "unclassified"] =
        collections.find(([re]) => re.test(path)) ?? [];
      const file = {
        path,
        domain,
        layer: level,
        bytes: (await stat(join(root, path))).size,
        format: extname(path),
        status: "not_admitted",
      };
      files.push(file);
      if (path.startsWith("layered/")) {
        file.status = "catalog";
        continue;
      }
      if (file.format === ".json") {
        let data;
        try {
          data = JSON.parse(await readFile(join(root, path), "utf8"));
        } catch {
          issues.push({ path, reason: "invalid JSON" });
          continue;
        }
        const field = ["samples", "rows"].find((k) => Array.isArray(data?.[k]));
        if (!field) continue;
        file.field = field;
        file.rows = data[field].length;
        file.reviews = Object.create(null);
        for (const row of data[field]) {
          count(
            summary,
            [domain, level, purpose(row?.partition ?? row?.split)].join("/"),
          );
          count(file.reviews, row?.review?.status ?? "unrecorded");
        }
        continue;
      }
      if (file.format !== ".jsonl") continue;
      const sandbox = path.startsWith("dual-sandbox/");
      const splitHint = path.match(
        /(?:^|[-/])(train|dev|verification|regression|quarantine)\.jsonl$/,
      )?.[1];
      file.rows = 0;
      const lines = (await readFile(join(root, path), "utf8")).split("\n");
      for (const [i, line] of lines.entries()) {
        if (!line.trim()) continue;
        let row;
        try {
          row = JSON.parse(line);
          if (!row || typeof row !== "object" || Array.isArray(row))
            throw Error();
        } catch {
          issues.push({ path, line: i + 1, reason: "invalid JSONL" });
          continue;
        }
        file.rows++;
        const split = purpose(row.split ?? row.partition ?? splitHint);
        const rowDomain = sandbox ? (row.domain ?? path.split("/")[2]) : domain;
        const rowLayer =
          sandbox || path.startsWith("browser-conditions/")
            ? layer(row)
            : level;
        count(summary, [rowDomain, rowLayer, split].join("/"));
        if (!sandbox) continue;
        const item = {
          path,
          line: i + 1,
          id: row.id,
          source: row.source,
          domain: rowDomain,
          layer: rowLayer,
          split,
          status: row.status ?? "failure",
          runId: row.evidence?.runId,
          matchesExpected: row.matchesExpected,
        };
        proposals.push(item);
        if (row.status !== "rule_proposed") continue;
        if (!row.id || !row.source || !item.runId || split !== splitHint) {
          issues.push({ path, line: i + 1, reason: "incomplete proposal" });
          continue;
        }
        const key = JSON.stringify([row.domain, row.source, row.id]);
        if (seen.has(key)) item.first = seen.get(key);
        else {
          seen.set(key, { path, line: i + 1 });
          count(unique, [rowDomain, rowLayer, split].join("/"));
        }
        if (sources.has(row.source) && sources.get(row.source) !== split)
          issues.push({ path, line: i + 1, reason: "source split conflict" });
        sources.set(row.source, split);
      }
    }
  }
  const unique = Object.create(null);
  await walk("");
  return {
    files,
    summary,
    proposals,
    unique,
    uniqueProposals: seen.size,
    issues,
  };
}
