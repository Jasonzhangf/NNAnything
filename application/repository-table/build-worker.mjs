import { extname } from "node:path";
import { batch, inventory, isConfig, python, sameRevision, scriptExtensions, worktreeBinding } from "./inputs.mjs";
import { createResolver, directories, mapFreshness, parseScript, tablesOf } from "./relations.mjs";

let repo;
let identity;
let baseline;
let policy;
const intersect = (items, changed) => items.some(item => changed.has(item));

function changeSet(previous, next) {
  return new Set(Object.keys({ ...previous, ...next }).filter(path => !sameRevision(previous[path], next[path])));
}

function superseded(before, after) {
  const moved = changeSet(before.files, after.files);
  if (moved.size || before.commit !== after.commit || before.head !== after.head ||
      JSON.stringify(before.excludedConfigs) !== JSON.stringify(after.excludedConfigs) ||
      JSON.stringify(before.gaps) !== JSON.stringify(after.gaps)) return { type: "superseded", paths: [...moved] };
  return null;
}

function changedDirectories(before, after) {
  return new Set([...before, ...after].filter(path => before.has(path) !== after.has(path)));
}

function expandDependents(files, changed, directoryChanges, rebind) {
  const reverse = new Map();
  const impacted = new Set();
  for (const [file, entry] of Object.entries(files)) {
    if (!entry.syntax) continue;
    if (rebind || changed.has(file) || intersect(entry.binding?.probes ?? [], directoryChanges)) impacted.add(file);
    for (const input of entry.binding?.inputs ?? []) {
      const consumers = reverse.get(input) ?? [];
      consumers.push(file);
      reverse.set(input, consumers);
    }
  }
  for (const file of new Set([...changed, ...impacted])) {
    if (!impacted.has(file)) {
      for (const consumer of reverse.get(file) ?? []) impacted.add(consumer);
    }
  }
  for (const file of impacted) {
    for (const consumer of reverse.get(file) ?? []) impacted.add(consumer);
  }
  return [...impacted].sort();
}

function build(full) {
  if (worktreeBinding(repo).identity !== identity) {
    throw new Error("Workspace identity changed; register the new worktree explicitly");
  }
  if (!policy) {
    policy = python("policy", repo);
    process.send({ type: "policy", skip: policy.skip });
  }
  const before = inventory(repo, policy);
  const prior = baseline?.manifest.files ?? {};
  const metadata = changeSet(prior, before.files);
  const contextChanged = before.head !== baseline?.manifest.head || before.commit !== baseline?.manifest.commit;
  const inventoryGapsChanged = JSON.stringify(before.gaps) !== JSON.stringify(baseline?.manifest.gaps ?? []);
  const excludedChanged = JSON.stringify(before.excludedConfigs) !== JSON.stringify(baseline?.manifest.excludedConfigs ?? []);
  const previous = baseline?.files ?? {};
  const freshness = new Map(Object.entries(previous).filter(([path, entry]) => entry.meta && Object.hasOwn(before.files, path))
    .map(([path, entry]) => [path, mapFreshness(repo, entry.meta, before)]));
  const mapChanged = [...freshness].some(([path, value]) => value !== previous[path].freshness);
  if (baseline && !full && !metadata.size && !contextChanged && !inventoryGapsChanged && !mapChanged && !excludedChanged) {
    return { type: "unchanged" };
  }

  const announced = !baseline || metadata.size || contextChanged || inventoryGapsChanged || mapChanged || excludedChanged;
  if (announced) process.send({ type: "changing" });
  const paths = full ? Object.keys(before.files) : [...metadata].filter(path => Object.hasOwn(before.files, path));
  const captured = paths.length ? batch(repo,
    Object.fromEntries(paths.map(path => [path, before.files[path]])),
    Object.fromEntries(paths.filter(path => Object.hasOwn(previous, path)).map(path => [path, previous[path].digest])),
  ) : { entries: {}, unstable: [] };
  if (captured.unstable.length) return { type: "superseded", paths: captured.unstable };
  if (baseline && !metadata.size && !contextChanged && !inventoryGapsChanged && !mapChanged && !excludedChanged &&
      Object.values(captured.entries).every(entry => entry.unchanged)) {
    return superseded(before, inventory(repo, policy)) ?? { type: "unchanged" };
  }

  if (!announced) process.send({ type: "changing" });
  const files = Object.fromEntries(Object.keys(before.files).filter(path => Object.hasOwn(previous, path)).map(path => [path, previous[path]]));
  const removed = Object.keys(prior).filter(path => !Object.hasOwn(before.files, path));
  const contentChanged = new Set(removed);
  const extracted = [];
  for (const [path, entry] of Object.entries(captured.entries)) {
    if (entry.unchanged) continue;
    contentChanged.add(path);
    const { text, ...rest } = entry;
    const value = { ...rest };
    if (entry.sizeLimit) {
      value.gaps = [{ file: path, code: "SOURCE_SIZE_LIMIT" }];
    } else if (entry.encodingError) {
      value.gaps = [{ file: path, code: "SOURCE_ENCODING_UNSUPPORTED" }];
    } else if (scriptExtensions.includes(extname(path))) {
      value.syntax = parseScript(path, text);
    } else if (isConfig(path)) {
      value.text = text;
    } else if (!entry.meta) {
      value.gaps = [{ file: path, code: "LANGUAGE_RELATIONS_UNSUPPORTED", domain: "tsjs" }];
    }
    if (!isConfig(path)) extracted.push(path);
    files[path] = value;
  }

  const dirs = directories(Object.keys(files));
  const configChanged = excludedChanged || [...contentChanged].some(isConfig);
  const revalidated = expandDependents(files, contentChanged, changedDirectories(directories(Object.keys(prior)), dirs), configChanged);
  const resolve = createResolver(repo, files, dirs, before.excludedConfigs);
  for (const path of revalidated) {
    files[path] = { ...files[path], binding: resolve(path, files[path].syntax.modules) };
  }

  for (const [path, file] of Object.entries(files)) {
    if (!file.meta) continue;
    const expected = contentChanged.has(path) ? mapFreshness(repo, file.meta, before) : freshness.get(path);
    files[path] = { ...file, freshness: expected };
  }
  const after = inventory(repo, policy);
  const supersession = superseded(before, after);
  if (supersession) return supersession;
  for (const [path, file] of Object.entries(files)) {
    if (file.meta && mapFreshness(repo, file.meta, after) !== file.freshness) return { type: "superseded", paths: [path] };
  }

  return { type: "candidate", snapshot: {
    schema: 1, version: (baseline?.version ?? 0) + 1, builtAt: new Date().toISOString(), manifest: before, files,
    changes: {
      extracted: extracted.sort(), revalidated, removed: removed.sort(),
      reasons: [configChanged && "COMPILER_CONFIGURATION_CHANGED", contextChanged && "GIT_CONTEXT_CHANGED"].filter(Boolean),
    },
  } };
}

// A committed candidate becomes the baseline only after the service publishes it.
let candidate;
process.on("disconnect", () => process.exit());
process.on("message", message => {
  if (message.type === "initialize") {
    ({ repo, identity, snapshot: baseline } = message);
    return;
  }
  if (message.type === "published") {
    baseline = candidate;
    candidate = undefined;
    return;
  }
  try {
    const result = build(message.full);
    candidate = result.snapshot;
    process.send(result);
  } catch (error) {
    if (process.connected) process.send({ type: "failure", message: error.message });
  }
});
