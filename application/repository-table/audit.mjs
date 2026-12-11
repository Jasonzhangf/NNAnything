import { extname, isAbsolute, posix } from "node:path";
import { git, python, worktreeBinding } from "./inputs.mjs";

const schema = "nnanything.nn-code.table-call-boundary.v1";
const symbolName = /^[A-Za-z_$][A-Za-z0-9_$]*$/u;
const rustSymbolName = /^(?:[A-Za-z_][A-Za-z0-9_]*::)?[A-Za-z_][A-Za-z0-9_]*$/u;
const observerRoutes = new Map([
  [".ts", ["ts", () => import("./audit-tsjs.mjs").then(module => module.observeTsjs)]],
  [".tsx", ["ts", () => import("./audit-tsjs.mjs").then(module => module.observeTsjs)]],
  [".js", ["js", () => import("./audit-tsjs.mjs").then(module => module.observeTsjs)]],
  [".mjs", ["js", () => import("./audit-tsjs.mjs").then(module => module.observeTsjs)]],
  [".rs", ["rust", () => import("./audit-rust.mjs").then(module => module.observeRust)]],
  [".py", ["python", () => import("./audit-python.mjs").then(module => module.observePython)]],
  [".cc", ["cpp", () => import("./audit-compiled.mjs").then(module => module.observeCpp)]],
  [".cpp", ["cpp", () => import("./audit-compiled.mjs").then(module => module.observeCpp)]],
  [".cxx", ["cpp", () => import("./audit-compiled.mjs").then(module => module.observeCpp)]],
  [".swift", ["swift", () => import("./audit-compiled.mjs").then(module => module.observeSwift)]],
]);
const verdicts = Object.freeze({
  passed: 0,
  violations: 1,
  incomplete: 2,
});
const decoder = new TextDecoder("utf-8", { fatal: true });

function repositoryPath(path) {
  return typeof path === "string" && path.length > 0 && !path.includes("\\") && !path.includes("\0")
    && !isAbsolute(path) && posix.normalize(path) === path
    && !path.split("/").some(part => [".", "..", "", ".git"].includes(part));
}

function parsePolicy(source) {
  const policy = JSON.parse(source);
  if (!policy || policy.schema !== schema || !Array.isArray(policy.boundaries) || policy.boundaries.length === 0) {
    throw new Error("Expected a nonempty " + schema + " policy");
  }
  const ids = new Set();
  return policy.boundaries.map(rule => {
    const language = typeof rule?.file === "string" ? observerRoutes.get(extname(rule.file))?.[0] : undefined;
    const namePattern = language === "rust" ? rustSymbolName : symbolName;
    const effectFile = rule?.effectFile ?? rule?.file;
    const remoteEffect = effectFile !== rule?.file;
    if (!rule || typeof rule.id !== "string" || !rule.id.trim() || ids.has(rule.id) || !repositoryPath(rule.file)
      || !repositoryPath(effectFile) || (remoteEffect && (!["ts", "js"].includes(language)
        || !["ts", "js"].includes(observerRoutes.get(extname(effectFile))?.[0])))
      || typeof rule.effect !== "string" || !namePattern.test(rule.effect)
      || !Array.isArray(rule.facades) || rule.facades.length === 0
      || rule.facades.some(name => typeof name !== "string" || !namePattern.test(name) || (!remoteEffect && name === rule.effect))
      || new Set(rule.facades).size !== rule.facades.length) {
      throw new Error("Invalid or duplicate call boundary rule: " + (rule?.id ?? "<no id>"));
    }
    ids.add(rule.id);
    return { ...rule, effectFile };
  });
}

function index(repo) {
  const entries = new Map();
  const records = decoder.decode(git(repo, ["ls-files", "--stage", "-z"])).split("\0").filter(Boolean);
  for (const record of records) {
    const end = record.indexOf("\t");
    const [mode, object, stage] = record.slice(0, end).split(" ");
    const path = record.slice(end + 1);
    entries.set(path, { mode, object, stage });
  }
  return entries;
}

function inputSnapshot(repo, rootIdentity, staged) {
  const entries = staged ? index(repo) : null;
  const captured = new Map();
  function read(file) {
    if (!repositoryPath(file)) throw new Error("Expected a repository-relative file: " + file);
    if (captured.has(file)) return captured.get(file).source;
    if (entries) {
      const entry = entries.get(file);
      if (!entry || entry.stage !== "0" || !["100644", "100755"].includes(entry.mode)) {
        throw new Error("File has no regular stage-0 Git blob: " + file);
      }
      const source = decoder.decode(git(repo, ["--no-replace-objects", "cat-file", "blob", entry.object]));
      captured.set(file, { source, version: entry.object });
    } else {
      const observation = python("read-sources", repo, { rootIdentity, paths: [file] })[file];
      if (observation.error) throw new Error("Source capture failed for " + file + ": " + observation.error);
      captured.set(file, observation);
    }
    return captured.get(file).source;
  }
  function changed() {
    if (!entries) {
      const paths = [...captured.keys()];
      try {
        const live = python("read-sources", repo, { rootIdentity, paths });
        return paths.filter(file => live[file].error || live[file].source !== captured.get(file).source
          || live[file].revision.some((value, offset) => value !== captured.get(file).revision[offset]));
      } catch {
        return paths;
      }
    }
    const current = index(repo);
    const changedFiles = [];
    for (const [file, before] of captured) {
      const after = current.get(file);
      const entry = entries.get(file);
      if (!after || after.stage !== entry.stage || after.mode !== entry.mode || after.object !== before.version) changedFiles.push(file);
    }
    return changedFiles;
  }
  return { read, changed, captured };
}

function decide(rule, observation, language) {
  const matches = (name, symbol, identity) => name === symbol || name === identity;
  const bindings = (file, name) => observation.declarations.filter(item =>
    (item.file ?? rule.file) === file && matches(name, item.symbol, item.identity));
  const effect = bindings(rule.effectFile, rule.effect);
  const facades = new Map(rule.facades.map(name => [name, bindings(rule.file, name)]));
  const gaps = [...observation.gaps];
  if (effect.length !== 1) gaps.push({ file: rule.effectFile, symbol: rule.effect, code: "AUDIT_DECLARATION_IDENTITY_UNRESOLVED" });
  let facadeEffectCollision = false;
  for (const [symbol, definitions] of facades) {
    if (definitions.length !== 1) gaps.push({ file: rule.file, symbol, code: "AUDIT_DECLARATION_IDENTITY_UNRESOLVED" });
    else if (effect.length === 1 && definitions[0] === effect[0]) {
      facadeEffectCollision = true;
      gaps.push({ file: rule.file, symbol, code: "AUDIT_FACADE_EFFECT_IDENTITY_COLLISION" });
    }
  }
  const permitted = [];
  const violations = [];
  if (effect.length === 1 && !facadeEffectCollision) {
    for (const call of observation.calls) {
      if (call.callee !== effect[0].symbol || call.calleeIdentity !== effect[0].identity
        || (call.calleeFile ?? rule.file) !== rule.effectFile) continue;
      const record = { ...call, file: rule.file };
      const candidates = [...facades].filter(([name]) => matches(name, call.caller, call.callerIdentity));
      if (candidates.some(([, definitions]) => definitions.length === 1
        && definitions[0].identity === call.callerIdentity)) permitted.push(record);
      else if (candidates.length === 0) violations.push(record);
    }
  }
  let classification = "no_paths";
  if (permitted.length > 0 && violations.length > 0) classification = "both";
  else if (gaps.length > 0) classification = "unresolved";
  else if (violations.length > 0) classification = "bypass_only";
  else if (permitted.length > 0) classification = "facade_only";
  return {
    id: rule.id, file: rule.file, language, effect: rule.effect, facades: rule.facades,
    ...(rule.effectFile !== rule.file ? { effectFile: rule.effectFile } : {}),
    classification, permitted, violations, gaps,
  };
}

export async function runCallBoundaryAudit({ repo: requestedRepo, rules, staged }) {
  const { repo, rootIdentity } = worktreeBinding(requestedRepo);
  const snapshot = inputSnapshot(repo, rootIdentity, staged);
  const policy = parsePolicy(snapshot.read(rules));
  const groups = new Map();
  for (const rule of policy) {
    const key = rule.file + "\0" + rule.effectFile;
    const group = groups.get(key) ?? [];
    group.push(rule);
    groups.set(key, group);
  }
  const results = [];
  for (const selected of groups.values()) {
    const { file, effectFile } = selected[0];
    const route = observerRoutes.get(extname(file));
    const language = route?.[0] ?? null;
    let observation;
    if (!route) {
      observation = { declarations: [], calls: [], gaps: [{ file, code: "AUDIT_LANGUAGE_UNSUPPORTED" }] };
    } else {
      try {
        const source = snapshot.read(file);
        const names = [...new Set(selected.flatMap(rule => [rule.effect, ...rule.facades]))];
        const observe = await route[1]();
        observation = await observe({ file, effectFile, source, names, read: snapshot.read });
      } catch (error) {
        observation = { declarations: [], calls: [], gaps: [{ file, code: "AUDIT_SOURCE_EVIDENCE_UNAVAILABLE", detail: error.message }] };
      }
    }
    results.push(...selected.map(rule => decide(rule, observation, language)));
  }
  const changes = snapshot.changed();
  if (changes.length > 0) {
    return { exit: verdicts.incomplete, body: {
      status: "incomplete", repo, rules, staged: Boolean(staged), mode: "declared_call_boundaries",
      results: [], gaps: changes.map(file => ({ code: "AUDIT_INPUT_CHANGED", file })),
    } };
  }
  const status = results.some(result => result.violations.length > 0) ? "violations"
    : results.some(result => result.gaps.length > 0) ? "incomplete" : "passed";
  return { exit: verdicts[status], body: {
    status, repo, rules, staged: Boolean(staged), mode: "declared_call_boundaries",
    coverage: { files: [...new Set(policy.map(rule => rule.file))], sources: [...snapshot.captured.keys()].filter(file => file !== rules), ...(staged ? {
      blobs: Object.fromEntries([...snapshot.captured].map(([file, data]) => [file, data.version])),
    } : {}) },
    results,
  } };
}
