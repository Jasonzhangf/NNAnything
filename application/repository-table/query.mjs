import { queryOptions } from "./protocol.mjs";
import { tablesOf } from "./relations.mjs";

const kinds = new Map([
  ["declares", "ast"], ["imports", "compiler"], ["reexports", "compiler"],
  ...["objects", "relations", "transitions", "decisions", "protocols", "events", "permissions", "resources", "config"]
    .map(kind => [kind, "tables"]),
]);
const domains = { ast: "ast", compiler: "compiler", source_table: "tables", project_map: "tables" };

function boundedNumber(params, name, fallback, minimum, maximum) {
  const raw = params.get(name);
  if (raw === null) return fallback;
  if (!/^(0|[1-9]\d*)$/.test(raw)) throw new Error("Invalid " + name);
  const number = Number(raw);
  if (!Number.isSafeInteger(number) || number < minimum || number > maximum) throw new Error("Invalid " + name);
  return number;
}

export function queryRequest(params) {
  for (const [key, value] of params) {
    if (!Object.hasOwn(queryOptions, key) || !value || params.getAll(key).length !== 1 ||
        (queryOptions[key] === "boolean" && value !== "true")) throw new Error("Invalid query parameter: " + key);
  }
  const from = params.get("from");
  const to = params.get("to");
  const kind = params.get("kind");
  const evidence = params.get("evidence");
  const depth = boundedNumber(params, "depth", 1, 1, 20);
  const version = boundedNumber(params, "version", null, 1, Number.MAX_SAFE_INTEGER);
  const offset = boundedNumber(params, "offset", 0, 0, Number.MAX_SAFE_INTEGER);
  if (offset && !version) throw new Error("Paging requires the version from the first response");
  if (params.has("depth") && !from && !to) throw new Error("Depth requires from or to");
  if (kind && !kinds.has(kind)) throw new Error("Unknown relation kind: " + kind);
  if (evidence && !Object.hasOwn(domains, evidence)) throw new Error("Unknown evidence source: " + evidence);
  return {
    from, to, depth, version, offset, limit: boundedNumber(params, "limit", 100, 1, 1000),
    file: params.get("file"), object: params.get("object"), kind, evidence,
    candidates: params.has("candidates"), current: params.has("current"),
  };
}

function reachable(rows, start, direction, depth) {
  const reverse = direction === "to";
  const edges = new Map();
  for (const row of rows) {
    const key = reverse ? row.to : row.from;
    if (key === null) continue;
    const list = edges.get(key) ?? [];
    list.push(row);
    edges.set(key, list);
  }
  const distances = new Map([[start, 0]]);
  const matches = new Set();
  const pending = [start];
  for (const node of pending) {
    const distance = distances.get(node);
    if (distance === depth) continue;
    for (const row of edges.get(node) ?? []) {
      matches.add(row);
      const next = reverse ? row.from : row.to;
      if (next !== null && !distances.has(next)) {
        distances.set(next, distance + 1);
        pending.push(next);
      }
    }
  }
  return { distances, matches };
}

export function indexView(snapshot) {
  const allRows = [];
  const allGaps = [...snapshot.manifest.gaps];
  const candidates = [];
  const excluded = [];
  for (const [file, entry] of Object.entries(snapshot.files)) {
    allRows.push(...tablesOf(file, entry, entry.freshness), ...(entry.syntax?.rows ?? []), ...(entry.binding?.rows ?? []));
    allGaps.push(...(entry.gaps ?? []), ...(entry.syntax?.gaps ?? []).map(gap => ({
      ...gap, domain: gap.code === "TSJS_PARSE_ERROR" ? "tsjs" : "compiler",
    })), ...(entry.binding?.gaps ?? []).map(gap => ({ ...gap, domain: "compiler" })));
    excluded.push(...(entry.binding?.excluded ?? []));
    for (const error of entry.errors ?? []) {
      const line = Number(error.target.slice(file.length + 1));
      allGaps.push({ file, line, code: error.code, detail: error.detail, domain: "tables" });
    }
    for (const [kind, values] of Object.entries(entry.candidates ?? {})) {
      for (const value of values) candidates.push({ kind, file, evidence: "heuristic", ...value });
    }
  }

  return options => {
    const { file, object, kind, evidence, from, to, depth, offset, limit } = options;
    let rows = allRows.filter(row =>
      (!file || file === row.source.file) && (!kind || kind === row.kind) && (!evidence || evidence === row.evidence) &&
      (!object || object === row.object || object === row.from || object === row.to || object === row.data?.Object));
    if (from || to) {
      const edges = rows.filter(row => row.to && (kind ? row.evidence !== "project_map" && row.evidence !== "ast"
        : row.evidence === "compiler"));
      const forward = from ? reachable(edges, from, "from", depth) : null;
      const backward = to ? reachable(edges, to, "to", depth) : null;
      rows = edges.filter(row => {
        if (!forward) return backward.matches.has(row);
        if (!backward) return forward.matches.has(row);
        const left = forward.distances.get(row.from);
        const right = backward.distances.get(row.to);
        return left !== undefined && right !== undefined && left + right + 1 <= depth;
      });
    }
    const domain = evidence ? domains[evidence] : kinds.get(kind) ?? (from || to ? "compiler" : null);
    const gaps = allGaps.filter(gap => (!file || gap.file === file) && (!domain || !gap.domain ||
      domain === gap.domain || (domain !== "tables" && gap.domain === "tsjs")));
    if (file && !Object.hasOwn(snapshot.files, file) && !gaps.length) gaps.push({ file, code: "FILE_OUTSIDE_INDEX" });
    const result = gaps.length ? "incomplete" : rows.length ? "complete" : "not_found";
    const found = options.candidates ? candidates.filter(item => (!file || file === item.file) &&
      (!object || object === item.object || object === item.name || object === item.event)) : [];
    const revision = file && Object.hasOwn(snapshot.files, file) ? snapshot.manifest.files[file] : undefined;
    const outOfScope = !domain || domain === "compiler" ? excluded.filter(item => !file || item.file === file) : [];
    return {
      result, total: rows.length, rows: rows.slice(offset, offset + limit).map(row => ({
        ...row, direction: "outgoing", version: snapshot.version,
        sourceVersion: snapshot.files[row.source.file].digest,
      })),
      nextOffset: offset + limit < rows.length ? offset + limit : null,
      gapCount: gaps.length, gaps: gaps.slice(0, limit),
      excludedCount: outOfScope.length, excluded: outOfScope.slice(0, limit),
      candidateCount: found.length, candidates: found.slice(0, limit),
      fileVersion: revision ? { digest: snapshot.files[file].digest, modifiedNs: revision[3] } : null,
    };
  };
}
